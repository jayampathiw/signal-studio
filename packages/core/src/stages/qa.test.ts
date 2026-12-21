import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createQaStage,
  QaFailedError,
  voicelessStretches,
  type QaExpected,
  type QaMeasurement,
} from './qa.ts';
import type { Job } from '../runner/index.ts';

const job: Job = { id: 'job-1', workDir: '/tmp/job-1', manifest: { outputs: ['fb'] } };

const goodMeasurement: QaMeasurement = {
  durationSec: 25.5,
  width: 1080,
  height: 1920,
  fps: 30,
  integratedLufs: -17.0,
  truePeakDb: -3.6,
};

const goodExpected: QaExpected = {
  durationSec: 25.6,
  width: 1080,
  height: 1920,
  fps: 30,
  targetLufs: -14,
  maxTruePeakDb: -1.0,
  highlights: [],
};

test('qa stage: all checks pass on a clean, matching render', async () => {
  const stage = createQaStage({
    measure: async () => goodMeasurement,
    detectBlackFrames: async () => [],
    expected: () => goodExpected,
  });
  const result = await stage.run({ job, outputId: 'fb', cancelled: () => false });
  assert.deepEqual(result?.warnings, []);
  const checks = (result?.outputs as { checks: Array<{ name: string; status: string }> }).checks;
  assert.ok(checks.every((c) => c.status === 'pass'));
  assert.deepEqual(
    checks.map((c) => c.name),
    ['duration', 'resolution', 'fps', 'integratedLufs', 'truePeak', 'blackFrames'],
  );
});

test('qa stage: fails on duration drift beyond tolerance', async () => {
  const stage = createQaStage({
    measure: async () => ({ ...goodMeasurement, durationSec: 20 }),
    detectBlackFrames: async () => [],
    expected: () => goodExpected,
  });
  await assert.rejects(
    () => stage.run({ job, outputId: 'fb', cancelled: () => false }),
    (err: unknown) => {
      assert.ok(err instanceof QaFailedError);
      assert.match((err as Error).message, /duration.*measured 20\.00s vs expected 25\.60s/);
      return true;
    },
  );
});

test('qa stage: fails on wrong resolution', async () => {
  const stage = createQaStage({
    measure: async () => ({ ...goodMeasurement, width: 1920, height: 1080 }),
    detectBlackFrames: async () => [],
    expected: () => goodExpected,
  });
  await assert.rejects(
    () => stage.run({ job, outputId: 'fb', cancelled: () => false }),
    /resolution.*1920x1080.*1080x1920/,
  );
});

test('qa stage: fails on true peak exceeding the ceiling (real clipping risk)', async () => {
  const stage = createQaStage({
    measure: async () => ({ ...goodMeasurement, truePeakDb: 0.5 }),
    detectBlackFrames: async () => [],
    expected: () => goodExpected,
  });
  await assert.rejects(
    () => stage.run({ job, outputId: 'fb', cancelled: () => false }),
    /truePeak.*exceeds ceiling/,
  );
});

test('qa stage: integrated LUFS drift is a warning, not a failure (pacing varies legitimately)', async () => {
  const stage = createQaStage({
    measure: async () => ({ ...goodMeasurement, integratedLufs: -27 }),
    detectBlackFrames: async () => [],
    expected: () => goodExpected,
  });
  const result = await stage.run({ job, outputId: 'fb', cancelled: () => false });
  assert.deepEqual(result?.warnings, [
    "integratedLufs: measured -27.00 LUFS vs target -14 (off by 13.00 LU) — verify this isn't a silent/broken audio track, not necessarily a defect on its own",
  ]);
});

test('qa stage: a black segment inside ignoreBlackAfterSec is excluded entirely (e.g. a deliberately dark end card)', async () => {
  const stage = createQaStage({
    measure: async () => goodMeasurement,
    detectBlackFrames: async () => [{ startSec: 24.07, endSec: 25.53 }],
    expected: () => ({ ...goodExpected, ignoreBlackAfterSec: 24.0 }),
  });
  const result = await stage.run({ job, outputId: 'fb', cancelled: () => false });
  assert.deepEqual(result?.warnings, []);
  const checks = (result?.outputs as { checks: Array<{ name: string; status: string }> }).checks;
  assert.ok(checks.some((c) => c.name === 'blackFrames' && c.status === 'pass'));
});

test('qa stage: an end card starting a fraction of a frame before ignoreBlackAfterSec is still excluded', async () => {
  const stage = createQaStage({
    measure: async () => goodMeasurement,
    detectBlackFrames: async () => [{ startSec: 12.0333, endSec: 13.5 }],
    expected: () => ({ ...goodExpected, ignoreBlackAfterSec: 12.034 }),
  });
  const result = await stage.run({ job, outputId: 'fb', cancelled: () => false });
  const checks = (result?.outputs as { checks: Array<{ name: string; status: string }> }).checks;
  assert.ok(checks.some((c) => c.name === 'blackFrames' && c.status === 'pass'));
});

