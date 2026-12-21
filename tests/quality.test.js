import test from 'node:test';
import assert from 'node:assert/strict';
import { adaptQuality, adaptRelayQuality, encodingFor } from '../public/quality.js';

test('摄像头目标30帧且不放大小尺寸来源，屏幕优先保留1080p文字', () => {
  assert.deepEqual(encodingFor('camera', 0, { width: 1920, height: 1080 }), { maxBitrate: 650000, maxFramerate: 30, scaleResolutionDownBy: 3 });
  assert.equal(encodingFor('camera', 2, { width: 640, height: 480 }).scaleResolutionDownBy, 1);
  assert.equal(encodingFor('screen', 1, { width: 1920, height: 1080 }).scaleResolutionDownBy, 1);
  assert.equal(encodingFor('screen', 1, {}).maxFramerate, 15);
});

test('中继屏幕优先保分辨率，摄像头逐级降帧，恢复需要持续稳定', () => {
  const source = {width:1920, height:1080};
  assert.deepEqual(encodingFor('screen', 2, source, 0), {maxBitrate:800_000, maxFramerate:10, scaleResolutionDownBy:1.5});
  assert.deepEqual(encodingFor('camera', 2, source, 0), {maxBitrate:600_000, maxFramerate:24, scaleResolutionDownBy:3});
  assert.equal(encodingFor('screen', 2, source, 2).scaleResolutionDownBy, 1.5);
  assert.equal(encodingFor('camera', 2, {width:320,height:240}, 2).scaleResolutionDownBy, 1);
  const sample = (state, readings, limited = false) =>
    readings.reduce((current, bitrate) => adaptRelayQuality(current, 'camera', bitrate, limited), state);
  let state = {level:0, poorSamples:0, goodSamples:0};
  state = sample(state, [200_000, 200_000, undefined, 200_000, 200_000]);
  assert.equal(state.level, 0);
  state = sample(state, [200_000]);
  assert.equal(encodingFor('camera', 2, source, state.level).maxFramerate, 20);
  state = sample(state, [undefined, undefined, undefined], true);
  assert.equal(encodingFor('camera', 2, source, state.level).maxFramerate, 15);
  state = sample(state, Array(9).fill(1_000_000));
  assert.equal(state.level, 2);
  state = sample(state, [1_000_000]);
  assert.equal(state.level, 1);
  assert.equal(sample(state, Array(10).fill(1_000_000)).level, 0);
  state = sample({level:0, poorSamples:0, goodSamples:0}, Array(3).fill(600_000), true);
  assert.equal(state.level, 1);
  state = sample(state, Array(10).fill(900_000), true);
  assert.equal(state.level, 2);
});
test('自动档遇到拥塞快速降级，连续20秒富余带宽才升档，缺少估计不跳档', () => {
  assert.deepEqual(adaptQuality({ level: 1, stable: 9 }, 'camera', 400000, false), { level: 0, stable: 0 });
  assert.equal(adaptQuality({ level: 1, stable: 0 }, 'camera', undefined, false).level, 1);
  assert.equal(adaptQuality({ level: 1, stable: 0 }, 'camera', 10000000, true).level, 0);
  let state = { level: 1, stable: 0 };
  for (let i = 0; i < 9; i++) state = adaptQuality(state, 'camera', 10000000, false);
  assert.equal(state.level, 1);
  state = adaptQuality(state, 'camera', 10000000, false);
  assert.equal(state.level, 2);
  assert.equal(adaptQuality({ level: 0, stable: 0 }, 'camera', 100, true).level, 0);
});
