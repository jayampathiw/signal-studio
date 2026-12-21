import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Scorebug, TacticalPitchPayload } from './tactical.v1.ts';

export function pitch(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'tacticalPitch',
    orientation: 'auto',
    scorebug: { home: 'LIV', away: 'MIL', score: '0-3', minute: "54'" },
    teams: {
      home: { color: '#C8102E', textColor: '#FFFFFF' },
      away: { color: '#111111', textColor: '#FFFFFF' },
    },
    players: [
      {
        id: 'p8',
        team: 'home',
        number: 8,
        label: 'Gerrard',
        path: [
          [0, 60, 30],
          [2.5, 88, 36],
        ],
      },
    ],
    ball: {
      path: [
        [0, 55, 20],
        [1.2, 80, 34],
        [2.5, 99, 34],
      ],
    },
    arrows: [{ from: [70, 20], to: [88, 34], at: 1.0, style: 'pass' }],
    zones: [{ x: 85, y: 18, w: 20, h: 32, at: 0.5, to: 2.8, color: 'rgba(245,158,11,0.25)' }],
    labels: [{ text: 'Back line pushes up', at: 0.5, to: 2.0 }],
    ...overrides,
  };
}

const messages = (r: { success: boolean; error?: { issues: { message: string }[] } }) =>
  r.success ? [] : r.error!.issues.map((i) => i.message);

test('TacticalPitchPayload: the documented example parses, with defaults', () => {
  const p = TacticalPitchPayload.parse(pitch());
  assert.equal(p.arrows[0].drawSec, 0.6);
  assert.equal(p.players[0].path.length, 2);
});

test('TacticalPitchPayload: off-pitch coordinates fail (105 x 68 m)', () => {
  const offX = pitch({
    players: [{ id: 'p', team: 'home', path: [[0, 150, 30]] }],
  });
  assert.equal(TacticalPitchPayload.safeParse(offX).success, false);
  const offY = pitch({ ball: { path: [[0, 50, 69]] } });
  assert.equal(TacticalPitchPayload.safeParse(offY).success, false);
  const zoneOff = pitch({ zones: [{ x: 95, y: 10, w: 20, h: 10 }] });
  assert.match(messages(TacticalPitchPayload.safeParse(zoneOff)).join(), /runs off the 105 x 68/);
});

test('TacticalPitchPayload: path times must go up, and a path is never empty', () => {
  const unsorted = pitch({
    players: [
      {
        id: 'p',
        team: 'home',
        path: [
          [1, 10, 10],
          [0.5, 20, 20],
        ],
      },
    ],
  });
  assert.match(messages(TacticalPitchPayload.safeParse(unsorted)).join(), /path times must go up/);
  const empty = pitch({ ball: { path: [] } });
  assert.equal(TacticalPitchPayload.safeParse(empty).success, false);
});

test('TacticalPitchPayload: strict — unknown fields and bad windows fail', () => {
  assert.equal(TacticalPitchPayload.safeParse(pitch({ extra: 1 })).success, false);
  const backwards = pitch({ labels: [{ text: 'x', at: 2, to: 1 }] });
  assert.match(
    messages(TacticalPitchPayload.safeParse(backwards)).join(),
    /"to" must not be before/,
  );
  const dup = pitch({
    players: [
      { id: 'a', team: 'home', path: [[0, 1, 1]] },
      { id: 'a', team: 'away', path: [[0, 2, 2]] },
    ],
  });
  assert.match(messages(TacticalPitchPayload.safeParse(dup)).join(), /duplicate player id/);
});

test('Scorebug: short team codes and a "n-n" score', () => {
  assert.equal(
    Scorebug.safeParse({ home: 'PAR', away: 'FRA', score: '0–0', minute: "70'" }).success,
    true,
  );
  assert.equal(Scorebug.safeParse({ home: 'PARAGUAY', away: 'FRA', score: '0-0' }).success, false);
  assert.equal(Scorebug.safeParse({ home: 'PAR', away: 'FRA', score: 'nil' }).success, false);
});