test('qa stage: a black segment before ignoreBlackAfterSec still fails', async () => {
  const stage = createQaStage({
    measure: async () => goodMeasurement,
    detectBlackFrames: async () => [{ startSec: 5, endSec: 6 }],
    expected: () => ({ ...goodExpected, ignoreBlackAfterSec: 24.0 }),
  });
  await assert.rejects(
    () => stage.run({ job, outputId: 'fb', cancelled: () => false }),
    /blackFrames.*1 black segment/,
  );
});

test('qa stage: a long black segment fails; a brief one only warns', async () => {
  const longBlackStage = createQaStage({
    measure: async () => goodMeasurement,
    detectBlackFrames: async () => [{ startSec: 5, endSec: 6 }],
    expected: () => goodExpected,
  });
  await assert.rejects(
    () => longBlackStage.run({ job, outputId: 'fb', cancelled: () => false }),
    /blackFrames.*1 black segment/,
  );

  const briefBlackStage = createQaStage({
    measure: async () => goodMeasurement,
    detectBlackFrames: async () => [{ startSec: 5, endSec: 5.1 }],
    expected: () => goodExpected,
  });
  const result = await briefBlackStage.run({ job, outputId: 'fb', cancelled: () => false });
  assert.equal(result?.warnings?.length, 1);
  assert.match(result!.warnings![0], /blackFrames: 1 brief black frame/);
});

test('qa stage: highlight boxes near an edge warn on the safe-zone check', async () => {
  const stage = createQaStage({
    measure: async () => goodMeasurement,
    detectBlackFrames: async () => [],
    expected: () => ({
      ...goodExpected,
      highlights: [{ x: 0.01, y: 0.5, width: 0.1, height: 0.1 }],
    }),
  });
  const result = await stage.run({ job, outputId: 'fb', cancelled: () => false });
  assert.equal(result?.warnings?.length, 1);
  assert.match(result!.warnings![0], /overlaySafeZone: 1 highlight box/);
});

test('qa stage: a highlight box safely inside the margin passes', async () => {
  const stage = createQaStage({
    measure: async () => goodMeasurement,
    detectBlackFrames: async () => [],
    expected: () => ({
      ...goodExpected,
      highlights: [{ x: 0.3, y: 0.3, width: 0.2, height: 0.2 }],
    }),
  });
  const result = await stage.run({ job, outputId: 'fb', cancelled: () => false });
  assert.deepEqual(result?.warnings, []);
  const checks = (result?.outputs as { checks: Array<{ name: string; status: string }> }).checks;
  assert.ok(checks.some((c) => c.name === 'overlaySafeZone' && c.status === 'pass'));
});

test('qa stage: visionCheck is skipped entirely when not supplied, and warns (not fails) when it flags an issue', async () => {
  const noVisionStage = createQaStage({
    measure: async () => goodMeasurement,
    detectBlackFrames: async () => [],
    expected: () => goodExpected,
  });
  const noVisionResult = await noVisionStage.run({ job, outputId: 'fb', cancelled: () => false });
  const noVisionChecks = (noVisionResult?.outputs as { checks: Array<{ name: string }> }).checks;
  assert.ok(!noVisionChecks.some((c) => c.name === 'visionCheck'));

  let visionCalledWith: string | undefined;
  const visionStage = createQaStage({
    measure: async () => goodMeasurement,
    detectBlackFrames: async () => [],
    expected: () => goodExpected,
    visionCheck: async (outputId) => {
      visionCalledWith = outputId;
      return { ok: false, notes: 'frame 3 looks corrupted' };
    },
  });
  const visionResult = await visionStage.run({ job, outputId: 'fb', cancelled: () => false });
  assert.equal(visionCalledWith, 'fb');
  assert.deepEqual(visionResult?.warnings, ['visionCheck: frame 3 looks corrupted']);
});

test('qa stage: a near-black first frame fails when checkFirstFrame is set', async () => {
  const stage = (luma: number, checkFirstFrame = true) =>
    createQaStage({
      measure: async () => goodMeasurement,
      detectBlackFrames: async () => [],
      firstFrameLuma: async () => luma,
      expected: () => ({ ...goodExpected, checkFirstFrame }),
    });
  await assert.rejects(
    () => stage(16.2).run({ job, outputId: 'fb', cancelled: () => false }),
    /firstFrame — frame 0 is near-black \(mean luma 16\.2 < 24\)/,
  );
  const ok = await stage(58).run({ job, outputId: 'fb', cancelled: () => false });
  const checks = (ok?.outputs as { checks: Array<{ name: string; status: string }> }).checks;
  assert.equal(checks.find((c) => c.name === 'firstFrame')?.status, 'pass');
  const off = await stage(16, false).run({ job, outputId: 'fb', cancelled: () => false });
  const offChecks = (off?.outputs as { checks: Array<{ name: string }> }).checks;
  assert.ok(!offChecks.some((c) => c.name === 'firstFrame'));
});

