import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';

import {
  DUCKING,
  masterFilter,
  mixEpisodeAudio,
  muxAudio,
  parseLoudnormJson,
  premixArgs,
} from './episode-mix.ts';

const run = promisify(execFile);
let dir: string;

// Narration is band-limited noise above 2 kHz and the music bed a 220 Hz
// tone, so a band-pass around 220 Hz hears the music alone, ducked or not.
async function tone(file: string, lavfi: string, sec: number, rate = 44100, ch = 2) {
  await run('ffmpeg', [
    '-y',
    '-f',
    'lavfi',
    '-i',
    lavfi,
    '-t',
    String(sec),
    '-ar',
    String(rate),
    '-ac',
    String(ch),
    file,
  ]);
}

async function probe(file: string) {
  const { stdout } = await run('ffprobe', [
    '-v',
    'error',
    '-show_entries',
    'stream=sample_rate,channels,codec_name:format=duration',
    '-of',
    'json',
    file,
  ]);
  return JSON.parse(stdout) as {
    streams: Array<{ sample_rate?: string; channels?: number; codec_name: string }>;
    format: { duration: string };
  };
}

async function ebur128(file: string) {
  const { stderr } = await run('ffmpeg', [
    '-nostats',
    '-i',
    file,
    '-af',
    'ebur128=peak=true',
    '-f',
    'null',
    '-',
  ]);
  const summary = stderr.slice(stderr.lastIndexOf('Summary:'));
  return {
    lufs: Number(summary.match(/I:\s+(-?[\d.]+) LUFS/)![1]),
    truePeak: Number(summary.match(/Peak:\s+(-?[\d.]+) dBFS/)![1]),
  };
}

// RMS (dB) of the 220 Hz band between two times.
async function bandRms(file: string, from: number, to: number) {
  const { stderr } = await run('ffmpeg', [
    '-nostats',
    '-ss',
    String(from),
    '-t',
    String(to - from),
    '-i',
    file,
    '-af',
    'bandpass=f=220:width_type=h:w=60,astats=metadata=0',
    '-f',
    'null',
    '-',
  ]);
  const overall = stderr.slice(stderr.lastIndexOf('Overall'));
  return Number(overall.match(/RMS level dB:\s+(-?[\d.]+)/)![1]);
}

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'episode-mix-'));
  // Mono 24 kHz narration, like Kokoro or an AI Studio read.
  const vo = 'anoisesrc=color=white:amplitude=0.35,highpass=f=2500';
  await tone(path.join(dir, 'vo1.wav'), vo, 8, 24000, 1);
  await tone(path.join(dir, 'vo2.wav'), vo, 8, 24000, 1);
  await tone(path.join(dir, 'vo3.wav'), vo, 8, 24000, 1);
  await tone(path.join(dir, 'bed.mp3'), 'sine=frequency=220:sample_rate=44100', 7);
  await tone(path.join(dir, 'hum.wav'), 'anoisesrc=color=brown:amplitude=0.2', 5, 48000);
  await tone(path.join(dir, 'whistle.wav'), 'sine=frequency=3000', 0.6, 44100, 1);
  await tone(path.join(dir, 'video.mp4'), 'color=c=black:s=320x180:r=30', 60);
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

test('premixArgs: every branch is brought to 48 kHz stereo; ducking uses the config', () => {
  const args = premixArgs(
    {
      durationSec: 60,
      narration: [{ path: 'a.wav', startSec: 1.5 }],
      music: [{ fromSec: 0, toSec: 60, path: 'bed.mp3', gainDb: -12 }],
      ambience: { path: 'hum.wav', gainDb: -36 },
      sfx: [{ path: 'w.wav', atSec: 3, gainDb: -6 }],
      outPath: 'o.m4a',
      workDir: '/tmp',
      targetLufs: -14,
      maxTruePeakDb: -1,
    },
    '/tmp/premix.wav',
  );
  const graph = args[args.indexOf('-filter_complex') + 1];
  assert.equal(
    graph.match(/aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo/g)?.length,
    4,
  );
  assert.match(graph, /adelay=1500:all=1/);
  assert.match(graph, /adelay=3000:all=1/);
  assert.match(
    graph,
    new RegExp(
      `sidechaincompress=threshold=${DUCKING.threshold}:ratio=${DUCKING.ratio}:attack=${DUCKING.attack}:release=${DUCKING.release}`,
    ),
  );
  assert.ok(args.includes('-stream_loop'));
});

