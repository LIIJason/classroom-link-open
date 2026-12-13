import { randomUUID } from 'node:crypto';
import { HttpError, redactAccountEmails, requireRole, sessionUser } from './auth.js';
import { authorizedClassroom } from './teachers.js';

export function createClassroomCalls(database, { send, devices, iceServers, canStart }) {
  const calls = new Map();
  const classroomSettings = database.prepare('SELECT allow_calls, share_microphone, share_camera FROM classrooms WHERE id=?');
  const approvedDevice = database.prepare("SELECT id FROM devices WHERE classroom_id=? AND status='approved'");

  function end(call, message) {
    calls.delete(call.id);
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
    if (settings.share_microphone === 0 || !call.student.callMedia.microphone) throw new HttpError(409, '该班级未开启教室麦克风共享');
    if (call.mode === 'video' && (settings.share_camera === 0 || !call.student.callMedia.camera)) {
      throw new HttpError(409, '该班级未开启教室摄像头共享');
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
    if (!canStart(calls.size)) throw new HttpError(429, '通话连接繁忙，请稍后再试');
    call.timeout = setTimeout(() => end(call, '通话连接超时，请重试'), 45_000);
    call.timeout.unref();
    calls.set(call.id, call);
    send(connection, {type:'call-start', callId:call.id, mode, iceServers:iceServers(user.id)});
  }

  function relay(call, connection, device, message) {
    const result = {type:'call-signal', callId:call.id};
    if (message.description) {
      const { type, sdp } = message.description;
      if (type !== (device ? 'answer' : 'offer') || typeof sdp !== 'string' || sdp.length > 96 * 1024 ||
          (device ? !call.offered || call.answered : call.offered)) throw new HttpError(400, '无效通话媒体描述');
      if (device) call.answered = true;
      else call.offered = true;
      result.description = {type, sdp};
    } else if (message.candidate && typeof message.candidate.candidate === 'string' && message.candidate.candidate.length < 8192) {
      const { candidate, sdpMid, sdpMLineIndex, usernameFragment } = message.candidate;
      result.candidate = {candidate, sdpMid, sdpMLineIndex, usernameFragment};
    } else throw new HttpError(400, '无效通话连接参数');
    send(device ? call.teacher : call.student, result);
  }

  return {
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
        send(call.teacher, {type:'call-accept',callId:call.id});
      } else if (message.type === 'call-signal' && call.stage === 'accepted') {
        relay(call, connection, device, message);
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
