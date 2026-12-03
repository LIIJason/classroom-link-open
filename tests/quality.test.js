import test from 'node:test';
import assert from 'node:assert/strict';
import { adaptQuality, encodingFor } from '../public/quality.js';

test('摄像头目标30帧且不放大小尺寸来源，屏幕优先保留1080p文字', () => {
  assert.deepEqual(encodingFor('camera', 0, { width: 1920, height: 1080 }), { maxBitrate: 650000, maxFramerate: 30, scaleResolutionDownBy: 3 });
  assert.equal(encodingFor('camera', 2, { width: 640, height: 480 }).scaleResolutionDownBy, 1);
  assert.equal(encodingFor('screen', 1, { width: 1920, height: 1080 }).scaleResolutionDownBy, 1);
  assert.equal(encodingFor('screen', 1, {}).maxFramerate, 15);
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
