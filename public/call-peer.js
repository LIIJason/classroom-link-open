import { selectedRoute, directFamily } from './watch-route.js';
import { createRetryClock, listenNetwork } from './route-retry.js';
import { monitorCallVideo } from './call-video-quality.js';

export function stopCallMedia(stream) {
  for (const track of stream?.getTracks() ?? []) track.stop();
}

export function captureCallMedia(mode) {
  return navigator.mediaDevices.getUserMedia({
    audio: {echoCancellation:true, noiseSuppression:true},
    video: mode === 'video' && {width:{ideal:960,max:1280},height:{ideal:540,max:720},frameRate:{ideal:20,max:24}},
  });
}

function createTransport({ stream, iceServers, initiator, signal, onTrack, onState, onRoute, onFailure }) {
  const peer = new RTCPeerConnection({iceServers});
  const candidates = [];
  let closed = false;
  let disconnection;
  let stopVideoMonitor;
  let chain = Promise.resolve();
  for (const track of stream.getTracks()) {
    track.addEventListener('ended', onFailure);
    const sender = peer.addTrack(track, stream);
    if (track.kind === 'video') stopVideoMonitor = monitorCallVideo(peer, sender, onRoute);
  }
  peer.ontrack = ({track}) => { if (!closed) onTrack(track); };
  peer.onicecandidate = ({candidate}) => { if (candidate && !closed) signal({candidate:candidate.toJSON()}); };
  peer.onconnectionstatechange = () => {
    if (closed) return;
    clearTimeout(disconnection);
    const state = peer.connectionState;
    onState(state);
    if (state === 'failed') onFailure();
    if (state === 'disconnected') disconnection = setTimeout(onFailure, 8000);
  };
  async function describe(description) {
    if (closed) return;
    await peer.setLocalDescription(description);
    if (!closed) signal({description:peer.localDescription.toJSON()});
  }
  return {
    peer,
    async offer() {
      try { await describe(await peer.createOffer()); }
      catch { if (!closed) onFailure(); }
    },
    receive(message) {
      chain = chain.then(async () => {
        if (closed) return;
        if (message.description) {
          await peer.setRemoteDescription(message.description);
          for (const candidate of candidates.splice(0)) await peer.addIceCandidate(candidate);
          if (!initiator && !closed) await describe(await peer.createAnswer());
        } else if (message.candidate && peer.remoteDescription) {
          await peer.addIceCandidate(message.candidate);
        } else if (message.candidate && candidates.length < 128) {
          candidates.push(message.candidate);
        }
      }).catch(() => { if (!closed) onFailure(); });
    },
    close() {
      closed = true;
      clearTimeout(disconnection);
      stopVideoMonitor?.();
      for (const track of stream.getTracks()) track.removeEventListener('ended',onFailure);
      peer.close();
    },
  };
}

