import { execFile } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { copyFile, mkdir, readFile, statfs, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { Manifest, type ManifestT } from '@signal-studio/core/schemas';
import type { ArtifactRow, JobRow } from '@signal-studio/db/repos';
import type { StorageProvider } from '@signal-studio/providers/contracts';
import { measureLoudness, mixEpisodeAudio } from '@signal-studio/render-ffmpeg/episode-mix';

import type { Logger } from '../logger.ts';
import { audioDurationSec } from '../qa-measure.ts';
import { validateSrt } from '../srt.ts';
import { renderDubCommand, type RenderDubDeps } from './render-dub.ts';
import { runJob, type RunJobDeps } from './run-job.ts';

/**
 * Track F phase 5: `ss bench --minutes 10 --out <dir> [--aspect 16:9|9:16]
 * [--dub es]` — a synthetic football episode through the real worker path
 * (case-file handler, Kokoro, Whisper, the episode mix, Remotion, QA, .srt,
 * picture lock), with the database replaced by memory and R2 by a local
 * folder, so it runs the same on a laptop and inside the production image.
 * It reports wall-clock, peak memory of the whole process tree (and the
 * container's cgroup peak when there is one), peak temp disk, and checks the
 * result: loudness, true peak, format, the .srt, frames.
 */

const run = promisify(execFile);

export type BenchOptions = {
  minutes: number;
  outDir: string;
  aspect: '16:9' | '9:16';
  dub?: string;
};

export type BenchDeps = Omit<
  RunJobDeps,
  'jobsRepo' | 'projectsRepo' | 'createArtifactsRepo' | 'createStageStore' | 'createStorage'
> & {
  createLocalStorage: (root: string) => StorageProvider;
};

// ~150 wpm: one shot of narration lasts about 18 s.
const SHOT_WORDS = 45;
const SENTENCES = [
  'The stadium in Asuncion was already full two hours before kick-off',
  'Nobody gave the visitors a chance against the champions that night',
  'The goalkeeper walked the length of the pitch to take the free kick himself',
  'For seventy minutes the back line held its shape under constant pressure',
  'Then a single long ball changed the whole story of the tournament',
  'The coach had picked a team of part-timers and borrowed boots',
  'In the dressing room nobody spoke until the captain stood up',
  'The press called it a miracle but the players called it a plan',
  'Every pass in the second half seemed to cost them something',
  'When the whistle finally went the silence lasted only a heartbeat',
];

function narration(i: number, words = SHOT_WORDS): string {
  const out: string[] = [];
  for (let k = 0; out.join(' ').split(' ').length < words; k++) {
    out.push(`${SENTENCES[(i + k) % SENTENCES.length]}.`);
  }
  return out.join(' ').split(' ').slice(0, words).join(' ').replace(/[^.]$/, '$&.');
}

function pitchVisual(i: number) {
  return {
    kind: 'tacticalPitch',
    scorebug: { home: 'PAR', away: 'FRA', score: `${i}-0`, minute: `${60 + i * 5}'` },
    teams: { home: { color: '#D52B1E' }, away: { color: '#002395' } },
    players: [
      {
        id: 'p1',
        team: 'home',
        number: 9,
        label: 'Striker',
        path: [
          [0, 50, 30],
          [4, 85, 34],
        ],
      },
      {
        id: 'p2',
        team: 'away',
        number: 4,
        path: [
          [0, 80, 40],
          [4, 90, 36],
        ],
      },
      {
        id: 'gk',
        team: 'away',
        number: 1,
        label: 'Keeper',
        path: [
          [0, 103, 34],
          [4, 101, 33],
        ],
      },
    ],
    ball: {
      path: [
        [0, 48, 30],
        [2, 80, 34],
        [4, 100, 34],
      ],
    },
    arrows: [{ from: [50, 30], to: [85, 34], at: 0.5, style: 'run' }],
    zones: [{ x: 88.5, y: 13.84, w: 16.5, h: 40.32, at: 1, to: 6 }],
    labels: [{ text: 'The back line pushes up', at: 1, to: 6 }],
  };
}

// The episode: clips, AI stills with Ken Burns, charts and three tactical
// pitches, in turn; three shots carry supplied narration (one raw L16).
export function benchManifest(minutes: number, aspect: '16:9' | '9:16'): ManifestT {
  const shots = Math.max(3, Math.round((minutes * 60) / 18.5));
  const pitchAt = new Set([
    Math.floor(shots * 0.25),
    Math.floor(shots * 0.5),
    Math.floor(shots * 0.75),
  ]);
  const supplied = new Map([
    [1, 'ai-studio-1.wav'],
    [2, 'ai-studio-2.pcm'],
    [3, 'ai-studio-3.wav'],
  ]);
  const half = Math.max(1, Math.floor(shots / 2));
  const list = Array.from({ length: shots }, (_, i) => {
    const id = `s${String(i + 1).padStart(2, '0')}`;
    const base = { id, voiceover_text: narration(i) };
    const narrationFile = supplied.get(i);
    const extra: Record<string, unknown> = narrationFile ? { narration: narrationFile } : {};
    if (i % 7 === 3) extra.sfx = [{ key: 'crowd_roar', atSec: 2 }];
    if (i % 9 === 0) extra.sfx = [{ key: 'ref_whistle', atSec: 0.5 }];
    if (pitchAt.has(i)) return { ...base, ...extra, visual: pitchVisual(i) };
    switch (i % 5) {
      case 0:
        return {
          ...base,
          ...extra,
          clip: `clip-${i % 2}.mp4`,
          scorebug: { home: 'PAR', away: 'FRA', score: '0-0', minute: "70'" },
        };
      case 1:
        return { ...base, ...extra, image: 'still-a.png', ai_label: true, motion: 'push' };
      case 2:
        return {
          ...base,
          ...extra,
          image: 'still-b.png',
          ai_label: true,
          motion: 'micro_push',
          lower_third: { title: 'Jose Luis Chilavert', subtitle: 'Paraguay, goalkeeper' },
        };
      case 3:
        return { ...base, ...extra, visual: { kind: 'counter', value: 1998, label: 'WORLD CUP' } };
      default:
        return {
          ...base,
          ...extra,
          visual: {
            kind: 'barChart',
            title: 'Shots on target',
            bars: [
              { label: 'Paraguay', value: 2 },
              { label: 'France', value: 11 },
            ],
          },
        };
    }
  });
  return Manifest.parse({
    version: '1',
    projectRef: 'BENCH_ep0',
    template: 'case-file',
    visual: { mode: 'case-file' },
    case_file: { caseId: 'bench-ep0', aspectRatio: aspect, skin: 'football-archive' },
    shots: list,
    audio: {
      voice: 'bm_george',
      music: {
        segments: [
          { fromShotId: list[0].id, toShotId: list[half - 1].id, kit: 'tension' },
          { fromShotId: list[half].id, toShotId: list[shots - 1].id, kit: 'somber' },
        ],
      },
      ambience: { key: 'stadium_hum' },
    },
    outputs: ['yt'],
    captions_burned: { yt: aspect === '9:16' },
    captions_export_srt: true,
    gates: [],
    publish: [],
  });
}

const BENCH_PROJECT = {
  slug: 'bench-football',
  orgId: 'bench',
  displayName: 'Underdog Football Archive',
  language: 'en',
  defaults: { template: 'case-file', voice: 'bm_george', speed: 1, outputs: ['yt'] },
  gates: [],
  publishTargets: [],
  providers: {
    tts: 'kokoro-js',
    captions: 'whisper',
    image: 'fal',
    storage: 'local',
    publish: 'youtube',
  },
  qa: {
    targetLufs: -14,
    maxTruePeakDb: -1,
    visionCheck: false,
    lufsTolerance: 1,
    voicelessWarnSec: 2,
    maxVoicelessSec: 4,
  },
};

// Sums VmRSS over this process and every descendant (Chrome, ffmpeg).
function treeRssBytes(): number {
  const parent = new Map<number, number>();
  const rss = new Map<number, number>();
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      const kb = /VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${name}/status`, 'utf8'))?.[1];
      parent.set(Number(name), ppid);
      rss.set(Number(name), Number(kb ?? 0) * 1024);
    } catch {
      // the process ended while we looked
    }
  }
  const inTree = (pid: number): boolean => {
    for (let p = pid, hops = 0; p > 1 && hops < 64; hops++) {
      if (p === process.pid) return true;
      p = parent.get(p) ?? 0;
    }
    return false;
  };
  let total = 0;
  for (const [pid, bytes] of rss) if (inTree(pid)) total += bytes;
  return total;
}

function cgroupPeakBytes(): number | undefined {
  for (const f of [
    '/sys/fs/cgroup/memory.peak',
    '/sys/fs/cgroup/memory/memory.max_usage_in_bytes',
  ]) {
    try {
      return Number(readFileSync(f, 'utf8').trim());
    } catch {
      // not in a container / cgroup v1 vs v2
    }
  }
  return undefined;
}

// A local-storage `file://` URL read like an http one.
function fileAwareFetch(): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith('file://')) {
      try {
        return new Response(await readFile(new URL(url)));
      } catch {
        return new Response(null, { status: 404 });
      }
    }
    return fetch(input, init);
  }) as typeof fetch;
}