test('voicelessStretches: gaps before, between and after narration, minus quiet windows', () => {
  assert.deepEqual(
    voicelessStretches({
      narration: [
        { startSec: 0.5, endSec: 4 },
        { startSec: 12, endSec: 15 },
        { startSec: 3, endSec: 6 },
      ],
      quiet: [{ startSec: 18, endSec: 22 }],
      endSec: 25,
    }),
    [
      { startSec: 0, endSec: 0.5 },
      { startSec: 6, endSec: 12 },
      { startSec: 15, endSec: 18 },
      { startSec: 22, endSec: 25 },
    ],
  );
  // A quiet window covering a whole gap removes it.
  assert.deepEqual(
    voicelessStretches({
      narration: [
        { startSec: 0, endSec: 3 },
        { startSec: 8, endSec: 10 },
      ],
      quiet: [{ startSec: 3, endSec: 8 }],
      endSec: 10,
    }),
    [],
  );
});

test('qa stage: a long stretch without narration warns (dead air), naming where', async () => {
  // The pearl post (job 6b32f136): 33–45 s with no voice after the last line.
  const voice = {
    narration: [
      { startSec: 0.3, endSec: 7.8 },
      { startSec: 12, endSec: 17 },
      { startSec: 22, endSec: 33 },
    ],
    quiet: [],
    endSec: 45.4,
  };
  const stage = createQaStage({
    measure: async () => goodMeasurement,
    detectBlackFrames: async () => [],
    expected: () => ({ ...goodExpected, voice }),
  });
  const result = await stage.run({ job, outputId: 'fb', cancelled: () => false });
  assert.equal(result?.warnings?.length, 1);
  assert.match(
    result!.warnings![0]!,
    /^voicelessStretch: 3 stretch\(es\) with no narration over 4s: 7\.8–12\.0s \(4\.2s\)/,
  );
  assert.match(result!.warnings![0]!, /33\.0–45\.4s \(12\.4s\)/);

  const tolerant = createQaStage({
    measure: async () => goodMeasurement,
    detectBlackFrames: async () => [],
    expected: () => ({ ...goodExpected, voice }),
    maxVoicelessSec: 15,
  });
  const ok = await tolerant.run({ job, outputId: 'fb', cancelled: () => false });
  assert.deepEqual(ok?.warnings, []);
  const checks = (ok?.outputs as { checks: Array<{ name: string; status: string }> }).checks;
  assert.equal(checks.find((c) => c.name === 'voicelessStretch')?.status, 'pass');
});

// Track F — per-project loudness tolerance and the soft dead-air warning.
test('qa stage: with lufsFailTolerance, loudness off target fails the job', async () => {
  const stage = createQaStage({
    measure: async () => ({ ...goodMeasurement, integratedLufs: -15.4 }),
    detectBlackFrames: async () => [],
    expected: () => goodExpected,
    lufsFailTolerance: 1,
  });
  await assert.rejects(
    () => stage.run({ job, outputId: 'fb', cancelled: () => false }),
    /integratedLufs.*-15\.40 LUFS vs target -14 ±1/,
  );
  const ok = createQaStage({
    measure: async () => ({ ...goodMeasurement, integratedLufs: -14.6 }),
    detectBlackFrames: async () => [],
    expected: () => goodExpected,
    lufsFailTolerance: 1,
  });
  const result = await ok.run({ job, outputId: 'fb', cancelled: () => false });
  assert.deepEqual(result?.warnings, []);
});

test('qa stage: voicelessWarnSec warns past 2 s and fails past maxVoicelessSec', async () => {
  const voice = (gap: number) => ({
    narration: [
      { startSec: 0, endSec: 5 },
      { startSec: 5 + gap, endSec: 20 },
    ],
    quiet: [],
    endSec: 20,
  });
  const stage = (gap: number) =>
    createQaStage({
      measure: async () => ({ ...goodMeasurement, durationSec: 20 }),
      detectBlackFrames: async () => [],
      expected: () => ({ ...goodExpected, durationSec: 20, voice: voice(gap) }),
      voicelessWarnSec: 2,
      maxVoicelessSec: 4,
    });
  const warned = await stage(3).run({ job, outputId: 'fb', cancelled: () => false });
  assert.match(
    warned?.warnings?.join() ?? '',
    /voicelessStretch: 1 stretch\(es\) with no narration over 2s: 5\.0–8\.0s/,
  );
  await assert.rejects(
    () => stage(4.5).run({ job, outputId: 'fb', cancelled: () => false }),
    /voicelessStretch.*over 4s: 5\.0–9\.5s/,
  );
});