// Both paths use the same capture tracks. Only the selected path owns playback.
export function createCallPeer({stream,iceServers,initiator,signal,control,onTrack,onState,onRoute,onFailure}) {
  const clock = createRetryClock();
  const video = stream.getVideoTracks().length > 0;
  let closed = false, enabled = false, pending, relaySince, lastRoute, lastFamily;
  let primary = makePath(undefined,iceServers);

  function event(action,details = {}) {
    control({type:'call-probe',action,probeId:pending?.id,...details});
  }
  function makePath(id,servers) {
    const path = {id,tracks:[]};
    path.transport = createTransport({
      stream,iceServers:servers,initiator,
      signal:details=>signal({...details,probeId:id}),
      onTrack(track) {
        path.tracks.push(track);
        if (path === primary) onTrack(track);
      },
      onState(state) {
        if (path === primary) {
          if (state !== 'connected') relaySince = undefined;
          onState(state);
        } else if (state === 'disconnected' && path === pending) abort('connectivity-failed');
      },
      onFailure() {
        if (path === primary) onFailure();
        else if (path === pending) abort('connectivity-failed');
      },
    });
    return path;
  }
  function discard() {
    clearInterval(pending.sampler);
    clearTimeout(pending.timeout);
    pending = null;
  }
  function abort(reason,announce = true) {
    if (!pending) return;
    if (announce && !pending.cancelling) {
      event('cancel',{reason});
      pending.cancelling = true;
    }
    // Once playback switches, only the server decides commit vs rollback for both ends.
    if (announce && pending.switched) return;
    if (pending.switched && !closed) primary.tracks.forEach(onTrack);
    pending.transport?.close();
    discard();
  }
  function reserve(id) {
    pending = {id,timeout:setTimeout(()=>abort('signaling-incomplete'),18_000)};
  }
  function request(changed) {
    if (!enabled || pending || relaySince === undefined || primary.transport.peer.connectionState !== 'connected' ||
        (!changed && Date.now()-relaySince < 10_000) || !clock.take(changed)) return;
    reserve(crypto.randomUUID());
    event('start',{changed});
  }
  const stopNetwork = listenNetwork(()=>initiator ? request(true) : event('network'));
  async function sample() {
    const path = primary;
    const peer = path.transport.peer;
    if (closed || !initiator || peer.connectionState !== 'connected' || path.sampling) return;
    path.sampling = true;
    try {
      const stats = await peer.getStats();
      if (closed || path !== primary || peer.connectionState !== 'connected') return;
      const route = selectedRoute(stats);
      const family = route === 'direct' ? directFamily(stats) : undefined;
      if (lastRoute !== route || lastFamily !== family) {
        control({type:'call-route',route,family});
        lastRoute = route;
        lastFamily = family;
      }
      if (video) onRoute?.(route);
      if (route === 'relay') {
        relaySince ??= Date.now();
        request(false);
      } else {
        relaySince = undefined;
        if (route === 'direct' && pending && !pending.switched) abort();
      }
    } catch { relaySince = undefined; }
    finally { path.sampling = false; }
  }
  const timer = initiator ? setInterval(sample,1000) : undefined;

  async function check(path) {
    const peer = path.transport.peer;
    if (path.checking || path.cancelling || peer.connectionState !== 'connected') return;
    path.checking = true;
    try {
      const stats = await peer.getStats();
      if (path !== pending || path.cancelling || peer.connectionState !== 'connected') return;
      const inbound = [...stats.values()].filter(s=>s.type==='inbound-rtp');
      const packets = inbound.find(s=>s.kind==='audio')?.packetsReceived ?? 0;
      const ready = selectedRoute(stats)==='direct' && packets>0 &&
        (!video || inbound.some(s=>s.kind==='video' && s.framesDecoded>0));
      if (!ready) {
        if (path.ready) abort('route-unconfirmed');
        return;
      }
      path.packets = packets;
      if (path.switched && !path.ack && packets > path.atSwitch && Date.now()-path.switched >= 700) {
        path.ack = true;
        event('switched');
      }
      if (!path.ready) {
        path.ready = true;
        event('ready');
      }
    } catch { if (path === pending) abort('probe-error'); }
    finally { path.checking = false; }
  }
  function start(message) {
    if (initiator && pending?.id !== message.probeId) return;
    if (!initiator && !pending) reserve(message.probeId);
    if (pending.id !== message.probeId || pending.transport) return;
    const path = pending;
    try {
      const transportPath = makePath(path.id,message.iceServers);
      clearTimeout(path.timeout);
      pending = transportPath;
      const peer = pending.transport.peer;
      pending.sampler = setInterval(()=>check(transportPath),300);
      pending.timeout = setTimeout(()=>{
        const candidates = /^(?:a=)?candidate:/m;
        const missing = !candidates.test(peer.localDescription?.sdp) || !candidates.test(peer.remoteDescription?.sdp);
        abort(!peer.remoteDescription ? 'signaling-incomplete' : peer.connectionState === 'connected'
          ? 'media-not-ready' : missing ? 'candidates-missing' : 'connectivity-failed');
      },15_000);
      if (initiator) pending.transport.offer();
    } catch { abort('probe-error'); }
  }
  return {
    offer(supported) {
      enabled = supported === true;
      return primary.transport.offer();
    },
    receive(message) {
      if (closed) return;
      if (message.type === 'call-signal') {
        const path = message.probeId === primary.id ? primary : pending;
        if (path && path.id === message.probeId) path.transport?.receive(message);
        return;
      }
      if (message.action === 'network' && initiator) return request(true);
      if (message.action === 'start') return start(message);
      if (!pending || pending.id !== message.probeId) return;
      if (message.action === 'cancel') return abort(null,false);
      if (message.action === 'switch' && pending.ready && !pending.switched) {
        if (pending.transport.peer.connectionState !== 'connected') return abort('connectivity-failed');
        pending.switched = Date.now();
        pending.atSwitch = pending.packets;
        pending.tracks.forEach(onTrack);
      }
      if (message.action === 'commit' && pending.switched) {
        const old = primary;
        primary = pending;
        discard();
        old.transport.close();
        if (primary.transport.peer.connectionState !== 'connected') return onFailure();
        relaySince = undefined;
        sample();
      }
    },
    close() {
      closed = true;
      stopNetwork();
      clearInterval(timer);
      abort(null,false);
      primary.transport.close();
      stopCallMedia(stream);
    },
  };
}
