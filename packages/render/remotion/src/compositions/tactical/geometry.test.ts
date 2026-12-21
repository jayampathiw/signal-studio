import assert from 'node:assert/strict';
import { test } from 'node:test';

import { pitchView, positionAt, windowOpacity } from './geometry.ts';

test('pitchView: 16:9 shows the pitch lengthways; 9:16 (auto) rotates it to fill the height', () => {
  const wide = pitchView(1920, 1080);
  assert.equal(wide.vertical, false);
  assert.equal(wide.viewBox, '-4 -4 113 76');
  assert.deepEqual(wide.project(88, 36), [88, 36]);

  const tall = pitchView(1080, 1920);
  assert.equal(tall.vertical, true);
  assert.equal(tall.viewBox, '-4 -4 76 113');
  // The home goal line (x = 0) at the bottom, the away goal at the top.
  assert.deepEqual(tall.project(0, 34), [34, 105]);
  assert.deepEqual(tall.project(105, 0), [0, 0]);
  // Proportions survive the rotation: the box is still 16.5 m deep.
  const [, yA] = tall.project(0, 20);
  const [, yB] = tall.project(16.5, 20);
  assert.equal(yA - yB, 16.5);
  assert.equal(pitchView(1080, 1920, 'horizontal').vertical, false);
});

test('positionAt: holds at the ends, eases between keyframes', () => {
  const path = [
    [0, 60, 30],
    [2.5, 88, 36],
  ] as const;
  assert.deepEqual(positionAt(path, -1), [60, 30]);
  assert.deepEqual(positionAt(path, 1.25), [74, 33]);
  assert.deepEqual(positionAt(path, 9), [88, 36]);
  const [x] = positionAt(path, 0.25);
  assert.ok(x - 60 < 28 * 0.1, 'slow start (eased, not linear)');
});

test('windowOpacity: fades in from at, out before to', () => {
  assert.equal(windowOpacity(0.4, 0.5, 2), 0);
  assert.ok(Math.abs(windowOpacity(0.65, 0.5, 2) - 0.5) < 1e-9);
  assert.equal(windowOpacity(1.2, 0.5, 2), 1);
  assert.ok(Math.abs(windowOpacity(1.85, 0.5, 2) - 0.5) < 1e-9);
  assert.equal(windowOpacity(3, 0.5, undefined), 1);
});
