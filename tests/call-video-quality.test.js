import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { monitorCallVideo } from '../public/call-video-quality.js';

function routeStats(route) {
  return new Map([
    ['transport',{type:'transport',selectedCandidatePairId:'pair'}],
    ['pair',{type:'candidate-pair',state:route === 'unknown' ? 'in-progress' : 'succeeded',localCandidateId:'local',remoteCandidateId:'remote'}],
    ['local',{type:'local-candidate',candidateType:route === 'relay' ? 'relay' : 'host'}],
    ['remote',{type:'remote-candidate',candidateType:'host'}],
  ]);
}

test('通话确认中继后限制视频，连续直连才恢复原设置，未知线路保持设置', async t=>{
  t.mock.timers.enable({apis:['setInterval']});
  let route = 'direct';
  let reads = 0;
  let failUpdate = false;
  let failStats = false;
  let encoding = {active:true,maxFramerate:20};
  const updates = [];
  const peer = {
    connectionState:'connected',
    async getStats(){
      reads++;
      if (failStats) throw new Error('测试统计暂不可用');
      return routeStats(route);
    },
  };
  const sender = {
    track:{getSettings:()=>({width:540,height:960})},
    getParameters:()=>({encodings:[{...encoding}]}),
    async setParameters(parameters) {
      if (failUpdate) throw new Error('测试重试');
      encoding = parameters.encodings[0];
      updates.push(encoding);
    },
  };
  const stop = monitorCallVideo(peer,sender);
  const sample = async count => {
    for (let index=0; index<count; index++) {
      t.mock.timers.tick(2000);
      await setImmediate();
    }
  };
  await sample(1);
  assert.equal(updates.length,0);
  route = 'relay';
  failUpdate = true;
  await sample(1);
  failUpdate = false;
  await sample(1);
  assert.deepEqual(encoding,{active:true,maxFramerate:15,maxBitrate:350_000,scaleResolutionDownBy:1.5});
  route = 'direct';
  await sample(2);
  route = 'unknown';
  await sample(1);
  route = 'direct';
  await sample(2);
  assert.equal(updates.length,1);
  failStats = true;
  await sample(1);
  failStats = false;
  await sample(2);
  assert.equal(updates.length,1);
  await sample(1);
  assert.deepEqual(encoding,{active:true,maxFramerate:20});
  route = 'relay';
  await sample(1);
  assert.equal(updates.length,3);
  stop();
  const beforeStop = reads;
  await sample(2);
  assert.equal(reads,beforeStop);
});
