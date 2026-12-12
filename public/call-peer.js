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

export function createCallPeer({ stream, iceServers, initiator, signal, onTrack, onState, onRoute, onFailure }) {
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
      stopCallMedia(stream);
      peer.close();
    },
  };
}
