import { createRetryClock } from '../public/route-retry.js';
import { randomUUID } from 'node:crypto';
import { HttpError, redactAccountEmails, requireRole, sessionUser } from './auth.js';
import { authorizedClassroom } from './teachers.js';

export function createClassroomCalls(database, { send, devices, iceServers, directIceServers, stats, canProbe, canStart }) {
  const calls = new Map();
  const classroomSettings = database.prepare('SELECT allow_calls FROM classrooms WHERE id=?');
  const approvedDevice = database.prepare("SELECT id FROM devices WHERE classroom_id=? AND status='approved'");

  function end(call, message) {
    calls.delete(call.id);
    clearTimeout(call.probe?.timer);
    call.metrics.end();
    clearTimeout(call.timeout);
    const event = { type:'call-end', callId:call.id, message };
    send(call.teacher, event);
    if (call.stage !== 'preparing') send(call.student, event);
  }

  function authorize(call) {
    const user = requireRole({user:sessionUser(database, call.request)}, 'teacher');
    authorizedClassroom(database, user, call.classroomId);
    const binding = approvedDevice.get(call.classroomId);
    if (!binding || binding.id !== call.deviceId || devices.get(binding.id) !== call.student) {
      throw new HttpError(409, '教室设备连接已变更');
    }
    const settings = classroomSettings.get(call.classroomId);
    if (!settings.allow_calls) throw new HttpError(409, '班主任尚未为该班级开启通话');
    if (!call.student.callMedia) throw new HttpError(409, '学生端尚未就绪，请稍后重试');
    if (!call.student.callMedia.microphone) throw new HttpError(409, '一体机未获教室麦克风共享授权');
    if (call.mode === 'video' && !call.student.callMedia.camera) {
      throw new HttpError(409, '一体机未获教室摄像头共享授权');
    }
  }

  function begin(connection, request, message) {
    const user = requireRole({user:sessionUser(database, request)}, 'teacher');
    const { classroomId, mode } = message;
    if (typeof classroomId !== 'string' || !['voice','video'].includes(mode)) throw new HttpError(400, '无效的通话请求');
    authorizedClassroom(database, user, classroomId);
    const binding = approvedDevice.get(classroomId);
    const student = binding && devices.get(binding.id);
    if (!student) throw new HttpError(409, '学生端离线');
    const call = {
      id:randomUUID(), classroomId, mode, student, deviceId:binding.id, teacher:connection,
      teacherId:user.id, teacherName:redactAccountEmails(user.name), request, stage:'preparing', connected:new Set(),
    };
    authorize(call);
    if ([...calls.values()].some(active => active.student === student || active.teacherId === user.id)) {
      throw new HttpError(409, '发起人或教室正在通话');
    }
    if (!canStart()) throw new HttpError(429, '通话连接繁忙，请稍后再试');
    call.timeout = setTimeout(() => end(call, '通话连接超时，请重试'), 45_000);
    call.timeout.unref();
    call.metrics = stats.begin(classroomId,mode);
    call.retry = createRetryClock(Date.now, 500); // Allow for signaling jitter.
    calls.set(call.id, call);
    send(connection, {type:'call-start', callId:call.id, mode, iceServers:iceServers(user.id)});
  }

  function notify(call, action, details = {}) {
    const event = {type:'call-probe',callId:call.id,probeId:call.probe.id,action,...details};
    send(call.teacher,event);
    send(call.student,event);
  }

  function cancel(call, reason) {
    if (!call.probe) return;
    clearTimeout(call.probe.timer);
    if (reason) call.metrics.failure(reason);
    notify(call,'cancel');
    call.probe = null;
  }

  function probeEvent(call,connection,device,message) {
    const {action,probeId} = message;
    if (!call.supportsProbe || call.connected.size !== 2) return;
    if (device && action === 'network') {
      send(call.teacher,{type:'call-probe',callId:call.id,action});
      return;
    }
    if (!device && action === 'start') {
      if (call.probe || call.route !== 'relay' || !canProbe() ||
          typeof probeId !== 'string' || !/^[a-f0-9-]{36}$/.test(probeId) ||
          !call.retry.take(message.changed === true)) return;
      call.probe = {id:probeId,ready:new Set(),switched:new Set(),
        timer:setTimeout(()=>cancel(call,'timeout'),20_000)};
      call.probe.timer.unref();
      notify(call,'start',{iceServers:directIceServers()});
      return;
    }
    const probe = call.probe;
    if (!probe || probe.id !== probeId) return;
    if (action === 'cancel') return cancel(call,message.reason);
    if (action === 'ready' && probe.answered && probe.ready.size < 2) {
      probe.ready.add(connection);
      if (probe.ready.size === 2) {
        if (!canProbe() || call.route !== 'relay') return cancel(call);
        if (!probe.switching) {
          probe.switching = true;
          notify(call,'switch');
        }
      }
    } else if (action === 'switched' && probe.ready.size === 2) {
      probe.switched.add(connection);
      if (probe.switched.size === 2) {
        if (call.route !== 'relay' || !canProbe()) return cancel(call);
        clearTimeout(probe.timer);
        notify(call,'commit');
        call.activeId = probeId;
        call.probe = null;
      }
    }
  }

  function relay(call, connection, device, message) {
    const probe = message.probeId !== undefined && message.probeId === call.probe?.id;
    if (!probe && message.probeId !== call.activeId) return;
    const negotiation = probe ? call.probe : call;
    const result = {type:'call-signal', callId:call.id};
    if (message.probeId !== undefined) {
      result.probeId = message.probeId;
      if (/^(?:a=)?candidate:[^\r\n]*\styp\s+relay(?:\s|$)/im.test(message.description?.sdp ?? message.candidate?.candidate)) return;
    }
    if (message.description) {
      const { type, sdp } = message.description;
      if (type !== (device ? 'answer' : 'offer') || typeof sdp !== 'string' || sdp.length > 96 * 1024 ||
          (device ? !negotiation.offered || negotiation.answered : negotiation.offered)) throw new HttpError(400, '无效通话媒体描述');
      if (device) negotiation.answered = true;
      else negotiation.offered = true;
      result.description = {type, sdp};
    } else if (message.candidate && typeof message.candidate.candidate === 'string' && message.candidate.candidate.length < 8192) {
      const { candidate, sdpMid, sdpMLineIndex, usernameFragment } = message.candidate;
      result.candidate = {candidate, sdpMid, sdpMLineIndex, usernameFragment};
    } else throw new HttpError(400, '无效通话连接参数');
    call.metrics.candidate(device,result.description?.sdp ?? result.candidate.candidate);
    send(device ? call.teacher : call.student, result);
  }

  return {
    get size() { return calls.size; },
    handle(connection, request, device, message) {
      if (message.type === 'call-ready' && device) {
        if (typeof message.microphone !== 'boolean' || typeof message.camera !== 'boolean') throw new HttpError(400, '无效通话设备权限');
        connection.callMedia = {microphone:message.microphone,camera:message.camera};
        return;
      }
      if (message.type === 'call-request' && !device) return begin(connection, request, message);
      const call = calls.get(message.callId);
      if (!call || connection !== (device ? call.student : call.teacher)) return;
      if (message.type === 'call-end') {
        const reason = device && message.failure === 'media' ? '教室无法使用通话所需设备，请检查 Windows 权限及设备状态'
          : device ? '教室连接已中断' : '通话已结束';
        return end(call, reason);
      }
      try { authorize(call); } catch (error) { return end(call, error.message); }
      if (!device && message.type === 'call-open' && call.stage === 'preparing') {
        call.stage = 'ringing';
        send(call.student, {type:'call-start', callId:call.id, mode:call.mode, teacherName:call.teacherName, iceServers:iceServers(call.teacherId)});
      } else if (device && message.type === 'call-accept' && call.stage === 'ringing') {
        call.stage = 'accepted';
        call.supportsProbe = message.directProbe === true;
        send(call.teacher, {type:'call-accept',callId:call.id,directProbe:call.supportsProbe});
      } else if (message.type === 'call-probe') {
        probeEvent(call,connection,device,message);
      } else if (!device && message.type === 'call-route' && call.answered &&
          ['direct','relay','unknown'].includes(message.route)) {
        call.route = message.route;
        call.metrics.route(message.route,message.family);
        if (call.route === 'direct') cancel(call);
      } else if (message.type === 'call-signal' && call.stage === 'accepted') {
        if (message.probeId === undefined) relay(call, connection, device, message);
        else {
          try { relay(call, connection, device, message); }
          catch { if (call.probe?.id === message.probeId) cancel(call,'signaling-incomplete'); }
        }
      } else if (message.type === 'call-connected' && call.answered) {
        call.connected.add(connection);
        if (call.connected.size === 2) clearTimeout(call.timeout);
      }
    },
    pulse() {
      for (const call of calls.values()) {
        try {
          authorize(call);
          const event = {type:'call-pulse',callId:call.id};
          send(call.teacher, event);
          if (call.stage !== 'preparing') send(call.student, event);
        } catch (error) { end(call, error.message); }
      }
    },
    invalidate(matches, reason) {
      for (const call of calls.values()) if (matches(call)) end(call, reason);
    },
  };
}
