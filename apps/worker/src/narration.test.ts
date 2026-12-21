import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';

import {
  audioKind,
  downloadNarration,
  normaliseArgs,
  normaliseNarration,
  pcmRateFrom,
} from './narration.ts';

const run = promisify(execFile);
let dir: string;

async function probe(file: string) {
  const { stdout } = await run('ffprobe', [
    '-v',
    'error',
    '-show_entries',
    'stream=sample_rate,channels:format=duration',
    '-of',
    'json',
    file,
  ]);
  const j = JSON.parse(stdout);
  return {
    rate: Number(j.streams[0].sample_rate),
    channels: j.streams[0].channels as number,
    duration: Number(j.format.duration),
  };
}

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'narration-'));
  // AI Studio's streaming output: headerless 16-bit LE mono at 24 kHz, 2 s.
  await run('ffmpeg', [
    '-y',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=300:duration=2',
    '-ar',
    '24000',
    '-ac',
    '1',
    '-f',
    's16le',
    path.join(dir, 'read.pcm'),
  ]);
  // A read with 1.5 s of dead air either side of 2 s of speech.
  await run('ffmpeg', [
    '-y',
    '-f',
    'lavfi',
    '-i',
    'anullsrc=r=44100:cl=stereo:d=1.5',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=300:duration=2:sample_rate=44100',
    '-f',
    'lavfi',
    '-i',
    'anullsrc=r=44100:cl=stereo:d=1.5',
    '-filter_complex',
    '[1:a]aformat=channel_layouts=stereo[s];[0:a][s][2:a]concat=n=3:v=0:a=1',
    path.join(dir, 'padded.mp3'),
  ]);
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

test('audioKind: L16 by type or extension, audio by type or by its first bytes', () => {
  const none = Buffer.alloc(16);
  assert.equal(audioKind('audio/L16;rate=24000', none, 'x'), 'pcm');
  assert.equal(audioKind('application/octet-stream', none, '/s1.pcm'), 'pcm');
  assert.equal(audioKind('audio/mpeg', none, 'x'), 'audio');
  assert.equal(audioKind('', Buffer.from('RIFF\0\0\0\0WAVEfmt '), 'x'), 'audio');
  assert.equal(audioKind('application/octet-stream', Buffer.from('ID3\x04'), 'x'), 'audio');
  assert.equal(audioKind('text/html', Buffer.from('<html>'), 'x'), null);
  assert.equal(pcmRateFrom('audio/L16;rate=24000'), 24000);
  assert.equal(pcmRateFrom('audio/L16'), undefined);
});

test('normaliseArgs: raw PCM is read as s16le mono at its rate; trim only when asked', () => {
  const pcm = normaliseArgs({ path: 'r.pcm', pcmRate: 24000 }, 'o.wav', false);
  assert.deepEqual(pcm.slice(pcm.indexOf('-f'), pcm.indexOf('-f') + 8), [
    '-f',
    's16le',
    '-ar',
    '24000',
    '-ac',
    '1',
    '-i',
    'r.pcm',
  ]);
  assert.ok(!pcm.includes('-af'));
  assert.match(
    normaliseArgs({ path: 'a.wav' }, 'o.wav', true).join(' '),
    /silenceremove=.*-45dB.*areverse/,
  );
});

test('normaliseNarration: raw 24 kHz L16 becomes a 48 kHz mono WAV of the same length', async () => {
  const out = await normaliseNarration(
    { path: path.join(dir, 'read.pcm'), pcmRate: 24000 },
    path.join(dir, 'out', 'read.wav'),
    false,
  );
  const p = await probe(out);
  assert.deepEqual([p.rate, p.channels], [48000, 1]);
  assert.ok(Math.abs(p.duration - 2) < 0.02, String(p.duration));
});

test('normaliseNarration: trim_silence cuts the dead air at the edges, keeping a little', async () => {
  const out = await normaliseNarration(
    { path: path.join(dir, 'padded.mp3') },
    path.join(dir, 'out', 'padded.wav'),
    true,
  );
  const { duration } = await probe(out);
  assert.ok(duration > 2 && duration < 2.6, `trimmed to ${duration}s (from 5 s)`);
});

test("normaliseNarration: a file that isn't audio fails clearly", async () => {
  await assert.rejects(
    normaliseNarration(
      { path: path.join(dir, 'missing.wav') },
      path.join(dir, 'out', 'x.wav'),
      false,
    ),
    /couldn't be read as audio/,
  );
});

test('downloadNarration: Drive share links download the file; folders and private hosts are refused', async () => {
  const pcm = await readFile(path.join(dir, 'read.pcm'));
  const seen: string[] = [];
  const fetchFn = (async (url: string) => {
    seen.push(url);
    return new Response(pcm, { headers: { 'content-type': 'audio/L16;rate=24000' } });
  }) as unknown as typeof fetch;
  const raw = await downloadNarration(
    'https://drive.google.com/file/d/abc123/view?usp=sharing',
    's1',
    path.join(dir, 'dl'),
    fetchFn,
  );
  assert.match(seen[0], /drive\.usercontent\.google\.com\/download\?id=abc123/);
  assert.equal(raw.pcmRate, 24000);
  await assert.rejects(
    downloadNarration('https://drive.google.com/drive/folders/xyz', 's1', dir, fetchFn),
    /Google Drive folder/,
  );
  await assert.rejects(
    downloadNarration('http://169.254.169.254/latest', 's1', dir, fetchFn),
    /private host/,
  );
  const html = (async () =>
    new Response('<html>', {
      headers: { 'content-type': 'text/html' },
    })) as unknown as typeof fetch;
  await assert.rejects(
    downloadNarration('https://example.com/read', 's1', path.join(dir, 'dl'), html),
    /isn't audio/,
  );
});
