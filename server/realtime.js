import { WebSocketServer, WebSocket } from 'ws';
import { createHmac, randomUUID } from 'node:crypto';
import { authenticatedDevice } from './devices.js';
import { HttpError, requireRole, sessionUser } from './auth.js';
import { recordAudit } from './platform.js';
import { authorizedClassroom } from './teachers.js';
import { qualityModes } from '../public/quality.js';
import { createHostSampler, startLoadGuard } from './load-guard.js';
import { createClassroomCalls } from './calls.js';

const DIRECT_PROBE_REPORT_TTL_MS = 30 * 60_000;
const viewerProbeFailures = new Set([
  'signaling-incomplete', 'candidates-missing', 'connectivity-failed', 'route-unconfirmed',
  'video-not-ready', 'switch-unconfirmed', 'probe-error',
]);
const relayCandidate = /^(?:a=)?candidate:[^\r\n]*\styp\s+relay(?:\s|$)/im;
const validMediaId = id => typeof id === 'string' && id.length <= 256;
const validMediaList = list => Array.isArray(list) && list.length <= 32 &&
  list.every(item => item && validMediaId(item.id) && typeof item.label === 'string' && item.label.length <= 160);

export function createRealtimeHub(server, database, options = {}) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 });
  const devices = new Map();
  const viewers = new Map();
  const watches = new Map();
  const directProbeReports = new Map();
  const restorations = new Set();
  const classroomMedia = database.prepare('SELECT share_camera, share_microphone FROM classrooms WHERE id = ?');
  function mediaSharing(classroomId) {
    const { share_camera, share_microphone } = classroomMedia.get(classroomId);
    return { camera: share_camera === null ? null : share_camera === 1, microphone: share_microphone === null ? null : share_microphone === 1 };
  }
  const platformLimit = database.prepare('SELECT max_watches FROM platform_watch_limit WHERE id=1');
  function currentWatchLimit() {
    const saved = platformLimit.get();
    return saved ? saved.max_watches : options.maxWatches ?? 100;
  }
  function auditWatch(watch, id, action, extra = {}) {
    recordAudit(database, watch.actor, watch.school, action, {
      watchId: id, classroom: watch.classroomName, ...watch.sources, ...extra,
    });
  }
  const guard = options.loadGuard ? startLoadGuard({
    sample: options.loadGuard.sample ?? createHostSampler(options.loadGuard.directory, options.loadGuard.networkInterface),
    intervalMs: options.loadGuard.intervalMs,
    onChange(state) {
      for (const timer of restorations) clearTimeout(timer);
      restorations.clear();
      let index = 0;
      for (const [id, watch] of watches) {
        const apply = () => {
          if (!watches.has(id)) return;
          send(devices.get(watch.deviceId), { type: 'quality', watchId: id, quality: state.level === 'normal' ? watch.requestedQuality : 'smooth' });
          send(watch.viewer, { type: 'server-protection', level: state.level });
        };
        if (state.level === 'normal') {
          const timer = setTimeout(() => { restorations.delete(timer); apply(); }, index++ * 2000);
          timer.unref(); restorations.add(timer);
        } else apply();
      }
      console.info(JSON.stringify({ event: 'server-protection', level: state.level, telemetryHealthy: state.telemetryHealthy }));
    },
  }) : null;

  function send(connection, message) {
    if (connection?.readyState === WebSocket.OPEN) connection.send(JSON.stringify(message));
  }
  const calls = createClassroomCalls(database, {
    send, devices, iceServers,
    canStart: count => guard?.status().level !== 'critical' && count + watches.size < (currentWatchLimit() ?? Infinity),
  });
  function recordDirectProbe(watch, result) {
    directProbeReports.set(watch.deviceId, { result, at: Date.now() });
  }
  function reportUnsupportedProbe(watch) {
    if (watch.route === 'relay' && watch.directProbe === false && !watch.reportedProbeUnsupported) {
      watch.reportedProbeUnsupported = true;
      recordDirectProbe(watch, 'unsupported-student');
    }
  }
  function endWatch(id, reason = '观看已结束', failure) {
    const watch = watches.get(id);
    if (!watch) return;
    watches.delete(id);
    try {
      auditWatch(watch, id, 'watch-ended', { connected: watch.connected, reason });
    } catch (error) {
      console.error('无法写入观看结束记录', error.code);
    }
    send(watch.viewer, { type: 'watch-end', watchId: id, message: reason, failure });
    send(devices.get(watch.deviceId), { type: 'watch-end', watchId: id });
  }
  function closeDeviceWatches(id) {
    for (const [watchId, watch] of watches) if (watch.deviceId === id) endWatch(watchId, '学生端连接已断开');
    calls.invalidate(call => call.deviceId === id, '教室连接已断开');
  }
  function iceServers(userId) {
    const servers = [];
    if (options.stunUrl) servers.push({ urls: options.stunUrl });
    if (options.turnUrls?.length && options.turnSecret) {
      const username = `${Math.floor(Date.now() / 1000) + 3600}:${userId}`;
      servers.push({ urls: options.turnUrls, username, credential: createHmac('sha1', options.turnSecret).update(username).digest('base64') });
    }
    return servers;
  }
  function directIceServers() {
    return /^stuns?:/i.test(options.stunUrl ?? '') ? [{ urls: options.stunUrl }] : [];
  }
  function stopExtra(watch, watchId) {
    if (!watch.extraId) return;
    const result = {type:'watch-extra', action:'stop', watchId, extraId:watch.extraId};
    watch.extraId = undefined;
    send(watch.viewer, result);
    send(devices.get(watch.deviceId), result);
  }
  function setWatchVisibility(watch, watchId, paused) {
    const audioPaused = paused && watch.mediaRoute === 'relay';
    if (watch.videoPaused === paused && (watch.audioPaused ?? false) === audioPaused) return;
    watch.videoPaused = paused;
    watch.audioPaused = audioPaused;
    if (paused) stopExtra(watch, watchId);
    send(devices.get(watch.deviceId), {type:'watch-visibility', watchId, paused, audioPaused});
  }
  function validWatch(watch) {
    const viewer = viewers.get(watch.viewer);
    const user = viewer && sessionUser(database, viewer.request);
    authorizedClassroom(database, user, watch.classroomId);
    const binding = database.prepare("SELECT id FROM devices WHERE id = ? AND classroom_id = ? AND status = 'approved'").get(watch.deviceId, watch.classroomId);
    if (!binding || !devices.has(watch.deviceId)) throw new HttpError(409, '学生端连接已失效');
    return user;
  }
  function acknowledge(device, connection, message) {
    if (typeof message.messageId !== 'string' || !['received', 'played', 'failed'].includes(message.status)) throw new HttpError(400, '无效接收确认');
    const saved = database.prepare('SELECT status, kind FROM messages WHERE id = ? AND device_id = ?').get(message.messageId, device.id);
    if (!saved) return;
    if (saved.kind === 'image' && message.status === 'received') throw new HttpError(400, '截图需要报告显示结果');
    if (!['played', 'failed'].includes(saved.status) && !(saved.status === 'received' && message.status === 'received')) {
      database.prepare('UPDATE messages SET status = ?, audio = NULL WHERE id = ?').run(message.status, message.messageId);
    }
    send(connection, { type: 'ack-saved', messageId: message.messageId, status: database.prepare('SELECT status FROM messages WHERE id = ?').get(message.messageId).status });
  }
  function handleMessage(connection, request, device, raw) {
    const message = JSON.parse(raw.toString());
    if (!message || typeof message !== 'object') throw new HttpError(400, '无效消息');
    if (device) {
      if (devices.get(device.id) !== connection || authenticatedDevice(database, request).status !== 'approved') throw new HttpError(401, '设备绑定已失效');
      if (authenticatedDevice(database,request).schoolState !== 'active') throw new HttpError(503,'学校已停用');
      if (message.type === 'ack') return acknowledge(device, connection, message);
      if (message.type === 'image-notifications-ready') {
        connection.imageNotifications = true;
        connection.imageDuration = message.imageDuration === true;
        return;
      }
    }
    if (typeof message.type === 'string' && message.type.startsWith('call-')) {
      try { calls.handle(connection, request, device, message); }
      catch (error) { send(connection, {type:'call-error', message:error instanceof HttpError ? error.message : '通话处理失败'}); }
      return;
    }
    if (!device) {
      const user = sessionUser(database, request);
      requireRole({ user }, 'school_admin', 'teacher');
      if (message.type === 'watch') {
        if (typeof message.classroomId !== 'string') throw new HttpError(400, '请选择班级');
        const classroom = authorizedClassroom(database, user, message.classroomId);
        const binding = database.prepare("SELECT id FROM devices WHERE classroom_id = ? AND status = 'approved'").get(classroom.id);
        if (!binding || devices.get(binding.id)?.readyState !== WebSocket.OPEN) throw new HttpError(409, '学生端离线');
        if (guard?.status().level === 'critical') throw new HttpError(503, '服务器正在保护现有连接，请稍后再尝试观看');
        const replacing = [...watches.values()].some(watch => watch.viewer === connection);
        const limit = currentWatchLimit();
        if (!replacing && limit !== null && watches.size >= limit) throw new HttpError(429, '当前观看人数已达保护上限，请稍后再试');
        const schoolLimit = database.prepare('SELECT max_watches FROM schools WHERE id=?').get(user.schoolId).max_watches;
        const schoolWatches = [...watches.values()].filter(watch=>watch.schoolId===user.schoolId && watch.viewer!==connection).length;
        if (schoolLimit !== -1 && schoolWatches >= schoolLimit) throw new HttpError(429,'本校同时观看数量已达限额，请稍后再试');
        const media = message.media ?? { source: 'screen', systemAudio: true, microphone: false };
        if (!media || !['screen', 'camera'].includes(media.source) || typeof media.systemAudio !== 'boolean' || typeof media.microphone !== 'boolean' ||
            (media.cameraId !== undefined && !validMediaId(media.cameraId)) || (media.microphoneId !== undefined && !validMediaId(media.microphoneId))) throw new HttpError(400, '无效媒体来源');
        const selection = { source: media.source, systemAudio: media.systemAudio, microphone: media.microphone,
          ...(media.source === 'camera' && media.cameraId && { cameraId: media.cameraId }),
          ...(media.microphone && media.microphoneId && { microphoneId: media.microphoneId }) };
        const sharing = mediaSharing(classroom.id);
        if (selection.source === 'camera' && sharing.camera === false) throw new HttpError(409, '学校管理员已关闭该班级的摄像头共享');
        if (selection.microphone && sharing.microphone === false) throw new HttpError(409, '学校管理员已关闭该班级的麦克风共享');
        if (media.quality !== undefined) {
          if (!qualityModes.includes(media.quality)) throw new HttpError(400, '无效画质');
          selection.quality = media.quality;
        }
        const watchId = randomUUID();
        const requestedQuality = selection.quality ?? 'auto';
        if (guard && guard.status().level !== 'normal') selection.quality = 'smooth';
        const watch = {
          viewer: connection, userId: user.id, schoolId: user.schoolId, classroomId: classroom.id,
          deviceId: binding.id, requestedQuality, route: 'connecting', routeAt: Date.now(),
          actor: { id: user.id, username: user.username },
          school: { id: user.schoolId, name: user.schoolName },
          classroomName: classroom.name,
          sources: { source: selection.source, systemAudio: selection.systemAudio, microphone: selection.microphone },
          connected: false, videoPaused: message.videoPaused === true, directOnly: message.directOnly === true,
        };
        auditWatch(watch, watchId, 'watch-requested');
        for (const [id, existing] of watches) if (existing.viewer === connection) endWatch(id);
        watches.set(watchId, watch);
        const start = { type: 'watch-start', watchId, iceServers: watch.directOnly ? directIceServers() : iceServers(user.id),
          media: selection, directExtra: !watch.directOnly };
        send(connection, {...start, backgroundVideoPause:true});
        send(devices.get(binding.id), {...start, videoPaused:watch.videoPaused});
        if (guard && guard.status().level !== 'normal') send(connection, { type: 'server-protection', level: guard.status().level });
        return;
      }
    }
    if (typeof message.watchId !== 'string') throw new HttpError(400, '无效观看会话');
    const watch = watches.get(message.watchId);
    if (!watch && device) return; // ICE or capture status can arrive after an administrator ends the watch.
    if (!watch || (device ? watch.deviceId !== device.id : watch.viewer !== connection)) throw new HttpError(403, '无权访问观看会话');
    validWatch(watch);
    if (!device && message.type === 'watch-visibility') {
      if (typeof message.paused !== 'boolean') throw new HttpError(400, '无效的视频暂停状态');
      setWatchVisibility(watch, message.watchId, message.paused);
      return;
    }
    if (!device && message.type === 'watch-route') {
      if (!['direct','relay','unknown','connecting'].includes(message.route)) throw new HttpError(400,'线路无效');
      if (!watch.connected && message.route !== 'connecting') {
        auditWatch(watch, message.watchId, 'watch-connected');
        watch.connected = true;
      }
      watch.route = message.route;
      watch.routeAt = Date.now();
      if (watch.route === 'direct' || watch.route === 'relay') {
        watch.mediaRoute = watch.route;
        setWatchVisibility(watch, message.watchId, watch.videoPaused);
      }
      if (watch.route !== 'direct') stopExtra(watch, message.watchId);
      reportUnsupportedProbe(watch);
      return;
    }
    if (message.type === 'watch-extra') {
      const {action, watchId, extraId} = message;
      if (typeof extraId !== 'string' || !/^[a-f0-9-]{36}$/.test(extraId)) return;
      if (action === 'stop' && watch.extraId === extraId) return stopExtra(watch, watchId);
      if (device || action !== 'start') return;
      const now = Date.now();
      if (watch.videoPaused || !watch.extraAvailable || watch.route !== 'direct' || now - watch.routeAt > 20_000 || watch.extraId ||
          now < (watch.nextExtraAt ?? 0) || guard?.status().level === 'critical') {
        send(watch.viewer, {type:'watch-extra', action:'stop', watchId, extraId});
        return;
      }
      watch.extraId = extraId;
      watch.nextExtraAt = now + 5_000;
      const cameraId = typeof message.cameraId === 'string' && message.cameraId.length <= 256 ? message.cameraId : undefined;
      const start = {type:'watch-extra', action:'start', watchId, extraId, cameraId, iceServers:directIceServers()};
      send(watch.viewer, start);
      send(devices.get(watch.deviceId), start);
      return;
    }
    if (message.type === 'watch-probe') {
      const { action, probeId } = message;
      if (typeof probeId !== 'string' || !/^[a-f0-9-]{36}$/.test(probeId)) return;
      const now = Date.now();
      const target = devices.get(watch.deviceId);
      if (!device && action === 'start') {
        if (watch.videoPaused || !watch.directProbe || watch.route !== 'relay' || now < (watch.nextProbeAt ?? 0) ||
          target?.readyState !== WebSocket.OPEN) return;
        if (guard && guard.status().level !== 'normal') {
          recordDirectProbe(watch, 'server-protection');
          return;
        }
        watch.probe = { id: probeId, until: now + 20_000 };
        watch.nextProbeAt = now + 60_000;
        const start = { type: 'watch-probe', action, watchId: message.watchId, probeId,
          iceServers: directIceServers() };
        send(watch.viewer, start);
        send(target, start);
        return;
      }
      if (watch.probe?.id !== probeId) return;
      const result = { type: 'watch-probe', action, watchId: message.watchId, probeId };
      if (action === 'cancel') {
        if (now <= watch.probe.until) {
          if (device) recordDirectProbe(watch, 'student-cancelled');
          else if (viewerProbeFailures.has(message.reason)) recordDirectProbe(watch, message.reason);
        }
        watch.probe = null;
        send(device ? watch.viewer : target, result);
      } else if (!device && now <= watch.probe.until && target?.readyState === WebSocket.OPEN) {
        if (action === 'promote') {
          watch.probe.promoting = true;
          send(watch.viewer, result);
        } else if (action === 'switch' && watch.probe.promoting) {
          recordDirectProbe(watch, 'switched');
          watch.activeProbeId = probeId;
          watch.probe = null;
          send(target, { ...result, action: 'promote' });
        }
      }
      return;
    }
    if (!device && message.type === 'quality') {
      if (!qualityModes.includes(message.quality)) throw new HttpError(400, '无效画质');
      watch.requestedQuality = message.quality;
      send(devices.get(watch.deviceId), { type: 'quality', watchId: message.watchId, quality: guard && guard.status().level !== 'normal' ? 'smooth' : message.quality });
      if (guard && guard.status().level !== 'normal') send(connection, { type: 'server-protection', level: guard.status().level });
      return;
    }
    if (device && message.type === 'quality-result') {
      if (!qualityModes.includes(message.quality) || typeof message.ok !== 'boolean') throw new HttpError(400, '无效画质状态');
      send(watch.viewer, { type: 'quality-result', watchId: message.watchId, quality: message.quality, ok: message.ok });
      return;
    }
    if (message.type === 'watch-microphone') {
      const {watchId, requestId, microphoneId} = message;
      if (typeof requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(requestId)) throw new HttpError(400, '无效麦克风切换请求');
      const result = {type:'microphone-result', watchId, requestId};
      if (device) {
        if (watch.microphoneRequest !== requestId || typeof message.ok !== 'boolean') return;
        watch.microphoneRequest = undefined;
        send(watch.viewer, {...result, ok:message.ok});
      } else if (watch.sources.microphone && watch.microphoneIds?.has(microphoneId)) {
        watch.microphoneRequest = requestId;
        send(devices.get(watch.deviceId), {type:'watch-microphone', watchId, requestId, microphoneId});
      } else send(watch.viewer, {...result, ok:false});
      return;
    }
    if (device && message.type === 'media-devices') {
      if (!validMediaList(message.cameras) || (message.microphones !== undefined && !validMediaList(message.microphones)) ||
          typeof message.microphoneAllowed !== 'boolean' || typeof message.cameraAllowed !== 'boolean') throw new HttpError(400, '无效媒体设备列表');
      watch.directProbe = !watch.directOnly && message.directProbe === true;
      watch.directExtra = !watch.directOnly && message.directExtra === true;
      const sharing = mediaSharing(watch.classroomId);
      const cameraAllowed = sharing.camera !== false && message.cameraAllowed;
      const microphoneAllowed = sharing.microphone !== false && message.microphoneAllowed;
      watch.extraAvailable = watch.directExtra && cameraAllowed && (watch.sources.source === 'camera' || message.cameras.length > 0);
      if (!watch.extraAvailable) stopExtra(watch, message.watchId);
      reportUnsupportedProbe(watch);
      const microphones = microphoneAllowed ? message.microphones : undefined;
      watch.microphoneIds = microphones && new Set(['', ...microphones.map(item => item.id)]);
      send(watch.viewer, { type: 'media-devices', watchId: message.watchId, cameras: cameraAllowed ? message.cameras : [],
        microphoneAllowed, cameraAllowed,
        directProbe: watch.directProbe, directExtra: watch.directExtra, microphones,
        ...(microphones && watch.sources.microphone && validMediaId(message.activeMicrophone) && {activeMicrophone: message.activeMicrophone}) });
      return;
    }
    if (message.type === 'watch-end' || message.type === 'watch-error') {
      const failure = device && message.type === 'watch-error' && ['connection','camera'].includes(message.failure) ? message.failure : undefined;
      return endWatch(message.watchId, message.type === 'watch-error' ? '学生端采集或连接失败，请检查学生端状态' : '观看已结束', failure);
    }
    if (message.type !== 'signal') throw new HttpError(400, '不支持的消息');
    const relay = { type: 'signal', watchId: message.watchId };
    if (message.extraId !== undefined) {
      if (!watch.extraId || watch.extraId !== message.extraId || message.probeId !== undefined) return;
      relay.extraId = watch.extraId;
    }
    if (message.probeId !== undefined) {
      const pending = watch.probe?.id === message.probeId && Date.now() <= watch.probe.until;
      if (!pending && watch.activeProbeId !== message.probeId) return;
      relay.probeId = message.probeId;
    }
    if (message.description) {
      if (message.description.type !== (device ? 'offer' : 'answer') || typeof message.description.sdp !== 'string' || message.description.sdp.length > 96 * 1024) throw new HttpError(400, '无效媒体描述');
      if ((watch.directOnly || relay.extraId) && relayCandidate.test(message.description.sdp)) return;
      relay.description = { type: message.description.type, sdp: message.description.sdp };
      if (device && message.streamRoles) {
        if (typeof message.streamRoles !== 'object' || Array.isArray(message.streamRoles) || Object.entries(message.streamRoles).some(([role, id]) => !['video', 'system', 'microphone'].includes(role) || typeof id !== 'string' || id.length > 128)) throw new HttpError(400, '无效媒体音轨');
        relay.streamRoles = message.streamRoles;
      }
    } else if (message.candidate && typeof message.candidate.candidate === 'string' && message.candidate.candidate.length < 8192) {
      if ((watch.directOnly || relay.extraId) && relayCandidate.test(message.candidate.candidate)) return;
      relay.candidate = message.candidate;
    } else throw new HttpError(400, '无效连接参数');
    send(device ? watch.viewer : devices.get(watch.deviceId), relay);
  }
  server.on('upgrade', (request, socket, head) => {
    try {
      if (request.url !== '/socket') throw new HttpError(404, '未知连接入口');
      let device;
      let user;
      if (request.headers.authorization) {
        device = authenticatedDevice(database, request);
        if (device.status !== 'approved') throw new HttpError(403, '设备尚未批准');
        if (device.schoolState !== 'active') throw new HttpError(503,'学校已停用');
        const limit = database.prepare('SELECT max_devices FROM schools WHERE id=?').get(device.schoolId).max_devices;
        const online = database.prepare("SELECT d.id FROM devices d JOIN classrooms c ON c.id=d.classroom_id WHERE c.school_id=? AND d.status='approved'").all(device.schoolId).filter(row=>devices.has(row.id) && row.id!==device.id).length;
        if (online >= limit) throw new HttpError(503,'本校在线设备已达限额');
      } else {
        const origin = options.publicOrigin ?? `http://${request.headers.host}`;
        if (request.headers.origin !== origin) throw new HttpError(403, '无效连接来源');
        user = sessionUser(database, request);
        requireRole({ user }, 'school_admin', 'teacher');
      }
      sockets.handleUpgrade(request, socket, head, (connection) => {
        if (device) {
          const previous = devices.get(device.id);
          closeDeviceWatches(device.id);
          devices.set(device.id, connection);
          previous?.close(4001, '设备已建立新连接');
        } else viewers.set(connection, { request, userId: user.id });
        connection.alive = true;
        connection.on('pong', () => { connection.alive = true; });
        connection.on('error', () => {});
        connection.on('close', () => {
          if (device && devices.get(device.id) === connection) { devices.delete(device.id); closeDeviceWatches(device.id); }
          if (!device) {
            viewers.delete(connection);
            for (const [id, watch] of watches) if (watch.viewer === connection) endWatch(id);
            calls.invalidate(call => call.teacher === connection, '发起人已断开通话');
          }
        });
        let messageCount = 0;
        let rateWindow = Date.now();
        connection.on('message', (raw) => {
          try {
            if (Date.now() - rateWindow > 60_000) { messageCount = 0; rateWindow = Date.now(); }
            if (++messageCount > 600) return connection.close(4008, '连接消息过于频繁');
            handleMessage(connection, request, device, raw);
          } catch (error) {
            send(connection, { type: 'error', message: error instanceof HttpError ? error.message : '消息处理失败' });
            if ([401, 403].includes(error.status)) connection.close(4003, '访问权限已失效');
          }
        });
        send(connection, { type: 'ready', classroomCalls:true, ...(device ? { device, imageNotifications:true, mediaSharing:mediaSharing(device.classroomId) } : {}) });
      });
    } catch (error) {
      socket.write(`HTTP/1.1 ${error.status === 503 ? '503 Service Unavailable' : error.status === 403 ? '403 Forbidden' : '401 Unauthorized'}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    }
  });
  const heartbeat = setInterval(() => {
    for (const connection of sockets.clients) {
      if (!connection.alive) connection.terminate();
      else { connection.alive = false; connection.ping(); }
    }
    for (const [id, watch] of watches) {
      try { validWatch(watch); } catch { endWatch(id, '访问权限或设备状态已变更'); }
    }
    calls.pulse();
    for (const [id, report] of directProbeReports) {
      if (Date.now() - report.at >= DIRECT_PROBE_REPORT_TTL_MS) directProbeReports.delete(id);
    }
    for (const [connection, viewer] of viewers) if (!sessionUser(database, viewer.request)) connection.close(4003, '登录已失效');
    database.prepare("UPDATE messages SET status = 'unknown', audio = NULL WHERE status = 'pending' AND created_at < ?").run(Date.now() - 20_000);
    database.prepare('DELETE FROM messages WHERE created_at < ?').run(Date.now() - 24 * 60 * 60 * 1000);
  }, 10_000);
  heartbeat.unref();
  return {
    schoolWatchCount(id) { return [...watches.values()].filter(watch=>watch.schoolId===id).length; },
    recentDirectProbe(id) {
      const report = directProbeReports.get(id);
      return report && Date.now() - report.at < DIRECT_PROBE_REPORT_TTL_MS ? report : null;
    },
    viewingRoutes() {
      const routes=new Map();
      for(const watch of watches.values()){
        if (!routes.has(watch.deviceId)) routes.set(watch.deviceId,[]);
        routes.get(watch.deviceId).push(Date.now()-watch.routeAt>45000?'unknown':watch.route);
      }
      return routes;
    },
    invalidateSchool(id) {
      for (const classroom of database.prepare('SELECT id FROM classrooms WHERE school_id=?').all(id)) {
        calls.invalidate(call => call.classroomId === classroom.id, '学校已停用或注销');
        for (const [watchId,watch] of watches) if(watch.classroomId===classroom.id) endWatch(watchId,'学校已停用或注销');
        for (const device of database.prepare('SELECT id FROM devices WHERE classroom_id=?').all(classroom.id)) devices.get(device.id)?.close(4001,'学校已停用');
      }
      // Purged users/classrooms no longer exist; session validation still closes their viewer sockets.
      for(const [connection,viewer] of viewers) if(!sessionUser(database,viewer.request)) connection.close(4003,'学校或账号状态已变更');
    },
    enforceSchoolLimits(id) {
      const school=database.prepare('SELECT max_devices,max_watches FROM schools WHERE id=?').get(id);
      const schoolWatches=[...watches].filter(([,watch])=>watch.schoolId===id);
      if (school.max_watches !== -1) for(const [watchId] of schoolWatches.slice(school.max_watches)) endWatch(watchId,'本校观看限额已调整');
      const ids=new Set(database.prepare('SELECT d.id FROM devices d JOIN classrooms c ON c.id=d.classroom_id WHERE c.school_id=?').all(id).map(row=>row.id));
      for(const [deviceId,socket] of [...devices].filter(([deviceId])=>ids.has(deviceId)).slice(school.max_devices)) {
        closeDeviceWatches(deviceId); socket.close(4001,'本校在线设备限额已调整');
      }
    },
    protectionStatus() { return { ...(guard?.status() ?? { level: 'disabled', telemetryHealthy: false }), watches: watches.size, maxWatches: currentWatchLimit() }; },
    isOnline(id) { return devices.get(id)?.readyState === WebSocket.OPEN; },
    canDisplayImage(id) { return devices.get(id)?.imageNotifications === true; },
    canTimeImage(id) { return devices.get(id)?.imageDuration === true; },
    assertDeliveryCapacity(id, bytes) {
      const connection = devices.get(id);
      if (connection?.readyState !== WebSocket.OPEN) throw new HttpError(409, '学生端离线，发送失败，请在线后重新发送');
      const pending = database.prepare("SELECT COUNT(*) AS count, COALESCE(SUM(length(audio)), 0) AS bytes FROM messages WHERE device_id = ? AND status = 'pending'").get(id);
      const global = database.prepare("SELECT COALESCE(SUM(length(audio)), 0) AS bytes FROM messages WHERE status = 'pending'").get();
      let buffered = 0;
      for (const socket of devices.values()) buffered += socket.bufferedAmount;
      if (pending.count >= 32 || pending.bytes + bytes > 8 * 1024 * 1024 || connection.bufferedAmount + bytes * 1.4 > 8 * 1024 * 1024 || global.bytes + buffered + bytes * 1.4 > 64 * 1024 * 1024) {
        throw new HttpError(429, '通知投递繁忙，请等待学生端接收后再发送');
      }
    },
    send(id, message, onError) {
      const connection = devices.get(id);
      if (connection?.readyState !== WebSocket.OPEN) return false;
      connection.send(JSON.stringify(message), (error) => { if (error) onError?.(); });
      return true;
    },
    invalidateDevices(ids) { for (const id of ids) { directProbeReports.delete(id); closeDeviceWatches(id); devices.get(id)?.close(4003, '设备绑定已替换'); } },
    updateClassroomMedia(classroomId, revoked) {
      const binding = database.prepare("SELECT id FROM devices WHERE classroom_id = ? AND status = 'approved'").get(classroomId);
      if (binding) send(devices.get(binding.id), { type: 'media-sharing', mediaSharing:mediaSharing(classroomId) });
      calls.invalidate(call => call.classroomId === classroomId &&
        (revoked.calls || revoked.microphone || (revoked.camera && call.mode === 'video')), '学校已撤销本次通话所需授权');
      for (const [id, watch] of watches) {
        if (watch.classroomId !== classroomId) continue;
        if ((revoked.camera && watch.sources.source === 'camera') || (revoked.microphone && watch.sources.microphone)) {
          endWatch(id, '学校管理员已变更该班级的媒体共享，请重新选择观看来源');
        } else if (revoked.camera) {
          watch.extraAvailable = false;
          stopExtra(watch, id);
        }
      }
    },
    invalidateClassroom(classroomId) {
      calls.invalidate(call => call.classroomId === classroomId, '班级已停用或删除');
      for (const [id, watch] of watches) if (watch.classroomId === classroomId) endWatch(id, '班级已停用或删除');
    },
    invalidateUser(id) {
      calls.invalidate(call => call.teacherId === id, '老师的班级授权已更新');
      for (const [watchId, watch] of watches) if (watch.userId === id) endWatch(watchId, '班级授权已更新');
      for (const [connection, viewer] of viewers) if (viewer.userId === id) connection.close(4003, '账号授权已更新，请重新连接');
    },
    close() {
      guard?.close();
      for (const timer of restorations) clearTimeout(timer);
      clearInterval(heartbeat);
      calls.invalidate(() => true, '平台服务停止');
      for (const id of watches.keys()) endWatch(id, '平台服务停止');
      for (const connection of sockets.clients) connection.terminate();
      sockets.close();
    },
  };
}