async function sh(cmd: string, args: string[]) {
  const { stdout, stderr } = await run(cmd, args, { maxBuffer: 64 * 1024 * 1024 });
  return { stdout, stderr };
}

async function makeAssets(uploads: string, manifest: ManifestT, deps: BenchDeps) {
  const put = async (shotId: string, file: string, from: string) => {
    await mkdir(path.join(uploads, shotId), { recursive: true });
    await copyFile(from, path.join(uploads, shotId, file));
  };
  const src = path.join(uploads, '_src');
  await mkdir(src, { recursive: true });
  for (const n of [0, 1]) {
    await sh('ffmpeg', [
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      `testsrc2=s=1920x1080:r=30:d=24`,
      '-vf',
      n ? 'hue=h=90' : 'null',
      '-pix_fmt',
      'yuv420p',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      path.join(src, `clip-${n}.mp4`),
    ]);
  }
  await sh('ffmpeg', [
    '-y',
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'gradients=s=1920x1080:c0=0x1e3a2a:c1=0xc9a227',
    '-frames:v',
    '1',
    path.join(src, 'still-a.png'),
  ]);
  await sh('ffmpeg', [
    '-y',
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'gradients=s=1920x1080:c0=0x0d1117:c1=0x8a1c1c',
    '-frames:v',
    '1',
    path.join(src, 'still-b.png'),
  ]);
  for (const shot of manifest.shots) {
    const file = shot.clip ?? shot.image;
    if (file) await put(shot.id, file, path.join(src, file));
    if (typeof shot.narration === 'string') {
      // An "AI Studio" read: Kokoro here; one of them as raw 24 kHz L16.
      const { wavPath } = await deps.synthesise({
        text: shot.voiceover_text!,
        voice: 'am_michael',
        speed: 1,
      });
      const dest = path.join(src, shot.narration);
      if (shot.narration.endsWith('.pcm')) {
        await sh('ffmpeg', [
          '-y',
          '-v',
          'error',
          '-i',
          wavPath,
          '-ar',
          '24000',
          '-ac',
          '1',
          '-f',
          's16le',
          dest,
        ]);
      } else {
        await copyFile(wavPath, dest);
      }
      await put(shot.id, shot.narration, dest);
    }
  }
}

