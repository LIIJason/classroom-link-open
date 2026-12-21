import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {chromium} from 'playwright';
import {setup} from './helpers.js';

test('合成采集设备忙、设备断开、连接丢失与多次重连均释放资源，不访问真实硬件',async t=>{
  const {origin}=await setup(t),browser=await chromium.launch({channel:'msedge',headless:true});t.after(()=>browser.close());
  const page=await browser.newPage();
  await page.route('**/public/route-retry.js',async route=>route.fulfill({contentType:'text/javascript',body:await readFile('public/route-retry.js','utf8')}));
  await page.route('**/public/quality.js',async route=>route.fulfill({contentType:'text/javascript',body:await readFile('public/quality.js','utf8')}));
  await page.route('**/public/watch-route.js',async route=>route.fulfill({contentType:'text/javascript',body:await readFile('public/watch-route.js','utf8')}));
  const source=await readFile('student/media.js','utf8');await page.route('**/student/media.js',route=>route.fulfill({contentType:'text/javascript',body:source}));
  await page.goto(origin);
  const result=await page.evaluate(async()=>{
    const allTracks=[],signals=[],counts=[];let handle,lost,opens=0,failCamera=true,pendingPermissions,pendingCamera;
    const audio=new AudioContext(),oscillator=audio.createOscillator(),destination=audio.createMediaStreamDestination();oscillator.connect(destination);oscillator.start();
    const display=async()=>{opens++;const canvas=document.createElement('canvas');canvas.width=1280;canvas.height=720;canvas.getContext('2d').fillRect(0,0,100,100);const stream=canvas.captureStream(30);stream.addTrack(destination.stream.getAudioTracks()[0].clone());allTracks.push(...stream.getTracks());return stream;};
    Object.defineProperty(navigator,'mediaDevices',{value:{enumerateDevices:async()=>[{kind:'videoinput',deviceId:'fake-camera',label:'Synthetic'}],getDisplayMedia:display,getUserMedia:async()=>{
      if(failCamera)throw new DOMException('synthetic busy','NotReadableError');
      if(pendingCamera){
        const pending=pendingCamera;
        pendingCamera=null;
        await pending.promise;
      }
      return display();
    },addEventListener(){}}});
    const createdPeers=[];
    class Peer{
      senders=[];
      constructor(){this.signalingState='stable';this.connectionState='connected';createdPeers.push(this);}
      addTrack(track){
        const sender={track,getParameters:()=>({encodings:[{}]}),setParameters:async()=>{},async replaceTrack(next){this.track=next;}};
        this.senders.push(sender);
        return sender;
      }
      async createOffer(){return {type:'offer',sdp:'synthetic'};}
      async setLocalDescription(value){this.localDescription={toJSON:()=>value};}
      close(){this.signalingState='closed';this.connectionState='closed';}
    }
    window.RTCPeerConnection=Peer;
    const bridge={command:async(name,value)=>{
      if(name==='diagnostics')signals.push({type:'diagnostics',...value});
      if(name==='media-permissions' && pendingPermissions){
        const pending=pendingPermissions;
        pendingPermissions=null;
        return pending.promise;
      }
      return {camera:true,microphone:true};
    },signal:value=>signals.push(value),sharingState:value=>counts.push(value.count),onSignal:callback=>handle=callback,onConnectionLost:callback=>lost=callback};
    const {createMediaSharing}=await import('/student/media.js');createMediaSharing(bridge,()=>{});
    const wait=async predicate=>{for(let n=0;n<600;n++){if(predicate())return;await new Promise(r=>setTimeout(r,5));}throw new Error('Synthetic media condition timed out');};
    handle({type:'watch-start',watchId:'busy',iceServers:[],media:{source:'camera',systemAudio:true,microphone:false,quality:'smooth'}});
    await wait(()=>signals.some(signal=>signal.type==='signal'&&signal.watchId==='busy'));
    const busyFallback=signals.some(signal=>signal.type==='watch-source-error'&&signal.watchId==='busy'&&signal.fallback==='screen');
    handle({type:'watch-end',watchId:'busy'});
    await wait(()=>allTracks.every(track=>track.readyState==='ended'));
    const busyReleased=allTracks.every(track=>track.readyState==='ended');
    const busyRecorded=signals.some(signal=>signal.type==='diagnostics'&&signal.lastError==='device-busy');
    failCamera=false;
    for(let n=0;n<12;n++){
      const id='repeat-'+n;handle({type:'watch-start',watchId:id,iceServers:[],media:{source:'screen',systemAudio:true,microphone:false,quality:'smooth'}});
      await wait(()=>signals.some(signal=>signal.type==='signal'&&signal.watchId===id));lost();await wait(()=>counts.at(-1)===0);
    }
    for(const id of ['shared-1','shared-2'])handle({type:'watch-start',watchId:id,iceServers:[],media:{source:'screen',systemAudio:true,microphone:false,quality:'smooth'}});
    await wait(()=>signals.some(signal=>signal.type==='signal'&&signal.watchId==='shared-2'));
    handle({type:'watch-end',watchId:'shared-1'});await wait(()=>counts.at(-1)===1);const sharedStillLive=allTracks.some(track=>track.readyState==='live');
    const live=allTracks.find(track=>track.kind==='video'&&track.readyState==='live');
    live.stop();
    live.dispatchEvent(new Event('ended'));
    assertAudioContinues();
    function assertAudioContinues() {
      if (counts.at(-1)!==1 || !allTracks.some(track=>track.kind==='audio'&&track.readyState==='live')) throw new Error('A failed camera must not stop active audio');
    }
    handle({type:'watch-end',watchId:'shared-2'});
    await wait(()=>counts.at(-1)===0);
    const startScreen = watchId => handle({type:'watch-start',watchId,iceServers:[],media:{source:'screen',systemAudio:true,microphone:false,quality:'smooth'}});
    const blocked = Promise.withResolvers();
    pendingPermissions = blocked;
    startScreen('pending-at-disconnect');
    await wait(() => pendingPermissions === null);
    startScreen('queued-at-disconnect');
    lost();
    startScreen('after-reconnect');
    try {
      await wait(() => signals.some(signal => signal.type === 'signal' && signal.watchId === 'after-reconnect'));
    } finally {
      blocked.resolve({camera:true,microphone:true});
    }
    await new Promise(resolve => setTimeout(resolve, 0));
    const staleSignals = signals.some(signal => signal.watchId?.endsWith('-at-disconnect'));
    lost();
    await wait(() => allTracks.every(track => track.readyState === 'ended'));
    const revokedCapture = Promise.withResolvers();
    pendingCamera = revokedCapture;
    handle({type:'watch-start',watchId:'revoked-while-capturing',iceServers:[],media:{source:'camera',systemAudio:false,microphone:false,quality:'smooth'}});
    await wait(() => pendingCamera === null);
    handle({type:'watch-end',watchId:'revoked-while-capturing'});
    const revokedIndicatorCleared = counts.at(-1) === 0;
    revokedCapture.resolve();
    await wait(() => opens === 16 && allTracks.every(track => track.readyState === 'ended'));
    const revokedOffer = signals.some(signal => signal.type === 'signal' && signal.watchId === 'revoked-while-capturing');
    const stuck = Promise.withResolvers();
    pendingPermissions = stuck;
    startScreen('stalled');
    await wait(() => pendingPermissions === null);
    startScreen('independent');
    await wait(() => signals.some(s => s.type === 'signal' && s.watchId === 'independent'));
    handle({type:'watch-end', watchId:'stalled'});
    handle({type:'watch-end', watchId:'independent'});
    stuck.resolve({camera:true,microphone:true});
    await wait(() => allTracks.every(track => track.readyState === 'ended'));
    if (signals.some(s => s.watchId === 'stalled')) throw Error('Cancelled watch sent stale messages');

    navigator.mediaDevices.enumerateDevices = () => new Promise(() => {});
    startScreen('no-inventory');
    await wait(() => signals.some(s => s.type === 'signal' && s.watchId === 'no-inventory'));
    handle({type:'watch-end',watchId:'no-inventory'});
    await wait(() => allTracks.every(track => track.readyState === 'ended'));
    if (!signals.some(s => s.type === 'diagnostics' && s.timeoutStage === 'inventory')) throw Error('Missing inventory timeout');
    navigator.mediaDevices.enumerateDevices = async () => [];

    const stalledCamera = Promise.withResolvers();
    pendingCamera = stalledCamera;
    const originalTimeout = window.setTimeout;
    window.setTimeout = (fn,ms,...args) => originalTimeout(fn,ms === 15000 ? 80 : ms,...args);
    handle({type:'watch-start',watchId:'timeout',iceServers:[],media:{source:'camera'}});
    await wait(() => signals.some(s => s.type === 'watch-error' && s.watchId === 'timeout' && s.failure === 'timeout'));
    window.setTimeout = originalTimeout;
    if (counts.at(-1) !== 0) throw Error('Timeout left an active viewer');
    if (!signals.some(s => s.type === 'diagnostics' && s.timeoutStage === 'camera')) throw Error('Missing camera timeout');
    handle({type:'watch-start',watchId:'retry',iceServers:[],media:{source:'camera'}});
    await wait(() => signals.some(s => s.type === 'signal' && s.watchId === 'retry'));
    handle({type:'watch-end',watchId:'retry'});
    stalledCamera.resolve();
    await wait(() => opens === 20 && allTracks.every(track => track.readyState === 'ended'));
    if (signals.some(s => s.type === 'signal' && s.watchId === 'timeout')) throw Error('Late offer after timeout');
    handle({type:'watch-start',watchId:'switch-during-probe',iceServers:[],media:{source:'screen',systemAudio:false,microphone:true}});
    await wait(()=>signals.some(s=>s.type==='signal' && s.watchId==='switch-during-probe'));
    const originalPeer=createdPeers.at(-1);
    handle({type:'watch-probe',action:'start',watchId:'switch-during-probe',probeId:'probe',iceServers:[]});
    await wait(()=>signals.some(s=>s.type==='signal' && s.probeId==='probe'));
    const probePeer=createdPeers.at(-1);
    const originalMic=probePeer.senders.find(sender=>sender.track.kind==='audio').track;
    const requestedMic=Promise.withResolvers();
    pendingCamera=requestedMic;
    handle({type:'watch-microphone',watchId:'switch-during-probe',requestId:'switch',microphoneId:'another'});
    await wait(()=>pendingCamera===null);
    requestedMic.resolve();
    await wait(()=>opens===23);
    await new Promise(resolve=>setTimeout(resolve,30));
    if (probePeer.connectionState==='closed' || signals.some(s=>s.type==='watch-microphone' && s.requestId==='switch')) {
      throw Error('Microphone switch interfered with an outstanding direct probe');
    }
    handle({type:'watch-probe',action:'promote',watchId:'switch-during-probe',probeId:'probe'});
    await wait(()=>signals.some(s=>s.type==='watch-microphone' && s.requestId==='switch' && s.ok));
    if (originalPeer.connectionState!=='closed' || probePeer.connectionState!=='connected' ||
      probePeer.senders.find(sender=>sender.track.kind==='audio').track===originalMic) throw Error('Microphone did not switch on the promoted peer');
    handle({type:'watch-end',watchId:'switch-during-probe'});
    await wait(()=>allTracks.every(track=>track.readyState==='ended'));
    const finalReleased=allTracks.every(track=>track.readyState==='ended');oscillator.stop();await audio.close();
    return {busyFallback,busyReleased,busyRecorded,sharedStillLive,finalReleased,staleSignals,revokedIndicatorCleared,revokedOffer,opens,finalCount:counts.at(-1)};
  });
  assert.deepEqual(result,{busyFallback:true,busyReleased:true,busyRecorded:true,sharedStillLive:true,finalReleased:true,staleSignals:false,revokedIndicatorCleared:true,revokedOffer:false,opens:23,finalCount:0});
});
