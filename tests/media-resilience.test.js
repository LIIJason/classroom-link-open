import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {chromium} from 'playwright';
import {setup} from './helpers.js';

test('合成采集设备忙、设备断开、连接丢失与多次重连均释放资源，不访问真实硬件',async t=>{
  const {origin}=await setup(t),browser=await chromium.launch({channel:'msedge',headless:true});t.after(()=>browser.close());
  const page=await browser.newPage();
  await page.route('**/public/quality.js',async route=>route.fulfill({contentType:'text/javascript',body:await readFile('public/quality.js','utf8')}));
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
    class Peer{
      constructor(){this.signalingState='stable';this.connectionState='connected';}
      addTrack(track){return {track,getParameters:()=>({encodings:[{}]}),setParameters:async()=>{}};}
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
    const wait=async predicate=>{for(let n=0;n<200;n++){if(predicate())return;await new Promise(r=>setTimeout(r,5));}throw new Error('Synthetic media condition timed out');};
    handle({type:'watch-start',watchId:'busy',iceServers:[],media:{source:'camera',systemAudio:true,microphone:false,quality:'smooth'}});
    await wait(()=>signals.some(signal=>signal.type==='watch-error'&&signal.watchId==='busy'));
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
    const live=allTracks.find(track=>track.readyState==='live');live.dispatchEvent(new Event('ended'));await wait(()=>counts.at(-1)===0);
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
    const finalReleased=allTracks.every(track=>track.readyState==='ended');oscillator.stop();await audio.close();
    return {busyReleased,busyRecorded,sharedStillLive,finalReleased,staleSignals,revokedIndicatorCleared,revokedOffer,opens,finalCount:counts.at(-1)};
  });
  assert.deepEqual(result,{busyReleased:true,busyRecorded:true,sharedStillLive:true,finalReleased:true,staleSignals:false,revokedIndicatorCleared:true,revokedOffer:false,opens:16,finalCount:0});
});
