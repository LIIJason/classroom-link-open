import test from 'node:test';
import assert from 'node:assert/strict';
import { createRetryClock } from '../public/route-retry.js';
import { directFamily } from '../public/watch-route.js';
import { createRouteStats } from '../server/route-stats.js';

test('重试逐级退避，切网仍受最短间隔保护',()=>{
  let now = 0;
  const retry = createRetryClock(()=>now);
  assert.ok(retry.take());
  for (const delay of [30,60,120,300,300]) {
    now += delay*1000-1;
    assert.equal(retry.take(),false);
    now++;
    assert.ok(retry.take());
  }
  now += 9999;
  assert.equal(retry.take(true),false);
  now++;
  assert.ok(retry.take(true));
  now += 30000;
  assert.ok(retry.take());
});

test('仅从选中路径判断地址族，隐藏或混合时未知',()=>{
  const stats = new Map([
    ['transport',{type:'transport',selectedCandidatePairId:'pair'}],
    ['pair',{state:'succeeded',localCandidateId:'l',remoteCandidateId:'r'}],
    ['l',{address:'hidden.local'}],['r',{}],['unused',{address:'2001:db8::1'}],
  ]);
  assert.equal(directFamily(stats),undefined);
  stats.get('r').address='2001:db8::2';
  assert.equal(directFamily(stats),6);
  stats.get('l').address='192.0.2.1';
  assert.equal(directFamily(stats),undefined);
  stats.get('r').address='192.0.2.2';
  assert.equal(directFamily(stats),4);
});

test('按会话计首连、转换与失败，扣除暂停，不保留地址，历史有上限',()=>{
  let time = 0;
  const stats = createRouteStats(()=>time);
  const call = stats.begin('room','video');
  call.route('unknown');
  call.route('relay');
  time=1000;
  call.route('relay');
  call.failure('candidates-missing');
  call.failure('connectivity-failed');
  call.candidate(true,'a=candidate:1 1 udp 1 2001:db8::1 4567 typ host');
  call.candidate(false,'candidate:2 1 udp 2 192.0.2.1 1234 typ srflx');
  time=2000;
  call.route('direct',6);
  call.route('direct',6);
  call.end();
  call.end();
  const result=stats.snapshot();
  assert.equal(result.rooms[0].student,2);
  assert.equal(result.rooms[0].teacher,1);
  assert.doesNotMatch(JSON.stringify(result),/2001:|192\.0|candidate/);
  const video=result.modes.video;
  assert.deepEqual([video.total,video.firstRelay,video.converted,video.v6,video.connect],[1,1,1,1,0]);
  const watch=stats.begin('room','watch');
  watch.route('relay');
  time=3000;
  watch.pause(true);
  time=5000;
  watch.pause(false);
  time=6000;
  watch.failure('candidates-missing');
  assert.equal(stats.snapshot().rooms[0].relayMs,4000);
  assert.equal(stats.snapshot().modes.watch.address,1);
  for(let i=0;i<2000;i++) stats.begin('room','voice').end();
  assert.equal(stats.snapshot().modes.video.total,0);
  assert.equal(stats.snapshot().modes.voice.total,2000);
  assert.equal(stats.snapshot().modes.watch.total,1);
});
