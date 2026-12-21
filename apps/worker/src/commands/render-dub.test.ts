import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';

import { measureLoudness, mixEpisodeAudio } from '@signal-studio/render-ffmpeg/episode-mix';

import { createLogger } from '../logger.ts';
import type { MasterTimings } from '../master-timings.ts';
import { audioDurationSec } from '../qa-measure.ts';
import {
  DubOverrunError,
  fitToSlot,
  overrunReport,
  renderDubCommand,
  type RenderDubDeps,
} from './render-dub.ts';

const run = promisify(execFile);
let dir: string;

const timings: MasterTimings = {
  version: 1,
  jobId: 'job-1',
  fps: 30,
  durationMs: 11500,
  language: 'en',
  loudness: { targetLufs: -14, maxTruePeakDb: -1 },
  shots: [
    { id: 'a', startMs: 0, durationMs: 4000, narrated: true },
    { id: 'b', startMs: 4000, durationMs: 3000, narrated: true },
    { id: 'c', startMs: 7000, durationMs: 2000, narrated: false },
  ],
  music: [{ fromSec: 0, toSec: 11.5, gainDb: -14, source: { kind: 'kit', key: 'tension' } }],
  ambience: { key: 'stadium_hum', gainDb: -36 },
  sfx: [{ key: 'ref_whistle', atSec: 5, gainDb: -10 }],
};

async function tone(file: string, lavfi: string, sec: number, rate = 48000, ch = 1) {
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

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'render-dub-'));
  const read = 'anoisesrc=color=white:amplitude=0.3,highpass=f=2500';
  await tone(path.join(dir, 'es-a-3.5.wav'), read, 3.5, 24000);
  await tone(path.join(dir, 'es-b-3.1.wav'), read, 3.1, 24000);
  await tone(path.join(dir, 'es-b-3.5.wav'), read, 3.5, 24000);
  await tone(path.join(dir, 'tension.mp3'), 'sine=frequency=220', 6, 44100, 2);
  await tone(path.join(dir, 'hum.wav'), 'anoisesrc=color=brown:amplitude=0.2', 5, 48000, 2);
  await tone(path.join(dir, 'whistle.wav'), 'sine=frequency=3000', 0.5, 44100, 1);
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

