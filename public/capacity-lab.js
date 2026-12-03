const $ = id => document.getElementById(id);
const fragment = new URLSearchParams(location.hash.slice(1));
const roomId = fragment.get('room'), ticket = fragment.get('ticket');
const storageKey = `capacity-client-${roomId}`;
let client = sessionStorage.getItem(storageKey);
if (!client) { client = crypto.randomUUID(); sessionStorage.setItem(storageKey, client); }
let role, iceServers, joined = false, stopped = false, phase, after = 0, peerEntries = new Map();
let outbound = [], flushing = false, polling, sampling, drawing, expiryTimer, phaseDeadline, stream, audioContext, collecting = false;
let lastSample = new Map(), latest, remoteReports, bothJoined = false, phaseFinished = false, beginPending = false;
let serverOffset = 0;
const history = [];
window.capacityLabState = { joined: false };

async function request(path, body) {
  const response = await fetch(`/capacity-lab/api/rooms/${encodeURIComponent(roomId)}/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Classroom-Request': '1', 'X-Capacity-Ticket': ticket ?? '', 'X-Capacity-Client': client },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.message ?? `请求失败 ${response.status}`);
  return result;
}
const status = text => { $('status').textContent = text; };
function release() {
  clearInterval(drawing); clearTimeout(phaseDeadline);
  for (const entry of peerEntries.values()) entry.peer.close();
  peerEntries.clear(); outbound = []; lastSample.clear();
  for (const track of stream?.getTracks() ?? []) track.stop();
  stream = undefined;
  audioContext?.close().catch(() => {}); audioContext = undefined;
  $('videos').replaceChildren();
}
function fail(error) {
  status(error.message); joined = false; stopped = true;
  clearTimeout(polling); clearTimeout(expiryTimer); clearInterval(sampling); release();
  window.capacityLabState.error = error.message;
}
function enqueue(message) { outbound.push(message); }
async function flush() {
  if (flushing || !outbound.length || !joined || stopped) return;
  flushing = true;
  try {
    const batch = [];
    while (outbound.length && batch.length < 20 && JSON.stringify([...batch, outbound[0]]).length < 48000) batch.push(outbound.shift());
    if (!batch.length) throw new Error('媒体描述过大');
    await request('signals', { messages: batch });
  } finally { flushing = false; }
}
const flushTimer = setInterval(() => flush().catch(fail), 300);
async function source() {
  const canvas = document.createElement('canvas'); canvas.width = 1280; canvas.height = 720;
  $('videos').append(canvas);
  const context = canvas.getContext('2d'); let frame = 0;
  const draw = () => {
    context.fillStyle = '#193b54'; context.fillRect(0, 0, 1280, 720);
    for (let i = 0; i < 30; i++) {
      context.fillStyle = `hsl(${(i * 31 + frame) % 360} 80% 55%)`;
      context.fillRect((i * 97 + frame * 7) % 1280, (i * 53 + frame * 3) % 720, 85, 70);
    }
    context.fillStyle = 'white'; context.font = '32px sans-serif'; context.fillText(`Synthetic · ${frame++}`, 30, 50);
  };
  draw(); drawing = setInterval(draw, 1000 / 30);
  stream = canvas.captureStream(30);
  audioContext = new AudioContext();
  const oscillator = audioContext.createOscillator(); oscillator.frequency.value = 440;
  const gain = audioContext.createGain(); gain.gain.value = 0.01;
  const destination = audioContext.createMediaStreamDestination();
  oscillator.connect(gain).connect(destination); oscillator.start(); await audioContext.resume();
  stream.addTrack(destination.stream.getAudioTracks()[0]);
}
function entryFor(index) {
  if (peerEntries.has(index)) return peerEntries.get(index);
  const phaseServers = iceServers.flatMap(server => {
    const urls = (Array.isArray(server.urls) ? server.urls : [server.urls]).filter(url => {
      if (!url.startsWith('turn:') && !url.startsWith('turns:')) return phase.policy !== 'relay';
      return !phase.transport || phase.transport === 'both' || url.includes(`transport=${phase.transport}`);
    });
    return urls.length ? [{ ...server, urls }] : [];
  });
  const peer = new RTCPeerConnection({ iceServers: phaseServers, iceTransportPolicy: phase.policy });
  const entry = { peer, pending: [], index }; peerEntries.set(index, entry);
  const phaseId = phase.id;
  peer.onicecandidate = event => { if (event.candidate && phase?.id === phaseId && !phaseFinished) enqueue({ type: 'candidate', phaseId, index, candidate: event.candidate.toJSON() }); };
  peer.onicecandidateerror = event => { entry.iceError = event.errorCode; };
  peer.ontrack = event => {
    if (event.track.kind !== 'video') return;
    const video = document.createElement('video'); video.muted = true; video.autoplay = true; video.playsInline = true;
    video.srcObject = event.streams[0] ?? new MediaStream([event.track]); $('videos').append(video);
    video.play().catch(() => { entry.playBlocked = true; });
  };
  return entry;
}
async function setupPhase(next) {
  release(); phase = next; phaseFinished = false; beginPending = false; latest = undefined;
  Object.assign(window.capacityLabState, { phase, finished: false, latest: undefined });
  $('start').disabled = true;
  status(`${role === 'sender' ? '发送' : '接收'}端：正在建立 ${phase.count} 路连接`);
  phaseDeadline = setTimeout(() => finishPhase('建立连接超时，未判定通过').catch(fail), 120000);
  if (role !== 'sender') return;
  await source();
  for (let index = 0; index < phase.count; index++) {
    if (stopped || phaseFinished) break;
    const entry = entryFor(index);
    for (const track of stream.getTracks()) {
      const sender = entry.peer.addTrack(track, stream);
      if (track.kind === 'video') {
        const parameters = sender.getParameters(); parameters.encodings = [{ maxBitrate: 1800000, maxFramerate: 30 }];
        parameters.degradationPreference = phase.preference; await sender.setParameters(parameters);
      }
    }
    await entry.peer.setLocalDescription(await entry.peer.createOffer());
    enqueue({ type: 'offer', phaseId: phase.id, index, description: entry.peer.localDescription.toJSON() });
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}
async function signal(message) {
  if (!phase || message.phaseId !== phase.id || phaseFinished) return;
  const entry = entryFor(message.index);
  if (message.type === 'candidate') {
    if (entry.peer.remoteDescription) await entry.peer.addIceCandidate(message.candidate);
    else entry.pending.push(message.candidate);
    return;
  }
  await entry.peer.setRemoteDescription(message.description);
  for (const candidate of entry.pending.splice(0)) await entry.peer.addIceCandidate(candidate);
  if (message.type === 'offer') {
    await entry.peer.setLocalDescription(await entry.peer.createAnswer());
    enqueue({ type: 'answer', phaseId: phase.id, index: message.index, description: entry.peer.localDescription.toJSON() });
  }
}
async function collect(final = false) {
  if (!phase || collecting || (phaseFinished && !final)) return;
  collecting = true;
  try {
    const rows = [];
    for (const [index, entry] of peerEntries) {
      const stats = await entry.peer.getStats();
      const type = role === 'sender' ? 'outbound-rtp' : 'inbound-rtp';
      const video = [...stats.values()].find(stat => stat.type === type && stat.kind === 'video');
      const audio = [...stats.values()].find(stat => stat.type === type && stat.kind === 'audio');
      const transport = [...stats.values()].find(stat => stat.type === 'transport' && stat.selectedCandidatePairId);
      const pair = stats.get(transport?.selectedCandidatePairId);
      const local = stats.get(pair?.localCandidateId), remote = stats.get(pair?.remoteCandidateId);
      const frames = video?.[role === 'sender' ? 'framesEncoded' : 'framesDecoded'] ?? 0;
      const bytes = video?.[role === 'sender' ? 'bytesSent' : 'bytesReceived'] ?? 0;
      const old = lastSample.get(index);
      const previous = old?.id === video?.id ? old : undefined; const now = performance.now();
      const delta = previous ? (now - previous.at) / 1000 : 0;
      const difference = (field, oldField = field) => typeof video?.[field] === 'number' && typeof previous?.[oldField] === 'number' ? video[field] - previous[oldField] : null;
      const framesDelta = previous ? frames - previous.frames : null;
      const processingField = role === 'sender' ? 'totalEncodeTime' : 'totalDecodeTime';
      const processing = difference(processingField, 'processingTime');
      const emitted = difference('jitterBufferEmittedCount', 'emitted');
      const buffered = difference('jitterBufferDelay', 'buffered');
      const receivedDelta = difference('packetsReceived', 'received');
      const lostDelta = difference('packetsLost', 'lost');
      const lossPercent = receivedDelta !== null && lostDelta !== null && receivedDelta >= 0 && lostDelta >= 0 && receivedDelta + lostDelta > 0 ? +(100 * lostDelta / (receivedDelta + lostDelta)).toFixed(3) : null;
      rows.push({ index, state: entry.peer.connectionState, width: video?.frameWidth ?? 0, height: video?.frameHeight ?? 0,
        fps: delta ? +(Math.max(0, frames - previous.frames) / delta).toFixed(1) : null, frames,
        mbps: delta ? +(Math.max(0, bytes - previous.bytes) * 8 / delta / 1e6).toFixed(3) : null,
        qualityReason: video?.qualityLimitationReason, framesDropped: video?.framesDropped ?? 0, packetsLost: video?.packetsLost ?? 0,
        packetsReceived: video?.packetsReceived ?? null, receivedDelta, lostDelta, lossPercent,
        processingMs: framesDelta > 0 && processing !== null && processing >= 0 ? +(processing * 1000 / framesDelta).toFixed(3) : null,
        jitterMs: typeof video?.jitter === 'number' ? +(video.jitter * 1000).toFixed(3) : null,
        jitterBufferMs: emitted > 0 && buffered !== null && buffered >= 0 ? +(buffered * 1000 / emitted).toFixed(3) : null,
        freezeCount: video?.freezeCount ?? null, totalFreezesDuration: video?.totalFreezesDuration ?? null,
        nackCount: video?.nackCount ?? null, pliCount: video?.pliCount ?? null,
        implementation: video?.decoderImplementation ?? video?.encoderImplementation ?? null,
        processingIntervalMs: delta ? Math.round(delta * 1000) : null,
        audioPackets: audio?.[role === 'sender' ? 'packetsSent' : 'packetsReceived'] ?? 0,
        route: pair ? (local?.candidateType === 'relay' || remote?.candidateType === 'relay' ? 'relay' : 'direct') : 'pending',
        relayProtocol: local?.relayProtocol, rttMs: pair?.currentRoundTripTime === undefined ? null : Math.round(pair.currentRoundTripTime * 1000), iceError: entry.iceError });
      lastSample.set(index, { id: video?.id, at: now, frames, bytes, processingTime: video?.[processingField], emitted: video?.jitterBufferEmittedCount, buffered: video?.jitterBufferDelay, received: video?.packetsReceived, lost: video?.packetsLost });
    }
    latest = { phaseId: phase.id, role, at: Date.now() + serverOffset, hidden: document.hidden, hardwareConcurrency: navigator.hardwareConcurrency, final, rows };
    history.push(latest); if (history.length > 600) history.shift();
    await request('report', latest);
    $('statistics').textContent = rows.map(row => `#${row.index + 1} ${row.state} ${row.width}×${row.height} ${row.fps ?? '—'}帧/秒 ${row.mbps ?? '—'}Mbps ${row.route}/${row.relayProtocol ?? '—'} ${role === 'sender' ? '编码' : '解码'}:${row.processingMs ?? '—'}ms 缓冲:${row.jitterBufferMs ?? '—'}ms RTP新增丢包:${row.lossPercent ?? '—'}%`).join('\n');
    window.capacityLabState = { joined, role, phase, latest, remoteReports, finished: phaseFinished };
  } finally { collecting = false; }
}
async function finishPhase(message = '本档测试已结束，请下载统计；未自动判定容量上限') {
  if (phaseFinished) return;
  await collect(true); phaseFinished = true; release();
  status(message); $('start').disabled = role !== 'sender' || stopped || !bothJoined;
  window.capacityLabState.finished = true;
}
async function poll() {
  try {
    const result = await request(`events?after=${after}`);
    serverOffset = result.serverTime - Date.now();
    bothJoined = result.joined.sender && result.joined.receiver; remoteReports = result.reports;
    $('summary').textContent = `发送端${result.joined.sender ? '已加入' : '未加入'} · 接收端${result.joined.receiver ? '已加入' : '未加入'}${phase?.startedAt ? ` · 剩余 ${Math.max(0, Math.ceil((phase.startedAt + phase.duration * 1000 - Date.now() - serverOffset) / 1000))} 秒` : ''}`;
    for (const event of result.events) {
      if (event.type === 'phase' && phase?.id !== event.phase.id) await setupPhase(event.phase);
      else if (event.type !== 'phase') await signal(event);
      after = event.seq;
    }
    if (result.phase?.id === phase?.id && result.phase?.startedAt && !phase.startedAt) {
      phase.startedAt = result.phase.startedAt; clearTimeout(phaseDeadline);
      status(`正在测量 ${phase.count} 路 · 目标720p30 · ${phase.policy === 'relay' ? `强制中继/${phase.transport ?? 'both'}` : '自动连接，路径以统计为准'}`);
      phaseDeadline = setTimeout(() => finishPhase().catch(fail), Math.max(0, phase.startedAt + phase.duration * 1000 - Date.now() - serverOffset));
    }
    if (role === 'sender' && phase && !phase.startedAt && !phaseFinished && !beginPending
      && ['sender', 'receiver'].every(side => result.reports[side]?.phaseId === phase.id && result.reports[side].rows.length === phase.count && result.reports[side].rows.every(row => row.state === 'connected'))) {
      beginPending = true; await request('begin', {});
    }
    if (result.stopped) { stopped = true; await finishPhase('压测会话已结束'); joined = false; clearInterval(sampling); release(); return; }
    if (!phase || phaseFinished) $('start').disabled = role !== 'sender' || !bothJoined || stopped;
    Object.assign(window.capacityLabState, { joined, role, joinedSides: result.joined, remoteReports, phase });
  } catch (error) { fail(error); return; }
  if (joined) polling = setTimeout(poll, 700);
}
$('join').onclick = async () => {
  $('join').disabled = true;
  try {
    const result = await request('join', {}); role = result.role; iceServers = result.iceServers; joined = true;
    window.capacityLabState = { joined, role };
    $('join').hidden = true; $('controls').hidden = role !== 'sender'; $('stop').hidden = false; $('download').hidden = false;
    status(`${role === 'sender' ? '发送端' : '接收端'}已准备，请保持页面在前台`);
    serverOffset = result.serverTime - Date.now();
    expiryTimer = setTimeout(() => fail(new Error('会话已到期，媒体已停止')), Math.max(0, result.expiresAt - Date.now() - serverOffset));
    sampling = setInterval(() => collect().catch(fail), 2000); await poll();
  } catch (error) { fail(error); }
};
$('start').onclick = async () => {
  $('start').disabled = true;
  try { const result = await request('start', { count: +$('count').value, duration: +$('duration').value, policy: $('policy').value, preference: $('preference').value, transport: $('transport').value }); await setupPhase(result.phase); }
  catch (error) { fail(error); }
};
$('stop').onclick = async () => { try { await request('stop', {}); stopped = true; await finishPhase('压测会话已结束'); joined = false; clearTimeout(polling); clearInterval(sampling); release(); } catch (error) { fail(error); } };
$('download').onclick = () => {
  const url = URL.createObjectURL(new Blob([JSON.stringify({ role, phase, history }, null, 2)], { type: 'application/json' }));
  const anchor = document.createElement('a'); anchor.href = url; anchor.download = `capacity-${role}-${Date.now()}.json`; anchor.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
};
window.addEventListener('pagehide', () => { clearInterval(flushTimer); clearInterval(sampling); clearTimeout(polling); clearTimeout(expiryTimer); release(); });
window.addEventListener('hashchange', () => location.reload());
if (!roomId || !ticket) { $('join').disabled = true; status('请使用管理员创建的限时压测链接'); }
