import { selectedRoute } from './watch-route.js';

const RELAY_WAIT_MS = 90_000;
const ROUTE_STATS_GRACE_MS = 6_000;
const RETRY_COOLDOWN_MS = 120_000;
const PROBE_TIMEOUT_MS = 15_000;

// A probe owns a separate peer and never changes the current stream until it has decoded video.
export function createDirectProbe({ send, promote, now = Date.now }) {
  let enabled = false;
  let relaySince = null;
  let unknownSince = null;
  let nextAttempt = 0;
  let pending = null;

  function finish(action, closePeer = true) {
    if (!pending) return;
    const probe = pending;
    pending = null;
    clearTimeout(probe.timeout);
    clearInterval(probe.sampler);
    if (probe.preview) {
      probe.preview.pause();
      probe.preview.srcObject = null;
    }
    if (closePeer) probe.peer?.close();
    if (action) send({ type: 'watch-probe', action, watchId: probe.watchId, probeId: probe.id });
  }

  function request(watchId, networkChanged = false) {
    const time = now();
    if (!enabled || !watchId || relaySince === null || unknownSince !== null || pending || time < nextAttempt ||
      (!networkChanged && time - relaySince < RELAY_WAIT_MS)) return;
    const probe = { id: crypto.randomUUID(), watchId, candidates: [], tracks: [] };
    pending = probe;
    nextAttempt = time + RETRY_COOLDOWN_MS;
    probe.timeout = setTimeout(() => finish('cancel'), PROBE_TIMEOUT_MS);
    send({ type: 'watch-probe', action: 'start', watchId, probeId: probe.id });
  }

  function start(probe, iceServers) {
    const peer = new RTCPeerConnection({ iceServers });
    const preview = document.createElement('video');
    preview.muted = true;
    preview.playsInline = true;
    Object.assign(probe, { peer, preview });
    peer.onicecandidate = ({ candidate }) => {
      if (candidate && pending === probe) {
        send({ type: 'signal', watchId: probe.watchId, probeId: probe.id, candidate: candidate.toJSON() });
      }
    };
    peer.ontrack = ({ track, streams }) => {
      if (pending !== probe) return;
      const stream = streams[0] ?? new MediaStream([track]);
      probe.tracks.push({ track, streams: [stream] });
      if (track.kind === 'video') {
        preview.srcObject = stream;
        preview.play().catch(() => {});
      }
    };
    peer.onconnectionstatechange = () => {
      if (pending === probe && peer.connectionState === 'failed') finish('cancel');
    };
    probe.sampler = setInterval(async () => {
      if (pending !== probe || probe.checking || probe.promoting ||
        peer.connectionState !== 'connected' || !preview.videoWidth) return;
      probe.checking = true;
      try {
        const stats = await peer.getStats();
        const hasFrames = [...stats.values()].some(entry =>
          entry.type === 'inbound-rtp' && entry.kind === 'video' && entry.framesDecoded > 0);
        if (pending === probe && peer.connectionState === 'connected' && selectedRoute(stats) === 'direct' && hasFrames) {
          probe.promoting = true;
          send({ type: 'watch-probe', action: 'promote', watchId: probe.watchId, probeId: probe.id });
        }
      } catch {
        if (pending === probe) finish('cancel');
      } finally {
        probe.checking = false;
      }
    }, 500);
  }

  async function handle(message) {
    const probe = pending;
    if (!probe || probe.watchId !== message.watchId || probe.id !== message.probeId) return;
    try {
      if (message.type === 'watch-probe') {
        if (message.action === 'start' && !probe.peer) start(probe, message.iceServers);
        if (message.action === 'cancel') finish();
        if (message.action === 'promote' && probe.promoting) {
          if (probe.peer.connectionState !== 'connected' || probe.preview.readyState < 2) {
            finish('cancel');
            return;
          }
          send({ type: 'watch-probe', action: 'switch', watchId: probe.watchId, probeId: probe.id });
          promote(probe);
          finish(null, false);
        }
      } else if (probe.peer && message.description) {
        probe.streamRoles = message.streamRoles;
        await probe.peer.setRemoteDescription(message.description);
        for (const candidate of probe.candidates.splice(0)) await probe.peer.addIceCandidate(candidate);
        const answer = await probe.peer.createAnswer();
        await probe.peer.setLocalDescription(answer);
        if (pending === probe) {
          send({ type: 'signal', watchId: probe.watchId, probeId: probe.id, description: probe.peer.localDescription.toJSON() });
        }
      } else if (probe.peer && message.candidate) {
        if (probe.peer.remoteDescription) await probe.peer.addIceCandidate(message.candidate);
        else probe.candidates.push(message.candidate);
      }
    } catch {
      if (pending === probe) finish('cancel');
    }
  }

  return {
    setEnabled(value) { enabled = value; },
    observe(route, watchId) {
      const time = now();
      if (route === 'unknown' && relaySince !== null) {
        unknownSince ??= time;
        if (time - unknownSince >= ROUTE_STATS_GRACE_MS) relaySince = null;
        return;
      }
      if (unknownSince !== null && time - unknownSince >= ROUTE_STATS_GRACE_MS) relaySince = null;
      unknownSince = null;
      if (route !== 'relay') {
        relaySince = null;
        if (route === 'direct' && !pending?.promoting) finish('cancel');
        return;
      }
      relaySince ??= time;
      request(watchId);
    },
    networkChanged(watchId) { request(watchId, true); },
    handle,
    reset() {
      finish();
      enabled = false;
      relaySince = null;
      unknownSince = null;
      nextAttempt = 0;
    },
  };
}
