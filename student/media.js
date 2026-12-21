import { qualityModes, qualityLevel, encodingFor, adaptQuality, adaptRelayQuality } from '../public/quality.js';
import { listenNetwork } from '../public/route-retry.js';
import { selectedRoute } from '../public/watch-route.js';
// 每条观看连接只发送其请求的来源，共用硬件在最后一位使用者离开时释放。
export function createMediaSharing(bridge, onSharing) {
  const peers = new Map();
  const resources = new Map();
  // Each viewer has its own queue. Only that viewer waits for its SDP and ICE.
  const sessions = new Map();
  function publish() {
    const entries = [...peers.values()];
    const live = track => track?.readyState === 'live';
    const shares = source => entries.some(entry => (entry.media.source === source && live(entry.videoSender?.track)) ||
      (entry.extra?.media.source === source && live(entry.extra.videoSender?.track)));
    const hasAudio = role => entries.some(entry => entry.tracks.some(record => record.role === role && live(record.track)));
    const state = { count: entries.length, screen: shares('screen'), systemAudio: hasAudio('system'), microphone: hasAudio('microphone'), camera: shares('camera') };
    bridge.sharingState(state);
    onSharing?.(state);
  }
  function captureReason(error) {
    return ({
      NotAllowedError:'permission-denied', NotFoundError:'device-missing',
      NotReadableError:'device-busy', OverconstrainedError:'constraints',
    })[error?.name] ?? 'capture-failed';
  }
  function sourceError(watchId, source, reason, details = {}) {
    if (reason !== 'deployment') bridge.command('diagnostics', {lastError:reason}).catch(() => {});
    bridge.signal({type:'watch-source-error', watchId, source, reason, ...details});
  }
  function captureChanged(id, entry) {
    if (entry.extra?.videoSender?.track?.readyState !== 'live' &&
        entry.tracks.every(record => record.track.readyState !== 'live')) {
      bridge.signal({type:'watch-error', watchId:id});
      stop(id);
    } else publish();
  }
  function releaseResource(key, resource) {
    if (resource.users.size) return;
    if (resources.get(key) === resource) resources.delete(key);
    resource.promise.then((stream) => stream.getTracks().forEach((track) => track.stop())).catch(() => {});
  }
  function stop(id) {
    const session = sessions.get(id);
    if (session) {
      session.cancelled = true;
      clearTimeout(session.timer);
      sessions.delete(id);
    }
    const entry = peers.get(id);
    if (!entry) return;
    peers.delete(id);
    clearInterval(entry.qualityTimer);
    closeProbe(entry);
    stopExtra(entry);
    entry.peer.close();
    releaseCaptures(entry);
    if (entry.microphoneOwner) releaseCaptures(entry.microphoneOwner);
    if (entry.pendingMicrophone) {
      entry.pendingMicrophone.cancelSwitch();
      releaseCaptures(entry.pendingMicrophone);
    }
    publish();
  }
  function releaseCaptures(owner) {
    owner.released = true;
    dropCaptures(owner);
  }
  function dropCaptures(owner) {
    for (const [key, resource] of owner.resources) {
      resource.users.delete(owner);
      releaseResource(key, resource);
    }
    owner.resources.clear();
  }
  function forgetPendingCaptures(owner) {
    for (const [key, resource] of owner?.resources ?? []) {
      if (resource.pending && resources.get(key) === resource) resources.delete(key);
    }
  }
  function stopExtra(entry, watchId) {
    const extra = entry.extra;
    if (!extra) return;
    entry.extra = undefined;
    clearTimeout(extra.timer);
    extra.peer.close();
    releaseCaptures(extra);
    if (watchId) bridge.signal({type:'watch-extra', action:'stop', watchId, extraId:extra.id});
    if (entry.primaryVideoEnded && peers.get(entry.watchId) === entry) captureChanged(entry.watchId, entry);
    else publish();
  }
  function closeProbe(entry) {
    const probe = entry.probe;
    if (!probe) return;
    entry.probe = null;
    clearTimeout(probe.timer);
    probe.peer.close();
    probe.finished.resolve();
  }
  function failProbe(id, entry) {
    const probe = entry.probe;
    if (!probe) return;
    closeProbe(entry);
    bridge.signal({ type: 'watch-probe', action: 'cancel', watchId: id, probeId: probe.id });
  }
  function monitorPrimary(id, entry) {
    const peer = entry.peer;
    peer.onconnectionstatechange = () => {
      if (peers.get(id) !== entry || entry.peer !== peer || peer.connectionState !== 'failed') return;
      bridge.command('diagnostics', { lastError: 'media-connection' }).catch(() => {});
      bridge.signal({ type: 'watch-error', watchId: id, failure:'connection' });
      stop(id);
    };
  }
  async function applyQuality(entry, mode) {
    if (!qualityModes.includes(mode)) throw new Error('无效画质');
    const state = { level: qualityLevel(mode), stable: 0 };
    await setEncoding(entry, state.level);
    entry.quality = mode;
    entry.adaptation = state;
  }
  async function setEncoding(entry, level, probing = false, relayLevel = entry.relayQuality?.level ?? null) {
    if (!entry.videoSender || entry.peer.signalingState === 'closed') return;
    const parameters = entry.videoSender.getParameters();
    if (!parameters.encodings?.length) throw new Error('视频编码参数尚未就绪');
    const settings = entry.videoSender.track.getSettings();
    const encoding = encodingFor(entry.media.source, level, settings, relayLevel);
    if (probing) {
      encoding.maxBitrate = 250_000;
      encoding.maxFramerate = 5;
      encoding.scaleResolutionDownBy = Math.max(encoding.scaleResolutionDownBy, (settings.width ?? 640) / 640, (settings.height ?? 360) / 360);
    }
    Object.assign(parameters.encodings[0], encoding, {active: !entry.videoPaused});
    parameters.degradationPreference = entry.media.source === 'camera' ? 'maintain-framerate' : 'maintain-resolution';
    await entry.videoSender.setParameters(parameters);
  }
  function reportRelayQuality(id, level) {
    bridge.signal({type:'watch-relay-quality', watchId:id, level});
  }
  async function sampleQuality(id, entry) {
    // Do not block visibility or manual quality changes on a stats request.
    const peer = entry.peer;
    const stats = await peer.getStats();
    if (entry.released || entry.peer !== peer || peer.connectionState !== 'connected') return;
    entry.qualityChain = (entry.qualityChain ?? Promise.resolve()).then(async () => {
      if (entry.released || entry.peer !== peer || peer.connectionState !== 'connected') return;
      const route = selectedRoute(stats);
      const transport = [...stats.values()].find(item => item.type === 'transport' && item.selectedCandidatePairId);
      const bandwidth = stats.get(transport?.selectedCandidatePairId)?.availableOutgoingBitrate;
      if (route === 'relay') {
        entry.directSamples = 0;
        const previous = entry.relayQuality;
        const limited = [...stats.values()].some(item => item.type === 'outbound-rtp' && item.kind === 'video' &&
          item.qualityLimitationReason === 'bandwidth');
        const next = previous && !entry.videoPaused ? adaptRelayQuality(previous, entry.media.source, bandwidth, limited)
          : previous ?? {level:0, poorSamples:0, goodSamples:0};
        if (previous?.level !== next.level) {
          await setEncoding(entry, entry.adaptation.level, false, next.level);
          if (entry.released) return;
          reportRelayQuality(id, next.level);
        }
        entry.relayQuality = next;
        return;
      }
      entry.directSamples = route === 'direct' ? (entry.directSamples ?? 0) + 1 : 0;
      if (entry.relayQuality) {
        if (entry.directSamples < 3) {
          entry.relayQuality = {...entry.relayQuality, poorSamples:0, goodSamples:0};
          return;
        }
        await setEncoding(entry, entry.adaptation.level, false, null);
        if (entry.released) return;
        entry.relayQuality = null;
        reportRelayQuality(id, null);
        return;
      }
      if (entry.videoPaused || entry.quality !== 'auto') return;
      const limited = [...stats.values()].some(item => item.type === 'outbound-rtp' && item.kind === 'video' &&
        ['bandwidth', 'cpu'].includes(item.qualityLimitationReason));
      const next = adaptQuality(entry.adaptation, entry.media.source, bandwidth, limited);
      if (next.level !== entry.adaptation.level) await setEncoding(entry, next.level);
      entry.adaptation = next;
    }).catch(() => {});
    await entry.qualityChain;
  }
  async function setAudioPaused(peer, paused) {
    await Promise.all(peer.getSenders().filter(sender => sender.track?.kind === 'audio').map(async sender => {
      const parameters = sender.getParameters();
      for (const encoding of parameters.encodings) encoding.active = !paused;
      await sender.setParameters(parameters);
    }));
  }
  async function acquire(owner, key, operation) {
    if (owner.released) throw new Error('观看已结束');
    let resource = resources.get(key);
    if (!resource) {
      resource = { users: new Set(), pending:true, promise: Promise.resolve().then(operation) };
      resources.set(key, resource);
      resource.promise.then((stream) => {
        resource.pending = false;
        for (const track of stream.getTracks()) track.addEventListener('ended', () => {
          bridge.command('diagnostics',{lastError:'device-ended'}).catch(()=>{});
          for (const user of [...resource.users]) user.captureEnded(key, track);
        });
      }).catch(() => { if (resources.get(key) === resource) resources.delete(key); });
    }
    resource.users.add(owner);
    owner.resources.set(key, resource);
    const stream = await resource.promise;
    if (owner.released) throw new Error('观看已结束');
    return stream;
  }
  function acquireScreen(owner, systemAudio) {
    return acquire(owner, `screen:${systemAudio}`, () => navigator.mediaDevices.getDisplayMedia({ video: { width: { ideal: 1920, max: 1920 }, height: { ideal: 1080, max: 1080 }, frameRate: { ideal: 20, max: 30 } }, audio: systemAudio }));
  }
  function acquireCamera(owner, cameraId) {
    return acquire(owner, `camera:${cameraId || 'default'}`, () => navigator.mediaDevices.getUserMedia({ video: { ...(cameraId ? { deviceId: { exact: cameraId } } : {}), width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30, max: 30 } }, audio: false }));
  }
  function microphoneOwner(entry, watchId) {
    const owner = {resources:new Map(), captureEnded(key) {
      if (resources.get(key) === owner.resources.get(key)) resources.delete(key);
      if (entry.microphoneOwner === owner && peers.get(watchId) === entry) {
        sourceError(watchId, 'microphone', 'device-ended');
        captureChanged(watchId, entry);
      }
    }};
    return owner;
  }
  async function acquireMicrophone(owner, id) {
    const stream = await acquire(owner, `microphone:${id}`, () => navigator.mediaDevices.getUserMedia({
      video:false, audio:{echoCancellation:true, noiseSuppression:true, ...(id && {deviceId:{exact:id}})},
    }));
    const track = stream.getAudioTracks()[0];
    if (track?.readyState !== 'live') throw new Error('麦克风采集不可用');
    return track;
  }
  function switchMicrophone(message, entry) {
    const {watchId, requestId, microphoneId} = message;
    const reply = (ok, reconnect = false) => bridge.signal({type:'watch-microphone', watchId, requestId, ok, ...(reconnect && {reconnect:true})});
    if (!entry.microphoneSender || entry.pendingMicrophone) return reply(false);
    if (entry.microphoneId === microphoneId && entry.microphoneTrack.track.readyState === 'live') return reply(true);
    const owner = entry.pendingMicrophone = microphoneOwner(entry, watchId);
    const timeout = new Error('麦克风响应超时');
    let timer, applying = false;
    const capture = (async () => {
      if (!(await bridge.command('media-permissions')).microphone) throw new Error('麦克风未授权');
      return acquireMicrophone(owner, microphoneId);
    })();
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(timeout), 9000);
      owner.cancelSwitch = () => reject(new Error('观看已结束'));
    });
    function finish(ok, reconnect = false) {
      clearTimeout(timer);
      if (entry.pendingMicrophone === owner) entry.pendingMicrophone = undefined;
      if (!ok) releaseCaptures(owner);
      if (peers.get(watchId) !== entry) return;
      reply(ok, reconnect);
      if (reconnect) {
        // An in-flight replaceTrack cannot be cancelled. Retire the peer so a late result cannot change its replacement.
        bridge.signal({type:'watch-error',watchId});
        stop(watchId);
      }
    }
    Promise.race([capture, deadline]).then(track => {
      const session = sessions.get(watchId);
      if (!session || entry.released) return finish(false);
      const applyToCurrentSender = async () => {
        if (entry.released || owner.released || track.readyState !== 'live') return false;
        applying = true;
        await Promise.race([entry.microphoneSender.replaceTrack(track), deadline]);
        if (entry.released || owner.released) return false;
        const record = entry.microphoneTrack;
        record.stream.removeTrack(record.track);
        record.stream.addTrack(track);
        record.track = track;
        releaseCaptures(entry.microphoneOwner);
        entry.microphoneOwner = owner;
        entry.microphoneId = microphoneId;
        return true;
      };
      const applyAfterProbe = async () => {
        while (!entry.released && !owner.released) {
          // Probe promotion also uses this queue. Wait outside it so the promotion can run.
          const apply = session.chain.then(() => entry.probe?.finished.promise
            ? {waitForProbe:entry.probe.finished.promise}
            : applyToCurrentSender());
          session.chain = apply.catch(() => {});
          const result = await apply;
          if (!result?.waitForProbe) return result;
          await result.waitForProbe;
        }
        return false;
      };
      return Promise.race([applyAfterProbe(), deadline]).then(ok => finish(ok));
    }).catch(error => {
      if (peers.get(watchId) === entry) {
        if (error === timeout) {
          forgetPendingCaptures(owner);
          bridge.command('diagnostics', {lastError:'capture-failed', timeoutStage:'microphone'}).catch(() => {});
        }
        sourceError(watchId, 'microphone', captureReason(error));
      }
      finish(false, error === timeout && applying);
    });
  }
  async function startExtra(message, entry) {
    const {watchId, extraId} = message;
    if (entry.extra?.id === extraId) return;
    if (!entry.directExtra || entry.extra || entry.peer.connectionState !== 'connected') {
      bridge.signal({type:'watch-extra', action:'stop', watchId, extraId});
      return;
    }
    const source = entry.media.source === 'screen' ? 'camera' : 'screen';
    const peer = new RTCPeerConnection({iceServers:message.iceServers.filter(server => typeof server.urls === 'string' && /^stuns?:/i.test(server.urls))});
    const extra = {id:extraId, peer, media:{source}, resources:new Map(), candidates:[]};
    entry.extra = extra;
    const fail = () => { if (entry.extra === extra) stopExtra(entry, watchId); };
    extra.captureEnded = () => {
      if (entry.extra === extra) sourceError(watchId, source, 'device-ended', {extraId});
      fail();
    };
    extra.timer = setTimeout(fail, 16_000);
    peer.onicecandidate = ({candidate}) => {
      if (candidate && entry.extra === extra) bridge.signal({type:'signal', watchId, extraId, candidate:candidate.toJSON()});
    };
    peer.onconnectionstatechange = () => {
      if (peer.connectionState === 'connected') clearTimeout(extra.timer);
      else if (peer.connectionState === 'failed') fail();
    };
    try {
      const permissions = await bridge.command('media-permissions');
      if (extra.released) return;
      if (source === 'camera' && !permissions.camera) {
        sourceError(watchId, source, 'deployment', {extraId});
        return fail();
      }
      const capture = source === 'camera' ? await acquireCamera(extra, message.cameraId) : await acquireScreen(extra, entry.media.systemAudio);
      const track = capture.getVideoTracks()[0];
      if (track?.readyState !== 'live') throw new Error('视频采集不可用');
      track.contentHint = source === 'screen' ? 'detail' : 'motion';
      extra.videoSender = peer.addTrack(track, new MediaStream([track]));
      publish();
      await setEncoding(extra, qualityLevel('smooth'));
      if (extra.released) return;
      await peer.setLocalDescription(await peer.createOffer());
      if (entry.extra === extra) bridge.signal({type:'signal', watchId, extraId, description:peer.localDescription.toJSON()});
    } catch (error) {
      if (entry.extra === extra) sourceError(watchId, source, captureReason(error), {extraId});
      fail();
    }
  }
  async function deviceList(watchId, session, permissions, directExtra, activeMicrophone) {
    if (session.cancelled) return;
    let devices = [];
    if (permissions.camera || permissions.microphone) {
      let timer;
      try {
        devices = await Promise.race([
          navigator.mediaDevices.enumerateDevices().catch(() => []),
          new Promise(resolve => { timer = setTimeout(() => resolve(null), 1000); }),
        ]);
      } finally { clearTimeout(timer); }
    }
    if (session.cancelled) return;
    if (devices === null) {
      bridge.command('diagnostics', {timeoutStage:'inventory'}).catch(() => {});
      devices = [];
    }
    const list = (kind, name) => devices.filter(device => device.kind === kind && (kind === 'videoinput' || device.deviceId))
      .slice(0, 32).map((device, index) => ({id:device.deviceId, label:(device.label || `${name} ${index+1}`).slice(0,160)}));
    bridge.signal({type:'media-devices', watchId, directProbe:true, ...(directExtra && {directExtra:true}),
      cameraAllowed:permissions.camera, microphoneAllowed:permissions.microphone,
      cameras: permissions.camera ? list('videoinput', '摄像头') : [],
      ...(permissions.microphone && {microphones:list('audioinput', '麦克风').filter(item => item.id !== 'default'), activeMicrophone})});
  }
  async function start(message, pending) {
    const id = message.watchId;
    const media = { ...(message.media ?? {source:'screen', systemAudio:true, microphone:false}) };
    pending.stage = 'permissions';
    const permissions = await bridge.command('media-permissions');
    if (pending.cancelled) return;
    pending.stage = 'inventory';
    await deviceList(id, pending, permissions, message.directExtra);
    if (pending.cancelled) return;
    const entry = { watchId:id, peer: new RTCPeerConnection({ iceServers: message.iceServers }), candidates: [], resources: new Map(), media, tracks: [], streamRoles: {}, directExtra:message.directExtra, videoPaused:message.videoPaused === true };
    entry.captureEnded = (key, track) => {
      if (key.startsWith('screen:') && !entry.tracks.some(record => record.track === track)) return;
      if (resources.get(key) === entry.resources.get(key) &&
          entry.resources.get(key)?.users.size && track.kind === 'video') resources.delete(key);
      const source = track.kind === 'audio' ? 'system' : media.source;
      sourceError(id, source, 'device-ended');
      if (track.kind === 'video') entry.primaryVideoEnded = true;
      captureChanged(id, entry);
    };
    peers.set(id, entry);
    publish();
    async function attach(role, tracks) {
      const liveTracks = tracks.filter(track => track.readyState === 'live');
      if (!liveTracks.length) throw new Error('采集不可用');
      if (entry.released) return;
      const stream = new MediaStream(liveTracks);
      entry.streamRoles[role] = stream.id;
      for (const track of liveTracks) {
        const record = { role, track, stream };
        const sender = entry.peer.addTrack(track, stream);
        entry.tracks.push(record);
        if (role === 'microphone') {
          entry.microphoneTrack = record;
          entry.microphoneSender = sender;
        }
        if (role === 'video') {
          track.contentHint = media.source === 'screen' ? 'detail' : 'motion';
          entry.videoSender = sender;
        }
      }
      publish();
    }
    async function attachSource(source, role, getTracks) {
      if (entry.released) return;
      try { await attach(role, await getTracks()); }
      catch (error) { if (!entry.released) sourceError(id, source, captureReason(error)); }
    }
    let cameraFailure;
    if (media.source === 'camera') {
      pending.stage = 'camera';
      if (!permissions.camera) cameraFailure = 'deployment';
      else {
        try { await attach('video', (await acquireCamera(entry, media.cameraId)).getVideoTracks()); }
        catch (error) { cameraFailure = captureReason(error); }
      }
      if (entry.released) return;
      if (cameraFailure) {
        dropCaptures(entry);
        media.source = 'screen';
        entry.directExtra = false;
        sourceError(id, 'camera', cameraFailure, {fallback:'screen'});
      }
    }
    if (media.source === 'screen' || media.systemAudio) {
      pending.stage = 'display';
      const screen = acquireScreen(entry, media.systemAudio);
      if (media.source === 'screen') await attachSource('screen', 'video', async () => (await screen).getVideoTracks());
      if (media.systemAudio) await attachSource('system', 'system', async () => (await screen).getAudioTracks());
    }
    if (entry.released) return;
    if (media.microphone) {
      pending.stage = 'microphone';
      entry.microphoneId = media.microphoneId ?? '';
      entry.microphoneOwner = microphoneOwner(entry, id);
      if (!permissions.microphone) sourceError(id, 'microphone', 'deployment');
      else await attachSource('microphone', 'microphone', async () => {
        try { return [await acquireMicrophone(entry.microphoneOwner, entry.microphoneId)]; }
        catch (error) {
          if (!entry.microphoneId || entry.released) throw error;
          releaseCaptures(entry.microphoneOwner);
          entry.microphoneOwner = microphoneOwner(entry, id);
          entry.microphoneId = '';
          return [await acquireMicrophone(entry.microphoneOwner, '')];
        }
      });
      if (!entry.microphoneSender) {
        releaseCaptures(entry.microphoneOwner);
        entry.microphoneOwner = undefined;
      }
    }
    if (peers.get(id) !== entry) return;
    if (!entry.tracks.length) {
      // Keep the source-specific feedback and avoid negotiating an empty peer.
      bridge.signal({type:'watch-error', watchId:id});
      return stop(id);
    }
    pending.stage = 'offer';
    if (entry.videoSender) await applyQuality(entry, media.quality ?? 'auto');
    if (pending.cancelled) return;
    const primary = entry.peer;
    primary.onicecandidate = (event) => {
      if (!pending.cancelled && entry.peer === primary && event.candidate) bridge.signal({ type: 'signal', watchId: id, candidate: event.candidate.toJSON() });
    };
    monitorPrimary(id, entry);
    await entry.peer.setLocalDescription(await entry.peer.createOffer());
    if (peers.get(id) !== entry) return;
    bridge.signal({ type: 'signal', watchId: id, description: entry.peer.localDescription.toJSON(), streamRoles: entry.streamRoles });
    // Refresh labels after capture without delaying the viewer's SDP answer.
    refreshDeviceList(id, entry);
    entry.qualityTimer = setInterval(() => {
      if (!entry.videoSender || entry.qualityBusy || entry.peer.connectionState !== 'connected') return;
      entry.qualityBusy = true;
      sampleQuality(id, entry).catch(() => {}).finally(() => { entry.qualityBusy = false; });
    }, 2000);
    if (entry.quality) bridge.signal({ type: 'quality-result', watchId: id, quality: entry.quality, ok: true });
  }
  async function startProbe(message, entry) {
    if (entry.videoPaused || entry.probe || entry.peer.connectionState !== 'connected') return;
    const { watchId, probeId } = message;
    const peer = new RTCPeerConnection({ iceServers: message.iceServers });
    const probe = { id: probeId, peer, candidates: [], media: entry.media, finished:Promise.withResolvers() };
    entry.probe = probe;
    probe.timer = setTimeout(() => failProbe(watchId, entry), 18_000);
    peer.onicecandidate = ({ candidate }) => {
      if (!entry.released && candidate && (entry.probe === probe || entry.peer === peer)) {
        bridge.signal({ type: 'signal', watchId, probeId, candidate: candidate.toJSON() });
      }
    };
    peer.onconnectionstatechange = () => {
      if (entry.probe === probe && peer.connectionState === 'failed') failProbe(watchId, entry);
    };
    for (const record of entry.tracks) {
      const {track, stream} = record;
      const sender = peer.addTrack(track, stream);
      if (track.kind === 'video') probe.videoSender = sender;
      if (record === entry.microphoneTrack) probe.microphoneSender = sender;
    }
    await setEncoding(probe, qualityLevel('smooth'), true);
    await peer.setLocalDescription(await peer.createOffer());
    if (entry.probe === probe) {
      bridge.signal({ type: 'signal', watchId, probeId, description: peer.localDescription.toJSON(), streamRoles: entry.streamRoles });
    }
  }
  async function applySignal(target, message) {
    if (message.description) {
      await target.peer.setRemoteDescription(message.description);
      for (const candidate of target.candidates.splice(0)) await target.peer.addIceCandidate(candidate);
    } else if (message.candidate) {
      if (target.peer.remoteDescription) await target.peer.addIceCandidate(message.candidate);
      else target.candidates.push(message.candidate);
    }
  }
  async function handle(message, session, pending) {
    if (pending) return start(message, pending);
    const entry = peers.get(message.watchId);
    if (!entry) return;
    if (message.type === 'watch-visibility') {
      entry.videoPaused = message.paused === true;
      const audioPaused = message.audioPaused === true;
      const audioChanged = (entry.audioPaused ?? false) !== audioPaused;
      entry.audioPaused = audioPaused;
      const probe = entry.probe;
      if (probe) probe.videoPaused = entry.videoPaused;
      entry.qualityChain = (entry.qualityChain ?? Promise.resolve()).then(async () => {
        if (entry.released) return;
        await setEncoding(entry, entry.adaptation?.level ?? qualityLevel('auto')).catch(() => {});
        if (audioChanged) await setAudioPaused(entry.peer, audioPaused);
        if (probe && entry.probe === probe) {
          await setEncoding(probe, qualityLevel('smooth'), true).catch(() => {});
          if (audioChanged) await setAudioPaused(probe.peer, audioPaused);
        }
      });
      await entry.qualityChain;
      return;
    }
    if (message.type === 'watch-microphone') return switchMicrophone(message, entry);
    if (message.type === 'watch-extra') {
      if (message.action === 'start') {
        if (session.extraId !== message.extraId) return;
        startExtra(message, entry).catch(() => {
          if (entry.extra?.id === message.extraId) stopExtra(entry, message.watchId);
          else bridge.signal({type:'watch-extra', action:'stop', watchId:message.watchId, extraId:message.extraId});
        });
      } else if (entry.extra?.id === message.extraId) stopExtra(entry);
      return;
    }
    if (message.extraId) {
      if (entry.extra?.id === message.extraId) return applySignal(entry.extra, message);
      return;
    }
    if (message.type === 'watch-probe') {
      if (message.action === 'start') return startProbe(message, entry);
      const probe = entry.probe;
      if (!probe || probe.id !== message.probeId) return;
      if (message.action === 'cancel') return closeProbe(entry);
      if (message.action === 'promote') {
        await entry.qualityChain;
        if (peers.get(message.watchId) !== entry || entry.probe !== probe) return;
        const previous = entry.peer;
        clearTimeout(probe.timer);
        entry.probe = null;
        entry.probeId = probe.id;
        entry.peer = probe.peer;
        entry.videoSender = probe.videoSender;
        entry.microphoneSender = probe.microphoneSender;
        entry.candidates = probe.candidates;
        monitorPrimary(message.watchId, entry);
        previous.close();
        entry.qualityChain = setEncoding(entry, entry.adaptation?.level ?? qualityLevel('auto')).catch(() => {});
        probe.finished.resolve();
        await entry.qualityChain;
      }
      return;
    }
    if (message.type === 'quality') {
      entry.qualityChain = (entry.qualityChain ?? Promise.resolve()).then(() => applyQuality(entry, message.quality));
      try { await entry.qualityChain; if (!entry.released) bridge.signal({ type: 'quality-result', watchId: message.watchId, quality: entry.quality, ok: true }); }
      catch { entry.qualityChain = Promise.resolve(); if (!entry.released) bridge.signal({ type: 'quality-result', watchId: message.watchId, quality: message.quality, ok: false }); }
      return;
    }
    if (message.probeId && entry.probe?.id === message.probeId) return applySignal(entry.probe, message);
    if (message.probeId === entry.probeId) return applySignal(entry, message);
  }
  function refreshDeviceLists() {
    for (const [id, entry] of peers) refreshDeviceList(id, entry);
  }
  function refreshDeviceList(id, entry) {
    const session = sessions.get(id);
    if (!session) return;
    bridge.command('media-permissions')
      .then(permissions => deviceList(id, session, permissions, entry.directExtra, entry.microphoneId))
      .catch(() => {});
  }
  bridge.onSignal((message) => {
    if (message.type === 'media-sharing') return refreshDeviceLists();
    const {watchId} = message;
    if (message.type === 'watch-end') return stop(watchId);
    const starting = message.type === 'watch-start';
    if (starting) {
      if (sessions.has(watchId)) return;
      const session = {cancelled:false, chain:Promise.resolve()};
      sessions.set(watchId, session);
      session.timer = setTimeout(() => {
        const entry = peers.get(watchId);
        forgetPendingCaptures(entry);
        forgetPendingCaptures(entry?.microphoneOwner);
        stop(watchId);
        bridge.command('diagnostics', {lastError:'capture-failed', timeoutStage:session.stage}).catch(() => {});
        bridge.signal({type:'watch-error', watchId, failure:'timeout'});
      }, 15_000);
    }
    const session = sessions.get(watchId);
    if (!session) return;
    if (message.type === 'watch-extra') {
      if (message.action === 'start') session.extraId = message.extraId;
      else if (message.action === 'stop' && session.extraId === message.extraId) {
        session.extraId = undefined;
        const entry = peers.get(watchId);
        if (entry?.extra?.id === message.extraId) stopExtra(entry);
      }
    }
    session.chain = session.chain.then(() => {
      if (!session.cancelled) return handle(message, session, starting ? session : null);
    }).catch((error) => {
      if (session.cancelled) return;
      if (message.extraId) {
        const entry = peers.get(message.watchId);
        if (entry?.extra?.id === message.extraId) stopExtra(entry, message.watchId);
        return;
      }
      if (message.probeId || message.type === 'watch-probe') {
        const entry = peers.get(message.watchId);
        if (entry?.probe?.id === message.probeId) failProbe(message.watchId, entry);
        return;
      }
      bridge.command('diagnostics', {lastError:captureReason(error)}).catch(()=>{});
      bridge.signal({type:'watch-error', watchId:message.watchId});
      stop(message.watchId);
    }).finally(() => { if (starting) clearTimeout(session.timer); });
  });
  bridge.onConnectionLost(() => {
    for (const id of sessions.keys()) stop(id);
  });
  if (typeof window !== 'undefined' && window.addEventListener) {
    const stopNetwork = listenNetwork(() => {
      for (const watchId of peers.keys()) bridge.signal({type:'watch-network',watchId});
    });
    window.addEventListener('pagehide',stopNetwork,{once:true});
  }
  navigator.mediaDevices.addEventListener('devicechange', refreshDeviceLists);
}
