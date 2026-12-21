import { listenNetwork } from './route-retry.js';
import {selectedRoute,directFamily,routeNames} from './watch-route.js';
import {$} from './layout.js';
import { api, messageId } from './api.js';
import { qualityModes, qualityNames, relayQualityLabels } from './quality.js';
import { createDirectProbe } from './direct-probe.js';
import { createDirectExtra } from './direct-extra.js';
import { bindSmallVideoDrag } from './small-video.js';
import { mountViewerControls } from './viewer-controls.js';
import {downloadVideoFrame, mountImageMessage} from './classroom-images.js';
import { mountClassroomCall } from './classroom-call.js';

export function mountClassroom(classroom, notify, draft) {
  const video = document.querySelector('#screen-video');
  const extraVideo = document.querySelector('#extra-video');
  const surface = video.parentElement;
  const controls = mountViewerControls(surface);
  const reconnectingFrame = $('#reconnecting-frame');
  const mainVideoLabel = $('#main-video-label');
  const swapVideo = $('#swap-video');
  const captureFrame = document.querySelector('#capture-frame');
  const audioPlayers = { system: document.querySelector('#remote-system-audio'), microphone: document.querySelector('#remote-microphone-audio') };
  const screenMode=$('#screen-mode'),cameraMode=$('#camera-mode');
  let source='screen';
  const qualitySelect = document.querySelector('#video-quality');
  const qualityStatus = document.querySelector('#quality-status');
  const statistics = document.querySelector('#video-statistics');
  let activeSource = 'screen';
  let protectionLevel = 'normal';
  let relayQuality = null;
  let lastVideoSample;
  const savedQuality = (source) => {
    try { const value = localStorage.getItem(`classroom-quality-${source}`); return qualityModes.includes(value) ? value : 'auto'; }
    catch { return 'auto'; }
  };
  qualitySelect.value = savedQuality('screen');
  const cameraSelect = document.querySelector('#camera-source');
  const systemSelect = document.querySelector('#request-system-audio');
  const microphoneSelect = document.querySelector('#request-microphone');
  const microphoneSource = $('#microphone-source');
  const settings = $('#watch-settings');
  const settingsSummary = $('#settings-summary');
  function updateSettingsSummary() {
    settingsSummary.textContent = microphoneSelect.checked && !microphoneSource.hidden
      ? microphoneSource.selectedOptions[0]?.text || '默认麦克风'
      : qualitySelect.selectedOptions[0].text + '画质';
  }
  updateSettingsSummary();
  const microphoneStatus = $('#microphone-status');
  const sourceStatus = $('#media-permission-status');
  const sourceErrors = new Map();
  let extraErrorSource;
  function clearExtraError() {
    if (!extraErrorSource) return;
    sourceErrors.delete(extraErrorSource);
    extraErrorSource = undefined;
    sourceStatus.textContent = [...sourceErrors.values()].join(' · ');
  }
  function showSourceError({source, reason}) {
    const name = {camera:'教室摄像头', microphone:'教室麦克风', screen:'教室屏幕', system:'系统声音'}[source];
    if (!name) return;
    const detail = {
      deployment:'一体机未获部署授权',
      'permission-denied':'系统拒绝访问，请检查一体机的 Windows 权限',
      'device-missing':'未找到设备',
      'device-busy':'设备无法启动，可能正被其他程序使用',
      constraints:'所选设备或采集设置不可用',
      'device-ended':'采集已中断',
    }[reason] ?? '暂时无法采集';
    sourceErrors.set(source, `${name}：${detail}`);
    sourceStatus.textContent = [...sourceErrors.values()].join(' · ');
  }
  const dualSelect = $('#request-dual-view');
  try { dualSelect.checked = localStorage.getItem('classroom-dual-view') === 'true'; } catch {}
  let microphoneId = '', pendingMicrophone;
  let streamRoles = {};
  let lastGood,selection,restoreOnFailure=false,changeTimer;
  let lastRoute=null,routeSentAt=0;
  let hadDirect=false, directSince=null, extraAllowed=false, dual=false, preferredMain, recoveryPending=false;
  let primaryVideoEnded = false;
  let callRoute = null, callScreenReady = false, callScreenMain = false, watchCorner;
  const viewName = {camera:'摄像头', screen:'教室屏幕', call:'通话画面'};
  const otherSource = value => value === 'screen' ? 'camera' : 'screen';
  function mainSource() { return dual ? (primaryVideoEnded ? otherSource(activeSource) : preferredMain ?? 'camera') : source; }
  function mainVideo() { return surface.hasAttribute('data-extra-main') ? extraVideo : video; }
  function applyLayout() {
    const inCall = callRoute !== null;
    const main = inCall ? (callScreenMain ? 'screen' : 'call') : mainSource();
    const small = inCall ? (callScreenMain ? 'call' : 'screen') : otherSource(main);
    const hasSmall = inCall ? callScreenReady : dual && !primaryVideoEnded;
    controls.setMain(inCall && !callScreenMain ? $('#call-video') :
      !inCall && dual && main !== activeSource ? extraVideo : video, main);
    if (!hasSmall) resetSmallVideoDrag();
    surface.toggleAttribute('data-call-screen', inCall && hasSmall);
    surface.toggleAttribute('data-call-screen-main', inCall && callScreenMain);
    surface.toggleAttribute('data-dual', !inCall && hasSmall);
    surface.toggleAttribute('data-extra-main', !inCall && dual && main !== activeSource);
    surface.toggleAttribute('data-extra-only', !inCall && dual && primaryVideoEnded);
    extraVideo.setAttribute('aria-hidden', String(inCall || !dual || main === activeSource));
    swapVideo.hidden = mainVideoLabel.hidden = !hasSmall;
    mainVideoLabel.textContent = viewName[main];
    swapVideo.firstElementChild.textContent = viewName[small];
    swapVideo.setAttribute('aria-label', '将' + viewName[small] + '切换为主画面');
    if (inCall) return;
    screenMode.setAttribute('aria-pressed', main === 'screen');
    cameraMode.setAttribute('aria-pressed', main === 'camera');
    cameraSelect.hidden = source !== 'camera' && !(dual && main === 'camera');
    cameraSelect.disabled = cameraMode.disabled || cameraSelect.hidden;
    updateCaptureButton();
  }
  function moveMain(value) {
    preferredMain = value;
    applyLayout();
  }
  const extra = createDirectExtra({
    video:extraVideo, send:signal,
    onReady(ready) {
      dual = ready;
      if (ready) clearExtraError();
      applyLayout();
      if (ready) takeOverSecondary();
    },
  });
  const resetSmallVideoDrag = bindSmallVideoDrag(surface, swapVideo, () => {
    if (callScreenReady) {
      callScreenMain = !callScreenMain;
      applyLayout();
    } else moveMain(otherSource(mainSource()));
  });
  const retry=$('#retry-watch'),resume=$('#resume-audio');
  function refreshRouteLabel() {
    const route = $('#route');
    route.textContent = lastRoute === 'relay' && relayQuality !== null ? '中继 · 省流' : routeNames[lastRoute] ?? '';
  }
  function setRelayQuality(level) {
    relayQuality = level;
    qualitySelect.disabled = level !== null;
    qualitySelect.title = level !== null ? '恢复直连后应用原画质' : '';
    refreshRouteLabel();
  }
  function qualityRestoredText(mode = qualitySelect.value) {
    return protectionLevel === 'normal' ? `已应用：${qualityNames[mode]}${activeSource === 'camera' ? ' · 目标 30 帧/秒' : ' · 文字清晰优先'}`
      : '服务器负载较高，已临时切换为流畅画质';
  }
  function publishRoute(route,family){
    if(disposed||!watchId)return;
    $('#route').dataset.route=route;
    if(route!==lastRoute||Date.now()-routeSentAt>=12000){
      signal({type:'watch-route',watchId,route,family});
      lastRoute=route;routeSentAt=Date.now();
    }
    refreshRouteLabel();
    if (watchMode === 'call-screen') {
      updateCallScreen();
      if (route === 'relay') problem('教室屏幕无法直连');
      return;
    }
    if (route === 'direct') {
      hadDirect = true;
      directSince ??= Date.now();
      if (!document.hidden && dualSelect.checked && extraAllowed && Date.now() - directSince >= 2000 && video.readyState >= 2 && video.videoWidth) extra.start(watchId, cameraSelect.value);
    } else {
      if (route === 'relay') hadDirect = false;
      directSince = null;
      extra.stop();
    }
  }
  function setSource(value){
    source=value;
    applyLayout();
    qualitySelect.value=savedQuality(value);
    updateSettingsSummary();
  }
  function problem(message){
    if(disposed)return;
    if (watchMode === 'call-screen') {
      const generation = ++connectionGeneration;
      socket?.close();
      socket = null;
      releasePeer();
      later(() => { if (generation === connectionGeneration && watchMode === 'call-screen') connect(); }, 15_000);
      return;
    }
    setWatchStatus(message);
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
  function setWatchStatus(text, live=false) {
    watchStatus.textContent=text;
    watchStatus.toggleAttribute('data-live',live);
  }
  const results = document.querySelector('#message-results');
  const timers = new Set();
  let disposed = false;
  let watchMode = 'normal';
  let socket;
  let peer;
  let watchId;
  let activeProbeId;
  let candidates = [];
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
      publishRoute('direct',probe.family);
      previous?.close();
    },
  });
  function networkChanged() {
    if (watchMode === 'normal' && !document.hidden && peer?.connectionState === 'connected') directProbe.networkChanged(watchId);
  }

  function later(operation, delay) {
    const timer = setTimeout(() => { timers.delete(timer); if (!disposed) operation(); }, delay);
    timers.add(timer);
  }
  function signal(message) {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }
  let backgroundVideoPause = false;
  function updateVisibility() {
    if (callRoute !== null) updateWatchingForCall();
    if (watchId && backgroundVideoPause) {
      signal({type:'watch-visibility', watchId, paused:document.hidden});
    }
    if (document.hidden) { extra.restart(); directProbe.pause(); }
    else if (lastRoute === 'direct') publishRoute(lastRoute);
    lastVideoSample = null;
    updateCaptureButton();
  }
  function releasePeer() {
    directProbe.reset();
    extra.reset();
    activeProbeId = undefined;
    lastRoute=null;
    setRelayQuality(null);
    hadDirect=false;
    directSince=null;
    extraAllowed=false;
    primaryVideoEnded=false;
    backgroundVideoPause=false;
    pendingMicrophone = undefined;
    microphoneSource.hidden = microphoneSource.disabled = true;
    updateSettingsSummary();
    microphoneStatus.textContent = '';
    if(!disposed){$('#route').textContent=''; delete $('#route').dataset.route; resume.hidden=true;}
    peer?.close();
    peer = null;
    video.srcObject = null;
    updateCallScreen();
    updateCaptureButton();
    for (const player of Object.values(audioPlayers)) { player.pause(); player.srcObject = null; }
    streamRoles = {};
    candidates = [];
    watchId = null;
    lastVideoSample = null;
    statistics.textContent = '';
  }
  function failWatch(message) {
    if (watchMode === 'call-screen') return problem(message);
    connectionGeneration++;
    const connection = socket;
    socket = null;
    connection?.close();
    releasePeer();
    problem(message);
  }
  async function playTrack(event, currentPeer) {
    if (disposed || peer !== currentPeer) return;
    const stream = event.streams[0] ?? new MediaStream([event.track]);
    if (event.track.kind === 'video') {
      video.srcObject = stream;
      if (watchMode === 'call-screen') {
        for (const eventName of ['mute', 'unmute', 'ended']) event.track.addEventListener(eventName, updateCallScreen);
      }
      updateCaptureButton();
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
  function bindViewingPeer(currentPeer, onConnected) {
    currentPeer.onicecandidate = ({ candidate }) => {
      if (peer === currentPeer && candidate) signal({ type: 'signal', watchId, probeId: activeProbeId, candidate: candidate.toJSON() });
    };
    currentPeer.ontrack = event => playTrack(event, currentPeer);
    currentPeer.onconnectionstatechange = () => {
      if (disposed || peer !== currentPeer) return;
      const state = currentPeer.connectionState;
      updateCaptureButton();
      if (state === 'connected') {
        onConnected?.();
        recoveryPending = false;
        if (watchMode === 'normal') lastGood = { ...selection };
        restoreOnFailure = false;
        retry.hidden = true;
        setWatchStatus('● 实时连接',true);
        publishRoute('connecting');
      } else if (['failed', 'disconnected'].includes(state)) {
        publishRoute('connecting');
        if (watchMode === 'call-screen') {
          if (state === 'failed') problem('教室屏幕无法直连');
          return;
        }
        directProbe.observe('connecting', watchId);
        if (hadDirect && retry.hidden) {
          setWatchStatus('正在恢复单画面…');
          if (state === 'failed') recoverSingle();
          else later(() => {
            if (peer === currentPeer && currentPeer.connectionState === 'disconnected') recoverSingle();
          }, 3500);
        } else if (state === 'failed') failWatch('画面连接中断');
        else problem('画面连接中断');
      }
    };
  }
  function recoverSingle() {
    if (recoveryPending) return;
    recoveryPending = true;
    connect(true);
  }
  function takeOverSecondary() {
    if (disposed || watchMode !== 'normal' || !primaryVideoEnded || !dual || changeTimer) return;
    const failedSource = activeSource;
    preferredMain = otherSource(activeSource);
    setSource(preferredMain);
    connect(true, {reuseSocket:true, preserveError:failedSource});
  }
  function connect(keepFrame = false, options = {}) {
    if (disposed || watchMode === 'paused') return;
    const generation = ++connectionGeneration;
    const picture = mainVideo();
    if (keepFrame === true && picture.readyState >= 2 && picture.videoWidth) {
      try {
        reconnectingFrame.width = picture.videoWidth;
        reconnectingFrame.height = picture.videoHeight;
        reconnectingFrame.getContext('2d').drawImage(picture, 0, 0);
        reconnectingFrame.hidden = false;
      } catch { clearReconnectingFrame(); }
    } else if (keepFrame !== true) {
      recoveryPending = false;
      clearReconnectingFrame();
    }
    const reuse = options.reuseSocket && socket?.readyState === WebSocket.OPEN;
    if (!reuse) socket?.close();
    releasePeer();
    const carriedError = sourceErrors.get(options.preserveError);
    sourceErrors.clear();
    if (carriedError) sourceErrors.set(options.preserveError, carriedError);
    extraErrorSource = undefined;
    sourceStatus.textContent = carriedError ?? '';
    setWatchStatus(keepFrame === true ? '正在恢复单画面…' : '正在连接学生端…');
    retry.hidden=true;
    const callScreen = watchMode === 'call-screen';
    activeSource = callScreen ? 'screen' : source;
    selection = callScreen ? {source:'screen', systemAudio:false, microphone:false, quality:savedQuality('screen')}
      : {source,cameraId:cameraSelect.value,systemAudio:systemSelect.checked,microphone:microphoneSelect.checked,microphoneId,quality:qualitySelect.value};
    qualityStatus.textContent = '等待学生端确认画质';
    protectionLevel = 'normal';
    const connection = reuse ? socket : new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/socket`);
    socket = connection;
    let processing = Promise.resolve();
    const requestWatch = () => {
      if (!disposed && generation === connectionGeneration) signal({type:'watch',classroomId:classroom.id,media:selection,videoPaused:document.hidden,...(callScreen && {directOnly:true})});
    };
    connection.onopen = requestWatch;
    let connected = false;
    later(() => {
      if (generation === connectionGeneration && socket === connection && !connected &&
          peer?.connectionState !== 'connected') failWatch('连接超时，请检查网络');
    }, 22000);
    connection.onmessage = (event) => {
      processing = processing.then(async () => {
        if (disposed || generation !== connectionGeneration) return;
        const message = JSON.parse(event.data);
        if (message.type === 'watch-start') {
          watchId = message.watchId;
          backgroundVideoPause = message.backgroundVideoPause === true;
          const currentPeer = new RTCPeerConnection({ iceServers: message.iceServers });
          peer = currentPeer;
          publishRoute('connecting');
          bindViewingPeer(currentPeer, () => { connected = true; });
          updateVisibility();
        } else if (message.type === 'watch-extra' || (message.type === 'signal' && message.extraId)) {
          await extra.handle(message);
        } else if (message.type === 'watch-network' && message.watchId === watchId) {
          networkChanged();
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
          if (callScreen) return;
          directProbe.setEnabled(message.directProbe === true);
          const selected = cameraSelect.value;
          cameraSelect.replaceChildren(new Option('默认摄像头', ''));
          for (const camera of message.cameras) cameraSelect.add(new Option(camera.label, camera.id));
          if ([...cameraSelect.options].some((option) => option.value === selected)) cameraSelect.value = selected;
          cameraMode.disabled=!message.cameraAllowed;
          extraAllowed = message.directExtra === true && message.cameraAllowed && (activeSource === 'camera' || message.cameras.length > 0);
          if (!extraAllowed) extra.stop();
          applyLayout();
          microphoneSelect.disabled = !message.microphoneAllowed;
          if (!message.microphoneAllowed) microphoneSelect.checked = false;
          if (!pendingMicrophone && typeof message.activeMicrophone === 'string' && microphoneId !== message.activeMicrophone) {
            microphoneId = message.activeMicrophone;
            microphoneStatus.textContent = '所选麦克风不可用，已使用默认麦克风。';
          }
          microphoneSource.replaceChildren(new Option('默认麦克风', ''));
          for (const item of message.microphones ?? []) if (item.id) microphoneSource.add(new Option(item.label, item.id));
          const currentSource = pendingMicrophone?.requested ?? microphoneId;
          if (currentSource && ![...microphoneSource.options].some(option => option.value === currentSource)) {
            microphoneSource.add(new Option('所选麦克风暂不可用', currentSource));
          }
          microphoneSource.value = currentSource;
          microphoneSource.hidden = !microphoneSelect.checked || !message.microphoneAllowed || !Array.isArray(message.microphones);
          microphoneSource.disabled = microphoneSource.hidden || !!pendingMicrophone;
          updateSettingsSummary();
        } else if (message.type === 'watch-source-error' && message.watchId === watchId && !callScreen) {
          showSourceError(message);
          if (message.extraId) extraErrorSource = message.source;
          if (message.fallback === 'screen') {
            preferredMain = undefined;
            activeSource = selection.source = 'screen';
            setSource('screen');
            selection.quality = qualitySelect.value;
            signal({type:'quality',watchId,quality:selection.quality});
          } else if (!message.extraId && message.reason === 'device-ended' && message.source === activeSource) {
            primaryVideoEnded = true;
            applyLayout();
            takeOverSecondary();
          }
        } else if (message.type === 'microphone-result' && message.watchId === watchId && pendingMicrophone?.requestId === message.requestId) {
          finishMicrophoneSwitch(message.ok);
          if (!message.ok && message.reconnect === true) {
            notify('麦克风切换超时，正在恢复原来的来源。',true);
            recoverSingle();
          }
        } else if (message.type === 'server-protection') {
          protectionLevel = message.level;
          if (relayQuality === null) qualityStatus.textContent = protectionLevel === 'normal' ? '服务器负载已恢复，正在恢复所选画质' : '服务器负载较高，已临时切换为流畅画质';
        } else if (message.type === 'watch-relay-quality' && message.watchId === watchId && !callScreen) {
          setRelayQuality(message.level);
          qualityStatus.textContent = relayQuality === null ? qualityRestoredText()
            : `中继${relayQualityLabels[relayQuality]}，恢复直连后应用原画质`;
        } else if (message.type === 'quality-result' && message.watchId === watchId) {
          if (relayQuality === null) qualityStatus.textContent = message.ok ? qualityRestoredText(message.quality) : '画质切换失败，请重试；原画面保持连接。';
        } else if (message.type === 'watch-end') {
          if (message.watchId !== watchId) return;
          if (callScreen) return problem(message.message);
          if (message.failure === 'camera' && source === 'camera') {
            preferredMain = undefined;
            setSource('screen');
            return recoverSingle();
          }
          if (message.failure === 'connection' && hadDirect) return recoverSingle();
          failWatch(message.message ?? '观看已结束');
        } else if (message.type === 'error') {
          if (!watchId) failWatch(message.message);
          else problem(message.message);
        }
      }).catch((error) => { if (!disposed&&generation===connectionGeneration) problem('连接失败：'+error.message); });
    };
    connection.onclose = () => { if (!disposed && generation === connectionGeneration) failWatch('连接已关闭，请检查网络与权限'); };
    connection.onerror = () => { if (!disposed && generation === connectionGeneration) problem('连接失败，请检查网络与登录状态'); };
    if (reuse) requestWatch();
  }
  function updateCallScreen() {
    const track = video.srcObject?.getVideoTracks()[0];
    const ready = watchMode === 'call-screen' && callRoute === 'direct' &&
      lastRoute === 'direct' && peer?.connectionState === 'connected' && !!track &&
      track.readyState === 'live' && !track.muted && video.readyState >= 2 && video.videoWidth > 0;
    if (ready === callScreenReady) return;
    callScreenReady = ready;
    if (!ready) callScreenMain = false;
    applyLayout();
  }
  function updateWatchingForCall() {
    const mode = callRoute === null ? 'normal' : callRoute === 'direct' && !document.hidden ? 'call-screen' : 'paused';
    if (disposed || mode === watchMode) return;
    watchMode = mode;
    clearTimeout(changeTimer);
    changeTimer = null;
    restoreOnFailure = false;
    if (mode !== 'paused') return connect();
    connectionGeneration++;
    socket?.close();
    socket = null;
    releasePeer();
    clearReconnectingFrame();
    retry.hidden = true;
    qualityStatus.textContent = '';
  }
  function setVideoCallRoute(route) {
    if (callRoute === route) return;
    const corner = ['data-small-left', 'data-small-top'];
    if (callRoute === null) {
      watchCorner = corner.map(attribute => surface.hasAttribute(attribute));
      for (const attribute of corner) surface.removeAttribute(attribute);
    } else if (route === null) {
      for (const [index, attribute] of corner.entries()) surface.toggleAttribute(attribute, watchCorner[index]);
    }
    callRoute = route;
    updateWatchingForCall();
    applyLayout();
  }
  document.querySelector('#retry-watch').onclick = connect;
  function changeMedia(){
    clearTimeout(changeTimer);
    if(!systemSelect.checked)audioPlayers.system.muted=true;
    if(!microphoneSelect.checked){
      audioPlayers.microphone.muted=true;
      microphoneSource.hidden = microphoneSource.disabled = true;
      microphoneStatus.textContent = '';
      sourceErrors.delete('microphone');
      sourceStatus.textContent = [...sourceErrors.values()].join(' · ');
    }
    changeTimer=setTimeout(()=>{
      changeTimer=null;
      restoreOnFailure=!!lastGood;
      connect();
    },240);
  }
  function selectVideo(value) {
    if (dual && !primaryVideoEnded) return moveMain(value);
    if (dual && value === mainSource()) return;
    if (source !== value || primaryVideoEnded) {
      preferredMain = value;
      setSource(value);
      changeMedia();
    }
  }
  screenMode.onclick=()=>selectVideo('screen');
  cameraMode.onclick=()=>selectVideo('camera');
  cameraSelect.onchange=()=>{
    if (source === 'camera') changeMedia();
    else if (dualSelect.checked) extra.restart();
  };
  dualSelect.onchange = () => {
    try { localStorage.setItem('classroom-dual-view', String(dualSelect.checked)); } catch {}
    if (!dualSelect.checked) {
      clearExtraError();
      if (!primaryVideoEnded) extra.restart();
    } else if (lastRoute === 'direct') publishRoute(lastRoute);
  };
  function finishMicrophoneSwitch(ok) {
    if (ok) {
      sourceErrors.delete('microphone');
      sourceStatus.textContent = [...sourceErrors.values()].join(' · ');
      microphoneId = pendingMicrophone.requested;
      selection.microphoneId = microphoneId;
    }
    pendingMicrophone = undefined;
    microphoneSource.value = microphoneId;
    microphoneSource.disabled = microphoneSource.hidden;
    updateSettingsSummary();
    if (microphoneSelect.checked) microphoneStatus.textContent = ok ? '已切换麦克风。' : '麦克风切换失败，请检查设备后重试。';
  }
  microphoneSource.onchange = () => {
    const requested = microphoneSource.value;
    if (!microphoneSelect.checked || changeTimer) { microphoneId = requested; return; }
    if (sourceErrors.has('microphone') && !audioPlayers.microphone.srcObject) {
      microphoneId = requested;
      changeMedia();
      return;
    }
    if (peer?.connectionState !== 'connected' || !audioPlayers.microphone.srcObject) {
      microphoneSource.value = microphoneId;
      microphoneStatus.textContent = '请等教室麦克风连接后再切换。';
      return;
    }
    const requestId = crypto.randomUUID();
    pendingMicrophone = {requestId, requested};
    microphoneSource.disabled = true;
    microphoneStatus.textContent = '正在切换麦克风…';
    signal({type:'watch-microphone', watchId, requestId, microphoneId:requested});
    later(() => { if (pendingMicrophone?.requestId === requestId) finishMicrophoneSwitch(false); }, 15_000);
  };
  systemSelect.onchange=changeMedia;
  microphoneSelect.onchange=()=>{
    if (microphoneSelect.checked) settings.open=true;
    changeMedia();
    updateSettingsSummary();
  };
  qualitySelect.onchange = () => {
    if (relayQuality !== null) return;
    updateSettingsSummary();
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
  function messageStatus(kind, status) {
    if (kind === 'image' && status === 'played') return '已显示';
    if (kind === 'image' && status === 'failed') return '学生端显示失败';
    return statusNames[status] ?? status;
  }
  function showMessage(message, kind, text='') {
    $('#results-pane').hidden=false;
    if (results.querySelector('p')) results.replaceChildren();
    const row = document.createElement('div');
    row.className = 'message-result';
    const label = document.createElement('span');
    label.textContent = `${new Date().toLocaleTimeString('zh-CN')} · ${({voice:'语音',text:'弹幕',image:'截图'})[kind]}`;
    const status = document.createElement('span');
    status.textContent = messageStatus(kind, message.status);
    if(text){const body=document.createElement('b');body.textContent=text;row.append(body);}
    row.append(label, status);
    results.prepend(row);
    while (results.children.length > 20) results.lastElementChild.remove();
    async function poll() {
      if (disposed || !row.isConnected) return;
      try {
        const result = await api(`/messages/${message.id}`);
        if (disposed || !row.isConnected) return;
        status.textContent = messageStatus(kind, result.message.status);
        const state = result.message.status;
        if (['played', 'failed'].includes(state) || (kind === 'text' && state === 'received')) return;
        // A reconnect can deliver an acknowledgement after the initial timeout.
        later(poll, state === 'unknown' ? 30_000 : state === 'received' ? 5000 : 1500);
      } catch (error) {
        if (!disposed) {
          status.textContent = `状态查询中断，${error.message}`;
          if (![401, 403, 404].includes(error.status)) later(poll, 10_000);
        }
      }
    }
    later(poll, 500);
  }
  const disposeComposer = mountMessageComposer(classroom.id, notify, showMessage, draft);
  async function sampleVideo() {
    const currentPeer=peer;
    try {
      if (currentPeer && currentPeer.connectionState === 'connected') {
        const stats = await currentPeer.getStats();
        if (peer === currentPeer && !disposed && peer.connectionState==='connected') {
          const route = selectedRoute(stats);
          publishRoute(route,route === 'direct' ? directFamily(stats) : undefined);
          if (watchMode === 'call-screen') return;
          if (!document.hidden) directProbe.observe(route, watchId);
          const inbound = [...stats.values()].find((entry) => entry.type === 'inbound-rtp' && entry.kind === 'video');
          if (inbound && video.videoWidth) {
            const elapsed = lastVideoSample && inbound.timestamp - lastVideoSample.timestamp;
            const fps = elapsed > 0 ? Math.max(0, (inbound.framesDecoded - lastVideoSample.framesDecoded) * 1000 / elapsed) : inbound.framesPerSecond;
            statistics.textContent = dual
              ? `${viewName[activeSource]} ${video.videoWidth}×${video.videoHeight} · ${viewName[otherSource(activeSource)]} ${extraVideo.videoWidth}×${extraVideo.videoHeight}`
              : `实际画面：${video.videoWidth}×${video.videoHeight} · ${Number.isFinite(fps) ? Math.round(fps) + ' 帧/秒' : '帧率测量中'}`;
            lastVideoSample = inbound;
          }
        }
      }
    } catch {
      if (peer === currentPeer && currentPeer?.connectionState === 'connected') {
        publishRoute('unknown');
        if (watchMode === 'normal' && !document.hidden) directProbe.observe('unknown', watchId);
      }
    } finally {
      if (!disposed) later(sampleVideo, 2000);
    }
  }
  later(sampleVideo, 2000);
  function updateCaptureButton() {
    const picture = mainVideo();
    captureFrame.disabled = disposed || document.hidden || socket?.readyState !== WebSocket.OPEN ||
      peer?.connectionState !== 'connected' || !picture.srcObject || picture.readyState < 2 || !picture.videoWidth;
  }
  function clearReconnectingFrame() {
    reconnectingFrame.hidden = true;
    reconnectingFrame.width = reconnectingFrame.height = 0;
  }
  video.addEventListener('loadeddata', clearReconnectingFrame);
  const pictureEvents = ['loadeddata','playing','emptied','resize'];
  for (const event of pictureEvents) {
    video.addEventListener(event, updateCaptureButton);
    video.addEventListener(event, updateCallScreen);
  }
  captureFrame.onclick = async () => {
    updateCaptureButton();
    if (captureFrame.disabled) return;
    try { await downloadVideoFrame(mainVideo()); }
    catch { if (!disposed) notify('截图保存失败，请重试', true); }
  };
  const disposeImages = mountImageMessage(classroom.id, {onSent:message => showMessage(message, 'image'), notify});
  const disposeCall = mountClassroomCall(classroom.id, setVideoCallRoute);
  const stopNetwork = listenNetwork(networkChanged);
  document.addEventListener('visibilitychange', updateVisibility);
  connect();
  return () => {
    disposed = true;
    disposeImages();
    disposeCall();
    controls.dispose();
    video.removeEventListener('loadeddata', clearReconnectingFrame);
    for (const event of pictureEvents) {
      video.removeEventListener(event, updateCaptureButton);
      video.removeEventListener(event, updateCallScreen);
    }
    clearTimeout(changeTimer);
    connectionGeneration++;
    stopNetwork();
    document.removeEventListener('visibilitychange', updateVisibility);
    socket?.close();
    releasePeer();
    disposeComposer();
    for (const timer of timers) clearTimeout(timer);
  };
}

export function mountMessageComposer(classroomId, notify, showMessage, draft = {}) {
  const form = $('#text-message');
  const recordButton = $('#record-voice');
  const sendVoice = $('#send-voice');
  const preview = $('#voice-preview');
  const durationLabel = $('#record-duration');
  const tabs = [$('#toggle-notes'), $('#text-tab'), $('#image-tab')];
  const path = `/classrooms/${classroomId}/messages`;
  let disposed = false, recording, voice, previewUrl;

  // A response may arrive after switching away and back to this classroom.
  draft.delivered = (message, text, playChime) => {
    showMessage(message, 'text', text);
    if (form.elements.text.value === text && form.elements.playChime.checked === playChime) form.reset();
  };
  form.onsubmit = async event => {
    event.preventDefault();
    event.stopPropagation();
    const button = form.querySelector('button');
    if (button.disabled || disposed) return;
    const text = form.elements.text.value;
    const playChime = form.elements.playChime.checked;
    button.disabled = true;
    try {
      if (!draft.pending || draft.pending.text !== text || draft.pending.playChime !== playChime) {
        draft.pending = {clientMessageId:messageId(), text, playChime};
      }
      const pending = draft.pending;
      const result = await api(path, pending);
      if (draft.pending !== pending) return;
      draft.pending = null;
      if (draft.text === text && draft.playChime === playChime) {
        draft.text = '';
        draft.playChime = false;
      }
      draft.delivered?.(result.message, text, playChime);
    } catch (error) {
      if (!disposed) notify(error.message, true);
    } finally { button.disabled = false; }
  };

  function clearVoice() {
    voice = null;
    sendVoice.disabled = true;
    preview.pause();
    preview.hidden = true;
    preview.removeAttribute('src');
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = null;
  }
  function release(session) {
    clearInterval(session.timer);
    session.stream?.getTracks().forEach(track => track.stop());
    if (session !== recording) return;
    recording = null;
    for (const tab of tabs) tab.disabled = false;
    recordButton.disabled = false;
    recordButton.textContent = '重新录音';
  }
  function stop(session) {
    if (session !== recording || session.recorder?.state !== 'recording') return;
    // Wait for the final data and stop events before accepting a new recording.
    recordButton.disabled = true;
    session.recorder.stop();
  }
  recordButton.onclick = async () => {
    if (disposed || recordButton.disabled) return;
    if (recording) return stop(recording);
    const session = recording = {};
    recordButton.disabled = true;
    for (const tab of tabs) tab.disabled = true;
    preview.pause();
    sendVoice.disabled = true;
    try {
      const id = messageId();
      if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) throw new Error('此浏览器暂不支持录音，请使用支持录音的浏览器并通过 HTTPS 访问。');
      session.stream = await navigator.mediaDevices.getUserMedia({audio:true, video:false});
      if (disposed) return release(session);
      const mimeType = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus'].find(type => MediaRecorder.isTypeSupported(type));
      if (!mimeType) throw new Error('此浏览器没有受支持的录音格式');
      const recorder = session.recorder = new MediaRecorder(session.stream, {mimeType, audioBitsPerSecond:64000});
      const chunks = [];
      recorder.ondataavailable = event => {
        if (recording === session && event.data.size) chunks.push(event.data);
      };
      const interrupted = () => {
        if (recording !== session) return;
        release(session);
        notify('录音中断，请重新录制。', true);
      };
      recorder.onerror = interrupted;
      for (const track of session.stream.getAudioTracks()) track.addEventListener('ended', interrupted, {once:true});
      recorder.onstop = () => {
        if (recording !== session) return;
        release(session);
        const blob = new Blob(chunks, {type:mimeType.split(';')[0]});
        if (!blob.size || blob.size > 5 * 1024 * 1024) return notify('录音为空或超过 5 MB，请重新录制。', true);
        voice = {blob, id};
        previewUrl = URL.createObjectURL(blob);
        preview.src = previewUrl;
        preview.hidden = sendVoice.disabled = false;
      };
      recorder.start();
      clearVoice();
      durationLabel.textContent = '00:00';
      const start = performance.now();
      recordButton.textContent = '停止录音';
      recordButton.disabled = false;
      session.timer = setInterval(() => {
        if (recording !== session) return;
        const seconds = Math.floor((performance.now() - start) / 1000);
        durationLabel.textContent = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
        if (seconds >= 60) stop(session);
      }, 250);
    } catch (error) {
      release(session);
      sendVoice.disabled = !voice;
      if (!disposed) notify(error.message, true);
    }
  };
  sendVoice.onclick = async () => {
    if (disposed || !voice || sendVoice.disabled) return;
    recordButton.disabled = sendVoice.disabled = true;
    preview.pause();
    try {
      const result = await api(path + '/voice', voice.blob, {headers:{'X-Message-Id':voice.id}});
      if (!disposed) { clearVoice(); showMessage(result.message, 'voice'); }
    } catch (error) {
      if (!disposed) notify(`${error.message}。可重试发送同一段录音。`, true);
    } finally {
      if (!disposed) { sendVoice.disabled = !voice; recordButton.disabled = false; }
    }
  };
  return () => {
    disposed = true;
    draft.delivered = null;
    if (recording) {
      const session = recording;
      recording = null;
      if (session.recorder?.state === 'recording') session.recorder.stop();
      release(session);
    }
    clearVoice();
  };
}
