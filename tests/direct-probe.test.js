import test from 'node:test';
import assert from 'node:assert/strict';
import { createDirectProbe } from '../public/direct-probe.js';

test('直连探测仅适用于确认走中继的观看，网络变化可提前触发且失败后限频', async t => {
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
  time = 89_999;
  probe.observe('relay', 'watch-a');
  assert.equal(sent.length, 0);
  probe.networkChanged('watch-a');
  probe.networkChanged('watch-a');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].action, 'start');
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
  probe.networkChanged('watch-a');
  assert.equal(sent.length, 2);
});

test('5G 线路统计短暂缺报后恢复中继，保留探测计时', t => {
  let time = 10_546;
  const sent = [];
  const probe = createDirectProbe({ send: message => sent.push(message), promote() {}, now: () => time });
  t.after(() => probe.reset());
  probe.setEnabled(true);
  probe.observe('relay', 'watch-a');

  time = 80_819;
  probe.observe('unknown', 'watch-a');
  probe.networkChanged('watch-a');
  assert.equal(sent.length, 0);
  time = 82_827;
  probe.observe('relay', 'watch-a');
  assert.equal(sent.length, 0);
  time = 100_546;
  probe.observe('relay', 'watch-a');
  assert.deepEqual(sent.map(message => message.action), ['start']);
});
