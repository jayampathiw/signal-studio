import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { NonRetryableError } from '@signal-studio/core/state';
import type { ArtifactsRepo, JobsRepo, ProjectsRepo } from '@signal-studio/db/repos';
import type { CaptionsProvider, StorageProvider } from '@signal-studio/providers/contracts';
import type {
  EpisodeMixInput,
  EpisodeMixResult,
  LoudnormStats,
} from '@signal-studio/render-ffmpeg/episode-mix';

import { narrationCaptionWords } from '../caption-words.ts';
import type { Logger } from '../logger.ts';
import {
  MASTER_TIMINGS_KIND,
  masterTimingsKey,
  type MasterTimings,
  type MusicSource,
} from '../master-timings.ts';
import { downloadNarration, normaliseNarration, type RawAudio } from '../narration.ts';
import { buildCues, formatSrt, validateSrt, type SrtWord } from '../srt.ts';

/**
 * Track F: `ss render-dub --job <id> --lang es` (and the MCP `render_dub`
 * tool, queued on the worker) — an audio-only dub of a finished case-file
 * episode, for YouTube Studio's multi-language audio (the Data API has no
 * dub upload; it's added by hand: Languages → Add language → Dub).
 *
 * The picture is locked (master-timings.json): each translated read goes in
 * its shot's slot, starting where the English one did. Translations run
 * long (Spanish/Portuguese/French often 10–25 %), so a read that's too long
 * is sped up pitch-preserved by at most 12 % (`atempo`); anything longer
 * fails before mixing, listing every shot to cut. The same music, ambience
 * and SFX go under it, mastered like the original, and the dub must match
 * the master's length within 100 ms.
 *
 * Translated reads come from uploads under `jobs/<id>/uploads/dub-<lang>/
 * <shotId>.<wav|mp3|m4a|pcm>` (presign_upload with shotId "dub-<lang>"),
 * or links in `tracks`. `scripts` (the translated text per shot) gives the
 * .srt the script's spelling; without it the .srt is Whisper's.
 */

const execFileAsync = promisify(execFile);
export const MAX_TEMPO = 1.12;
export const MAX_DRIFT_MS = 100;
// A translated read may run this far into the scene's tail.
const SLOT_TAIL_MS = 200;
const WORDS_PER_SEC = 2.5;
const DUB_EXTS = ['wav', 'mp3', 'm4a', 'pcm'];

export const DUB_AUDIO_KIND = 'dub-audio';
export const DUB_SRT_KIND = 'dub-srt';

export type RenderDubOptions = {
  jobId: string;
  lang: string;
  tracks?: Record<string, string>;
  scripts?: Record<string, string>;
  trimSilence?: boolean;
};

export type RenderDubDeps = {
  jobsRepo: Pick<JobsRepo, 'getById'>;
  projectsRepo: Pick<ProjectsRepo, 'getById'>;
  createArtifactsRepo: (orgId: string) => Pick<ArtifactsRepo, 'record' | 'listForJob'>;
  // By the project's storage provider id (r2 in production).
  createStorage: (providerId: string) => Pick<StorageProvider, 'put' | 'signedUrl'>;
  fetchFn: typeof fetch;
  fetchKitFiles: (keys: string[], workDir: string) => Promise<Record<string, string>>;
  audioDurationSec: (file: string) => Promise<number>;
  mixEpisodeAudio: (input: EpisodeMixInput) => Promise<EpisodeMixResult>;
  measureLoudness: (
    file: string,
    targetLufs: number,
    maxTruePeakDb: number,
  ) => Promise<LoudnormStats>;
  wordTimings?: CaptionsProvider['wordTimings'];
  // Pitch-preserving speed-up of a read into its slot; ffmpeg atempo by default.
  stretch?: (inPath: string, outPath: string, tempo: number) => Promise<void>;
};

export type RenderDubResult = {
  audioUrl: string;
  srtUrl?: string;
  durationMs: number;
  lufs: number;
  truePeakDb: number;
  tempo: Record<string, number>;
  warnings: string[];
};

export class DubOverrunError extends NonRetryableError {}

export type SlotFit =
  | { shotId: string; action: 'pad'; readMs: number; slotMs: number }
  | { shotId: string; action: 'tempo'; readMs: number; slotMs: number; tempo: number }
  | { shotId: string; action: 'overrun'; readMs: number; slotMs: number };

