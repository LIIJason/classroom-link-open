import test from 'node:test';
import assert from 'node:assert/strict';
import { createDirectProbe } from '../public/direct-probe.js';

test('确认走中继 30 秒后首次探测，失败后至少间隔 2 分钟', async t => {
  let time = 0;
  const sent = [];
  const probe = createDirectProbe({
    send: message => sent.push(message),
    promote: () => assert.fail('没有解码画面时不得切换'),
    now: () => time,
  });
  t.after(() => probe.reset());

  probe.observe('relay', 'watch-a');
  probe.networkChanged('watch-a');
  assert.equal(sent.length, 0);
  probe.setEnabled(true);
  for (const route of ['direct', 'unknown', 'connecting']) {
    probe.observe(route, 'watch-a');
    probe.networkChanged('watch-a');
  }
  assert.equal(sent.length, 0);

  probe.observe('relay', 'watch-a');
  time = 29_999;
  probe.observe('relay', 'watch-a');
  assert.equal(sent.length, 0);
  time++;
  probe.observe('relay', 'watch-a');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].action, 'start');
  probe.networkChanged('watch-a');
  assert.equal(sent.length, 1);
  await probe.handle({ ...sent[0], action: 'cancel' });
  time += 119_999;
  probe.observe('relay', 'watch-a');
  probe.networkChanged('watch-a');
  assert.equal(sent.length, 1);
  time++;
  probe.observe('relay', 'watch-a');
  assert.equal(sent.length, 2);
  assert.notEqual(sent[0].probeId, sent[1].probeId);

  probe.reset();
  probe.networkChanged('watch-b');
  assert.equal(sent.length, 2);
});

test('没有探测结果时撤销探测，保持原观看且不立即重试', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [];
  const probe = createDirectProbe({
    send: message => sent.push(message),
    promote: () => assert.fail('超时不得切换'),
  });
  t.after(() => probe.reset());
  probe.setEnabled(true);
  probe.observe('relay', 'watch-a');
  probe.networkChanged('watch-a');
  t.mock.timers.tick(15_000);
  assert.deepEqual(sent.map(message => message.action), ['start', 'cancel']);
  assert.equal(sent[1].probeId, sent[0].probeId);
  assert.equal(sent[1].reason, 'signaling-incomplete');
  probe.networkChanged('watch-a');
  assert.equal(sent.length, 2);
});

test('探测按阶段记录失败，解码后仍能切换', async t => {
  for (const [expected, addCandidates, connected, decoded] of [
    ['candidates-missing', false, false],
    ['connectivity-failed', true, false],
    ['video-not-ready', true, true],
    ['switch', true, true, true],
  ]) {
    await t.test(expected, async child => {
      child.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
      const previousPeer = globalThis.RTCPeerConnection, previousDocument = globalThis.document;
      child.after(() => {
        if (previousPeer === undefined) delete globalThis.RTCPeerConnection;
        else globalThis.RTCPeerConnection = previousPeer;
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
      });
      const address = addCandidates ? 'a=candidate:1 1 udp 1 2001:db8::1 54321 typ host\r\n' : '';
      const stats = new Map(Object.entries({
        transport: { type: 'transport', selectedCandidatePairId: 'pair' },
        pair: { state: 'succeeded', localCandidateId: 'local', remoteCandidateId: 'remote' },
        local: { candidateType: 'host' }, remote: { candidateType: 'host' },
        video: { type: 'inbound-rtp', kind: 'video', framesDecoded: decoded ? 1 : 0 },
      }));
      globalThis.document = { createElement: () => ({ pause() {}, videoWidth: decoded ? 640 : 0, readyState: decoded ? 2 : 0 }) };
      globalThis.RTCPeerConnection = class {
        connectionState = connected ? 'connected' : 'connecting';
        iceGatheringState = 'complete';
        async setRemoteDescription(value) { this.remoteDescription = value; }
        async createAnswer() { return { type: 'answer', sdp: address, toJSON() { return this; } }; }
        async setLocalDescription(value) { this.localDescription = value; }
        async getStats() { return stats; }
        close() {}
      };
      const sent = [];
      let promoted = false;
      const probe = createDirectProbe({ send: message => sent.push(message), promote: () => { promoted = true; } });
      child.after(() => probe.reset());
      probe.setEnabled(true);
      probe.observe('relay', 'watch-a');
      probe.networkChanged('watch-a');
      const { watchId, probeId } = sent[0];
      await probe.handle({ type: 'watch-probe', action: 'start', watchId, probeId, iceServers: [] });
      await probe.handle({ type: 'signal', watchId, probeId, description: { type: 'offer', sdp: address } });
      child.mock.timers.tick(500);
      await Promise.resolve();
      if (decoded) {
        assert.equal(sent.at(-1).action, 'promote');
        await probe.handle({ type: 'watch-probe', action: 'promote', watchId, probeId });
        assert.deepEqual(sent.at(-1), { type: 'watch-probe', action: expected, watchId, probeId });
        assert.equal(promoted, true);
        return;
      }
      child.mock.timers.tick(14_500);
      assert.deepEqual(sent.at(-1), { type: 'watch-probe', action: 'cancel', watchId, probeId, reason: expected });
      assert.equal(promoted, false);
    });
  }
});

test('5G 线路统计短暂缺报后恢复中继，保留探测计时', t => {
  let time = 10_546;
  const sent = [];
  const probe = createDirectProbe({ send: message => sent.push(message), promote() {}, now: () => time });
  t.after(() => probe.reset());
  probe.setEnabled(true);
  probe.observe('relay', 'watch-a');

  time = 20_819;
  probe.observe('unknown', 'watch-a');
  probe.networkChanged('watch-a');
  assert.equal(sent.length, 0);
  time = 22_827;
  probe.observe('relay', 'watch-a');
  assert.equal(sent.length, 0);
  time = 40_546;
  probe.observe('relay', 'watch-a');
  assert.deepEqual(sent.map(message => message.action), ['start']);
});
