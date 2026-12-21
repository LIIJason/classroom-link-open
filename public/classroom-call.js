import { captureCallMedia, createCallPeer, stopCallMedia } from './call-peer.js';
import { routeNames } from './watch-route.js';

export function mountClassroomCall(classroomId, setVideoCallRoute) {
  const panel = document.querySelector('#classroom-call');
  if (!panel) return () => {};
  const viewer = panel.closest('.viewer');
  const dial = viewer.querySelector('#call-dial');
  const selector = document.querySelector('#switch-class');
  const rooms = document.querySelector('.class-rail nav');
  const shortcuts = document.querySelector('.quick-rooms nav');
  function setCalling(active) {
    dial.hidden = active;
    selector.disabled = active;
    rooms.inert = active;
    shortcuts.inert = active;
  }
  const actions = panel.querySelector('#call-actions');
  const microphone = panel.querySelector('#call-microphone');
  const camera = panel.querySelector('#call-camera');
  const status = panel.querySelector('#call-status');
  const feedback = panel.querySelector('#call-feedback');
  const callBar = viewer.querySelector('#call-bar');
  const routeBadge = viewer.querySelector('#call-route');
  const video = viewer.querySelector('#call-video');
  const audio = panel.querySelector('#call-audio');
  const playAudio = panel.querySelector('#call-play-audio');
  let call;

  function showVideoCall(route) {
    const showingCall = route !== null;
    callBar.hidden = video.hidden = !showingCall;
    viewer.toggleAttribute('data-call-picture', showingCall);
    routeBadge.textContent = routeNames[route] ?? '';
    routeBadge.dataset.route = route ?? '';
    setVideoCallRoute(route);
  }

  function placeStatus() {
    const ongoing = status.textContent === '视频通话中' || status.textContent === '语音通话中';
    const parent = !callBar.hidden ? callBar : ongoing && call?.mode === 'voice' ? actions : feedback;
    if (status.parentElement !== parent) parent.append(status);
    status.hidden = !status.textContent;
  }

  function setStatus(message) {
    status.textContent = message;
    placeStatus();
  }

  function finish(active, reason, announce = true) {
    if (call !== active || !active) return;
    if (announce && active.id && active.socket.readyState === WebSocket.OPEN) active.socket.send(JSON.stringify({type:'call-end',callId:active.id}));
    call = undefined;
    clearTimeout(active.timeout);
    active.peer?.close();
    stopCallMedia(active.stream);
    active.socket.close();
    for (const media of [audio,video]) media.srcObject = null;
    playAudio.hidden = actions.hidden = true;
    setCalling(false);
    if (active.mode === 'video' && active.connected) showVideoCall(null);
    setStatus(reason);
  }

  function armTimeout(active, delay) {
    clearTimeout(active.timeout);
    active.timeout = setTimeout(() => finish(active, '通话连接已超时，请重试'), delay);
  }

  async function handle(active, message) {
    if (message.type === 'ready') {
      active.socket.send(JSON.stringify({type:'call-request', classroomId, mode:active.mode}));
      return;
    }
    if (message.type === 'call-error') return finish(active, message.message);
    if (message.type === 'call-start' && !active.id) {
      active.id = message.callId;
      try {
        const stream = await captureCallMedia(active.mode);
        if (call !== active) return stopCallMedia(stream);
        active.stream = stream;
        active.peer = createCallPeer({
          stream, iceServers:message.iceServers, initiator:true,
          control:details => send(active,details.type,details),
          signal:details => send(active,'call-signal',details),
          onTrack:track => {
            if (track.kind === 'video' && active.mode === 'video') {
              video.srcObject = new MediaStream([track]);
            } else if (track.kind === 'audio') {
              audio.srcObject = new MediaStream([track]);
              audio.play().catch(() => { if (call === active) playAudio.hidden = false; });
            }
          },
          onState:state => {
            if (state === 'connected') {
              active.connected = true;
              if (active.mode === 'video') showVideoCall('connecting');
              setStatus(active.mode === 'video' ? '视频通话中' : '语音通话中');
              send(active,'call-connected');
            } else if (state === 'disconnected') {
              if (active.mode === 'video' && active.connected) showVideoCall('connecting');
              setStatus('通话连接中断，正在等待恢复');
            }
          },
          onRoute:route => {
            if (call === active && active.connected) showVideoCall(route);
          },
          onFailure:() => finish(active, '通话连接或设备已中断'),
        });
        microphone.setAttribute('aria-pressed','true');
        camera.setAttribute('aria-pressed','true');
        microphone.disabled = camera.disabled = false;
        camera.hidden = active.mode !== 'video';
        setStatus('正在接通教室…');
        send(active,'call-open');
      } catch { finish(active, '无法使用本机通话设备，请检查浏览器和系统权限'); }
      return;
    }
    if (active.id !== message.callId) return;
    if (message.type === 'call-pulse') armTimeout(active, 25_000);
    else if (message.type === 'call-accept') await active.peer?.offer(message.directProbe);
    else if (message.type === 'call-signal' || message.type === 'call-probe') active.peer?.receive(message);
    else if (message.type === 'call-end') finish(active, message.message, false);
  }

  function send(active, type, details) {
    if (call === active && active.socket.readyState === WebSocket.OPEN) {
      active.socket.send(JSON.stringify({type,callId:active.id,...details}));
    }
  }

  for (const button of dial.querySelectorAll('[data-call-mode]')) button.onclick = () => {
    if (call) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      setStatus('请使用支持麦克风和摄像头的 HTTPS 页面发起通话');
      return;
    }
    const socket = new WebSocket(new URL('/socket', location.href));
    const active = call = {socket, mode:button.dataset.callMode};
    setCalling(true);
    actions.hidden = false;
    actions.classList.toggle('voice-only', active.mode === 'voice');
    microphone.disabled = camera.disabled = true;
    camera.hidden = active.mode !== 'video';
    setStatus('正在请求通话…');
    armTimeout(active, 15_000);
    socket.onmessage = event => {
      if (call !== active) return;
      handle(active, JSON.parse(event.data)).catch(() => finish(active,'通话连接失败，请重试'));
    };
    socket.onclose = () => finish(active, '通话连接已断开', false);
    socket.onerror = () => finish(active, '无法连接平台，请重试', false);
  };
  function toggle(button, tracks) {
    if (!tracks?.length) return;
    const enabled = !tracks[0].enabled;
    for (const track of tracks) track.enabled = enabled;
    button.setAttribute('aria-pressed', String(enabled));
  }
  microphone.onclick = () => toggle(microphone, call?.stream?.getAudioTracks());
  camera.onclick = () => toggle(camera, call?.stream?.getVideoTracks());
  playAudio.onclick = () => audio.play().then(() => { playAudio.hidden = true; }).catch(() => {});
  panel.querySelector('#call-hangup').onclick = () => finish(call, '通话已结束');
  return () => finish(call, '');
}