export function fitToSlot(shotId: string, readMs: number, slotMs: number): SlotFit {
  if (readMs <= slotMs) return { shotId, action: 'pad', readMs, slotMs };
  const tempo = readMs / slotMs;
  if (tempo <= MAX_TEMPO) return { shotId, action: 'tempo', readMs, slotMs, tempo };
  return { shotId, action: 'overrun', readMs, slotMs };
}

export function overrunReport(lang: string, fits: SlotFit[]): string {
  const lines = fits
    .filter((f) => f.action === 'overrun')
    .map((f) => {
      const over = (f.readMs - f.slotMs * MAX_TEMPO) / 1000;
      const pct = Math.round((f.readMs / f.slotMs - 1) * 100);
      return `  ${f.shotId}: ${(f.readMs / 1000).toFixed(2)}s read for a ${(f.slotMs / 1000).toFixed(2)}s slot (${pct}% over; the limit is ${Math.round((MAX_TEMPO - 1) * 100)}%) — cut about ${Math.ceil(over * WORDS_PER_SEC)} word(s), ${over.toFixed(2)}s`;
    });
  return `dub "${lang}": ${lines.length} shot(s) too long for the picture:\n${lines.join('\n')}`;
}

async function atempo(inPath: string, outPath: string, tempo: number): Promise<void> {
  await execFileAsync('ffmpeg', [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    inPath,
    '-af',
    `atempo=${tempo.toFixed(5)}`,
    '-c:a',
    'pcm_s16le',
    outPath,
  ]);
}

async function download(fetchFn: typeof fetch, url: string, dest: string): Promise<boolean> {
  const res = await fetchFn(url);
  if (!res.ok) return false;
  await mkdir(path.dirname(dest), { recursive: true });
  await writeFile(dest, Buffer.from(await res.arrayBuffer()));
  return true;
}