test('masterFilter: linear two-pass loudnorm aimed 1 dB under the ceiling, then the limiter', () => {
  const f = masterFilter(
    {
      input_i: '-23.1',
      input_tp: '-3.2',
      input_lra: '6.0',
      input_thresh: '-33.4',
      target_offset: '0.4',
    },
    -14,
    -1,
  );
  assert.match(f, /^loudnorm=I=-14:TP=-2:LRA=11:linear=true:measured_I=-23\.1:/);
  assert.match(f, /offset=0\.4/);
  assert.match(f, /alimiter=limit=0\.79433:level=false$/);
});

test('parseLoudnormJson: reads the measurement block out of ffmpeg stderr', () => {
  const stats = parseLoudnormJson(
    'noise\n[Parsed_loudnorm_0 @ 0x1]\n{\n\t"input_i" : "-20.5",\n\t"input_tp" : "-4.0",\n\t"input_lra" : "3.1",\n\t"input_thresh" : "-31.0",\n\t"target_offset" : "0.2"\n}\n',
  );
  assert.equal(stats.input_i, '-20.5');
  assert.throws(() => parseLoudnormJson('nothing here'), /no JSON/);
});

test('mixEpisodeAudio: 60 s, 3 scenes, 1 SFX, 1 bed + hum → -14 ±1 LUFS, ≤ -1 dBTP, 48 kHz stereo', async () => {
  const out = path.join(dir, 'master.m4a');
  const result = await mixEpisodeAudio({
    durationSec: 60,
    narration: [
      { path: path.join(dir, 'vo1.wav'), startSec: 2 },
      { path: path.join(dir, 'vo2.wav'), startSec: 22 },
      { path: path.join(dir, 'vo3.wav'), startSec: 42 },
    ],
    music: [
      { fromSec: 0, toSec: 30, path: path.join(dir, 'bed.mp3'), gainDb: -14 },
      { fromSec: 30, toSec: 60, path: path.join(dir, 'bed.mp3'), gainDb: -14 },
    ],
    ambience: { path: path.join(dir, 'hum.wav'), gainDb: -36 },
    sfx: [{ path: path.join(dir, 'whistle.wav'), atSec: 15, gainDb: -10 }],
    outPath: out,
    workDir: dir,
    targetLufs: -14,
    maxTruePeakDb: -1,
  });
  assert.equal(result.gainSkipped, false);

  const info = await probe(out);
  assert.equal(info.streams[0].sample_rate, '48000');
  assert.equal(info.streams[0].channels, 2);
  assert.ok(Math.abs(Number(info.format.duration) - 60) < 0.2, info.format.duration);

  const loud = await ebur128(out);
  assert.ok(Math.abs(loud.lufs - -14) <= 1, `integrated ${loud.lufs} LUFS`);
  assert.ok(loud.truePeak <= -1, `true peak ${loud.truePeak} dBTP`);

  // The bed dips under the narration (2-10 s) against music alone (12-20 s).
  const ducked = await bandRms(out, 4, 9);
  const open = await bandRms(out, 13, 19);
  const depth = open - ducked;
  assert.ok(depth >= 12 && depth <= 22, `ducking depth ${depth.toFixed(1)} dB`);

  const muxed = path.join(dir, 'final.mp4');
  await muxAudio(path.join(dir, 'video.mp4'), out, muxed);
  const final = await probe(muxed);
  assert.deepEqual(final.streams.map((s) => s.codec_name).sort(), ['aac', 'h264']);
});

test('mixEpisodeAudio: a silent mix is not amplified (no hiss lift)', async () => {
  const out = path.join(dir, 'silent.m4a');
  const result = await mixEpisodeAudio({
    durationSec: 5,
    narration: [],
    outPath: out,
    workDir: dir,
    targetLufs: -14,
    maxTruePeakDb: -1,
  });
  assert.equal(result.gainSkipped, true);
  assert.ok(Math.abs(Number((await probe(out)).format.duration) - 5) < 0.2);
});