export async function benchCommand(opts: BenchOptions, deps: BenchDeps, logger: Logger) {
  const jobId = `bench-${opts.aspect === '9:16' ? 'short' : 'ep0'}-${Date.now()}`;
  const storageRoot = path.join(opts.outDir, 'storage');
  const manifest = benchManifest(opts.minutes, opts.aspect);
  const t0 = Date.now();
  await makeAssets(path.join(storageRoot, 'jobs', jobId, 'uploads'), manifest, deps);
  logger.info('bench: assets ready', {
    shots: manifest.shots.length,
    secs: (Date.now() - t0) / 1000,
  });

  const artifacts: ArtifactRow[] = [];
  const job: JobRow = {
    id: jobId,
    org_id: 'bench',
    project_id: 'bench',
    manifest,
    status: 'created',
    created_at: '',
    updated_at: '',
  } as JobRow;
  const stageRuns = new Map<string, unknown>();
  const storage = deps.createLocalStorage(storageRoot);
  const fetchFn = fileAwareFetch();
  const runDeps: RunJobDeps = {
    ...deps,
    fetchFn,
    jobsRepo: {
      getById: async () => job,
      updateStatus: async (_id: string, s: string) => void (job.status = s as JobRow['status']),
      updateStatusIf: async (_id: string, _f: string, s: string) => (
        (job.status = s as JobRow['status']),
        true
      ),
      markFailed: async (_id: string, f: unknown) => {
        job.status = 'failed';
        logger.error('bench: job failed', { failure: f });
      },
      heartbeat: async () => {},
    } as never,
    projectsRepo: {
      getById: async () => ({
        id: 'bench',
        org_id: 'bench',
        slug: BENCH_PROJECT.slug,
        config: BENCH_PROJECT,
      }),
    } as never,
    createArtifactsRepo: () =>
      ({
        record: async (
          jid: string,
          stage: string,
          kind: string,
          url: string,
          metadata: Record<string, unknown>,
        ) => {
          const row = {
            id: String(artifacts.length),
            org_id: 'bench',
            job_id: jid,
            stage_name: stage,
            kind,
            url,
            metadata,
            created_at: new Date().toISOString(),
            updated_at: '',
          };
          artifacts.push(row);
          return row;
        },
        listForJob: async () => artifacts,
      }) as never,
    createStageStore: () =>
      ({
        getLastRun: async (_j: string, s: string, o?: string) =>
          stageRuns.get(`${s}:${o ?? ''}`) ?? null,
        recordStart: async () => {},
        recordEnd: async (_j: string, s: string, r: unknown, o?: string) =>
          void stageRuns.set(`${s}:${o ?? ''}`, r),
        log: async () => {},
      }) as never,
    createStorage: () => storage,
    confirmDeskPost: undefined,
    alertJobFailed: undefined,
  };

  // Memory and temp disk, sampled every 2 s while the job runs.
  const tmp = os.tmpdir();
  const free0 = await statfs(tmp).then((s) => s.bavail * s.bsize);
  let peakRss = 0;
  let minFree = free0;
  const sampler = setInterval(() => {
    peakRss = Math.max(peakRss, treeRssBytes());
    void statfs(tmp).then((s) => (minFree = Math.min(minFree, s.bavail * s.bsize)));
  }, 2000);
  const tJob = Date.now();
  try {
    await runJob({ jobId }, runDeps, logger);
  } finally {
    clearInterval(sampler);
  }
  const jobSecs = (Date.now() - tJob) / 1000;
  const report: Record<string, unknown> = {
    jobId,
    status: job.status,
    shots: manifest.shots.length,
    jobWallClockSec: Math.round(jobSecs),
    peakTreeRssMB: Math.round(peakRss / 2 ** 20),
    cgroupPeakMB: cgroupPeakBytes() && Math.round(cgroupPeakBytes()! / 2 ** 20),
    peakTempDiskMB: Math.round((free0 - minFree) / 2 ** 20),
  };

  const rendered = path.join(storageRoot, 'jobs', jobId, 'rendered');
  const video = path.join(rendered, 'yt.mp4');
  const { stdout } = await sh('ffprobe', [
    '-v',
    'error',
    '-show_entries',
    'stream=codec_name,width,height,sample_rate,channels:format=duration,size',
    '-of',
    'json',
    video,
  ]);
  const probe = JSON.parse(stdout);
  const { stderr } = await sh('ffmpeg', [
    '-nostats',
    '-i',
    video,
    '-af',
    'ebur128=peak=true',
    '-f',
    'null',
    '-',
  ]);
  const summary = stderr.slice(stderr.lastIndexOf('Summary:'));
  report.video = {
    durationSec: Number(probe.format.duration),
    sizeMB: Math.round(Number(probe.format.size) / 2 ** 20),
    streams: probe.streams,
    integratedLufs: Number(/I:\s+(-?[\d.]+) LUFS/.exec(summary)?.[1]),
    truePeakDbtp: Number(/Peak:\s+(-?[\d.]+) dBFS/.exec(summary)?.[1]),
    realTimeFactor: Number((jobSecs / Number(probe.format.duration)).toFixed(2)),
  };
  const srt = readdirSync(rendered).find((f) => f.endsWith('.srt'));
  if (srt)
    report.srt = { file: srt, ...validateSrt(readFileSync(path.join(rendered, srt), 'utf8')) };
  report.artifacts = artifacts.map((a) => a.kind);
  const qa = [...stageRuns.entries()].find(([k]) => k.startsWith('qa:'))?.[1] as
    { outputs?: unknown } | undefined;
  report.qa = qa?.outputs;

  const lock = JSON.parse(
    readFileSync(path.join(storageRoot, 'jobs', jobId, 'meta', 'master-timings.json'), 'utf8'),
  );
  report.pictureLock = { shots: lock.shots.length, durationMs: lock.durationMs };

  for (const at of [0.1, 0.5, 0.97]) {
    await sh('ffmpeg', [
      '-y',
      '-v',
      'error',
      '-ss',
      String(Number(probe.format.duration) * at),
      '-i',
      video,
      '-frames:v',
      '1',
      path.join(opts.outDir, `frame-${Math.round(at * 100)}.png`),
    ]);
  }

  if (opts.dub) {
    report.dub = await benchDub(
      opts.dub,
      jobId,
      manifest,
      storageRoot,
      storage,
      fetchFn,
      deps,
      artifacts,
      logger,
    );
  }
  await writeFile(path.join(opts.outDir, 'bench-report.json'), JSON.stringify(report, null, 2));
  logger.info('bench: done', report);
  return report;
}

