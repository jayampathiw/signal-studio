import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

import type { TimelineT } from '@signal-studio/core/schemas';

import ffmpegEngine from './render.ts';

const execFileAsync = promisify(execFile);

async function probe(file: string) {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v',
    'error',
    '-show_entries',
    'stream=codec_type,width,height,r_frame_rate:format=duration',
    '-of',
    'json',
    file,
  ]);
  return JSON.parse(stdout) as {
    streams: Array<{ codec_type: string; width?: number; height?: number; r_frame_rate?: string }>;
    format: { duration: string };
  };
}

async function integratedLufs(file: string): Promise<number> {
  const { stderr } = await execFileAsync('ffmpeg', [
    '-i',
    file,
    '-af',
    'ebur128',
    '-f',
    'null',
    '-',
  ]);
  return Number(
    stderr
      .match(/I:\s+(-?[\d.]+) LUFS/g)!
      .at(-1)!
      .match(/-?[\d.]+/)![0],
  );
}

// A finished reel (clips-overlay with only clips) renders here: the clip
// fitted to 1080×1920 at 25 fps, the logo and label drawn, and its audio
// (made quiet on purpose) brought to the target loudness.
test('render-ffmpeg: a clip scene is fitted to the frame and loudness-normalised', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'render-ffmpeg-clip-'));
  try {
    const clip = path.join(dir, 'reel.mp4');
    await execFileAsync('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=720x1280:rate=30:duration=4',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=4,volume=0.02',
      '-shortest',
      '-pix_fmt',
      'yuv420p',
      clip,
    ]);
    const logo = path.join(dir, 'logo.png');
    await execFileAsync('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=red:s=200x200',
      '-frames:v',
      '1',
      logo,
    ]);
    assert.ok((await integratedLufs(clip)) < -30);

    const timeline = {
      contentId: 'reel',
      aspectRatio: '9:16',
      template: 'clips-overlay',
      scenes: [
        {
          id: 's1',
          durationSecs: 3,
          trimInSec: 0.5,
          source: { localPath: clip, type: 'video' },
          sourceMuted: false,
        },
      ],
      watermark: { text: 'Visualisation IA', path: logo, position: 'top-left', opacity: 0.9 },
      loudnorm: { targetLufs: -14, maxTruePeakDb: -1 },
    } as unknown as TimelineT;

    const out = await ffmpegEngine.render(timeline, { outputDir: path.join(dir, 'out') });
    const info = await probe(out);
    const video = info.streams.find((s) => s.codec_type === 'video')!;
    assert.equal(video.width, 1080);
    assert.equal(video.height, 1920);
    assert.equal(video.r_frame_rate, '25/1');
    assert.ok(Math.abs(Number(info.format.duration) - 3) < 0.15, info.format.duration);
    assert.ok(Math.abs((await integratedLufs(out)) + 14) < 1.5);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('render-ffmpeg: an aborted signal stops a clip render mid-way', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'render-ffmpeg-abort-'));
  try {
    const clip = path.join(dir, 'long.mp4');
    await execFileAsync('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=1080x1920:rate=30:duration=60',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      clip,
    ]);
    const controller = new AbortController();
    const timeline = {
      contentId: 'long',
      aspectRatio: '9:16',
      template: 'clips-overlay',
      scenes: [{ id: 's1', durationSecs: 60, source: { localPath: clip, type: 'video' } }],
    } as unknown as TimelineT;
    const started = Date.now();
    setTimeout(() => controller.abort(), 500);
    await assert.rejects(
      ffmpegEngine.render(timeline, {
        outputDir: path.join(dir, 'out'),
        signal: controller.signal,
      }),
    );
    assert.ok(Date.now() - started < 10_000, `took ${Date.now() - started} ms`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