function deps(reads: Record<string, string>, opts: { lock?: boolean } = {}) {
  const stored: Record<string, string> = {};
  const records: Array<{ kind: string; url: string; meta: Record<string, unknown> }> = [];
  const d: RenderDubDeps = {
    jobsRepo: { getById: async () => ({ id: 'job-1', org_id: 'org', project_id: 'p' }) } as never,
    projectsRepo: {
      getById: async () => ({ config: { providers: { storage: 'r2' }, qa: { lufsTolerance: 1 } } }),
    } as never,
    createArtifactsRepo: () => ({
      listForJob: async () => (opts.lock === false ? [] : [{ kind: 'master-timings' }]) as never,
      record: async (
        _j: string,
        _s: string,
        kind: string,
        url: string,
        meta: Record<string, unknown>,
      ) => {
        records.push({ kind, url, meta });
        return {} as never;
      },
    }),
    createStorage: () => ({
      signedUrl: async (key: string) => `mem://${key}`,
      put: async ({ localPath, key }: { localPath: string; key: string }) => {
        stored[key] = localPath;
        return { url: `https://r2.test/${key}` };
      },
    }),
    fetchFn: (async (url: string) => {
      const key = url.replace('mem://', '');
      if (key === 'jobs/job-1/meta/master-timings.json') return Response.json(timings);
      const m = /uploads\/dub-es\/(\w+)\.wav$/.exec(key);
      if (m && reads[m[1]]) return new Response(await readFile(path.join(dir, reads[m[1]])));
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch,
    fetchKitFiles: async (keys: string[]) => {
      const files: Record<string, string> = {
        tension: 'tension.mp3',
        stadium_hum: 'hum.wav',
        ref_whistle: 'whistle.wav',
      };
      return Object.fromEntries(keys.map((k) => [k, path.join(dir, files[k])]));
    },
    audioDurationSec,
    mixEpisodeAudio,
    measureLoudness,
    wordTimings: async ({ language }) => [
      { text: language === 'es' ? 'Hola.' : '?', start: 0.1, end: 0.6 },
    ],
  };
  return { deps: d, stored, records };
}

const logger = createLogger({ level: 'error' });

test('fitToSlot / overrunReport: pad, ≤12% sped up, beyond that a report with what to cut', () => {
  assert.equal(fitToSlot('a', 3000, 3800).action, 'pad');
  const t = fitToSlot('b', 3100, 2800);
  assert.equal(t.action, 'tempo');
  assert.equal(fitToSlot('c', 3500, 2800).action, 'overrun');
  assert.equal(
    overrunReport('es', [fitToSlot('c', 3500, 2800)]),
    'dub "es": 1 shot(s) too long for the picture:\n  c: 3.50s read for a 2.80s slot (25% over; the limit is 12%) — cut about 1 word(s), 0.36s',
  );
});

test('renderDubCommand: places each read in its slot under the same beds; matches the master', async () => {
  const { deps: d, stored, records } = deps({ a: 'es-a-3.5.wav', b: 'es-b-3.1.wav' });
  const result = await renderDubCommand({ jobId: 'job-1', lang: 'es' }, d, logger);

  // b read 3.1 s for a 2.8 s slot (3 s minus the 0.2 s tail): sped up 10.7%.
  assert.deepEqual(result.tempo, { b: 1.107 });
  assert.match(result.warnings.join(), /b: sped up 10\.7%/);
  assert.ok(Math.abs(result.durationMs - timings.durationMs) <= 100, `${result.durationMs} ms`);
  assert.ok(Math.abs(result.lufs - -14) <= 1, `${result.lufs} LUFS`);
  assert.ok(result.truePeakDb <= -1, `${result.truePeakDb} dBTP`);
  assert.ok(stored['jobs/job-1/rendered/dub-es.m4a']);
  assert.ok(stored['jobs/job-1/rendered/dub-es.srt']);
  assert.deepEqual(
    records.map((r) => r.kind),
    ['dub-audio', 'dub-srt'],
  );
  assert.equal(records[0].meta.lang, 'es');
});

test('renderDubCommand: a read over 12% fails before mixing, naming the shot', async () => {
  const { deps: d, stored } = deps({ a: 'es-a-3.5.wav', b: 'es-b-3.5.wav' });
  await assert.rejects(
    renderDubCommand({ jobId: 'job-1', lang: 'es' }, d, logger),
    (err: unknown) =>
      err instanceof DubOverrunError &&
      /b: 3\.50s read for a 2\.80s slot \(25% over/.test((err as Error).message),
  );
  assert.deepEqual(stored, {});
});

test('renderDubCommand: refuses a job without a picture lock, a missing read, or an unknown shot', async () => {
  await assert.rejects(
    renderDubCommand({ jobId: 'job-1', lang: 'es' }, deps({}, { lock: false }).deps, logger),
    /has no picture lock/,
  );
  await assert.rejects(
    renderDubCommand({ jobId: 'job-1', lang: 'es' }, deps({ a: 'es-a-3.5.wav' }).deps, logger),
    /no translated narration for b — upload jobs\/job-1\/uploads\/dub-es\/<shotId>\.wav/,
  );
  await assert.rejects(
    renderDubCommand(
      { jobId: 'job-1', lang: 'es', scripts: { z9: 'hola' } },
      deps({ a: 'es-a-3.5.wav', b: 'es-b-3.1.wav' }).deps,
      logger,
    ),
    /no shot "z9"/,
  );
  await assert.rejects(
    renderDubCommand({ jobId: 'job-1', lang: 'Spanish' }, deps({}).deps, logger),
    /use a code like es/,
  );
});
