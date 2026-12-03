// Synthetic media and forced TURN transport tests. Never opens a physical device.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import { createHmac, randomUUID } from 'node:crypto';
import { chromium } from 'playwright';

const environment = parseEnv(await readFile('.data/deploy/server.env', 'utf8'));
const username = `${Math.floor(Date.now() / 1000) + 3600}:capacity-${randomUUID()}`;
const credential = createHmac('sha1', environment.TURN_SECRET).update(username).digest('base64');
const report = { measuredAt: new Date().toISOString(), measurementVersion: 2, synchronizedWorkers: true, origin: `https://${environment.DOMAIN}`, phases: [], scope: 'Synthetic canvas/audio over WebRTC; separately paced data channels over forced TURN. No physical camera, microphone or screen capture.' };
const mediaOnly = process.argv.includes('--media-only');
const transportOnly = process.argv.includes('--transport-only');
const direct = process.argv.includes('--direct');
const fixedResolution = process.argv.includes('--fixed-resolution');
const seconds = Number(process.argv.find(value => value.startsWith('--seconds='))?.slice(10) ?? 30);
if (!Number.isInteger(seconds) || seconds < 5 || seconds > 1800) throw new Error('Seconds must be 5 to 1800');
const mbps = Number(process.argv.find(value => value.startsWith('--mbps='))?.slice(7) ?? 2);
if (!Number.isFinite(mbps) || mbps < 0.1 || mbps > 5) throw new Error('Mbps must be 0.1 to 5');
if (mediaOnly && transportOnly) throw new Error('Choose media-only or transport-only');
const protocol = process.argv.find(value => value.startsWith('--protocol='))?.slice(11) ?? 'udp';
if (!['udp', 'tcp', 'both'].includes(protocol)) throw new Error('Protocol must be udp, tcp or both');
report.protocol = protocol;
report.path = direct ? 'local-direct' : 'public-relay';
report.scope = direct ? 'Local host-candidate synthetic video/audio only; no TURN or WAN traffic.' : report.scope;
report.degradationPreference = fixedResolution ? 'maintain-resolution' : 'balanced';
const workersArgument = process.argv.find(value => value.startsWith('--workers='));
const workerCount = workersArgument ? Number(workersArgument.slice(10)) : 1;
if (!Number.isInteger(workerCount) || workerCount < 1 || workerCount > 20) throw new Error('Workers must be 1 to 20');
const countsArgument = process.argv.find(value => value.startsWith('--counts='));
const counts = countsArgument ? countsArgument.slice(9).split(',').map(Number) : [1, 5, 10];
if (counts.some(count => !Number.isInteger(count) || count < 1 || count > 100)) throw new Error('Counts must be integers from 1 to 100');
const reportPath = `.data/qa/capacity-${Date.now()}-${report.path}-${protocol}.json`;
console.log(`REPORT ${reportPath}`);
const defaultRouteOnly = process.argv.includes('--default-route-only');
report.defaultRouteOnly = defaultRouteOnly;
const browser = await chromium.launch({ channel: 'msedge', headless: true, args: defaultRouteOnly ? ['--force-webrtc-ip-handling-policy=default_public_interface_only'] : [] });
await mkdir('.data/qa', { recursive: true });
const livePath=reportPath.replace('.json','-live.json');
const live={startedAt:Date.now(),scope:'Same-computer synthetic sender/receiver; public relay path; NOT independent school capacity.',samples:[]};
let liveWrite=Promise.resolve();
try {
  let phaseReady;
  const pages = await Promise.all(Array.from({ length: workerCount }, async () => {
    const page = await browser.newPage();
    await page.exposeFunction('capacityReady', () => phaseReady());
    await page.exposeFunction('capacitySample',sample=>{live.samples.push(sample);liveWrite=liveWrite.then(()=>writeFile(livePath,JSON.stringify(live))).catch(()=>{});});
    if (!direct) await page.goto(`${report.origin}/api/health`, { waitUntil: 'domcontentloaded' });
    return page;
  }));
  for (const configuration of [
    ...(transportOnly ? [] : counts.map(count => ({ mode: 'media', count, seconds, mbps }))),
    ...(mediaOnly ? [] : (transportOnly ? counts : [10, 25, 50, 100]).map(count => ({ mode: 'transport', count, seconds, mbps }))),
  ]) {
    console.log(`START ${JSON.stringify(configuration)}`);
    if (!direct) {
      const health = await fetch(`${report.origin}/api/health`, { signal: AbortSignal.timeout(5000) });
      if (!health.ok) throw new Error('Platform health check failed; stopping load');
    }
    const activeWorkers = Math.min(workerCount, configuration.count);
    const readyWorkers = [];
    phaseReady = () => new Promise(resolve => {
      readyWorkers.push(resolve);
      if (readyWorkers.length === activeWorkers) for (const ready of readyWorkers) ready();
    });
    const runWorker = (page, workerConfiguration) => page.evaluate(async ({ host, username, credential, configuration, protocol, direct, fixedResolution }) => {
      const { count, mode, seconds, mbps } = configuration;
      const peers = [], channels = [], videos = [], errors = [];
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      const protocols = protocol === 'both' ? ['udp', 'tcp'] : [protocol];
      const iceServers = direct ? [] : [{ urls: protocols.map(protocol => `turn:${host}:3478?transport=${protocol}`), username, credential }];
      const canvas = document.createElement('canvas');
      canvas.width = 1280; canvas.height = 720;
      const ctx = canvas.getContext('2d');
      let frame = 0;
      const draw = setInterval(() => {
        ctx.fillStyle = '#193b54'; ctx.fillRect(0, 0, 1280, 720);
        for (let i = 0; i < 60; i++) {
          ctx.fillStyle = `hsl(${(i * 31 + frame) % 360} 80% 55%)`;
          ctx.fillRect((i * 97 + frame * 9) % 1280, (i * 53 + frame * 3) % 720, 85, 70);
        }
        ctx.fillStyle = 'white'; ctx.font = '32px sans-serif'; ctx.fillText(`Synthetic classroom ${frame++}`, 30, 50);
      }, 1000 / 30);
      const stream = canvas.captureStream(30);
      const audio = new AudioContext();
      const oscillator = audio.createOscillator();
      const gain = audio.createGain(); gain.gain.value = 0.02;
      const destination = audio.createMediaStreamDestination();
      oscillator.connect(gain).connect(destination); oscillator.start(); await audio.resume();
      stream.addTrack(destination.stream.getAudioTracks()[0]);
      let tick, sampling;
      const watchdog = setTimeout(() => { for (const peer of peers) peer.close(); }, (seconds + 120) * 1000);
      let receivedBytes = 0, sentBytes = 0, maxBuffered = 0, timerWorstMs = 0;
      const samples = [];
      const started = performance.now();
      async function snapshot() {
        let bytes = 0, frames = 0, lost = 0, packets = 0, audioPackets = 0;
        const rtt = [], relayPairs = [], videoFrames = [], resolutions = [], qualityReasons = [], candidateTypes = [],streamRows=[];
        for (let i = 0; i < peers.length; i += 2) {
          for (const stat of (await peers[i].getStats()).values()) {
            if (stat.type === 'outbound-rtp' && stat.kind === 'video') qualityReasons.push(stat.qualityLimitationReason ?? 'unknown');
          }
          const stats = await peers[i + 1].getStats();
          const values=[...stats.values()],videoStat=values.find(s=>s.type==='inbound-rtp'&&s.kind==='video'),audioStat=values.find(s=>s.type==='inbound-rtp'&&s.kind==='audio');
          streamRows.push({index:i/2,state:peers[i+1].connectionState,width:videoStat?.frameWidth??0,height:videoStat?.frameHeight??0,frames:videoStat?.framesDecoded??0,audioPackets:audioStat?.packetsReceived??0,freezeCount:videoStat?.freezeCount??null,freezeSeconds:videoStat?.totalFreezesDuration??null,lost:videoStat?.packetsLost??null,received:videoStat?.packetsReceived??null});
          for (const stat of stats.values()) {
            if (stat.type === 'inbound-rtp') {
              bytes += stat.bytesReceived ?? 0; lost += stat.packetsLost ?? 0; packets += stat.packetsReceived ?? 0;
              if (stat.kind === 'video') {
                frames += stat.framesDecoded ?? 0; videoFrames.push(stat.framesDecoded ?? 0);
                resolutions.push({ width: stat.frameWidth, height: stat.frameHeight });
              }
              if (stat.kind === 'audio') audioPackets += stat.packetsReceived ?? 0;
            }
            if (stat.type === 'transport' && stat.selectedCandidatePairId) {
              const pair = stats.get(stat.selectedCandidatePairId);
              relayPairs.push(stats.get(pair?.localCandidateId)?.candidateType === 'relay' && stats.get(pair?.remoteCandidateId)?.candidateType === 'relay');
              candidateTypes.push({ local: stats.get(pair?.localCandidateId)?.candidateType, remote: stats.get(pair?.remoteCandidateId)?.candidateType, relayProtocol: stats.get(pair?.localCandidateId)?.relayProtocol });
              if (pair?.currentRoundTripTime !== undefined) rtt.push(pair.currentRoundTripTime * 1000);
            }
          }
        }
        return { time: performance.now(), bytes, frames, lost, packets, audioPackets, relayPairs, rtt, videoFrames, resolutions, qualityReasons, candidateTypes,streamRows };
      }
      try {
        for (let index = 0; index < count; index++) {
          const first = new RTCPeerConnection({ iceServers, iceTransportPolicy: direct ? 'all' : 'relay' });
          const second = new RTCPeerConnection({ iceServers, iceTransportPolicy: direct ? 'all' : 'relay' });
          peers.push(first, second);
          for (const peer of [first, second]) peer.onicecandidateerror = event => {
            const error = `ICE ${event.errorCode}: ${event.errorText}`;
            if (!errors.includes(error)) errors.push(error);
          };
          const pending = [[], []];
          for (const [source, target, queue] of [[first, second, pending[1]], [second, first, pending[0]]]) {
            source.onicecandidate = event => {
              if (!event.candidate) return;
              if (target.remoteDescription) target.addIceCandidate(event.candidate).catch(e => errors.push(e.message));
              else queue.push(event.candidate);
            };
          }
          if (mode === 'media') {
            for (const track of stream.getTracks()) {
              const sender = first.addTrack(track, stream);
              if (track.kind === 'video') {
                const parameters = sender.getParameters();
                parameters.encodings = [{ maxBitrate: mbps * 1e6, maxFramerate: 30 }];
                parameters.degradationPreference = fixedResolution ? 'maintain-resolution' : 'balanced';
                await sender.setParameters(parameters);
              }
            }
            second.ontrack = event => {
              if (event.track.kind !== 'video') return;
              const video = document.createElement('video'); video.muted = true; video.autoplay = true;
              video.srcObject = event.streams[0]; document.body.append(video); videos.push(video);
              video.play().catch(e => errors.push(e.message));
            };
          } else {
            const channel = first.createDataChannel('capacity', { ordered: false, maxRetransmits: 0 });
            channels.push(channel);
            second.ondatachannel = event => { event.channel.onmessage = message => { receivedBytes += message.data.byteLength; }; };
          }
          await first.setLocalDescription(await first.createOffer());
          await second.setRemoteDescription(first.localDescription);
          for (const candidate of pending[1].splice(0)) await second.addIceCandidate(candidate);
          await second.setLocalDescription(await second.createAnswer());
          await first.setRemoteDescription(second.localDescription);
          for (const candidate of pending[0].splice(0)) await first.addIceCandidate(candidate);
          await sleep(30);
        }
        const deadline = performance.now() + 30000;
        while (peers.some(peer => peer.connectionState !== 'connected') || channels.some(channel => channel.readyState !== 'open')) {
          if (performance.now() > deadline) throw new Error(`Connections ready ${peers.filter(p => p.connectionState === 'connected').length}/${peers.length}`);
          await sleep(200);
        }
        let barrierTimeout;
        try {
          await Promise.race([window.capacityReady(), new Promise((_, reject) => {
            barrierTimeout = setTimeout(() => reject(new Error('Workers did not become ready together')), 45000);
          })]);
        } finally { clearTimeout(barrierTimeout); }
        await sleep(2000);
        const before = await snapshot();
        let previous = performance.now();
        const payload = new Uint8Array(Math.round(mbps * 1e6 / 8 / 50));
        tick = setInterval(() => {
          const now = performance.now(); timerWorstMs = Math.max(timerWorstMs, now - previous); previous = now;
          for (const channel of channels) {
            maxBuffered = Math.max(maxBuffered, channel.bufferedAmount);
            if (channel.readyState === 'open' && channel.bufferedAmount < 256 * 1024) { channel.send(payload); sentBytes += payload.byteLength; }
          }
        }, 20);
        let samplingBusy=false,lastVideoSample=before;
        sampling = setInterval(async () => {
          if(samplingBusy)return;samplingBusy=true;
          try {
            const current=await snapshot(),duration=(current.time-lastVideoSample.time)/1000;
            const sample={at:Date.now(),mode,count,elapsedSeconds:(current.time-before.time)/1000,allRelay:current.relayPairs.length>=count&&current.relayPairs.every(Boolean),rows:current.streamRows.map(row=>({...row,fps:(row.frames-(lastVideoSample.streamRows.find(old=>old.index===row.index)?.frames??row.frames))/duration}))};
            samples.push(sample);lastVideoSample=current;await window.capacitySample(sample);
          }finally{samplingBusy=false;}
        },5000);
        await sleep(seconds * 1000);
        clearInterval(tick); await sleep(1000);
        const after = await snapshot();
        const duration = (after.time - before.time) / 1000;
        const receivedMbps = (mode === 'media' ? after.bytes - before.bytes : receivedBytes) * 8 / duration / 1e6;
        return { ...configuration, durationSeconds: duration, setupSeconds: (before.time - started) / 1000,
          connectedPeers: peers.filter(peer => peer.connectionState === 'connected').length,
          expectedPeers: count * 2, allSelectedPairsRelay: after.relayPairs.length >= count && after.relayPairs.every(Boolean),
          receivedMbps, offeredMbps: count * mbps, sentBytes, receivedBytes, maxBuffered, timerWorstMs,
          averageFpsPerStream: (after.frames - before.frames) / duration / count,
          minimumFpsPerStream: mode === 'media' ? Math.min(...after.videoFrames.map((frames, index) => (frames - (before.videoFrames[index] ?? 0)) / duration)) : null,
          resolutions: after.resolutions,
          qualityReasons: after.qualityReasons,
          candidateTypes: after.candidateTypes,
          audioPackets: after.audioPackets - before.audioPackets,
          packetsLost: after.lost - before.lost, packetsReceived: after.packets - before.packets,
          rttMaxMs: Math.max(0, ...after.rtt), errors, samples };
      } catch (error) { return { ...configuration, error: error.message, errors, states: peers.reduce((states, peer) => ({ ...states, [peer.connectionState]: (states[peer.connectionState] ?? 0) + 1 }), {}), connectedPeers: peers.filter(peer => peer.connectionState === 'connected').length }; }
      finally {
        clearTimeout(watchdog); clearInterval(tick); clearInterval(sampling); clearInterval(draw);
        for (const peer of peers) peer.close();
        for (const track of stream.getTracks()) track.stop();
        for (const video of videos) video.remove();
        oscillator.stop(); await audio.close();
      }
    }, { host: environment.TURN_PUBLIC_IP, username, credential, configuration: workerConfiguration, protocol, direct, fixedResolution });
    const results = await Promise.all(pages.slice(0, activeWorkers).map((page, index) => runWorker(page, {
      ...configuration, count: Math.floor(configuration.count / activeWorkers) + (index < configuration.count % activeWorkers ? 1 : 0),
    })));
    const sum = key => results.reduce((sum, result) => sum + (result[key] ?? 0), 0);
    const result = activeWorkers === 1 ? results[0] : {
      ...configuration, workers: activeWorkers, connectedPeers: sum('connectedPeers'), expectedPeers: configuration.count * 2,
      allSelectedPairsRelay: results.every(result => result.allSelectedPairsRelay),
      receivedMbps: sum('receivedMbps'), offeredMbps: configuration.count * configuration.mbps,
      averageFpsPerStream: results.reduce((sum, result) => sum + (result.averageFpsPerStream ?? 0) * result.count, 0) / configuration.count,
      minimumFpsPerStream: Math.min(...results.map(result => result.minimumFpsPerStream ?? 0)),
      audioPackets: sum('audioPackets'), packetsLost: sum('packetsLost'), packetsReceived: sum('packetsReceived'),
      errors: results.flatMap(result => result.errors ?? []), ...(results.some(result => result.error) ? { error: 'One or more workers failed' } : {}),
      workerResults: results,
    };
    if (configuration.mode === 'media') {
      const resolutions = (result.workerResults ?? [result]).flatMap(worker => worker.resolutions ?? []);
      result.mediaTargetMet = resolutions.length === configuration.count
        && resolutions.every(resolution => resolution.width >= 1280 && resolution.height >= 720)
        && result.averageFpsPerStream >= 25 && result.minimumFpsPerStream >= 20;
      const intervals=(result.workerResults??[result]).flatMap(worker=>worker.samples??[]);
      const freezeIncrements=intervals.some(sample=>sample.rows?.some(row=>Number.isFinite(row.freezeCount)&&row.freezeCount>0));
      const lowIntervals=intervals.some(sample=>sample.rows?.some(row=>!Number.isFinite(row.fps)||row.fps<20||row.width<1280||row.height<720));
      result.intervalQualityMet=intervals.length>0&&!freezeIncrements&&!lowIntervals;
      result.mediaTargetMet=result.mediaTargetMet&&result.intervalQualityMet;
    }
    report.phases.push(result);
    await writeFile(reportPath, JSON.stringify(report, null, 2));
    const { workerResults, samples, resolutions, qualityReasons, candidateTypes, ...printable } = result;
    const qualityReasonCounts = (workerResults ?? [result]).flatMap(worker => worker.qualityReasons ?? []).reduce((counts, reason) => {
      counts[reason] = (counts[reason] ?? 0) + 1; return counts;
    }, {});
    const resolutionCounts = (workerResults ?? [result]).flatMap(worker => worker.resolutions ?? []).reduce((counts, resolution) => {
      const key = `${resolution.width}x${resolution.height}`; counts[key] = (counts[key] ?? 0) + 1; return counts;
    }, {});
    console.log(JSON.stringify({ ...printable, resolutionCounts, qualityReasonCounts }));
    if (result.error || result.connectedPeers !== result.expectedPeers || (!direct && !result.allSelectedPairsRelay)) break;
    if (configuration.mode === 'media' && !result.mediaTargetMet) {
      console.log('STOP: requested resolution or frame-rate target was not met; avoid increasing load'); break;
    }
    if (configuration.mode === 'transport' && result.receivedMbps < configuration.count * configuration.mbps * 0.7) {
      console.log('STOP: achieved less than 70% of target; avoid increasing load'); break;
    }
  }
} catch (error) {
  report.failure = { name: error.name, message: error.message };
  await writeFile(reportPath, JSON.stringify(report, null, 2));
  throw error;
} finally { await browser.close(); await liveWrite; }
