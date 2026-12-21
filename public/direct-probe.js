import { selectedRoute, directFamily } from './watch-route.js';
import { createRetryClock } from './route-retry.js';

const RELAY_WAIT_MS = 10_000;
const ROUTE_STATS_GRACE_MS = 6_000;
const PROBE_TIMEOUT_MS = 15_000;

function hasDirectCandidate(value) {
  return /^(?:a=)?candidate:[^\r\n]*\styp (?:host|srflx|prflx)\b/m.test(value);
}

function probeFailure(probe) {
  if (probe.promoting) return 'switch-unconfirmed';
  if (!probe.answerSent) return 'signaling-incomplete';
  if (probe.peer.connectionState === 'connected') return probe.direct ? 'video-not-ready' : 'route-unconfirmed';
  if (probe.peer.iceGatheringState === 'complete' && (!probe.localCandidate || !probe.remoteCandidate)) return 'candidates-missing';
  return 'connectivity-failed';
}

// A probe owns a separate peer and never changes the current stream until it has decoded video.
export function createDirectProbe({ send, promote, now = Date.now }) {
  let enabled = false;
  let relaySince = null;
  let unknownSince = null;
  const clock = createRetryClock(now);
  let pending = null;

  function finish(action, closePeer = true, reason) {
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
    if (action) send({ type: 'watch-probe', action, watchId: probe.watchId, probeId: probe.id, ...(reason && { reason }) });
  }

  function request(watchId, networkChanged = false) {
    const time = now();
    if (!enabled || !watchId || relaySince === null || unknownSince !== null || pending ||
      (!networkChanged && time - relaySince < RELAY_WAIT_MS) || !clock.take(networkChanged)) return;
    const probe = { id: crypto.randomUUID(), watchId, candidates: [], tracks: [] };
    pending = probe;
    probe.timeout = setTimeout(() => finish('cancel', true, probeFailure(probe)), PROBE_TIMEOUT_MS);
    send({ type: 'watch-probe', action: 'start', ...(networkChanged && { changed:true }), watchId, probeId: probe.id });
  }

  function start(probe, iceServers) {
    const peer = new RTCPeerConnection({ iceServers });
    const preview = document.createElement('video');
    preview.muted = true;
    preview.playsInline = true;
    Object.assign(probe, { peer, preview });
    peer.onicecandidate = ({ candidate }) => {
      if (candidate && pending === probe) {
        probe.localCandidate ||= hasDirectCandidate(candidate.candidate);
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
      if (pending === probe && peer.connectionState === 'failed') finish('cancel', true, probeFailure(probe));
    };
    probe.sampler = setInterval(async () => {
      if (pending !== probe || probe.checking || probe.promoting ||
        peer.connectionState !== 'connected') return;
      probe.checking = true;
      try {
        const stats = await peer.getStats();
        const direct = selectedRoute(stats) === 'direct';
        probe.direct ||= direct;
        const hasFrames = [...stats.values()].some(entry =>
          entry.type === 'inbound-rtp' && entry.kind === 'video' && entry.framesDecoded > 0);
        if (pending === probe && peer.connectionState === 'connected' && direct && preview.videoWidth && hasFrames) {
          probe.family = directFamily(stats);
          probe.promoting = true;
          send({ type: 'watch-probe', action: 'promote', watchId: probe.watchId, probeId: probe.id });
        }
      } catch {
        if (pending === probe && preview.videoWidth) finish('cancel', true, 'probe-error');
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
            finish('cancel', true, 'switch-unconfirmed');
            return;
          }
          send({ type: 'watch-probe', action: 'switch', watchId: probe.watchId, probeId: probe.id });
          promote(probe);
          finish(null, false);
        }
      } else if (probe.peer && message.description) {
        probe.remoteCandidate ||= hasDirectCandidate(message.description.sdp);
        probe.streamRoles = message.streamRoles;
        await probe.peer.setRemoteDescription(message.description);
        for (const candidate of probe.candidates.splice(0)) await probe.peer.addIceCandidate(candidate);
        const answer = await probe.peer.createAnswer();
        await probe.peer.setLocalDescription(answer);
        if (pending === probe) {
          probe.localCandidate ||= hasDirectCandidate(probe.peer.localDescription?.sdp);
          probe.answerSent = true;
          send({ type: 'signal', watchId: probe.watchId, probeId: probe.id, description: probe.peer.localDescription.toJSON() });
        }
      } else if (probe.peer && message.candidate) {
        probe.remoteCandidate ||= hasDirectCandidate(message.candidate.candidate);
        if (probe.peer.remoteDescription) await probe.peer.addIceCandidate(message.candidate);
        else probe.candidates.push(message.candidate);
      }
    } catch {
      if (pending === probe) finish('cancel', true, 'probe-error');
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
    pause() { if (!pending?.promoting) finish('cancel'); relaySince = null; },
    handle,
    reset() {
      finish();
      enabled = false;
      relaySince = null;
      unknownSince = null;
      clock.reset();
    },
  };
}
