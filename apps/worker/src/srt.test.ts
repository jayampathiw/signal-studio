import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { TimelineT } from '@signal-studio/core/schemas';

import {
  buildCues,
  formatSrt,
  srtTime,
  timelineSrt,
  validateSrt,
  wrapCue,
  type SrtWord,
} from './srt.ts';

// Evenly paced words from a script, 0.4 s each with no gaps.
function spoken(text: string, from = 0, step = 0.4): SrtWord[] {
  return text
    .split(' ')
    .map((t, i) => ({ text: t, start: from + i * step, end: from + (i + 1) * step }));
}

test('srtTime: HH:MM:SS,mmm', () => {
  assert.equal(srtTime(0), '00:00:00,000');
  assert.equal(srtTime(3723.4567), '01:02:03,457');
});

test('wrapCue: one line up to 42 characters, else two balanced lines, else undefined', () => {
  assert.deepEqual(wrapCue('Short line.'), ['Short line.']);
  const two = wrapCue('Jose Luis Chilavert walked up to take the free kick himself');
  assert.equal(two?.length, 2);
  assert.ok(two!.every((l) => l.length <= 42));
  assert.equal(wrapCue('x'.repeat(30) + ' ' + 'y'.repeat(30) + ' ' + 'z'.repeat(30)), undefined);
});

test('buildCues: break at sentence ends, 2 x 42 characters and 5 s; keeps script spelling', () => {
  const words = spoken(
    'Asunción, nineteen ninety-eight. Chilavert walks the length of the pitch to take the free kick himself, and the whole stadium holds its breath as he places the ball.',
  );
  const cues = buildCues(words);
  const srt = formatSrt(cues);
  assert.deepEqual(validateSrt(srt).errors, []);
  assert.match(srt, /^1\n00:00:00,000 --> 00:00:01,200\nAsunción, nineteen ninety-eight\.\n/);
  // A clause break keeps the last cue from being a lone word.
  assert.ok(cues.every((c) => c.lines.join(' ').split(' ').length > 1));
  assert.ok(srt.includes('Chilavert'));
  for (const cue of cues) assert.ok(cue.end - cue.start <= 5);
});

test('buildCues: a pause starts a new cue; short cues are held to 1.2 s but never overlap', () => {
  const cues = buildCues([
    ...spoken('Goal.', 0, 0.3),
    ...spoken('Paraguay lead.', 1.1, 0.3),
    ...spoken('Then nothing for a while.', 5, 0.3),
  ]);
  assert.deepEqual(
    cues.map((c) => c.lines.join(' ')),
    ['Goal.', 'Paraguay lead.', 'Then nothing for a while.'],
  );
  assert.equal(cues[0].end, 1.1); // held towards 1.2 s, stopped at the next cue
  assert.equal(cues[1].end, 1.1 + 1.2);
  const { errors, warnings } = validateSrt(formatSrt(cues));
  assert.deepEqual(errors, []);
  assert.match(warnings.join(), /cue 1: 1\.10s on screen/);
});

test('validateSrt: catches overlaps, long lines, too many lines and long cues', () => {
  const bad = [
    '1\n00:00:00,000 --> 00:00:02,000\nfine\n',
    '2\n00:00:01,500 --> 00:00:03,000\n' + 'x'.repeat(43) + '\n',
    '3\n00:00:03,000 --> 00:00:09,000\na\nb\nc\n',
  ].join('\n');
  const { errors } = validateSrt(bad);
  assert.match(errors.join('|'), /cue 2: overlaps/);
  assert.match(errors.join('|'), /cue 2: line over 42/);
  assert.match(errors.join('|'), /cue 3: 6\.00s on screen/);
  assert.match(errors.join('|'), /cue 3: 3 lines/);
});

test('timelineSrt: scene words are placed on the whole video clock', () => {
  const timeline = {
    scenes: [
      { id: 'a', startSec: 0, durationSecs: 2, words: spoken('Kick-off.') },
      { id: 'b', startSec: 2.5, durationSecs: 3, words: spoken('Then the whistle.') },
      { id: 'c', startSec: 5.5, durationSecs: 2, visual: { kind: 'counter' } },
    ],
  } as unknown as TimelineT;
  const srt = timelineSrt(timeline)!;
  assert.match(srt, /2\n00:00:02,500 --> 00:00:03,700\nThen the whistle\./);
  assert.equal(timelineSrt({ scenes: [] } as unknown as TimelineT), undefined);
});
