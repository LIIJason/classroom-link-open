import {selectedRoute} from './watch-route.js';

const RETRY_DELAY = 20_000;
const START_TIMEOUT = 14_000;

export function createDirectExtra({video, send, onReady}) {
  let active, retryAt = 0;

  function stop(notify = true) {
    if (!active) return;
    const {peer, watchId, id, timeout, sampler, mutedTimer} = active;
    active = undefined;
    clearTimeout(timeout);
    clearInterval(sampler);
    clearTimeout(mutedTimer);
    onReady(false);
    peer?.close();
    video.pause();
    video.srcObject = null;
    if (notify) send({type:'watch-extra', action:'stop', watchId, extraId:id});
  }

  function start(watchId, cameraId) {
    if (active || !watchId || Date.now() < retryAt) return;
    const id = crypto.randomUUID();
    active = {watchId, id, candidates:[]};
    retryAt = Date.now() + RETRY_DELAY;
    active.timeout = setTimeout(stop, START_TIMEOUT);
    send({type:'watch-extra', action:'start', watchId, extraId:id, cameraId});
  }

  function attach(extra, iceServers) {
    if (extra.peer) return;
    const peer = extra.peer = new RTCPeerConnection({iceServers:iceServers.filter(server => typeof server.urls === 'string' && /^stuns?:/i.test(server.urls))});
    const sendSignal = data => send({type:'signal', watchId:extra.watchId, extraId:extra.id, ...data});
    peer.onicecandidate = ({candidate}) => {
      if (candidate && active === extra) sendSignal({candidate:candidate.toJSON()});
    };
    peer.ontrack = ({track, streams}) => {
      if (active !== extra || track.kind !== 'video') return;
      track.addEventListener('ended', () => { if (active === extra) stop(); }, {once:true});
      track.addEventListener('mute', () => {
        if (active !== extra || !extra.ready) return;
        extra.mutedTimer = setTimeout(() => { if (active === extra && track.muted) stop(); }, 4000);
      });
      track.addEventListener('unmute', () => clearTimeout(extra.mutedTimer));
      video.srcObject = streams[0] ?? new MediaStream([track]);
      video.play().catch(() => { if (active === extra) stop(); });
    };
    peer.onconnectionstatechange = () => {
      if (active === extra && peer.connectionState === 'failed') stop();
    };
    extra.sampler = setInterval(async () => {
      if (active !== extra || extra.checking) return;
      if (peer.connectionState !== 'connected') {
        if (extra.ready) stop();
        return;
      }
      extra.checking = true;
      try {
        const stats = await peer.getStats();
        if (active !== extra) return;
        const route = selectedRoute(stats);
        if (route === 'relay') return stop();
        const hasFrame = [...stats.values()].some(item => item.type === 'inbound-rtp' && item.kind === 'video' && item.framesDecoded > 0);
        if (!extra.ready && route === 'direct' && hasFrame && video.readyState >= 2 && video.videoWidth) {
          extra.ready = true;
          clearTimeout(extra.timeout);
          onReady(true);
        }
      } catch {
        if (active === extra) stop();
      } finally {
        extra.checking = false;
      }
    }, 500);
  }

  return {
    start,
    stop,
    reset() {
      stop();
      retryAt = 0;
    },
    restart() {
      stop();
      retryAt = Date.now() + 5000;
    },
    async handle(message) {
      const extra = active;
      if (!extra || extra.id !== message.extraId || extra.watchId !== message.watchId) return;
      try {
        if (message.type === 'watch-extra') {
          if (message.action === 'stop') stop(false);
          else if (message.action === 'start') attach(extra, message.iceServers);
        } else if (message.candidate) {
          if (extra.peer?.remoteDescription) await extra.peer.addIceCandidate(message.candidate);
          else extra.candidates.push(message.candidate);
        } else if (message.description && extra.peer) {
          const peer = extra.peer;
          await peer.setRemoteDescription(message.description);
          for (const candidate of extra.candidates.splice(0)) await peer.addIceCandidate(candidate);
          await peer.setLocalDescription(await peer.createAnswer());
          if (active === extra) send({type:'signal', watchId:extra.watchId, extraId:extra.id, description:peer.localDescription.toJSON()});
        }
      } catch {
        if (active === extra) stop();
      }
    },
  };
}
