import { createRouteStats } from './route-stats.js';
import { createRetryClock } from '../public/route-retry.js';
import { WebSocketServer, WebSocket } from 'ws';
import { createHmac, randomUUID } from 'node:crypto';
import { authenticatedDevice } from './devices.js';
import { HttpError, requireRole, sessionHash, sessionUser } from './auth.js';
import { recordAudit } from './platform.js';
import { authorizedClassroom } from './teachers.js';
import { qualityModes, relayQualityLabels } from '../public/quality.js';
import { createHostSampler, startLoadGuard } from './load-guard.js';
import { createClassroomCalls } from './calls.js';

const DIRECT_PROBE_REPORT_TTL_MS = 30 * 60_000;
const RELAY_NEGOTIATION_MS = 25_000;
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
  // Keep the ready message compatible with older students. Installation consent still applies locally.
  const mediaSharing = { camera: true, microphone: true };
  const platformLimit = database.prepare('SELECT max_watches FROM platform_watch_limit WHERE id=1');
  const platformRelayLimit = database.prepare('SELECT max_watches FROM platform_relay_watch_limit WHERE id=1');
  function currentWatchLimit() {
    const saved = platformLimit.get();
    return saved ? saved.max_watches : options.maxWatches ?? 100;
  }
  function currentRelayWatchLimit() {
    return platformRelayLimit.get()?.max_watches ?? null;
  }
  function relaySlotAvailable(excludedViewer) {
    const limit = currentRelayWatchLimit();
    if (limit === null) return true;
    const now = Date.now();
    let reserved = 0;
    for (const watch of watches.values()) {
      if (watch.viewer === excludedViewer) continue;
      if (watch.mediaRoute === 'relay' || watch.relayReservedUntil > now) reserved++;
    }
    return reserved < limit;
  }
  function auditWatch(watch, id, action, extra = {}) {
    recordAudit(database, watch.actor,action, {
      watchId: id, classroomId: watch.classroomId, classroom: watch.classroomName, ...watch.sources, ...extra,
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
  const stats = createRouteStats();
  const calls = createClassroomCalls(database, {
    send, devices, iceServers, directIceServers, stats, canProbe:()=>!guard || guard.status().level === 'normal',
    canStart: () => guard?.status().level !== 'critical' && hasCapacity(),
  });
  function totalConnections() { return watches.size + calls.size; }
  function hasCapacity() { return totalConnections() < (currentWatchLimit() ?? Infinity); }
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
    if (failure === 'connection') watch.metrics?.failure('connectivity-failed');
    watch.metrics?.end();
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
    const servers = directIceServers();
    if (options.turnUrls?.length && options.turnSecret) {
      const username = `${Math.floor(Date.now() / 1000) + 3600}:${userId}`;
      servers.push({ urls: options.turnUrls, username, credential: createHmac('sha1', options.turnSecret).update(username).digest('base64') });
    }
    return servers;
  }
  function directIceServers() {
    return String(options.stunUrl ?? '').split(',').map(s=>s.trim())
      .filter(urls=>/^stuns?:[^\s,]+$/i.test(urls)).map(urls=>({urls}));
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
    watch.metrics?.pause(paused);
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
      if (devices.get(device.id) !== connection) throw new HttpError(401, '设备绑定已失效');
      authenticatedDevice(database, request);
      if (message.type === 'ack') return acknowledge(device, connection, message);
    }
    if (typeof message.type === 'string' && message.type.startsWith('call-')) {
      try { calls.handle(connection, request, device, message); }
      catch (error) { send(connection, {type:'call-error', message:error instanceof HttpError ? error.message : '通话处理失败'}); }
      return;
    }
    if (!device) {
      const user = sessionUser(database, request);
      requireRole({ user }, 'teacher');
      if (message.type === 'watch') {
        if (typeof message.classroomId !== 'string') throw new HttpError(400, '请选择班级');
        const classroom = authorizedClassroom(database, user, message.classroomId);
        const binding = database.prepare("SELECT id FROM devices WHERE classroom_id = ? AND status = 'approved'").get(classroom.id);
        if (!binding || devices.get(binding.id)?.readyState !== WebSocket.OPEN) throw new HttpError(409, '学生端离线');
        if (guard?.status().level === 'critical') throw new HttpError(503, '服务器正在保护现有连接，请稍后再尝试观看');
        const replacing = [...watches.values()].some(watch => watch.viewer === connection);
        if (!replacing && !hasCapacity()) throw new HttpError(429, '观看和通话连接已达保护上限，请稍后再试');
        const classroomLimit = classroom.maxWatches;
        const classroomWatches = [...watches.values()].filter(watch=>watch.classroomId===classroom.id && watch.viewer!==connection).length;
        if (classroomLimit !== -1 && classroomWatches >= classroomLimit) throw new HttpError(429,'本班同时观看数量已达限额，请稍后再试');
        const media = message.media ?? { source: 'screen', systemAudio: true, microphone: false };
        if (!media || !['screen', 'camera'].includes(media.source) || typeof media.systemAudio !== 'boolean' || typeof media.microphone !== 'boolean' ||
            (media.cameraId !== undefined && !validMediaId(media.cameraId)) || (media.microphoneId !== undefined && !validMediaId(media.microphoneId))) throw new HttpError(400, '无效媒体来源');
        const selection = { source: media.source, systemAudio: media.systemAudio, microphone: media.microphone,
          ...(media.source === 'camera' && media.cameraId && { cameraId: media.cameraId }),
          ...(media.microphone && media.microphoneId && { microphoneId: media.microphoneId }) };
        if (media.quality !== undefined) {
          if (!qualityModes.includes(media.quality)) throw new HttpError(400, '无效画质');
          selection.quality = media.quality;
        }
        const watchId = randomUUID();
        const requestedQuality = selection.quality ?? 'auto';
        if (guard && guard.status().level !== 'normal') selection.quality = 'smooth';
        const directOnly = message.directOnly === true;
        const relayLimited = !directOnly && !relaySlotAvailable(connection);
        const servers = directOnly || relayLimited ? directIceServers() : iceServers(user.id);
        const watch = {
          viewer: connection, userId: user.id, classroomId: classroom.id,
          deviceId: binding.id, requestedQuality, route: 'connecting', routeAt: Date.now(),
          actor: { id: user.id, username: user.username },
          classroomName: classroom.name,
          sources: { source: selection.source, systemAudio: selection.systemAudio, microphone: selection.microphone },
          connected: false, videoPaused: message.videoPaused === true, directOnly, relayLimited,
          relayReservedUntil: !directOnly && !relayLimited && options.turnUrls?.length && options.turnSecret
            ? Date.now()+RELAY_NEGOTIATION_MS : 0,
        };
        auditWatch(watch, watchId, 'watch-requested');
        for (const [id, existing] of watches) if (existing.viewer === connection) endWatch(id);
        if (!directOnly) watch.metrics = stats.begin(classroom.id,'watch');
        watches.set(watchId, watch);
        const start = { type: 'watch-start', watchId, iceServers: servers,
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
      if (message.route === 'relay') {
        if (watch.directOnly) return endWatch(message.watchId,'当前观看仅允许直连');
        if (watch.relayLimited || (watch.mediaRoute !== 'relay' && watch.relayReservedUntil <= Date.now() && !relaySlotAvailable(connection))) {
          return endWatch(message.watchId,'当前中继观看已达上限，请稍后重试');
        }
      }
      if (!watch.connected && message.route !== 'connecting') {
        auditWatch(watch, message.watchId, 'watch-connected');
        watch.connected = true;
      }
      watch.route = message.route;
      watch.metrics?.route(watch.route,message.family,watch.videoPaused);
      watch.routeAt = Date.now();
      if (watch.route === 'direct' || watch.route === 'relay') {
        watch.mediaRoute = watch.route;
        watch.relayReservedUntil = 0;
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
    if (device && message.type === 'watch-network') {
      if (!watch.videoPaused && watch.route === 'relay') send(watch.viewer,{type:'watch-network',watchId:message.watchId});
      return;
    }
    if (message.type === 'watch-probe') {
      const { action, probeId } = message;
      if (typeof probeId !== 'string' || !/^[a-f0-9-]{36}$/.test(probeId)) return;
      const now = Date.now();
      const target = devices.get(watch.deviceId);
      if (!device && action === 'start') {
        if (watch.videoPaused || !watch.directProbe || watch.route !== 'relay' || now <= watch.probe?.until ||
          target?.readyState !== WebSocket.OPEN) return;
        if (guard && guard.status().level !== 'normal') {
          recordDirectProbe(watch, 'server-protection');
          return;
        }
        watch.retry ??= createRetryClock(Date.now, 500); // Allow for signaling jitter.
        if (!watch.retry.take(message.changed === true)) return;
        watch.probe = { id: probeId, until: now + 20_000 };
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
          if (device || viewerProbeFailures.has(message.reason)) watch.metrics?.failure(device ? 'student-cancelled' : message.reason);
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
    if (device && message.type === 'watch-relay-quality') {
      const {level} = message;
      if (watch.directOnly || (level !== null && (!Number.isInteger(level) || level < 0 || level >= relayQualityLabels.length))) return;
      send(watch.viewer, {type:'watch-relay-quality', watchId:message.watchId, level});
      return;
    }
    if (message.type === 'watch-microphone') {
      const {watchId, requestId, microphoneId} = message;
      if (typeof requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(requestId)) throw new HttpError(400, '无效麦克风切换请求');
      const result = {type:'microphone-result', watchId, requestId};
      if (device) {
        if (watch.microphoneRequest !== requestId || typeof message.ok !== 'boolean') return;
        watch.microphoneRequest = undefined;
        send(watch.viewer, {...result, ok:message.ok, ...(!message.ok && message.reconnect === true && {reconnect:true})});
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
      const {cameraAllowed, microphoneAllowed} = message;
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
    if (device && message.type === 'watch-source-error') {
      const {source, reason, extraId} = message;
      if (!['deployment', 'permission-denied', 'device-missing', 'device-busy', 'constraints', 'device-ended', 'capture-failed'].includes(reason)) return;
      const extraSource = watch.sources.source === 'screen' ? 'camera' : 'screen';
      const requested = extraId !== undefined ? watch.extraId === extraId && source === extraSource
        : source === watch.sources.source || (source === 'microphone' && watch.sources.microphone) ||
          (source === 'system' && watch.sources.systemAudio);
      if (!requested) return;
      const fallback = message.fallback === 'screen' && source === 'camera' && extraId === undefined;
      if (fallback) {
        watch.sources.source = 'screen';
        watch.extraAvailable = false;
      }
      send(watch.viewer, {type:'watch-source-error', watchId:message.watchId, source, reason,
        ...(extraId && {extraId}), ...(fallback && {fallback:'screen'})});
      return;
    }
    if (message.type === 'watch-end' || message.type === 'watch-error') {
      const failure = device && message.type === 'watch-error' && ['connection','camera','timeout'].includes(message.failure) ? message.failure : undefined;
      const reason = failure === 'timeout' ? '学生端采集启动超时，请重新连接'
        : message.type === 'watch-error' ? '学生端采集或连接失败，请检查学生端状态' : '观看已结束';
      return endWatch(message.watchId, reason, failure);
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
      if ((watch.directOnly || watch.relayLimited || relay.extraId || relay.probeId) && relayCandidate.test(message.description.sdp)) return;
      relay.description = { type: message.description.type, sdp: message.description.sdp };
      if (device && message.streamRoles) {
        if (typeof message.streamRoles !== 'object' || Array.isArray(message.streamRoles) || Object.entries(message.streamRoles).some(([role, id]) => !['video', 'system', 'microphone'].includes(role) || typeof id !== 'string' || id.length > 128)) throw new HttpError(400, '无效媒体音轨');
        relay.streamRoles = message.streamRoles;
      }
    } else if (message.candidate && typeof message.candidate.candidate === 'string' && message.candidate.candidate.length < 8192) {
      if ((watch.directOnly || watch.relayLimited || relay.extraId || relay.probeId) && relayCandidate.test(message.candidate.candidate)) return;
      relay.candidate = message.candidate;
    } else throw new HttpError(400, '无效连接参数');
    if (!relay.extraId) watch.metrics?.candidate(device,relay.description?.sdp ?? relay.candidate.candidate);
    send(device ? watch.viewer : devices.get(watch.deviceId), relay);
  }
  server.on('upgrade', (request, socket, head) => {
    try {
      if (request.url !== '/socket') throw new HttpError(404, '未知连接入口');
      let device;
      let user;
      if (request.headers.authorization) {
        device = authenticatedDevice(database, request);
      } else {
        const origin = options.publicOrigin ?? `http://${request.headers.host}`;
        if (request.headers.origin !== origin) throw new HttpError(403, '无效连接来源');
        user = sessionUser(database, request);
        requireRole({ user }, 'teacher');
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
        send(connection, { type: 'ready', ...(device ? { device, mediaSharing } : {}) });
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
    recentDirectProbe(id) {
      const report = directProbeReports.get(id);
      return report && Date.now() - report.at < DIRECT_PROBE_REPORT_TTL_MS ? report : null;
    },
    routeStats: stats.snapshot,
    viewingRoutes() {
      const routes=new Map();
      for(const watch of watches.values()){
        if (!routes.has(watch.deviceId)) routes.set(watch.deviceId,[]);
        routes.get(watch.deviceId).push(Date.now()-watch.routeAt>45000?'unknown':watch.route);
      }
      return routes;
    },
    protectionStatus() {
      const relayWatches = [...watches.values()].filter(watch=>watch.mediaRoute==='relay').length;
      return { ...(guard?.status() ?? { level: 'disabled', telemetryHealthy: false }),
        watches: watches.size, calls: calls.size, totalConnections: totalConnections(),
        relayWatches, maxWatches: currentWatchLimit(), maxRelayWatches: currentRelayWatchLimit() };
    },
    isOnline(id) { return devices.get(id)?.readyState === WebSocket.OPEN; },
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
    invalidateDevices(ids) {
      for (const id of ids) {
        directProbeReports.delete(id);
        closeDeviceWatches(id);
        const socket=devices.get(id);
        send(socket,{type:'binding-invalidated'});
        socket?.close(4003, '设备绑定已替换');
      }
    },
    disableClassroomCalls(classroomId) {
      calls.invalidate(call => call.classroomId === classroomId, '班主任已关闭班级通话');
    },
    invalidateClassroom(classroomId,reason='班级已删除') {
      calls.invalidate(call => call.classroomId === classroomId, reason);
      for (const [id, watch] of watches) if (watch.classroomId === classroomId) endWatch(id, reason);
    },
    invalidateClassroomMembers(classroomId, userIds) {
      const removed = new Set(userIds);
      calls.invalidate(call => call.classroomId === classroomId && removed.has(call.teacherId), '本班授权已撤销');
      for (const [id, watch] of watches) {
        if (watch.classroomId === classroomId && removed.has(watch.userId)) endWatch(id, '本班授权已撤销');
      }
    },
    invalidateSession(hash) {
      for (const [connection, viewer] of viewers) {
        if (sessionHash(viewer.request) !== hash) continue;
        calls.invalidate(call => call.teacher === connection, '已退出登录');
        for (const [id, watch] of watches) if (watch.viewer === connection) endWatch(id, '已退出登录');
        connection.close(4003, '已退出登录');
      }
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
