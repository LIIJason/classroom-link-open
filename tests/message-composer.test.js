import test from 'node:test';
import assert from 'node:assert/strict';
import {mountMessageComposer} from '../public/classroom.js';

function setup(t, cryptoProvider) {
  const controls = {}, recorders = [], requests = [], results = [], errors = [];
  const element = id => controls[id] ??= {pause(){}, removeAttribute(){}};
  const form = element('#text-message');
  const text = {value:'上课'}, chime = {checked:false};
  form.elements = {text, playChime:chime};
  form.querySelector = () => element('submit');
  form.reset = () => { text.value = ''; chime.checked = false; };
  class Recorder {
    static isTypeSupported() { return true; }
    constructor(stream) { this.track = stream.getTracks()[0]; recorders.push(this); }
    start() { this.state = 'recording'; }
    stop() { this.state = 'inactive'; }
    finish(data) { this.ondataavailable({data:new Blob([data])}); this.onstop(); }
  }
  const globals = {
    ...(cryptoProvider && {crypto:cryptoProvider}),
    document:{querySelector:element}, window:{MediaRecorder:Recorder}, MediaRecorder:Recorder,
    navigator:{mediaDevices:{async getUserMedia() {
      const track = new EventTarget();
      track.stop = () => { track.stopped = true; };
      return {getTracks:()=>[track], getAudioTracks:()=>[track]};
    }}},
    async fetch(url, options) {
      const id = options.headers['X-Message-Id'] ?? JSON.parse(options.body).clientMessageId;
      requests.push({id, body:options.body});
      if (requests.length === 1) throw new Error('响应丢失');
      return {ok:true, json:async()=>({message:{id}})};
    },
  };
  for (const [key,value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{value,configurable:true});
    t.after(()=>{ if (original) Object.defineProperty(globalThis,key,original); else delete globalThis[key]; });
  }
  const draft = {};
  const mount = () => mountMessageComposer('demo', error=>errors.push(error), message=>results.push(message), draft);
  const dispose = mount();
  t.after(dispose);
  return {recorders, requests, results, errors, text, chime, dispose, mount,
    record:element('#record-voice'), send:element('#send-voice'), preview:element('#voice-preview'),
    submit:()=>form.onsubmit({preventDefault(){},stopPropagation(){}})};
}

test('停止后等待收尾，旧回调不影响重录，语音重试沿用编号', async t => {
  const {record, recorders, send, requests, results} = setup(t);
  await record.onclick();
  await record.onclick();
  assert.equal(record.disabled,true);
  await record.onclick();
  assert.equal(recorders.length,1);
  recorders[0].finish('first');
  await record.onclick();
  recorders[0].finish('late');
  assert.equal(send.disabled,true);
  assert.ok(!recorders[1].track.stopped);
  await record.onclick();
  recorders[1].finish('second');
  await send.onclick();
  assert.equal(send.disabled,false);
  await send.onclick();
  assert.equal(await requests[1].body.text(),'second');
  assert.ok(requests[0].id);
  assert.equal(requests[0].id,requests[1].id);
  assert.equal(results.length,1);
  assert.equal(send.disabled,true);
  await record.onclick();
  await record.onclick();
  recorders[2].finish('second');
  await send.onclick();
  assert.notEqual(requests[1].id,requests[2].id);
});

test('重新申请麦克风失败仍能试听、重试上一段录音', async t => {
  const {record,recorders,send,preview,requests} = setup(t);
  await record.onclick();
  await record.onclick();
  recorders[0].finish('original');
  const url=preview.src;
  await send.onclick();
  navigator.mediaDevices.getUserMedia=async()=>{throw new Error('设备占用');};
  await record.onclick();
  assert.equal(preview.hidden,false);
  assert.equal(preview.src,url);
  assert.equal(send.disabled,false);
  await send.onclick();
  assert.equal(requests[1].id,requests[0].id);
  assert.equal(await requests[1].body.text(),'original');
});

test('不支持 randomUUID 时使用安全随机数，重试编号不变',async t=>{
  const {submit,requests}=setup(t,{getRandomValues:crypto.getRandomValues.bind(crypto)});
  await submit();
  await submit();
  assert.match(requests[0].id,/^[0-9a-f]{32}$/);
  assert.equal(requests[0].id,requests[1].id);
});

test('没有安全随机数时明确提示，不发出请求',async t=>{
  const {submit,record,requests,errors}=setup(t,{});
  await submit();
  await record.onclick();
  assert.equal(requests.length,0);
  assert.equal(errors.length,2);
  for (const error of errors) assert.match(error,/无法生成消息编号/);
});

test('录音出错、设备断开和离开页面后均不发送残片', async t => {
  const {record,recorders,send,preview,errors,requests,dispose} = setup(t);
  for (const reason of ['error','ended','dispose']) {
    await record.onclick();
    const current = recorders.at(-1);
    if (reason === 'error') current.onerror();
    else if (reason === 'ended') current.track.dispatchEvent(new Event('ended'));
    else dispose();
    current.finish('partial');
    assert.equal(current.track.stopped,true);
    assert.equal(send.disabled,true);
    assert.equal(preview.hidden,true);
    await send.onclick();
  }
  assert.equal(errors.length,2);
  assert.equal(requests.length,0);
});

test('切班后返回才收到成功回执，当前页面清空已发送草稿', async t => {
  const {submit,dispose,mount,text,results}=setup(t);
  await submit();
  const response=submit();
  dispose();
  const close=mount();
  await response;
  assert.equal(text.value,'');
  assert.equal(results.length,1);
  close();
});

test('弹幕重试复用编号，成功后再次发送同一内容使用新编号', async t => {
  const {submit,text,requests,results} = setup(t);
  await submit();
  await submit();
  assert.ok(requests[0].id);
  assert.equal(requests[0].id,requests[1].id);
  assert.equal(text.value,'');
  text.value='上课';
  await submit();
  assert.notEqual(requests[1].id,requests[2].id);
  assert.equal(results.length,2);
});

for (const field of ['text','chime']) test('修改弹幕后按新消息发送 '+field,async t=>{
  const {submit,text,chime,requests} = setup(t);
  await submit();
  if (field === 'text') text.value='下课';
  else chime.checked=true;
  await submit();
  assert.notEqual(requests[0].id,requests[1].id);
});
