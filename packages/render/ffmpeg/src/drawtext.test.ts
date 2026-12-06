import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

import { drawtextText } from './drawtext.ts';
import { buildEndCardV2 } from './end-card.ts';
import { BEBAS_FONT } from './fonts.ts';
import { buildTextCard } from './stills-render.ts';

const execFileAsync = promisify(execFile);

// Every character drawtext's inline text= used to trip on.
const HARD = "L'Italia c'è: 7 su 10 % – prova\\ test, «fine»";

// Share of bright pixels in the frame's top-left label area.
async function labelBrightness(file: string): Promise<number> {
  const { stdout } = await execFileAsync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-i',
      file,
      '-vf',
      'crop=900:140:0:40,format=gray',
      '-frames:v',
      '1',
      '-f',
      'rawvideo',
      '-',
    ],
    { encoding: 'buffer' },
  );
  const pixels = stdout as Buffer;
  return pixels.filter((v) => v > 128).length / pixels.length;
}

test('drawtext: a label with quotes, colon, percent, backslash and comma is drawn', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'drawtext-'));
  try {
    const render = async (filter: string, out: string) =>
      execFileAsync('ffmpeg', [
        '-y',
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=c=black:s=1080x1920:d=1',
        '-vf',
        filter,
        '-frames:v',
        '1',
        out,
      ]);
    const labelled = path.join(dir, 'label.png');
    await render(
      `drawtext=${drawtextText(HARD)}:fontfile='${BEBAS_FONT}':fontsize=46:fontcolor=white:x=40:y=60`,
      labelled,
    );
    assert.ok((await labelBrightness(labelled)) > 0.05, 'the label is drawn');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('drawtext: end cards and text cards render the same text without an ffmpeg error', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'drawtext-cards-'));
  try {
    const endCard = path.join(dir, 'end.mp4');
    await buildEndCardV2(HARD, HARD, 1, endCard);
    assert.ok((await stat(endCard)).size > 0);
    const card = path.join(dir, 'card.mp4');
    await buildTextCard(HARD, 1, card);
    assert.ok((await stat(card)).size > 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
