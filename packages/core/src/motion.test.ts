import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  easeInOutCubic,
  MAX_PUSH_SCALE,
  MOTION_PRESETS,
  motionScale,
  motionZoomExpr,
} from './motion.ts';

test('presets stay inside the playbook: push ≤ 1.15, micro-push 1.06, smash 1.30', () => {
  for (const p of Object.values(MOTION_PRESETS)) {
    assert.ok(Math.max(p.fromScale, p.toScale) <= 1.3);
  }
  assert.ok(MOTION_PRESETS.push.toScale <= MAX_PUSH_SCALE);
  assert.equal(MOTION_PRESETS.pull.fromScale, MAX_PUSH_SCALE);
  assert.equal(MOTION_PRESETS.micro_push.toScale, 1.06);
  assert.equal(MOTION_PRESETS.smash.toScale, 1.3);
});

test('moves are eased: slow at both ends, half way at the middle', () => {
  assert.equal(easeInOutCubic(0), 0);
  assert.equal(easeInOutCubic(0.5), 0.5);
  assert.equal(easeInOutCubic(1), 1);
  assert.ok(easeInOutCubic(0.1) < 0.1);
  assert.ok(easeInOutCubic(0.9) > 0.9);
  assert.equal(motionScale('push', 0, 10), 1);
  assert.equal(motionScale('push', 5, 10), 1.06);
  assert.equal(motionScale('push', 10, 10), 1.12);
  assert.equal(motionScale('pull', 10, 10), 1);
});

test('a smash lands in 1.5 s and holds', () => {
  assert.equal(motionScale('smash', 1.5, 8), 1.3);
  assert.equal(motionScale('smash', 6, 8), 1.3);
  assert.ok(motionScale('smash', 0.75, 8) > 1.14 && motionScale('smash', 0.75, 8) < 1.16);
});

test('motionZoomExpr: the same curve for ffmpeg, commas escaped', () => {
  const expr = motionZoomExpr('smash', 8);
  assert.match(expr, /^1\+0\.3000\*if\(lt\(min\(t\\,1\.500000\)\/1\.500000\\,0\.5\)/);
  assert.ok(!/[^\\],/.test(expr));
});
