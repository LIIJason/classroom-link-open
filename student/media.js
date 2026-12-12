import { qualityModes, qualityLevel, encodingFor, adaptQuality } from '../public/quality.js';
// 每条观看连接只发送其请求的来源，共用硬件在最后一位使用者离开时释放。
export function createMediaSharing(bridge, showError) {
  const peers = new Map();
  const resources = new Map();
  const starting = new Map();
  let connectionGeneration = 0;
  function publish() {
    const entries = [...peers.values()];
    const shares = source => entries.some(entry => entry.media.source === source || entry.extra?.media.source === source);
    bridge.sharingState({ count: entries.length, screen: shares('screen'), systemAudio: entries.some((entry) => entry.media.systemAudio), microphone: entries.some((entry) => entry.media.microphone), camera: shares('camera') });
  }
  function releaseResource(key, resource) {
    if (resource.users.size) return;
    if (resources.get(key) === resource) resources.delete(key);
    resource.promise.then((stream) => stream.getTracks().forEach((track) => track.stop())).catch(() => {});
  }
  function stop(id) {
    const entry = peers.get(id);
    if (!entry) return;
    peers.delete(id);
    clearInterval(entry.qualityTimer);
    closeProbe(entry);
    stopExtra(entry);
    entry.peer.close();
    releaseCaptures(entry);
    if (entry.microphoneOwner) releaseCaptures(entry.microphoneOwner);
    if (entry.pendingMicrophone) releaseCaptures(entry.pendingMicrophone);
    publish();
  }
  function releaseCaptures(owner) {
    owner.released = true;
    for (const [key, resource] of owner.resources) {
      resource.users.delete(owner);
      releaseResource(key, resource);
    }
    owner.resources.clear();
  }
  function stopExtra(entry, watchId) {
    const extra = entry.extra;
    if (!extra) return;
    entry.extra = undefined;
    clearTimeout(extra.timer);
    extra.peer.close();
    releaseCaptures(extra);
    publish();
    if (watchId) bridge.signal({type:'watch-extra', action:'stop', watchId, extraId:extra.id});
  }
  function closeProbe(entry) {
    const probe = entry.probe;
    if (!probe) return;
    entry.probe = null;
    clearTimeout(probe.timer);
    probe.peer.close();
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
      if (entry.peer !== peer || peer.connectionState !== 'failed') return;
      bridge.command('diagnostics', { lastError: 'media-connection' }).catch(() => {});
      showError('媒体连接失败，请老师重新连接');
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
  async function setEncoding(entry, level, probing = false) {
    if (!entry.videoSender || entry.peer.signalingState === 'closed') return;
    const parameters = entry.videoSender.getParameters();
    if (!parameters.encodings?.length) throw new Error('视频编码参数尚未就绪');
    const settings = entry.videoSender.track.getSettings();
    const encoding = encodingFor(entry.media.source, level, settings);
    if (probing) {
      encoding.maxBitrate = 250_000;
      encoding.maxFramerate = 5;
      encoding.scaleResolutionDownBy = Math.max(encoding.scaleResolutionDownBy, (settings.width ?? 640) / 640, (settings.height ?? 360) / 360);
    }
    Object.assign(parameters.encodings[0], encoding, {active: !entry.videoPaused});
    parameters.degradationPreference = entry.media.source === 'camera' ? 'maintain-framerate' : 'maintain-resolution';
    await entry.videoSender.setParameters(parameters);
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
      resource = { users: new Set(), promise: Promise.resolve().then(operation) };
      resources.set(key, resource);
      resource.promise.then((stream) => {
        for (const track of stream.getTracks()) track.addEventListener('ended', () => {
          bridge.command('diagnostics',{lastError:'device-ended'}).catch(()=>{});
          for (const user of [...resource.users]) user.captureEnded(key);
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
  function microphoneOwner(entry) {
    const owner = {resources:new Map(), captureEnded(key) {
      if (resources.get(key) === owner.resources.get(key)) resources.delete(key);
      if (entry.microphoneOwner === owner) showError('教室麦克风已断开，可切换其他麦克风。');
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
    const reply = ok => bridge.signal({type:'watch-microphone', watchId, requestId, ok});
    if (!entry.microphoneSender || entry.pendingMicrophone) return reply(false);
    if (entry.microphoneId === microphoneId && entry.microphoneTrack.track.readyState === 'live') return reply(true);
    const owner = entry.pendingMicrophone = microphoneOwner(entry);
    let timer;
    const capture = (async () => {
      if (!(await bridge.command('media-permissions')).microphone) throw new Error('麦克风未授权');
      return acquireMicrophone(owner, microphoneId);
    })();
    const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('麦克风响应超时')), 9000); });
    function finish(ok) {
      clearTimeout(timer);
      entry.pendingMicrophone = undefined;
      if (!ok) releaseCaptures(owner);
      if (peers.get(watchId) === entry) reply(ok);
    }
    Promise.race([capture, deadline]).then(track => {
      // Apply against the current sender once any pending direct-route promotion is done.
      chain = chain.then(async () => {
        if (entry.released || track.readyState !== 'live') return finish(false);
        await entry.microphoneSender.replaceTrack(track);
        if (entry.released) return finish(false);
        if (entry.probe?.microphoneSender) {
          try { await entry.probe.microphoneSender.replaceTrack(track); }
          catch { failProbe(watchId, entry); }
        }
        if (entry.released) return finish(false);
        const record = entry.microphoneTrack;
        record.stream.removeTrack(record.track);
        record.stream.addTrack(track);
        record.track = track;
        releaseCaptures(entry.microphoneOwner);
        entry.microphoneOwner = owner;
        entry.microphoneId = microphoneId;
        finish(true);
      }).catch(() => finish(false));
    }, () => finish(false));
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
    extra.captureEnded = fail;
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
      if (source === 'camera' && !permissions.camera) return fail();
      publish();
      const capture = source === 'camera' ? await acquireCamera(extra, message.cameraId) : await acquireScreen(extra, entry.media.systemAudio);
      const track = capture.getVideoTracks()[0];
      if (!track || track.readyState !== 'live') return fail();
      track.contentHint = source === 'screen' ? 'detail' : 'motion';
      extra.videoSender = peer.addTrack(track, new MediaStream([track]));
      await setEncoding(extra, qualityLevel('smooth'));
      if (extra.released) return;
      await peer.setLocalDescription(await peer.createOffer());
      if (entry.extra === extra) bridge.signal({type:'signal', watchId, extraId, description:peer.localDescription.toJSON()});
    } catch {
      fail();
    }
  }
  async function deviceList(watchId, permissions, directExtra, activeMicrophone) {
    const generation = connectionGeneration;
    const devices = permissions.camera || permissions.microphone ? await navigator.mediaDevices.enumerateDevices().catch(() => []) : [];
    if (generation !== connectionGeneration) return;
    const list = (kind, name) => devices.filter(device => device.kind === kind && (kind === 'videoinput' || device.deviceId))
      .slice(0, 32).map((device, index) => ({id:device.deviceId, label:(device.label || `${name} ${index+1}`).slice(0,160)}));
    bridge.signal({type:'media-devices', watchId, directProbe:true, ...(directExtra && {directExtra:true}),
      cameraAllowed:permissions.camera, microphoneAllowed:permissions.microphone,
      cameras: permissions.camera ? list('videoinput', '摄像头') : [],
      ...(permissions.microphone && {microphones:list('audioinput', '麦克风').filter(item => item.id !== 'default'), activeMicrophone})});
  }
  async function start(message, pending) {
    const id = message.watchId;
    const media = message.media ?? { source: 'screen', systemAudio: true, microphone: false };
    const permissions = await bridge.command('media-permissions');
    if (pending.cancelled) return;
    await deviceList(id, permissions, message.directExtra);
    if (pending.cancelled) return;
    if (media.microphone && !permissions.microphone) throw new Error('该班级未开启麦克风共享');
    if (media.source === 'camera' && !permissions.camera) throw new Error('该班级未开启摄像头共享');
    const entry = { peer: new RTCPeerConnection({ iceServers: message.iceServers }), candidates: [], resources: new Map(), media, tracks: [], streamRoles: {}, directExtra:message.directExtra, videoPaused:message.videoPaused === true };
    entry.captureEnded = key => {
      showError('采集设备已断开，相关共享已停止');
      bridge.signal({type:'watch-error', watchId:id, ...(key.startsWith('camera:') && {failure:'camera'})});
      stop(id);
    };
    peers.set(id, entry);
    // 先显示状态，再开始采集；窗口不获取焦点。
    publish();
    async function attach(role, tracks) {
      if (!tracks.length) throw new Error(`${role === 'system' ? '系统声音' : role === 'microphone' ? '麦克风' : '视频'}采集不可用`);
      const stream = new MediaStream(tracks);
      entry.streamRoles[role] = stream.id;
      for (const track of tracks) {
        const record = { track, stream };
        entry.tracks.push(record);
        const sender = entry.peer.addTrack(track, stream);
        if (role === 'microphone') {
          entry.microphoneTrack = record;
          entry.microphoneSender = sender;
        }
        if (track.kind === 'video') {
          track.contentHint = media.source === 'screen' ? 'detail' : 'motion';
          entry.videoSender = sender;
          await applyQuality(entry, media.quality ?? 'auto');
        }
      }
    }
    if (media.source === 'screen' || media.systemAudio) {
      const stream = await acquireScreen(entry, media.systemAudio);
      if (media.source === 'screen') await attach('video', stream.getVideoTracks());
      if (media.systemAudio) await attach('system', stream.getAudioTracks());
    }
    if (media.source === 'camera') {
      let stream;
      try { stream = await acquireCamera(entry, media.cameraId); }
      catch (error) { error.cameraCapture = true; throw error; }
      await attach('video', stream.getVideoTracks());
    }
    if (media.microphone) {
      entry.microphoneId = media.microphoneId ?? '';
      entry.microphoneOwner = microphoneOwner(entry);
      let track;
      try { track = await acquireMicrophone(entry.microphoneOwner, entry.microphoneId); }
      catch (error) {
        if (!entry.microphoneId || entry.released) throw error;
        releaseCaptures(entry.microphoneOwner);
        entry.microphoneOwner = microphoneOwner(entry);
        entry.microphoneId = '';
        track = await acquireMicrophone(entry.microphoneOwner, '');
      }
      await attach('microphone', [track]);
    }
    if (peers.get(id) !== entry) return;
    const primary = entry.peer;
    primary.onicecandidate = (event) => {
      if (entry.peer === primary && event.candidate) bridge.signal({ type: 'signal', watchId: id, candidate: event.candidate.toJSON() });
    };
    monitorPrimary(id, entry);
    await entry.peer.setLocalDescription(await entry.peer.createOffer());
    if (peers.get(id) !== entry) return;
    bridge.signal({ type: 'signal', watchId: id, description: entry.peer.localDescription.toJSON(), streamRoles: entry.streamRoles });
    await deviceList(id, await bridge.command('media-permissions'), entry.directExtra, entry.microphoneId);
    if (peers.get(id) !== entry) return;
    entry.qualityTimer = setInterval(() => {
      if (entry.videoPaused || entry.qualityBusy || entry.quality !== 'auto' || entry.peer.connectionState !== 'connected') return;
      entry.qualityBusy = true;
      entry.qualityChain = (entry.qualityChain ?? Promise.resolve()).then(async () => {
        if (entry.videoPaused || entry.quality !== 'auto' || !peers.has(id)) return;
        const stats = await entry.peer.getStats();
        const values = [...stats.values()];
        const transport = values.find((item) => item.type === 'transport' && item.selectedCandidatePairId);
        const pair = stats.get(transport?.selectedCandidatePairId);
        const limited = values.some((item) => item.type === 'outbound-rtp' && item.kind === 'video' && ['bandwidth', 'cpu'].includes(item.qualityLimitationReason));
        const next = adaptQuality(entry.adaptation, media.source, pair?.availableOutgoingBitrate, limited);
        if (next.level !== entry.adaptation.level) await setEncoding(entry, next.level);
        entry.adaptation = next;
      }).catch(() => {}).finally(() => { entry.qualityBusy = false; });
    }, 2000);
    bridge.signal({ type: 'quality-result', watchId: id, quality: entry.quality, ok: true });
  }
  async function startProbe(message, entry) {
    if (entry.videoPaused || entry.probe || entry.peer.connectionState !== 'connected') return;
    const { watchId, probeId } = message;
    const peer = new RTCPeerConnection({ iceServers: message.iceServers });
    const probe = { id: probeId, peer, candidates: [], media: entry.media };
    entry.probe = probe;
    probe.timer = setTimeout(() => failProbe(watchId, entry), 18_000);
    peer.onicecandidate = ({ candidate }) => {
      if (candidate && (entry.probe === probe || entry.peer === peer)) {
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
  async function handle(message, generation, pending) {
    if (generation !== connectionGeneration) return;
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
        await entry.qualityChain;
      }
      return;
    }
    if (message.type === 'quality') {
      entry.qualityChain = (entry.qualityChain ?? Promise.resolve()).then(() => applyQuality(entry, message.quality));
      try { await entry.qualityChain; bridge.signal({ type: 'quality-result', watchId: message.watchId, quality: entry.quality, ok: true }); }
      catch { entry.qualityChain = Promise.resolve(); bridge.signal({ type: 'quality-result', watchId: message.watchId, quality: message.quality, ok: false }); }
      return;
    }
    if (message.probeId && entry.probe?.id === message.probeId) return applySignal(entry.probe, message);
    if (message.probeId === entry.probeId) return applySignal(entry, message);
  }
  function refreshDeviceLists() {
    for (const [id, entry] of peers) bridge.command('media-permissions')
      .then((permissions) => deviceList(id, permissions, entry.directExtra, entry.microphoneId))
      .catch((error) => showError(error.message));
  }
  let chain = Promise.resolve();
  bridge.onSignal((message) => {
    if (message.type === 'media-sharing') return refreshDeviceLists();
    if (message.type === 'watch-end') {
      const pending = starting.get(message.watchId);
      if (pending) pending.cancelled = true;
      return stop(message.watchId);
    }
    if (message.type === 'watch-extra' && message.action === 'stop') {
      const entry = peers.get(message.watchId);
      if (entry?.extra?.id === message.extraId) stopExtra(entry);
    }
    const pending = message.type === 'watch-start' ? { cancelled: false } : null;
    if (pending) starting.set(message.watchId, pending);
    const generation = connectionGeneration;
    chain = chain.then(() => handle(message, generation, pending)).catch((error) => {
      if (generation !== connectionGeneration || pending?.cancelled) return;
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
      bridge.command('diagnostics',{lastError:({NotAllowedError:'permission-denied',NotFoundError:'device-missing',NotReadableError:'device-busy',OverconstrainedError:'constraints'})[error.name]??'capture-failed'}).catch(()=>{});
      showError(error.message);
      bridge.signal({ type: 'watch-error', watchId: message.watchId, ...(error.cameraCapture && {failure:'camera'}) });
      stop(message.watchId);
    }).finally(() => { if (pending) starting.delete(message.watchId); });
  });
  bridge.onConnectionLost(() => {
    connectionGeneration++;
    chain = Promise.resolve();
    for (const pending of starting.values()) pending.cancelled = true;
    starting.clear();
    for (const id of [...peers.keys()]) stop(id);
  });
  navigator.mediaDevices.addEventListener('devicechange', refreshDeviceLists);
}
