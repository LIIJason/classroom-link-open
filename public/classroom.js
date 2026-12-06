import {selectedRoute,routeNames} from './watch-route.js';
import {$} from './layout.js';
import { api } from './api.js';
import { qualityModes, qualityNames } from './quality.js';
import { createDirectProbe } from './direct-probe.js';

export function mountClassroom(classroom, notify) {
  const video = document.querySelector('#screen-video');
  const audioPlayers = { system: document.querySelector('#remote-system-audio'), microphone: document.querySelector('#remote-microphone-audio') };
  const screenMode=$('#screen-mode'),cameraMode=$('#camera-mode');
  let source='screen';
  const qualitySelect = document.querySelector('#video-quality');
  const qualityStatus = document.querySelector('#quality-status');
  const statistics = document.querySelector('#video-statistics');
  let activeSource = 'screen';
  let protectionLevel = 'normal';
  let lastVideoSample;
  const savedQuality = (source) => {
    try { const value = localStorage.getItem(`classroom-quality-${source}`); return qualityModes.includes(value) ? value : 'auto'; }
    catch { return 'auto'; }
  };
  qualitySelect.value = savedQuality('screen');
  const cameraSelect = document.querySelector('#camera-source');
  const systemSelect = document.querySelector('#request-system-audio');
  const microphoneSelect = document.querySelector('#request-microphone');
  let streamRoles = {};
  let lastGood,selection,restoreOnFailure=false,changeTimer;
  let lastRoute=null,routeSentAt=0;
  const retry=$('#retry-watch'),resume=$('#resume-audio');
  function publishRoute(route){
    if(disposed||!watchId)return;
    $('#route').textContent=routeNames[route];
    $('#route').dataset.route=route;
    if(route!==lastRoute||Date.now()-routeSentAt>=12000){
      signal({type:'watch-route',watchId,route});
      lastRoute=route;routeSentAt=Date.now();
    }
  }
  function setSource(value){
    source=value;
    screenMode.setAttribute('aria-pressed',value==='screen');
    cameraMode.setAttribute('aria-pressed',value==='camera');
    cameraSelect.hidden=value!=='camera';
    cameraSelect.disabled=value!=='camera'||cameraMode.disabled;
    qualitySelect.value=savedQuality(value);
  }
  function problem(message){
    if(disposed)return;
    watchStatus.textContent=message;
    retry.hidden=false;
    if(restoreOnFailure&&lastGood&&!changeTimer){
      restoreOnFailure=false;
      setSource(lastGood.source==='camera'&&cameraMode.disabled?'screen':lastGood.source);
      cameraSelect.value=lastGood.cameraId;
      systemSelect.checked=lastGood.systemAudio&&systemSelect.checked;
      microphoneSelect.checked=lastGood.microphone&&microphoneSelect.checked&&!microphoneSelect.disabled;
      notify(message+'，正在恢复上次的来源。',true);
      connect();
    }
  }
  const watchStatus = document.querySelector('#watch-status');
  const recordButton = document.querySelector('#record-voice');
  const sendVoice = document.querySelector('#send-voice');
  const preview = document.querySelector('#voice-preview');
  const durationLabel = document.querySelector('#record-duration');
  const results = document.querySelector('#message-results');
  const timers = new Set();
  let disposed = false;
  let socket;
  let peer;
  let watchId;
  let activeProbeId;
  let candidates = [];
  let recorder;
  let microphone;
  let recordingTimer;
  let recordingStart;
  let voice;
  let previewUrl;
  let connectionGeneration = 0;
  const directProbe = createDirectProbe({
    send: signal,
    promote(probe) {
      const previous = peer;
      streamRoles = probe.streamRoles ?? {};
      peer = probe.peer;
      activeProbeId = probe.id;
      lastVideoSample = null;
      candidates = [];
      bindViewingPeer(peer);
      for (const player of Object.values(audioPlayers)) { player.pause(); player.srcObject = null; }
      for (const track of probe.tracks) playTrack(track, peer);
      publishRoute('direct');
      previous?.close();
    },
  });
  function networkChanged() {
    if (peer?.connectionState === 'connected') directProbe.networkChanged(watchId);
  }

  function later(operation, delay) {
    const timer = setTimeout(() => { timers.delete(timer); if (!disposed) operation(); }, delay);
    timers.add(timer);
  }
  function signal(message) {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }
  function releasePeer() {
    directProbe.reset();
    activeProbeId = undefined;
    lastRoute=null;
    if(!disposed){$('#route').textContent=''; delete $('#route').dataset.route; resume.hidden=true;}
    peer?.close();
    peer = null;
    video.srcObject = null;
    for (const player of Object.values(audioPlayers)) { player.pause(); player.srcObject = null; }
    streamRoles = {};
    candidates = [];
    watchId = null;
    lastVideoSample = null;
    statistics.textContent = '';
  }
  async function playTrack(event, currentPeer) {
    if (disposed || peer !== currentPeer) return;
    const stream = event.streams[0] ?? new MediaStream([event.track]);
    if (event.track.kind === 'video') {
      video.srcObject = stream;
      video.muted = true;
      try { await video.play(); } catch { if (peer === currentPeer) video.controls = true; }
      return;
    }
    const role = Object.entries(streamRoles).find(([, id]) => id === stream.id)?.[0] ??
      (Object.keys(streamRoles).length === 0 ? 'system' : undefined);
    const player = audioPlayers[role];
    if (player) {
      player.srcObject = stream;
      player.muted = !(role === 'system' ? systemSelect : microphoneSelect).checked;
      try { await player.play(); } catch { if (peer === currentPeer && !disposed && !player.muted) resume.hidden = false; }
    }
  }
  function bindViewingPeer(currentPeer) {
    currentPeer.onicecandidate = ({ candidate }) => {
      if (peer === currentPeer && candidate) signal({ type: 'signal', watchId, probeId: activeProbeId, candidate: candidate.toJSON() });
    };
    currentPeer.ontrack = event => playTrack(event, currentPeer);
    currentPeer.onconnectionstatechange = () => {
      if (disposed || peer !== currentPeer) return;
      const state = currentPeer.connectionState;
      if (state === 'connected') {
        lastGood = { ...selection };
        restoreOnFailure = false;
        retry.hidden = true;
        watchStatus.textContent = '● 实时连接';
        publishRoute('connecting');
      } else if (['failed', 'disconnected'].includes(state)) {
        publishRoute('connecting');
        directProbe.observe('connecting', watchId);
        problem('画面连接中断');
      }
    };
  }
  function connect() {
    const generation = ++connectionGeneration;
    socket?.close();
    releasePeer();
    watchStatus.textContent = '正在连接学生端…';
    retry.hidden=true;
    activeSource = source;
    selection={source,cameraId:cameraSelect.value,systemAudio:systemSelect.checked,microphone:microphoneSelect.checked,quality:qualitySelect.value};
    qualityStatus.textContent = '等待学生端确认画质';
    protectionLevel = 'normal';
    const connection = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/socket`);
    socket = connection;
    let processing = Promise.resolve();
    connection.onopen = () => {if(!disposed&&socket===connection)signal({type:'watch',classroomId:classroom.id,media:selection});};
    later(()=>{if(socket===connection&&peer?.connectionState!=='connected'&&retry.hidden)problem('连接超时，请检查网络');},22000);
    connection.onmessage = (event) => {
      processing = processing.then(async () => {
        if (disposed || generation !== connectionGeneration) return;
        const message = JSON.parse(event.data);
        if (message.type === 'watch-start') {
          watchId = message.watchId;
          const currentPeer = new RTCPeerConnection({ iceServers: message.iceServers });
          peer = currentPeer;
          publishRoute('connecting');
          bindViewingPeer(currentPeer);
        } else if (message.type === 'watch-probe' || (message.type === 'signal' && message.probeId && message.probeId !== activeProbeId)) {
          await directProbe.handle(message);
        } else if (message.type === 'signal' && peer && message.watchId === watchId) {
          if (message.probeId !== activeProbeId) return;
          if (message.description) {
            const currentPeer = peer;
            streamRoles = message.streamRoles ?? {};
            await currentPeer.setRemoteDescription(message.description);
            for (const candidate of candidates.splice(0)) await currentPeer.addIceCandidate(candidate);
            const answer = await currentPeer.createAnswer();
            await currentPeer.setLocalDescription(answer);
            if (peer === currentPeer) signal({ type: 'signal', watchId, probeId: activeProbeId, description: currentPeer.localDescription.toJSON() });
          } else if (message.candidate) {
            if (peer.remoteDescription) await peer.addIceCandidate(message.candidate);
            else candidates.push(message.candidate);
          }
        } else if (message.type === 'media-devices' && message.watchId === watchId) {
          directProbe.setEnabled(message.directProbe === true);
          const selected = cameraSelect.value;
          cameraSelect.replaceChildren(new Option('默认摄像头', ''));
          for (const camera of message.cameras) cameraSelect.add(new Option(camera.label, camera.id));
          if ([...cameraSelect.options].some((option) => option.value === selected)) cameraSelect.value = selected;
          cameraMode.disabled=!message.cameraAllowed;
          cameraSelect.disabled = !message.cameraAllowed || source !== 'camera';
          microphoneSelect.disabled = !message.microphoneAllowed;
          if (!message.microphoneAllowed) microphoneSelect.checked = false;
          $('#media-permission-status').textContent=[!message.cameraAllowed&&'摄像头未授权',!message.microphoneAllowed&&'麦克风未授权'].filter(Boolean).join(' · ');
        } else if (message.type === 'server-protection') {
          protectionLevel = message.level;
          qualityStatus.textContent = protectionLevel === 'normal' ? '服务器负载已恢复，正在恢复所选画质' : '服务器负载较高，已临时切换为流畅画质';
        } else if (message.type === 'quality-result' && message.watchId === watchId) {
          qualityStatus.textContent = message.ok ? `已应用：${qualityNames[message.quality]}${activeSource === 'camera' ? ' · 目标 30 帧/秒' : ' · 文字清晰优先'}` : '画质切换失败，请重试；原画面保持连接。';
          if (message.ok && protectionLevel !== 'normal') qualityStatus.textContent = '服务器负载较高，已临时切换为流畅画质';
        } else if (message.type === 'watch-end') {
          releasePeer();
          problem(message.message ?? '观看已结束');
        } else if (message.type === 'error') {
          problem(message.message);
        }
      }).catch((error) => { if (!disposed&&generation===connectionGeneration) problem('连接失败：'+error.message); });
    };
    connection.onclose = () => { if (!disposed && generation === connectionGeneration) { releasePeer(); problem('连接已关闭，请检查网络与权限'); } };
    connection.onerror = () => { if (!disposed && generation === connectionGeneration) problem('连接失败，请检查网络与登录状态'); };
  }
  document.querySelector('#retry-watch').onclick = connect;
  function changeMedia(){
    clearTimeout(changeTimer);
    if(!systemSelect.checked)audioPlayers.system.muted=true;
    if(!microphoneSelect.checked)audioPlayers.microphone.muted=true;
    changeTimer=setTimeout(()=>{
      changeTimer=null;
      restoreOnFailure=!!lastGood;
      connect();
    },240);
  }
  screenMode.onclick=()=>{if(source!=='screen'){setSource('screen');changeMedia();}};
  cameraMode.onclick=()=>{if(source!=='camera'){setSource('camera');changeMedia();}};
  cameraSelect.onchange=systemSelect.onchange=microphoneSelect.onchange=changeMedia;
  qualitySelect.onchange = () => {
    try { localStorage.setItem(`classroom-quality-${source}`, qualitySelect.value); } catch { /* 存储不可用时仍可本次切换。 */ }
    if (changeTimer) return;
    if (!watchId || socket?.readyState !== WebSocket.OPEN) { qualityStatus.textContent = '连接后使用此画质'; return; }
    qualityStatus.textContent = '正在调整画质…';
    signal({ type: 'quality', watchId, quality: qualitySelect.value });
    const requestedWatch = watchId;
    later(() => { if (watchId === requestedWatch && qualityStatus.textContent === '正在调整画质…') qualityStatus.textContent = '学生端未确认画质，请检查是否已升级到新版。'; }, 8000);
  };
  resume.onclick=async()=>{
    try{
      await Promise.all(Object.values(audioPlayers).filter(p=>p.srcObject&&!p.muted).map(p=>p.play()));
      resume.hidden=true;
    }catch{notify('声音播放受限，请检查浏览器权限',true);}
  };

  const statusNames = { pending: '等待学生端确认', received: '学生端已接收', played: '已播放', failed: '学生端播放失败', unknown: '结果未确认，请检查后决定是否重发' };
  function showMessage(message, kind, text='') {
    $('#results-pane').hidden=false;
    if (results.querySelector('p')) results.replaceChildren();
    const row = document.createElement('div');
    row.className = 'message-result';
    const label = document.createElement('span');
    label.textContent = `${new Date().toLocaleTimeString('zh-CN')} · ${kind === 'voice' ? '语音' : '弹幕'}`;
    const status = document.createElement('span');
    status.textContent = statusNames[message.status];
    if(text){const body=document.createElement('b');body.textContent=text;row.append(body);}
    row.append(label, status);
    results.prepend(row);
    while (results.children.length > 20) results.lastElementChild.remove();
    async function poll() {
      if (disposed || !row.isConnected) return;
      try {
        const result = await api(`/messages/${message.id}`);
        if (disposed) return;
        status.textContent = statusNames[result.message.status] ?? result.message.status;
        if (['played', 'failed', 'unknown'].includes(result.message.status) || (kind === 'text' && result.message.status === 'received')) return;
        later(poll, result.message.status === 'received' ? 5000 : 1500);
      } catch (error) {
        if (!disposed) {
          status.textContent = `状态查询中断，${error.message}`;
          if (![401, 403, 404].includes(error.status)) later(poll, 10_000);
        }
      }
    }
    later(poll, 500);
  }
  document.querySelector('#text-message').onsubmit = async (event) => {
    event.preventDefault();
    event.stopPropagation();
    const button = event.target.querySelector('button');
    button.disabled = true;
    try {
      const text = new FormData(event.target).get('text');
      const result = await api(`/classrooms/${classroom.id}/messages`, { clientMessageId: crypto.randomUUID(), text });
      if (!disposed) { showMessage(result.message, 'text',text); if(event.target.elements.text.value===text)event.target.reset(); }
    } catch (error) { notify(error.message, true); }
    finally { button.disabled = false; }
  };

  function stopMicrophone() {
    if(!disposed)$('#text-tab').disabled=false;
    clearInterval(recordingTimer);
    microphone?.getTracks().forEach((track) => track.stop());
    microphone = null;
  }
  recordButton.onclick = async () => {
    if (recorder?.state === 'recording') { recorder.stop(); return; }
    recordButton.disabled = true;
    $('#text-tab').disabled=true;
    preview.pause();
    try {
      if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) throw new Error('此浏览器暂不支持录音，请使用支持录音的浏览器并通过 HTTPS 访问。');
      microphone = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      if (disposed) { stopMicrophone(); return; }
      const mimeType = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus'].find((type) => MediaRecorder.isTypeSupported(type));
      if (!mimeType) throw new Error('此浏览器没有受支持的录音格式');
      recorder = new MediaRecorder(microphone, { mimeType, audioBitsPerSecond: 64000 });
      const chunks = [];
      voice = null;
      sendVoice.disabled = true;
      preview.hidden = true;
      recorder.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data); };
      recorder.onstop = () => {
        stopMicrophone();
        if (disposed) return;
        voice = new Blob(chunks, { type: mimeType.split(';')[0] });
        if (previewUrl) URL.revokeObjectURL(previewUrl);
        previewUrl = URL.createObjectURL(voice);
        preview.src = previewUrl;
        preview.hidden = false;
        sendVoice.disabled = voice.size === 0 || voice.size > 5 * 1024 * 1024;
        recordButton.textContent = '重新录音';
      };
      recorder.onerror = () => { stopMicrophone(); if (!disposed) { recordButton.textContent = '重新录音'; notify('录音中断，请重新录制。', true); } };
      recorder.start();
      recordingStart = performance.now();
      durationLabel.textContent = '00:00';
      recordButton.textContent = '停止录音';
      recordingTimer = setInterval(() => {
        const seconds = Math.floor((performance.now() - recordingStart) / 1000);
        durationLabel.textContent = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
        if (seconds >= 60 && recorder.state === 'recording') recorder.stop();
      }, 250);
    } catch (error) { stopMicrophone(); notify(error.message, true); }
    finally { recordButton.disabled = false; }
  };
  sendVoice.onclick = async () => {
    if (!voice) return;
    recordButton.disabled=true;preview.pause();
    sendVoice.disabled = true;
    try {
      const result = await api(`/classrooms/${classroom.id}/messages/voice`, voice, { headers: { 'X-Message-Id': crypto.randomUUID() } });
      if (!disposed) { showMessage(result.message, 'voice'); voice = null; preview.hidden = true; }
    } catch (error) { notify(`${error.message}。网络中断时结果可能未确认，请检查后决定是否重发。`, true); }
    finally { if (!disposed) {sendVoice.disabled = !voice;recordButton.disabled=false;} }
  };
  async function sampleVideo() {
    const currentPeer=peer;
    try {
      if (currentPeer && currentPeer.connectionState === 'connected') {
        const stats = await currentPeer.getStats();
        if (peer === currentPeer && !disposed && peer.connectionState==='connected') {
          const route = selectedRoute(stats);
          publishRoute(route);
          directProbe.observe(route, watchId);
          const inbound = [...stats.values()].find((entry) => entry.type === 'inbound-rtp' && entry.kind === 'video');
          if (inbound && video.videoWidth) {
            const elapsed = lastVideoSample && inbound.timestamp - lastVideoSample.timestamp;
            const fps = elapsed > 0 ? Math.max(0, (inbound.framesDecoded - lastVideoSample.framesDecoded) * 1000 / elapsed) : inbound.framesPerSecond;
            statistics.textContent = `实际画面：${video.videoWidth}×${video.videoHeight} · ${Number.isFinite(fps) ? Math.round(fps) + ' 帧/秒' : '帧率测量中'}`;
            lastVideoSample = inbound;
          }
        }
      }
    } catch {
      if (peer === currentPeer && currentPeer?.connectionState === 'connected') {
        publishRoute('unknown');
        directProbe.observe('unknown', watchId);
      }
    }
    if (!disposed) later(sampleVideo, 2000);
  }
  later(sampleVideo, 2000);
  window.addEventListener('online', networkChanged);
  navigator.connection?.addEventListener('change', networkChanged);
  connect();
  return () => {
    disposed = true;
    clearTimeout(changeTimer);
    connectionGeneration++;
    window.removeEventListener('online', networkChanged);
    navigator.connection?.removeEventListener('change', networkChanged);
    socket?.close();
    releasePeer();
    if (recorder?.state === 'recording') recorder.stop();
    stopMicrophone();
    preview.pause();
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    for (const timer of timers) clearTimeout(timer);
  };
}