export async function renderDubCommand(
  opts: RenderDubOptions,
  deps: RenderDubDeps,
  logger: Logger,
): Promise<RenderDubResult> {
  if (!/^[a-z]{2}(-[A-Z]{2})?$/.test(opts.lang)) {
    throw new NonRetryableError(
      `render-dub: language "${opts.lang}" — use a code like es, pt or fr`,
    );
  }
  const job = await deps.jobsRepo.getById(opts.jobId);
  if (!job) throw new NonRetryableError(`render-dub: job "${opts.jobId}" not found`);
  const artifactsRepo = deps.createArtifactsRepo(job.org_id);
  const rows = await artifactsRepo.listForJob(job.id);
  if (!rows.some((a) => a.kind === MASTER_TIMINGS_KIND)) {
    throw new NonRetryableError(
      `render-dub: job "${job.id}" has no picture lock — only a case-file episode with its own mix (music segments, ambience or SFX) can be dubbed, after it has rendered`,
    );
  }
  const project = await deps.projectsRepo.getById(job.project_id);
  const qa = project?.config.qa;
  const storage = deps.createStorage(project?.config.providers?.storage ?? 'r2');
  const io = { ...deps, storage };

  const tmp = await mkdtemp(path.join(os.tmpdir(), `dub-${opts.lang}-`));
  const warnings: string[] = [];
  try {
    const res = await deps.fetchFn(await storage.signedUrl(masterTimingsKey(job.id)));
    if (!res.ok) throw new Error(`render-dub: picture lock unreadable (HTTP ${res.status})`);
    const timings = (await res.json()) as MasterTimings;
    const narrated = timings.shots.filter((s) => s.narrated);
    const known = new Set(timings.shots.map((s) => s.id));

    const unknown = Object.keys({ ...opts.tracks, ...opts.scripts }).filter((id) => !known.has(id));
    if (unknown.length > 0) {
      throw new NonRetryableError(
        `render-dub: no shot ${unknown.map((id) => `"${id}"`).join(', ')} in this episode`,
      );
    }

    // Each narrated shot's translated read, as a 48 kHz WAV.
    const reads: Record<string, string> = {};
    const missing: string[] = [];
    for (const shot of narrated) {
      const raw = await translatedRead(io, job.id, opts, shot.id, path.join(tmp, 'raw'));
      if (!raw) {
        missing.push(shot.id);
        continue;
      }
      reads[shot.id] = await normaliseNarration(
        raw,
        path.join(tmp, 'read', `${shot.id}.wav`),
        opts.trimSilence === true,
      );
    }
    if (missing.length > 0) {
      throw new NonRetryableError(
        `render-dub "${opts.lang}": no translated narration for ${missing.join(', ')} — upload jobs/${job.id}/uploads/dub-${opts.lang}/<shotId>.wav (presign_upload, shotId "dub-${opts.lang}") or pass tracks`,
      );
    }

    // Fit every read to its slot before mixing anything.
    const fits: SlotFit[] = [];
    for (const shot of narrated) {
      const readMs = Math.round((await deps.audioDurationSec(reads[shot.id])) * 1000);
      fits.push(fitToSlot(shot.id, readMs, Math.max(1, shot.durationMs - SLOT_TAIL_MS)));
    }
    if (fits.some((f) => f.action === 'overrun')) {
      throw new DubOverrunError(overrunReport(opts.lang, fits));
    }
    const tempo: Record<string, number> = {};
    const stretch = deps.stretch ?? atempo;
    for (const fit of fits) {
      if (fit.action !== 'tempo') continue;
      const out = path.join(tmp, 'read', `${fit.shotId}.tempo.wav`);
      await stretch(reads[fit.shotId], out, fit.tempo);
      reads[fit.shotId] = out;
      tempo[fit.shotId] = Number(fit.tempo.toFixed(3));
      warnings.push(
        `${fit.shotId}: sped up ${((fit.tempo - 1) * 100).toFixed(1)}% to fit its ${(fit.slotMs / 1000).toFixed(2)}s slot`,
      );
    }

    const beds = await fetchBeds(io, timings, path.join(tmp, 'beds'));
    const outPath = path.join(tmp, `dub-${opts.lang}.m4a`);
    const start = new Map(timings.shots.map((s) => [s.id, s.startMs / 1000]));
    await deps.mixEpisodeAudio({
      durationSec: timings.durationMs / 1000,
      narration: narrated.map((s) => ({ path: reads[s.id], startSec: start.get(s.id)! })),
      music: timings.music.map((seg, i) => ({ ...seg, path: beds.music[i] })),
      ambience: timings.ambience && {
        path: beds.kit[timings.ambience.key],
        gainDb: timings.ambience.gainDb,
      },
      sfx: timings.sfx.map((cue) => ({
        path: beds.kit[cue.key],
        atSec: cue.atSec,
        gainDb: cue.gainDb,
      })),
      outPath,
      workDir: tmp,
      targetLufs: timings.loudness.targetLufs,
      maxTruePeakDb: timings.loudness.maxTruePeakDb,
    });

    // Dub QA: the master's length, its loudness, no clipping.
    const durationMs = Math.round((await deps.audioDurationSec(outPath)) * 1000);
    const stats = await deps.measureLoudness(
      outPath,
      timings.loudness.targetLufs,
      timings.loudness.maxTruePeakDb,
    );
    const lufs = Number(stats.input_i);
    const truePeakDb = Number(stats.input_tp);
    const tolerance = qa?.lufsTolerance ?? 1;
    const problems = [
      Math.abs(durationMs - timings.durationMs) > MAX_DRIFT_MS &&
        `length ${durationMs} ms vs the master's ${timings.durationMs} ms (over ${MAX_DRIFT_MS} ms apart)`,
      Math.abs(lufs - timings.loudness.targetLufs) > tolerance &&
        `${lufs.toFixed(2)} LUFS vs ${timings.loudness.targetLufs} ±${tolerance}`,
      truePeakDb > timings.loudness.maxTruePeakDb &&
        `true peak ${truePeakDb.toFixed(2)} dBTP over ${timings.loudness.maxTruePeakDb}`,
    ].filter(Boolean);
    if (problems.length > 0) {
      throw new NonRetryableError(`render-dub "${opts.lang}" failed QA: ${problems.join('; ')}`);
    }

    const audio = await storage.put({
      localPath: outPath,
      key: `jobs/${job.id}/rendered/dub-${opts.lang}.m4a`,
    });
    await artifactsRepo.record(job.id, 'dub', DUB_AUDIO_KIND, audio.url, {
      lang: opts.lang,
      durationMs,
      lufs,
      truePeakDb,
      tempo,
      warnings,
    });

    const srtUrl = await dubSrt(io, opts, narrated, reads, start, tmp, warnings, job.id);
    if (srtUrl) {
      await artifactsRepo.record(job.id, 'dub', DUB_SRT_KIND, srtUrl, { lang: opts.lang });
    }
    logger.info('dub rendered', { jobId: job.id, lang: opts.lang, durationMs, lufs, tempo });
    return { audioUrl: audio.url, srtUrl, durationMs, lufs, truePeakDb, tempo, warnings };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

type Io = RenderDubDeps & { storage: Pick<StorageProvider, 'put' | 'signedUrl'> };

// A shot's translated read: a link from `tracks`, else an upload.
async function translatedRead(
  deps: Io,
  jobId: string,
  opts: RenderDubOptions,
  shotId: string,
  dir: string,
): Promise<RawAudio | undefined> {
  const link = opts.tracks?.[shotId];
  if (link) return downloadNarration(link, shotId, dir, deps.fetchFn);
  for (const ext of DUB_EXTS) {
    const dest = path.join(dir, `${shotId}.${ext}`);
    const key = `jobs/${jobId}/uploads/dub-${opts.lang}/${shotId}.${ext}`;
    if (await download(deps.fetchFn, await deps.storage.signedUrl(key), dest)) {
      return ext === 'pcm' ? { path: dest, pcmRate: 24000 } : { path: dest };
    }
  }
  return undefined;
}

// The master's music beds, ambience and SFX, fetched again from their sources.
async function fetchBeds(deps: Io, timings: MasterTimings, dir: string) {
  await mkdir(dir, { recursive: true });
  const kitKeys = [
    ...timings.music.flatMap((m) => (m.source.kind === 'kit' ? [m.source.key] : [])),
    ...(timings.ambience ? [timings.ambience.key] : []),
    ...timings.sfx.map((c) => c.key),
  ];
  const kit = await deps.fetchKitFiles(kitKeys, dir);
  const music: string[] = [];
  for (const [i, seg] of timings.music.entries()) {
    music.push(await bedFile(deps, seg.source, kit, path.join(dir, `music-${i}`)));
  }
  return { kit, music };
}

async function bedFile(
  deps: Io,
  source: MusicSource,
  kit: Record<string, string>,
  dest: string,
): Promise<string> {
  if (source.kind === 'kit') return kit[source.key];
  const url = source.kind === 'url' ? source.url : await deps.storage.signedUrl(source.key);
  if (!(await download(deps.fetchFn, url, dest))) {
    throw new Error(
      `render-dub: music bed ${source.kind === 'url' ? source.url : source.key} unavailable`,
    );
  }
  return dest;
}

// The dub's .srt, timed by Whisper in the dub's language (the translated
// script's spelling when `scripts` has it). Best effort: the audio is the
// deliverable.
async function dubSrt(
  deps: Io,
  opts: RenderDubOptions,
  narrated: MasterTimings['shots'],
  reads: Record<string, string>,
  start: Map<string, number>,
  tmp: string,
  warnings: string[],
  jobId: string,
): Promise<string | undefined> {
  if (!deps.wordTimings) return undefined;
  const words: SrtWord[] = [];
  for (const shot of narrated) {
    const wavPath = reads[shot.id];
    const durationSec = await deps.audioDurationSec(wavPath);
    const script = opts.scripts?.[shot.id];
    const shotWords = script
      ? await narrationCaptionWords(
          deps.wordTimings,
          { wavPath, text: script, durationSec, language: opts.lang.slice(0, 2) },
          (err) => warnings.push(`${shot.id}: Whisper failed (${String(err)}), even timing`),
        )
      : await deps.wordTimings({ wavPath, language: opts.lang.slice(0, 2) }).catch((err) => {
          warnings.push(`${shot.id}: no .srt words (${String(err)})`);
          return [];
        });
    const at = start.get(shot.id)!;
    words.push(...shotWords.map((w) => ({ text: w.text, start: at + w.start, end: at + w.end })));
  }
  if (words.length === 0) return undefined;
  const srt = formatSrt(buildCues(words));
  const { errors } = validateSrt(srt);
  if (errors.length > 0) warnings.push(`dub .srt: ${errors.slice(0, 3).join('; ')}`);
  const file = path.join(tmp, `dub-${opts.lang}.srt`);
  await writeFile(file, srt, 'utf8');
  const { url } = await deps.storage.put({
    localPath: file,
    key: `jobs/${jobId}/rendered/dub-${opts.lang}.srt`,
  });
  return url;
}
