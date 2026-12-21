import {captureCallMedia, createCallPeer, stopCallMedia} from '../public/call-peer.js';

const bridge = window.classroomCall;
const video = document.querySelector('#teacher-video');
const audio = document.querySelector('#teacher-audio');
let peer;
let stream;

bridge.onMessage(async message => {
  if (message.type === 'call-signal' || message.type === 'call-probe') return peer?.receive(message);
  if (message.type !== 'call-start') return;
  try {
    stream = await captureCallMedia(message.mode);
    peer = createCallPeer({
      stream, iceServers:message.iceServers, initiator:false,
      control:details => bridge.send(details),
      signal:details => bridge.send({type:'call-signal',...details}),
      onTrack(track) {
        if (track.kind === 'video' && message.mode === 'video') video.srcObject = new MediaStream([track]);
        else if (track.kind === 'audio') audio.srcObject = new MediaStream([track]);
      },
      onState(state) {
        if (state === 'connected') bridge.send({type:'call-connected'});
        if (state === 'disconnected') bridge.send({type:'call-reconnecting'});
      },
      onFailure:() => bridge.send({type:'call-end'}),
    });
    bridge.send({type:'call-accept'});
  } catch {
    stopCallMedia(stream);
    bridge.send({type:'call-end',failure:'media'});
  }
});
window.addEventListener('pagehide', () => { peer?.close(); stopCallMedia(stream); });