// The dub: a Spanish voice reads a shortened script per shot (translations
// run long; the slot fitting is part of what's measured).
async function benchDub(
  lang: string,
  jobId: string,
  manifest: ManifestT,
  storageRoot: string,
  storage: StorageProvider,
  fetchFn: typeof fetch,
  deps: BenchDeps,
  artifacts: ArtifactRow[],
  logger: Logger,
) {
  const voice = lang === 'es' ? 'ef_dora' : lang === 'pt' ? 'pf_dora' : 'ff_siwis';
  for (const shot of manifest.shots) {
    if (!shot.voiceover_text) continue;
    const words = shot.voiceover_text.split(' ');
    const { wavPath } = await deps.synthesise({
      text: words.slice(0, Math.round(words.length * 0.9)).join(' '),
      voice,
      speed: 1.05,
    });
    const dir = path.join(storageRoot, 'jobs', jobId, 'uploads', `dub-${lang}`);
    await mkdir(dir, { recursive: true });
    await copyFile(wavPath, path.join(dir, `${shot.id}.wav`));
  }
  const dubDeps: RenderDubDeps = {
    jobsRepo: {
      getById: async () => ({ id: jobId, org_id: 'bench', project_id: 'bench' }),
    } as never,
    projectsRepo: { getById: async () => ({ config: BENCH_PROJECT }) } as never,
    createArtifactsRepo: () =>
      ({
        listForJob: async () => artifacts,
        record: async (
          _j: string,
          _s: string,
          kind: string,
          url: string,
          metadata: Record<string, unknown>,
        ) => {
          artifacts.push({ kind, url, metadata } as ArtifactRow);
          return {} as ArtifactRow;
        },
      }) as never,
    createStorage: () => storage,
    fetchFn,
    fetchKitFiles: deps.fetchKitFiles!,
    audioDurationSec,
    mixEpisodeAudio,
    measureLoudness,
    wordTimings: deps.wordTimings,
  };
  const t = Date.now();
  const result = await renderDubCommand({ jobId, lang }, dubDeps, logger);
  const master = JSON.parse(
    readFileSync(path.join(storageRoot, 'jobs', jobId, 'meta', 'master-timings.json'), 'utf8'),
  );
  return {
    wallClockSec: Math.round((Date.now() - t) / 1000),
    durationMs: result.durationMs,
    masterMs: master.durationMs,
    driftMs: result.durationMs - master.durationMs,
    lufs: result.lufs,
    truePeakDb: result.truePeakDb,
    tempoShots: Object.keys(result.tempo).length,
    warnings: result.warnings.length,
  };
}
