import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { resolveJob, type ResolvedJob } from '@signal-studio/core/resolve';
import { StageRunner, type Job, type JobStageStore } from '@signal-studio/core/runner';
import {
  musicTrackKey,
  OUTPUT_PLATFORMS,
  TacticalPitchPayload,
  type CarouselOutputT,
  type ManifestT,
  type TimelineT,
  type ProjectT,
  imageReelDurations,
} from '@signal-studio/core/schemas';
import { createAssetsStage } from '@signal-studio/core/stages/assets';
import { createPublishStage, type PublishFn } from '@signal-studio/core/stages/publish';
import {
  createQaStage,
  type QaBlackSegment,
  type QaExpected,
  type QaMeasurement,
  type QaWindow,
} from '@signal-studio/core/stages/qa';
import { createTtsStage, type TtsSynthesiser } from '@signal-studio/core/stages/tts';
import {
  approvedPublishAt,
  assertJobTransition,
  failureWasLogged,
  GATE_APPROVAL_KIND,
  NonRetryableError,
  postRenderGates,
  recordFailedStage,
  toFailedPayload,
  type FailedPayload,
  type JobStatus,
} from '@signal-studio/core/state';
import type {
  ArtifactRow,
  ArtifactsRepo,
  JobRow,
  JobsRepo,
  ProjectsRepo,
} from '@signal-studio/db/repos';
import type {
  CaptionsProvider,
  CarouselPublishProvider,
  PublishProvider,
  StorageProvider,
  WordTimingT,
} from '@signal-studio/providers/contracts';
import { probeDuration } from '@signal-studio/render-ffmpeg/stills-render';
import type { CarouselCompileParams } from '@signal-studio/template-carousel/compile';
import type { CaseFileCompileParams } from '@signal-studio/template-case-file/compile';
import type {
  CompilationEpisode,
  CompileParams as CompilationCompileParams,
} from '@signal-studio/template-compilation/compile';
import type { ImageReelCompileParams } from '@signal-studio/template-image-reel/compile';
import type {
  ResolvedSceneVo,
  ShortsCompileParams,
} from '@signal-studio/template-shorts-916/compile';
import type {
  CaptionWordChunk,
  StillsKenburnsCompileParams,
} from '@signal-studio/template-stills-kenburns/compile';
import type { ParsedShotlist } from '@signal-studio/template-stills-kenburns/parsers/parse-shotlist-v2';

import {
  ASSETS_REVIEW_GATE,
  assetsReviewApproved,
  recordAssetProofs,
  type DrawProof,
} from '../assets-review.ts';
import {
  captionChunks,
  narrationCaptionWords,
  stillsCaptionChunks,
  type CaptionChunkT,
} from '../caption-words.ts';
import { syncDeskPost, type ConfirmDeskPost } from '../desk.ts';
import type { Logger } from '../logger.ts';
import {
  buildMasterTimings,
  MASTER_TIMINGS_KIND,
  masterTimingsKey,
  type MasterTimings,
  type MusicSource,
} from '../master-timings.ts';
import { resolveMusicBed } from '../music.ts';
import { downloadNarration, normaliseNarration, type RawAudio } from '../narration.ts';
import { resolveShotSources } from '../sources.ts';
import { timelineSrt } from '../srt.ts';

const execFileAsync = promisify(execFile);

// **Deliberate, flagged convention**: `Timeline.aspectRatio` names a ratio,
// not pixels — nothing else in `timeline.v1`/`manifest.v1` pins the actual
// canonical resolution per ratio, so the `qa` stage's "resolution" check
// needs its own explicit mapping. `fps: 30` is specific to templates that
// render via Remotion (`clips-overlay`, `case-file`, `compilation`) —
// every real golden reference through `render-remotion` measures 30fps.
// `stills-kenburns`/`shorts-916` render via `render-ffmpeg` instead, and
// measure ~25fps in their own real golden references (P3.1/P3.2) — each
// handler below passes its own engine's real fps expectation, not this
// shared constant, when it differs.
const CANONICAL_RESOLUTION: Record<string, { width: number; height: number }> = {
  '16:9': { width: 1920, height: 1080 },
  '9:16': { width: 1080, height: 1920 },
  '1:1': { width: 1080, height: 1080 },
};
const REMOTION_FPS = 30;
const FFMPEG_FPS = 25;

// **Deliberate, flagged convention**: nothing in `manifest.v1`/`project.v1`
// pins how a rendered `outputId` ('fb'/'ig', the short codes every real
// pack/manifest in this repo uses — see `docs/refactor/refactor-plan.md`'s
// P3.5 entry) maps to a `publish[]` platform name ('facebook'/'instagram').
// This is that mapping, made explicit here rather than guessed silently
// inline. `'yt'` is included even though no real example uses it yet, for
// the same reason `publish-youtube.ts` already exists — so a future
// 9:16/16:9 output pair with a YouTube leg doesn't need this map touched.
const OUTPUT_TO_PLATFORM = OUTPUT_PLATFORMS;

/**
 * P2.5 — `ss run-job --id`: the DB-backed counterpart to `run-local`. Reads
 * and writes real rows and real object storage instead of local files.
 *
 * **P3.7's "generalize beyond clips-overlay" gap closed here**: dispatches
 * on `job.manifest.visual.mode` to one of 5 `TemplateHandler`s (below),
 * each owning that template's own real asset-ingestion path — they differ
 * enormously (a flat `shots[]` of clips for `clips-overlay`, document
 * images + optional highlight/zoom geometry for `case-file`, a whole
 * `shotlist-v2.md` text blob + per-cut stills for `stills-kenburns`, a
 * bespoke `ShortsConfig` JSON blob for `shorts-916`, N nested episode
 * manifests for `compilation`) — so there's no single shared "resolve
 * assets" step across all of them, only a shared *shape* (`compileOutputs`
 * returns `Record<outputId, TimelineT>`) that the render/upload/QA/publish
 * pipeline below runs identically regardless of which handler produced it.
 *
 * **On-video captions** come from each narrated scene's TTS audio
 * (`narrationCaptionWords()`: the script's words, timed by Whisper) for
 * `case-file`, `stills-kenburns` and `shorts-916`.
 *
 * **Real gap this surfaces, not silently worked around**: there is no
 * "upload a job's raw assets" step anywhere yet except this command's own
 * sibling, `ss upload` — nothing auto-ingests a shot's file into storage.
 * Every handler downloads its own raw assets from
 * `jobs/<jobId>/uploads/<shotId>/<file>` (the key convention `ss upload`
 * writes to) via `storage.signedUrl()` + `fetch()`. If nothing was uploaded
 * there yet, this fails with a clear message telling the caller to run
 * `ss upload` first, rather than silently producing an empty render.
 *
 * **Pre-render gate** (Track P): `assets_review` stops the job right after
 * its assets are fetched, with proof images recorded (`assets-review.ts`);
 * approving it re-queues the job for a full render.
 *
 * **Also flagged, not implemented**: real gate evaluation. `manifest.gates`
 * names *which* gates apply (per `manifest.v1.ts`'s own comment, "the actual
 * gate logic lives in packages/providers" — not built yet). This command
 * only marks a job `awaiting_review:<firstGate>` when gates are present,
 * exactly as the state machine's own transition table allows; it does not
 * evaluate anything. A human approves each gate (apps/api's `approveGate`);
 * approving the last one queues the job back here in `mode: 'publish'`
 * (`runPublishOnly`), which posts the already-rendered outputs.
 *
 * **Publish** fires once every output has rendered, and only when the job
 * has *no* gates (a gated job stops at `awaiting_review:<gate>` and is
 * published by `runPublishOnly` once approved). Dispatches each
 * `manifest.publish[]` platform to a real `PublishProvider` (`deps.
 * createPublishProviderFor`), resolving `pageRef` from
 * `project.publishTargets[]` and each platform's rendered video URL from
 * `OUTPUT_TO_PLATFORM`. Registered on the *same* `StageRunner` as
 * `assets`/`tts`/`qa`, so a retried job's skip-on-unchanged-hash behavior
 * covers publish too — it won't double-post.
 *
 * **`qa` runs right after every output renders, before the gates/publish
 * decision** — a QA failure marks the job `failed` the same way any other
 * stage failure does, blocking both.
 */

export type RunJobOptions = {
  jobId: string;
  // How often a running job checks whether it was cancelled (cancel_job).
  cancelPollMs?: number;
  // `publish`: the job's last review gate was approved — post the outputs
  // it already rendered (and passed QA on) instead of running it again.
  mode?: 'full' | 'publish';
};

export type RunJobDeps = {
  jobsRepo: JobsRepo;
  projectsRepo: ProjectsRepo;
  // Factories, not fixed instances: both `ArtifactsRepo` and `JobStagesRepo`
  // need the job's org_id at construction time (P1.5's design), but this
  // command doesn't know it until after loading the job.
  createArtifactsRepo: (orgId: string) => ArtifactsRepo;
  createStageStore: (orgId: string) => JobStageStore;
  createStorage: (providerId: string) => StorageProvider;
  synthesise: TtsSynthesiser;
  compileClipsOverlay: (
    resolvedJob: ResolvedJob,
    params: {
      contentId: string;
      outputId: string;
      shotAssets: Record<string, { clipPath: string; durationS: number }>;
      shotVoiceovers: Record<string, { path: string; durationS: number }>;
      watermarkPath?: string;
      watermarkText?: string;
    },
  ) => TimelineT;
  compileCaseFile: (params: CaseFileCompileParams) => TimelineT;
  compileStillsKenburns: (params: StillsKenburnsCompileParams) => TimelineT;
  // Optional so deps written before this template still type-check.
  compileImageReel?: (params: ImageReelCompileParams) => TimelineT;
  compileShorts916: (params: ShortsCompileParams) => TimelineT;
  compileCompilation: (
    episodes: CompilationEpisode[],
    params: CompilationCompileParams,
  ) => TimelineT;
  compileCarousel: (params: CarouselCompileParams) => CarouselOutputT;
  // `carousel`'s render path returns N still-image paths, not a video —
  // structurally incompatible with `render`/`renderFfmpeg`'s `TimelineT`
  // signature (same reasoning `renderCarouselStills()`'s own header gives
  // for staying off the `render-core` engine registry), so it's its own
  // separate dep rather than a third branch of `render`/`renderFfmpeg`.
  renderCarouselStills: (
    output: CarouselOutputT,
    opts: { outputDir: string; watermarkPath?: string },
  ) => Promise<string[]>;
  createCarouselPublishProviderFor: (
    platform: string,
    credentialRef: string,
  ) => CarouselPublishProvider;
  parseShotlistV2: (text: string) => ParsedShotlist;
  render: (
    timeline: TimelineT,
    opts: { outputDir: string; signal?: AbortSignal },
  ) => Promise<string>;
  // Used by `render-ffmpeg`-based templates (`stills-kenburns`,
  // `shorts-916`) — optional so a caller's `deps` that never touches either
  // template doesn't need to supply it; `renderJob`'s own dispatch throws a
  // clear error if a handler needs it but wasn't given one.
  renderFfmpeg?: (
    timeline: TimelineT,
    opts: { outputDir: string; signal?: AbortSignal },
  ) => Promise<string>;
  createPublishProviderFor: (platform: string, credentialRef: string) => PublishProvider;
  measureVideo: (localPath: string) => Promise<QaMeasurement>;
  detectBlackFrames: (localPath: string) => Promise<QaBlackSegment[]>;
  // Mean luma (YAVG, 0–255) of the first frame, and one frame saved as a
  // JPEG. Both only used for `case-file` outputs; omitted in tests that
  // don't cover them.
  firstFrameLuma?: (localPath: string) => Promise<number>;
  // Length of a narration file, for QA's voiceless-stretch check; omitted in
  // tests that don't cover it (the check is then skipped).
  audioDurationSec?: (localPath: string) => Promise<number>;
  extractFrame?: (localPath: string, atSec: number, outPath: string) => Promise<void>;
  // Only ever called when `project.qa.visionCheck` is true — omitted from
  // most jobs' path entirely, not just short-circuited, so a missing
  // ANTHROPIC_KEY never breaks a job that doesn't use it.
  visionCheck?: (localPath: string) => Promise<{ ok: boolean; notes: string }>;
  fetchFn?: typeof fetch;
  // Track P (P.4): draws the `assets_review` proof images; ffmpeg by default.
  drawProof?: DrawProof;
  // case-file's on-video captions (faster-whisper in production). Without it,
  // or when it fails, captions fall back to evenly timed narration words.
  wordTimings?: CaptionsProvider['wordTimings'];
  // Clock for scheduled posting; tests pin it.
  now?: () => number;
  // News desk: links a delivered job's post on its shortlist row. Only set
  // when DESK_DATABASE_URL is.
  confirmDeskPost?: ConfirmDeskPost;
  // Telegram alert for a failed job (news step 1.5). Only set when
  // TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are.
  alertJobFailed?: (job: JobRow, failure: FailedPayload) => Promise<void>;
  // Track F (case-file episode audio): audio-kit files by key, and a file's
  // integrated loudness (to level music beds). Real ones in deps.ts.
  fetchKitFiles?: (keys: string[], workDir: string) => Promise<Record<string, string>>;
  measureLufs?: (localPath: string) => Promise<number>;
};

// Minimal legal path from wherever a job currently sits to `running`, per
// `packages/core/src/state/index.ts`'s own transition table — walked
// explicitly (via `assertJobTransition`) rather than jumping straight there,
// since no dispatcher (P2.7) exists yet to have put a job in `dispatched`
// for us. `failed` is included so a failed job can be retried by re-running
// this command, mirroring `JOB_TRANSITIONS.failed = ['queued']`.
const PATH_TO_RUNNING: Record<string, JobStatus[]> = {
  created: ['queued', 'dispatched', 'running'],
  queued: ['dispatched', 'running'],
  dispatched: ['running'],
  failed: ['queued', 'dispatched', 'running'],
};

// The job isn't in a state this command may run (e.g. cancelled while it
// sat in the queue) — reported, but never recorded as a failure, since that
// would overwrite the job's real status.
class JobNotRunnableError extends NonRetryableError {}

// The owner cancelled the job (cancel_job) while this run was in flight. Not
// a failure: the job stays `cancelled` and pg-boss doesn't retry it.
export class JobCancelledError extends JobNotRunnableError {
  readonly cancelled = true;
}

async function isCancelled(jobsRepo: JobsRepo, jobId: string): Promise<boolean> {
  return (await jobsRepo.getById(jobId))?.status === 'cancelled';
}

// Checked right before anything is posted, so a cancel never lets a post out
// even if the last poll was a few seconds ago.
async function assertNotCancelled(jobsRepo: JobsRepo, jobId: string): Promise<void> {
  if (await isCancelled(jobsRepo, jobId)) {
    throw new JobCancelledError(`run-job: job "${jobId}" was cancelled`);
  }
}

// Leaves `running` only if the job still is; a cancel that landed meanwhile
// wins instead of being overwritten.
async function leaveRunning(jobsRepo: JobsRepo, jobId: string, next: JobStatus): Promise<void> {
  assertJobTransition('running', next);
  if (!(await jobsRepo.updateStatusIf(jobId, 'running', next))) {
    throw new JobCancelledError(`run-job: job "${jobId}" was cancelled`);
  }
}

// Polls the job's status while it runs and aborts `signal` once it is
// `cancelled`, so renders and stage loops stop at their next check.
function watchForCancel(jobsRepo: JobsRepo, jobId: string, intervalMs: number, logger: Logger) {
  const controller = new AbortController();
  const timer = setInterval(() => {
    isCancelled(jobsRepo, jobId)
      .then((cancelled) => {
        if (cancelled && !controller.signal.aborted) {
          logger.info('job cancelled, stopping', { jobId });
          controller.abort();
        }
      })
      .catch((err: unknown) => {
        logger.error('could not check for cancel', { jobId, error: String(err) });
      });
  }, intervalMs);
  timer.unref();
  return { signal: controller.signal, stop: () => clearInterval(timer) };
}

async function advanceToRunning(jobsRepo: JobsRepo, job: JobRow, logger: Logger): Promise<void> {
  const path_ = PATH_TO_RUNNING[job.status];
  if (!path_) {
    throw new JobNotRunnableError(
      `run-job: job "${job.id}" is in status "${job.status}", not runnable from here (expected one of created/queued/dispatched/failed)`,
    );
  }
  let current: JobStatus = job.status;
  for (const next of path_) {
    assertJobTransition(current, next);
    // Only from the status it was in: a cancel in between stops it here.
    if (!(await jobsRepo.updateStatusIf(job.id, current, next))) {
      throw new JobNotRunnableError(
        `run-job: job "${job.id}" left status "${current}" before it could run (cancelled?)`,
      );
    }
    logger.info(`job ${current} -> ${next}`, { jobId: job.id });
    current = next;
  }
}

async function downloadRawAsset(
  storage: StorageProvider,
  jobId: string,
  shotId: string,
  file: string,
  destDir: string,
  fetchFn: typeof fetch,
): Promise<string> {
  return withStage('assets', async () => {
    const key = `jobs/${jobId}/uploads/${shotId}/${file}`;
    const url = await storage.signedUrl(key);
    const res = await fetchFn(url);
    if (!res.ok) {
      const Err = res.status === 403 || res.status === 404 ? NonRetryableError : Error;
      throw new Err(
        `run-job: raw asset not found for shot "${shotId}" (${key}) — upload it (dashboard, MCP presign_upload, or \`ss upload --job ${jobId} --shot ${shotId} --file <file>\`) and re-run`,
      );
    }
    const dest = path.join(destDir, file);
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, Buffer.from(await res.arrayBuffer()));
    return dest;
  });
}

// Shared "expected" shape the render/QA loop needs from every handler,
// regardless of template — the render engine differs (`remotion` vs
// `ffmpeg`), so each handler names which one produced its timelines too.
export type TemplateOutput = {
  timelines: Record<string, TimelineT>;
  engine: 'remotion' | 'ffmpeg';
};

export type TemplateHandlerCtx = {
  job: JobRow;
  project: ProjectT;
  resolvedJob: ResolvedJob;
  tmpDir: string;
  storage: StorageProvider;
  fetchFn: typeof fetch;
  runner: StageRunner;
  deps: RunJobDeps;
  logger: Logger;
  // Aborted when the job is cancelled mid-run.
  signal: AbortSignal;
};

export type TemplateHandler = {
  compileOutputs(ctx: TemplateHandlerCtx): Promise<TemplateOutput>;
};

// ---- clips-overlay ----

// Track A (ADR-002) — shared by the two templates that take a music bed
// from the job. A track must be allowed on every platform the job lands on:
// its rendered outputs and its publish targets.
// Track F (football documentary) features in use on this job.
function isTrackFJob(manifest: ManifestT): boolean {
  return (
    !!manifest.case_file?.skin ||
    !!manifest.audio.music.segments ||
    !!manifest.audio.ambience ||
    manifest.shots.some((s) => s.narration || s.sfx)
  );
}

// Track F: spoken captions are burned into the picture unless the manifest
// turns them off for this output (a 16:9 documentary ships an .srt instead).
function burnsCaptions(manifest: ManifestT, outputId: string): boolean {
  return manifest.captions_burned?.[outputId] ?? true;
}

// Every platform the job lands on: its rendered outputs and publish targets.
function jobPlatforms(ctx: TemplateHandlerCtx): string[] {
  const platforms = new Set<string>(ctx.job.manifest.publish);
  for (const outputId of ctx.resolvedJob.outputs) {
    const platform = OUTPUT_TO_PLATFORM[outputId];
    if (platform) platforms.add(platform);
  }
  return [...platforms];
}

async function resolveJobMusic(
  ctx: TemplateHandlerCtx,
  shotDurations: Record<string, number>,
  opts: { bedLufs?: number; maxBoostDb?: number } = {},
): Promise<{ path: string; gainDb?: number } | undefined> {
  const { job, project, tmpDir, storage, fetchFn, deps, logger } = ctx;
  const music = await resolveMusicBed({
    jobId: job.id,
    manifest:
      opts.bedLufs === undefined
        ? job.manifest
        : {
            ...job.manifest,
            audio: {
              ...job.manifest.audio,
              music: { ...job.manifest.audio.music, bed_lufs: opts.bedLufs },
            },
          },
    maxBoostDb: opts.maxBoostDb,
    platforms: jobPlatforms(ctx),
    // `project` is the raw DB config, never parsed — a project created
    // without a `brand` block has no `musicBeds` default to fall back on.
    allowedIds: project.brand?.musicBeds ?? [],
    storage,
    fetchFn,
    tmpDir,
    artifactsRepo: deps.createArtifactsRepo(job.org_id),
    logger,
    // Roughly the video's length: every shot plus a little for the end card.
    excerptSecs: Math.min(
      Math.max(Object.values(shotDurations).reduce((sum, d) => sum + d, 0) + 2, 5),
      120,
    ),
  });
  return music && { path: music.path, gainDb: music.gainDb };
}

const clipsOverlayHandler: TemplateHandler = {
  async compileOutputs(ctx) {
    const { job, resolvedJob, tmpDir, storage, fetchFn, runner, deps } = ctx;

    for (const shot of job.manifest.shots) {
      if (!shot.clip) continue;
      await downloadRawAsset(
        storage,
        job.id,
        shot.id,
        shot.clip,
        path.join(tmpDir, 'clips', 'raw'),
        fetchFn,
      );
    }

    const stageJob: Job = { id: job.id, manifest: job.manifest, workDir: tmpDir };
    runner.register(createAssetsStage()).register(
      createTtsStage({
        synthesise: deps.synthesise,
        voice: resolvedJob.voice,
        speed: resolvedJob.speed,
      }),
    );

    const stageOutputs = await runner.run(stageJob, () => ctx.signal.aborted);
    const assetsOut = stageOutputs.get('assets:') as
      { durations: Record<string, number> } | undefined;
    if (!assetsOut) throw new Error('run-job: assets stage produced no outputs');
    const ttsOut = stageOutputs.get('tts:') as { durations: Record<string, number> } | undefined;

    const shotAssets: Record<string, { clipPath: string; durationS: number }> = {};
    for (const shot of job.manifest.shots) {
      if (!shot.clip) continue;
      shotAssets[shot.id] = {
        clipPath: path.join(tmpDir, 'clips', shot.clip),
        durationS: assetsOut.durations[shot.id],
      };
    }
    const shotVoiceovers: Record<string, { path: string; durationS: number }> = {};
    for (const shot of job.manifest.shots) {
      const durationS = ttsOut?.durations[shot.id];
      if (durationS !== undefined) {
        shotVoiceovers[shot.id] = { path: path.join(tmpDir, 'vo', `${shot.id}.wav`), durationS };
      }
    }

    const music = await resolveJobMusic(ctx, assetsOut.durations);
    const withMusic: ResolvedJob = {
      ...resolvedJob,
      manifest: {
        ...resolvedJob.manifest,
        audio: {
          ...resolvedJob.manifest.audio,
          music: {
            ...resolvedJob.manifest.audio.music,
            file: music?.path,
            gain_db: music?.gainDb ?? resolvedJob.manifest.audio.music.gain_db,
          },
        },
      },
    };

    // The project's logo and label, like shorts-916; `watermark.logo: false`
    // leaves the logo off a clip that already carries one.
    const watermarkPath =
      job.manifest.watermark.logo === false ? undefined : await downloadBrandWatermark(ctx);
    const timelines: Record<string, TimelineT> = {};
    for (const outputId of resolvedJob.outputs) {
      timelines[outputId] = deps.compileClipsOverlay(withMusic, {
        contentId: `${job.id}_${outputId}`,
        outputId,
        shotAssets,
        shotVoiceovers,
        watermarkPath,
        watermarkText: ctx.project.brand?.label ?? job.manifest.watermark.text,
      });
    }
    // Either engine ends with a loudness pass to the project's target: the
    // clips' own sound arrives at whatever level it was made at.
    const loudnorm = {
      targetLufs: ctx.project.qa.targetLufs,
      maxTruePeakDb: ctx.project.qa.maxTruePeakDb,
    };
    for (const outputId of Object.keys(timelines)) {
      timelines[outputId] = { ...timelines[outputId]!, loudnorm };
    }
    // Only clips (a finished reel from Grok or Flow): nothing for Remotion to
    // draw, so ffmpeg fits them to the frame, adds the logo and label and
    // sets the loudness, in about a minute instead of ~10 (a 35 s reel,
    // 2026-12-05).
    const onlyClips =
      !job.manifest.end_card &&
      !music &&
      job.manifest.shots.every((s) => !s.overlay_text && !s.voiceover_text && s.speed === 1);
    return { timelines, engine: onlyClips ? 'ffmpeg' : 'remotion' };
  },
};

// ---- case-file ----

// Track P (P.4): `project.brand.watermark` is an R2 key (or an http(s) URL)
// for the brand's logo PNG. Set but unreachable fails the job — a Policy
// File video must never go out unbranded by accident.
async function downloadBrandWatermark(ctx: TemplateHandlerCtx): Promise<string | undefined> {
  const ref = ctx.project.brand?.watermark;
  if (!ref) return undefined;
  return withStage('assets', async () => {
    const url = /^https?:\/\//i.test(ref) ? ref : await ctx.storage.signedUrl(ref);
    const res = await ctx.fetchFn(url);
    if (!res.ok) {
      throw new NonRetryableError(
        `run-job: brand watermark "${ref}" could not be downloaded (HTTP ${res.status}) — check project.brand.watermark`,
      );
    }
    const dest = path.join(ctx.tmpDir, 'watermark', path.basename(ref.split('?')[0]!));
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, Buffer.from(await res.arrayBuffer()));
    return dest;
  });
}

// The first `source.highlight` quote's text (array order = the order the
// narration reads them), for case-file's opening-highlight rule.
function firstQuote(shot: ManifestT['shots'][number]): string | undefined {
  const h = shot.source?.highlight?.[0];
  return typeof h === 'string' ? h : h?.text;
}

// Track F defaults: SFX sit 14 dB down (as the legacy mixer had them); a
// music bed with no gain of its own is levelled to the manifest's bed_lufs.
const SFX_GAIN_DB = -14;
// Track F: a shot with `ai_label: true` shows this; the end screen's default
// length on a 16:9 football episode.
const AI_LABEL = 'AI Illustration';
const DEFAULT_END_SCREEN_SECS = 18;

type EpisodeAudio = Pick<
  CaseFileCompileParams,
  'musicSegments' | 'ambience' | 'sfxForScene' | 'loudness'
> & {
  // Where each music segment came from, for the picture lock (dubs re-fetch).
  musicSources: MusicSource[];
};

// A case-file job takes the mixed path only when it asks for chapter music,
// ambience or SFX. A plain `audio.music` mood stays ignored on case-file
// (as before), so existing Policy File jobs render exactly as they did.
async function resolveEpisodeAudio(ctx: TemplateHandlerCtx): Promise<EpisodeAudio | undefined> {
  const { job, project, tmpDir, deps, logger } = ctx;
  const { audio, shots } = job.manifest;
  const segments = audio.music.segments ?? [];
  const sfxShots = shots.filter((s) => s.sfx?.length);
  if (segments.length === 0 && !audio.ambience && sfxShots.length === 0) return undefined;
  if (!deps.fetchKitFiles || !deps.measureLufs) {
    throw new Error('run-job: case-file episode audio needs fetchKitFiles and measureLufs');
  }

  const kitDir = path.join(tmpDir, 'audio-kit');
  await mkdir(kitDir, { recursive: true });
  const kit = await deps.fetchKitFiles(
    [
      ...segments.flatMap((s) => (s.kit ? [s.kit] : [])),
      ...(audio.ambience ? [audio.ambience.key] : []),
      ...sfxShots.flatMap((s) => s.sfx!.map((cue) => cue.key)),
    ],
    kitDir,
  );

  const bedLufs = audio.music.bed_lufs;
  const levelled = async (file: string) => Math.min(bedLufs - (await deps.measureLufs!(file)), 6);
  const musicSegments: NonNullable<EpisodeAudio['musicSegments']> = [];
  const musicSources: MusicSource[] = [];
  for (const [i, seg] of segments.entries()) {
    let file: string | undefined;
    let gainDb = seg.gain_db;
    if (seg.kit) {
      file = kit[seg.kit];
      musicSources.push({ kind: 'kit', key: seg.kit });
    } else if (seg.file && /^https?:\/\//i.test(seg.file)) {
      musicSources.push({ kind: 'url', url: seg.file });
      file = path.join(tmpDir, 'music', `segment-${i}${path.extname(new URL(seg.file).pathname)}`);
      await mkdir(path.dirname(file), { recursive: true });
      const res = await (ctx.fetchFn ?? fetch)(seg.file);
      if (!res.ok)
        throw new NonRetryableError(`music segment ${i + 1}: ${seg.file} → HTTP ${res.status}`);
      await writeFile(file, Buffer.from(await res.arrayBuffer()));
    } else {
      // A library track, by mood or id; levelled by resolveMusicBed itself.
      const picked = await resolveMusicBed({
        jobId: `${job.id}:segment-${i}`,
        manifest: {
          ...job.manifest,
          audio: {
            ...audio,
            music: { ...audio.music, mode: 'auto', mood: seg.mood, file: seg.file },
          },
        },
        platforms: jobPlatforms(ctx),
        allowedIds: project.brand?.musicBeds ?? [],
        storage: ctx.storage,
        fetchFn: ctx.fetchFn,
        tmpDir,
        artifactsRepo: deps.createArtifactsRepo(job.org_id),
        logger,
        excerptSecs: 120,
      });
      if (!picked) {
        throw new NonRetryableError(
          `music segment ${i + 1} (${seg.fromShotId}..${seg.toShotId}): no library track for ${seg.mood ? `mood "${seg.mood}"` : `"${seg.file}"`}`,
        );
      }
      file = picked.path;
      gainDb ??= picked.gainDb;
      musicSources.push(
        picked.track
          ? { kind: 'storage', key: musicTrackKey(picked.track) }
          : { kind: 'url', url: picked.path },
      );
    }
    gainDb ??= await levelled(file!);
    musicSegments.push({
      fromSceneId: seg.fromShotId,
      toSceneId: seg.toShotId,
      path: file!,
      gainDb,
    });
  }

  const sfxByShot = new Map(
    sfxShots.map((s) => [
      s.id,
      s.sfx!.map((cue) => ({
        path: kit[cue.key],
        atSec: cue.atSec,
        gainDb: cue.gainDb ?? SFX_GAIN_DB,
      })),
    ]),
  );
  logger.info('case-file: episode audio', {
    musicSegments: musicSegments.length,
    ambience: audio.ambience?.key,
    sfx: [...sfxByShot.values()].reduce((n, cues) => n + cues.length, 0),
  });
  return {
    musicSegments,
    musicSources,
    ambience: audio.ambience && { path: kit[audio.ambience.key], gainDb: audio.ambience.gain_db },
    sfxForScene: (id) => sfxByShot.get(id) ?? [],
    loudness: {
      targetLufs: project.qa?.targetLufs ?? -14,
      maxTruePeakDb: project.qa?.maxTruePeakDb ?? -1,
    },
  };
}

// Track F: shots whose narration was recorded or generated elsewhere, as
// local 48 kHz WAVs the tts stage uses instead of Kokoro.
async function resolveSuppliedNarration(
  ctx: TemplateHandlerCtx,
): Promise<Record<string, string> | undefined> {
  const { job, storage, fetchFn, tmpDir, deps } = ctx;
  const shots = job.manifest.shots.filter((s) => s.narration);
  if (shots.length === 0) return undefined;
  if (!deps.audioDurationSec) {
    throw new Error('run-job: supplied narration needs audioDurationSec to time it');
  }
  const rawDir = path.join(tmpDir, 'narration-raw');
  const out: Record<string, string> = {};
  for (const shot of shots) {
    const raw: RawAudio =
      typeof shot.narration === 'string'
        ? {
            path: await downloadRawAsset(storage, job.id, shot.id, shot.narration, rawDir, fetchFn),
            pcmRate: /\.(pcm|raw|l16)$/i.test(shot.narration) ? 24000 : undefined,
          }
        : await downloadNarration(shot.narration!.url, shot.id, rawDir, fetchFn);
    out[shot.id] = await withStage('tts', () =>
      normaliseNarration(
        raw,
        path.join(tmpDir, 'narration', `${shot.id}.wav`),
        job.manifest.audio.trim_silence === true,
      ),
    );
  }
  ctx.logger.info('case-file: supplied narration', { shots: Object.keys(out) });
  return out;
}

// Track F: with `audio.lock_scene_durations`, an earlier render's picture
// lock fixes each scene's length (new narration then has to fit).
async function lockedDurations(
  ctx: TemplateHandlerCtx,
): Promise<Record<string, number> | undefined> {
  const { job, deps, fetchFn } = ctx;
  if (!job.manifest.audio.lock_scene_durations) return undefined;
  const rows = await deps.createArtifactsRepo(job.org_id).listForJob(job.id);
  const latest = rows
    .filter((a) => a.kind === MASTER_TIMINGS_KIND)
    .sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
  if (!latest) {
    ctx.logger.info('case-file: lock_scene_durations set, no earlier picture lock yet');
    return undefined;
  }
  const res = await fetchFn(await ctx.storage.signedUrl(masterTimingsKey(job.id)));
  if (!res.ok) throw new Error(`run-job: picture lock unreadable (HTTP ${res.status})`);
  const timings = (await res.json()) as MasterTimings;
  return Object.fromEntries(timings.shots.map((s) => [s.id, s.durationMs / 1000]));
}

async function saveMasterTimings(ctx: TemplateHandlerCtx, timings: MasterTimings) {
  const file = path.join(ctx.tmpDir, 'master-timings.json');
  await writeFile(file, JSON.stringify(timings, null, 2));
  const { url } = await ctx.storage.put({ localPath: file, key: masterTimingsKey(ctx.job.id) });
  await ctx.deps
    .createArtifactsRepo(ctx.job.org_id)
    .record(ctx.job.id, 'render', MASTER_TIMINGS_KIND, url, {
      durationMs: timings.durationMs,
      shots: timings.shots.length,
    });
}

// Measured lengths of the job's video clips, for case-file's shortfall check.
async function clipDurations(
  ctx: TemplateHandlerCtx,
  files: Record<string, string | undefined>,
): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  if (!ctx.deps.audioDurationSec) return out;
  for (const [id, file] of Object.entries(files)) {
    if (file && /\.(mp4|mov|webm|m4v)$/i.test(file)) {
      out[id] = await ctx.deps.audioDurationSec(file);
    }
  }
  return out;
}

const caseFileHandler: TemplateHandler = {
  async compileOutputs(ctx) {
    const { job, resolvedJob, tmpDir, storage, fetchFn, runner, deps } = ctx;
    const caseConfig = job.manifest.case_file;
    if (!caseConfig) {
      throw new NonRetryableError('run-job: case-file jobs require manifest.case_file');
    }

    // A scene's visual is a still or a stock clip (a `source.url` that turned
    // out to be video); CaseFile.tsx tells them apart by file extension.
    const visualFile = (shot: (typeof job.manifest.shots)[number]) => shot.image ?? shot.clip;
    for (const shot of job.manifest.shots) {
      const file = visualFile(shot);
      if (!file) continue;
      await downloadRawAsset(storage, job.id, shot.id, file, path.join(tmpDir, 'images'), fetchFn);
    }

    const stageJob: Job = { id: job.id, manifest: job.manifest, workDir: tmpDir };
    const supplied = await resolveSuppliedNarration(ctx);
    runner.register(
      createTtsStage({
        synthesise: deps.synthesise,
        voice: resolvedJob.voice,
        speed: resolvedJob.speed,
        supplied,
        measure: deps.audioDurationSec,
      }),
    );
    const stageOutputs = await runner.run(stageJob, () => ctx.signal.aborted);
    const ttsOut = stageOutputs.get('tts:') as { durations: Record<string, number> } | undefined;
    const locked = await lockedDurations(ctx);

    const scenes = job.manifest.shots.map((shot) => ({
      id: shot.id,
      imagePath: visualFile(shot) && path.join(tmpDir, 'images', visualFile(shot)!),
      narrationText: shot.voiceover_text,
      captionText: shot.text,
      durationSecs: shot.durationSecs,
      holdExtraSecs: shot.holdExtraSecs,
      highlight: shot.highlight,
      highlights: shot.highlights,
      zoomFrom: shot.zoomFrom,
      zoomTo: shot.zoomTo,
      // A tactical diagram goes to the renderer parsed, with its defaults
      // (the manifest only checks it and keeps what was sent).
      visual:
        shot.visual?.kind === 'tacticalPitch'
          ? (TacticalPitchPayload.parse(shot.visual) as Record<string, unknown>)
          : shot.visual,
      waveformOverlay: shot.waveformOverlay,
      overlayText: shot.overlay_text,
      openingQuote: firstQuote(shot),
      aiLabel: shot.ai_label === true ? AI_LABEL : shot.ai_label || undefined,
      scorebug: shot.scorebug,
      lowerThird: shot.lower_third,
      motion: shot.motion,
    }));

    const { musicSources, ...episodeAudio } = (await resolveEpisodeAudio(ctx)) ?? {
      musicSources: undefined,
    };
    const clipSecs = await clipDurations(
      ctx,
      Object.fromEntries(scenes.map((s) => [s.id, s.imagePath])),
    );
    const watermarkPath = await downloadBrandWatermark(ctx);
    const sceneWords = await narrationWordTimings(
      ctx,
      scenes,
      ttsOut?.durations ?? {},
      path.join(tmpDir, 'vo'),
    );

    const timelines: Record<string, TimelineT> = {};
    for (const outputId of resolvedJob.outputs) {
      timelines[outputId] = deps.compileCaseFile({
        contentId: `${job.id}_${outputId}`,
        watermarkPath,
        aspectRatio: caseConfig.aspectRatio,
        scenes,
        caseId: caseConfig.caseId,
        sourceCitation: caseConfig.sourceCitation,
        hideSourceOnScreen: caseConfig.hideSourceOnScreen,
        specimen: caseConfig.specimen,
        showOutro: caseConfig.showOutro,
        autoZoom: caseConfig.autoZoom,
        findNarrationPath: (sceneId) =>
          ttsOut?.durations[sceneId] !== undefined
            ? path.join(tmpDir, 'vo', `${sceneId}.wav`)
            : null,
        narrationDurationSec: (sceneId) => ttsOut!.durations[sceneId],
        transcribedWords: (sceneId) => sceneWords[sceneId] ?? null,
        ...episodeAudio,
        burnCaptions: burnsCaptions(job.manifest, outputId),
        clipDurationSec: (sceneId) => clipSecs[sceneId],
        clipEndBehavior: caseConfig.clipEndBehavior,
        lockedDurationSec: locked && ((sceneId) => locked[sceneId]),
        skin: caseConfig.skin,
        wordmark: ctx.project.displayName,
        endScreenSecs:
          caseConfig.skin === 'football-archive' && caseConfig.aspectRatio === '16:9'
            ? (caseConfig.endScreenSecs ?? DEFAULT_END_SCREEN_SECS)
            : undefined,
        onWarning: (message) => ctx.logger.warn(`case-file: ${message}`, { outputId }),
      });
    }
    // An episode with its own mix gets a picture lock, so dubs can be cut
    // against it later without rendering the picture again.
    const master = timelines[resolvedJob.outputs[0]];
    if (musicSources && master?.audioMix) {
      await saveMasterTimings(
        ctx,
        buildMasterTimings({
          jobId: job.id,
          manifest: job.manifest,
          timeline: master,
          language: ctx.project.language ?? 'en',
          musicSources,
          sfxGainDb: SFX_GAIN_DB,
        }),
      );
    }
    return { timelines, engine: 'remotion' };
  },
};

// The narration words of each voiced scene, timed against its TTS audio.
// Policy File jobs never set `shot.text`, so without these the case-file
// video has no on-video captions at all.
async function narrationWordTimings(
  ctx: TemplateHandlerCtx,
  scenes: Array<{ id: string; narrationText?: string }>,
  durations: Record<string, number>,
  voDir: string,
): Promise<Record<string, WordTimingT[]>> {
  const out: Record<string, WordTimingT[]> = {};
  for (const scene of scenes) {
    const durationSec = durations[scene.id];
    if (durationSec === undefined || !scene.narrationText) continue;
    out[scene.id] = await sceneCaptionWords(ctx, scene.id, {
      wavPath: path.join(voDir, `${scene.id}.wav`),
      text: scene.narrationText,
      durationSec,
    });
  }
  return out;
}

function sceneCaptionWords(
  ctx: TemplateHandlerCtx,
  sceneId: string,
  narration: { wavPath: string; text: string; durationSec: number },
): Promise<WordTimingT[]> {
  // Track F jobs pin Whisper to the project's language; others keep detection.
  const language = isTrackFJob(ctx.job.manifest) ? ctx.project.language : undefined;
  return narrationCaptionWords(ctx.deps.wordTimings, { ...narration, language }, (err) =>
    ctx.logger.error(`captions: transcription failed for ${sceneId}, using even timing`, {
      jobId: ctx.job.id,
      error: String(err),
    }),
  );
}

// ---- stills-kenburns ----

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

const stillsKenburnsHandler: TemplateHandler = {
  async compileOutputs(ctx) {
    const { job, resolvedJob, tmpDir, storage, fetchFn, runner, deps } = ctx;
    const config = job.manifest.stillsKenburns;
    if (!config) {
      throw new NonRetryableError('run-job: stills-kenburns jobs require manifest.stillsKenburns');
    }

    const parsed = deps.parseShotlistV2(config.shotlistText);

    const stillLocalPaths: Record<string, string> = {};
    for (const [shotId, filename] of Object.entries(config.stillImages)) {
      stillLocalPaths[shotId] = await downloadRawAsset(
        storage,
        job.id,
        shotId,
        filename,
        path.join(tmpDir, 'stills'),
        fetchFn,
      );
    }

    // Reuses the `tts` stage exactly like `case-file`'s handler, just
    // addressed by scene label ("S01") instead of a shot id — scenes with
    // no `vo_text` (silent connective beats) are skipped, matching
    // `compile()`'s own "no narration" handling.
    const ttsShots = parsed.scenes
      .filter((s) => s.vo_text)
      .map((s) => ({ id: `S${pad2(s.scene_n)}`, voiceover_text: s.vo_text! }));
    const stageJob: Job = {
      id: job.id,
      manifest: { ...job.manifest, shots: ttsShots },
      workDir: tmpDir,
    };
    runner.register(
      createTtsStage({
        synthesise: deps.synthesise,
        voice: resolvedJob.voice,
        speed: resolvedJob.speed,
      }),
    );
    const stageOutputs = await runner.run(stageJob, () => ctx.signal.aborted);
    const ttsOut = stageOutputs.get('tts:') as { durations: Record<string, number> } | undefined;

    const sceneCaptions: Record<string, CaptionWordChunk[]> = {};
    for (const { id, voiceover_text } of ttsShots) {
      const durationSec = ttsOut?.durations[id];
      if (durationSec === undefined) continue;
      const words = await sceneCaptionWords(ctx, id, {
        wavPath: path.join(tmpDir, 'vo', `${id}.wav`),
        text: voiceover_text,
        durationSec,
      });
      sceneCaptions[id] = stillsCaptionChunks(words);
    }

    const timelines: Record<string, TimelineT> = {};
    for (const outputId of resolvedJob.outputs) {
      timelines[outputId] = deps.compileStillsKenburns({
        contentId: `${job.id}_${outputId}`,
        aspectRatio: config.aspectRatio,
        parsed,
        findStillPath: (sceneN, cut) => stillLocalPaths[`S${pad2(sceneN)}-${cut}`] ?? null,
        findVoPath: (sceneN) =>
          ttsOut?.durations[`S${pad2(sceneN)}`] !== undefined
            ? path.join(tmpDir, 'vo', `S${pad2(sceneN)}.wav`)
            : null,
        voDurationSec: (sceneN) => ttsOut!.durations[`S${pad2(sceneN)}`],
        sceneCaptions,
        noCaptionScenes: burnsCaptions(job.manifest, outputId)
          ? undefined
          : new Set(parsed.scenes.map((s) => s.scene_n)),
      });
    }
    return { timelines, engine: 'ffmpeg' };
  },
};

// ---- shorts-916 ----

// Ported from `assemble-short-rewrite.mjs`'s `synthPausedScene`, minus its
// Whisper word-timestamp pass on part 2 — same "not wired for real
// transcription this pass" gap this file's own header already flags for
// every other handler's captions. Without it, `hitOffsetInScene` can't
// name the exact word the musical hit should land on (the original script
// synced a "hit" cue to part 2's LAST spoken word specifically, e.g.
// "bar" in "over the bar"); this falls back to where part 2 *starts*
// instead — an honest approximation, not the original's precision, flagged
// here rather than silently matched.
async function synthPausedVo(
  parts: [string, string],
  pauseSec: number,
  synthesise: RunJobDeps['synthesise'],
  voice: string,
  speed: number,
  workDir: string,
  idx: number,
): Promise<ResolvedSceneVo> {
  await mkdir(workDir, { recursive: true });
  const part1 = await synthesise({ text: parts[0], voice, speed });
  const part2 = await synthesise({ text: parts[1], voice, speed });
  const part1Dur = probeDuration(part1.wavPath);

  const silencePath = path.join(workDir, `silence_${idx}.wav`);
  await execFileAsync('ffmpeg', [
    '-y',
    '-f',
    'lavfi',
    '-i',
    'anullsrc=r=24000:cl=mono',
    '-t',
    String(pauseSec),
    '-c:a',
    'pcm_s16le',
    silencePath,
  ]);

  const outPath = path.join(workDir, `paused_${idx}.wav`);
  await execFileAsync('ffmpeg', [
    '-y',
    '-i',
    part1.wavPath,
    '-i',
    silencePath,
    '-i',
    part2.wavPath,
    '-filter_complex',
    '[0:a][1:a][2:a]concat=n=3:v=0:a=1[out]',
    '-map',
    '[out]',
    '-c:a',
    'pcm_s16le',
    outPath,
  ]);

  return {
    path: outPath,
    durationSec: part1Dur + pauseSec + part2.durationSec,
    pauseStartInScene: part1Dur,
    hitOffsetInScene: part1Dur + pauseSec,
  };
}

const shorts916Handler: TemplateHandler = {
  async compileOutputs(ctx) {
    const { job, resolvedJob, tmpDir, storage, fetchFn, deps } = ctx;
    const config = job.manifest.shorts916;
    if (!config) {
      throw new NonRetryableError('run-job: shorts-916 jobs require manifest.shorts916');
    }

    // A shot's source.url image (fetched into uploads/<shot id>/) is the
    // image for key <shot id> unless `images` names one already.
    const images: Record<string, string> = { ...config.images };
    for (const shot of job.manifest.shots) {
      if (shot.image && !(shot.id in images)) images[shot.id] = shot.image;
    }
    const imageLocalPaths: Record<string, string> = {};
    for (const [key, filename] of Object.entries(images)) {
      imageLocalPaths[key] = await downloadRawAsset(
        storage,
        job.id,
        key,
        filename,
        path.join(tmpDir, 'stills'),
        fetchFn,
      );
    }

    // No shared `assets`/`tts` `StageRunner` stage here, unlike every other
    // handler — those stages are keyed one-text-per-shot-id, and a
    // `vo_parts` scene needs two TTS calls plus real ffmpeg pause-concat
    // (`synthPausedVo` above), which doesn't fit that shape. Each scene's
    // VO is synthesised directly instead; this also means a retried job
    // resynthesises every scene's VO from scratch — a real gap, but not a
    // new one: the `tts` stage's own skip logic is already broken by
    // `tmpDir` deletion on every invocation (this file's own header).
    const voice = config.voice ?? resolvedJob.voice;
    const voDir = path.join(tmpDir, 'shorts-vo');
    const sceneVo: Record<number, ResolvedSceneVo> = {};
    for (let i = 0; i < config.scenes.length; i++) {
      const scene = config.scenes[i];
      const n = i + 1;
      if (scene.vo_parts) {
        if (scene.vo_parts.length !== 2) {
          throw new NonRetryableError(
            `run-job: shorts-916 scene ${n} has ${scene.vo_parts.length} vo_parts, expected exactly 2`,
          );
        }
        sceneVo[n] = await synthPausedVo(
          [scene.vo_parts[0], scene.vo_parts[1]],
          scene.pause_sec ?? 1,
          deps.synthesise,
          voice,
          resolvedJob.speed,
          voDir,
          n,
        );
      } else if (scene.vo) {
        const { wavPath, durationSec } = await deps.synthesise({
          text: scene.vo,
          voice,
          speed: resolvedJob.speed,
        });
        sceneVo[n] = { path: wavPath, durationSec };
      }
    }

    // Hook scenes and the end card draw their own text; every other voiced
    // scene gets captions. A vo_parts scene is timed on its paused audio, so
    // part 2's words land after the pause.
    const sceneCaptions: Record<number, CaptionChunkT[]> = {};
    for (let i = 0; i < config.scenes.length; i++) {
      const scene = config.scenes[i];
      const vo = sceneVo[i + 1];
      if (!vo || scene.hook || scene.end_card_v2) continue;
      const text = scene.vo_parts ? scene.vo_parts.join(' ') : (scene.vo ?? '');
      const words = await sceneCaptionWords(ctx, `scene ${i + 1}`, {
        wavPath: vo.path,
        text,
        durationSec: vo.durationSec,
      });
      sceneCaptions[i + 1] = captionChunks(words);
    }

    const watermarkPath = await downloadBrandWatermark(ctx);
    const timelines: Record<string, TimelineT> = {};
    for (const outputId of resolvedJob.outputs) {
      timelines[outputId] = deps.compileShorts916({
        contentId: `${job.id}_${outputId}`,
        config,
        resolveImagePath: (key) => {
          const resolved = imageLocalPaths[key];
          if (!resolved) {
            throw new NonRetryableError(
              `run-job: no image for key "${key}" — add it to shorts916.images (an uploaded file) or add a shot { id: "${key}", source: { url } }`,
            );
          }
          return resolved;
        },
        sceneVo,
        sceneCaptions: burnsCaptions(job.manifest, outputId) ? sceneCaptions : {},
        watermarkPath,
        watermarkOpacity: watermarkPath ? 0.9 : undefined,
        watermarkText: ctx.project.brand?.label,
      });
    }
    return { timelines, engine: 'ffmpeg' };
  },
};

// ---- image-reel ----

// The music is the reel's only sound, so a quiet piano track may need more
// lift than a bed under a voice does; the renderer's limiter holds the peaks.
const IMAGE_REEL_MAX_BOOST_DB = 14;

const imageReelHandler: TemplateHandler = {
  async compileOutputs(ctx) {
    const { job, resolvedJob, tmpDir, storage, fetchFn, deps, project } = ctx;
    if (!deps.compileImageReel) throw new Error('run-job: image-reel needs deps.compileImageReel');

    const imagePaths: Record<string, string> = {};
    for (const shot of job.manifest.shots) {
      imagePaths[shot.id] = await downloadRawAsset(
        storage,
        job.id,
        shot.id,
        shot.image!,
        path.join(tmpDir, 'stills', shot.id),
        fetchFn,
      );
    }

    const secs = imageReelDurations(job.manifest.shots);
    const bed = await resolveJobMusic(
      ctx,
      Object.fromEntries(job.manifest.shots.map((s, i) => [s.id, secs[i]!])),
      { bedLufs: project.qa.targetLufs, maxBoostDb: IMAGE_REEL_MAX_BOOST_DB },
    );
    const { mode, file, mood } = job.manifest.audio.music;
    if (mode === 'auto' && !bed) {
      throw new Error(
        `run-job: image-reel music ${file ? `"${file}"` : `for mood "${mood}"`} could not be loaded (see the music warning in the log); the reel would be silent`,
      );
    }

    const watermarkPath =
      job.manifest.watermark.logo === false ? undefined : await downloadBrandWatermark(ctx);
    const timelines: Record<string, TimelineT> = {};
    for (const outputId of resolvedJob.outputs) {
      timelines[outputId] = {
        ...deps.compileImageReel({
          contentId: `${job.id}_${outputId}`,
          outputId,
          manifest: job.manifest,
          imagePaths,
          music: bed && {
            path: bed.path,
            gainDb: bed.gainDb ?? job.manifest.audio.music.gain_db,
          },
          watermarkPath,
          watermarkText: project.brand?.label,
        }),
        loudnorm: {
          targetLufs: project.qa.targetLufs,
          maxTruePeakDb: project.qa.maxTruePeakDb,
        },
      };
    }
    return { timelines, engine: 'ffmpeg' };
  },
};

// ---- compilation ----

// Ported from `clips-overlay`'s own (unexported) `END_CARD_DURATION_SECS` —
// `compilation`'s own `compile()` takes a ready-built `CtaOverlayT` rather
// than building one itself, so the handler needs this literal too.
const COMPILATION_CTA_DURATION_SECS = 1.5;

const compilationHandler: TemplateHandler = {
  async compileOutputs(ctx) {
    const { job, resolvedJob, tmpDir, storage, fetchFn, runner, deps } = ctx;
    const config = job.manifest.compilation;
    if (!config) {
      throw new NonRetryableError('run-job: compilation jobs require manifest.compilation');
    }
    if (!job.manifest.end_card) {
      throw new NonRetryableError(
        'run-job: compilation jobs require manifest.end_card (the one shared end card for the whole compilation)',
      );
    }

    // Every shot across every episode is pooled into one manifest's
    // `shots[]` (schema-enforced: each needs a real `clip` + an
    // `episodeRef`) — assets/tts run ONCE over all of them, exactly like
    // `clipsOverlayHandler`'s own ingestion, before any per-episode
    // grouping happens.
    for (const shot of job.manifest.shots) {
      if (!shot.clip) continue;
      await downloadRawAsset(
        storage,
        job.id,
        shot.id,
        shot.clip,
        path.join(tmpDir, 'clips', 'raw'),
        fetchFn,
      );
    }

    const stageJob: Job = { id: job.id, manifest: job.manifest, workDir: tmpDir };
    runner.register(createAssetsStage()).register(
      createTtsStage({
        synthesise: deps.synthesise,
        voice: resolvedJob.voice,
        speed: resolvedJob.speed,
      }),
    );
    const stageOutputs = await runner.run(stageJob, () => ctx.signal.aborted);
    const assetsOut = stageOutputs.get('assets:') as
      { durations: Record<string, number> } | undefined;
    if (!assetsOut) throw new Error('run-job: assets stage produced no outputs');
    const ttsOut = stageOutputs.get('tts:') as { durations: Record<string, number> } | undefined;

    const shotAssets: Record<string, { clipPath: string; durationS: number }> = {};
    for (const shot of job.manifest.shots) {
      if (!shot.clip) continue;
      shotAssets[shot.id] = {
        clipPath: path.join(tmpDir, 'clips', shot.clip),
        durationS: assetsOut.durations[shot.id],
      };
    }
    const shotVoiceovers: Record<string, { path: string; durationS: number }> = {};
    for (const shot of job.manifest.shots) {
      const durationS = ttsOut?.durations[shot.id];
      if (durationS !== undefined) {
        shotVoiceovers[shot.id] = { path: path.join(tmpDir, 'vo', `${shot.id}.wav`), durationS };
      }
    }

    const musicBed = await resolveJobMusic(ctx, assetsOut.durations);
    const music = musicBed
      ? {
          path: musicBed.path,
          fadeOutSecs: 1.5,
          duckUnderVoice: job.manifest.audio.music.duck,
          gainDb: musicBed.gainDb ?? job.manifest.audio.music.gain_db,
        }
      : undefined;
    const cta = {
      line1: job.manifest.end_card.subject,
      line2: job.manifest.end_card.disclosure,
      durationSecs: COMPILATION_CTA_DURATION_SECS,
      position: 'end' as const,
    };
    const watermark = {
      text: job.manifest.watermark.text,
      position: 'top-left' as const,
      opacity: 0.85,
    };

    const timelines: Record<string, TimelineT> = {};
    for (const outputId of resolvedJob.outputs) {
      const episodes: CompilationEpisode[] = config.episodes.map((ep) => {
        const episodeShots = job.manifest.shots.filter((s) => s.episodeRef === ep.ref);
        // A fabricated per-episode `ResolvedJob` — `compileClipsOverlay`
        // only ever reads `resolvedJob.manifest.shots`/`.visual.mode`, so
        // this doesn't need to be a real, independently-dispatched job,
        // just that same shape scoped to one episode's shots.
        const episodeResolvedJob: ResolvedJob = {
          ...resolvedJob,
          manifest: { ...job.manifest, shots: episodeShots, visual: { mode: 'clips-overlay' } },
        };
        return {
          title: ep.title,
          timeline: deps.compileClipsOverlay(episodeResolvedJob, {
            contentId: `${job.id}_${outputId}_${ep.ref}`,
            outputId,
            shotAssets,
            shotVoiceovers,
          }),
        };
      });
      timelines[outputId] = deps.compileCompilation(episodes, {
        contentId: `${job.id}_${outputId}`,
        outputId,
        music,
        cta,
        watermark,
        targetSeconds: job.manifest.compilationTargetS,
      });
    }
    return { timelines, engine: 'remotion' };
  },
};

const TEMPLATE_HANDLERS: Record<string, TemplateHandler> = {
  'clips-overlay': clipsOverlayHandler,
  'case-file': caseFileHandler,
  'stills-kenburns': stillsKenburnsHandler,
  'shorts-916': shorts916Handler,
  'image-reel': imageReelHandler,
  compilation: compilationHandler,
};

/**
 * P3.7 — `carousel`'s whole job path, kept structurally separate from
 * `TEMPLATE_HANDLERS`/the shared render loop below rather than forced to
 * fit `TemplateOutput`'s `Record<outputId, TimelineT>` shape. A carousel
 * output is N independent still PNGs with no `Timeline`, no duration, no
 * audio — `renderCarouselStills()`'s own header already explains why it
 * stays off the `render-core` engine registry for the same reason; this is
 * that same reasoning one level up, for the whole job, not just the render
 * step. Consequently: no `assets`/`tts`/`qa` stages run here at all (none
 * apply — a still has no clip/VO to ingest and no duration/fps/LUFS/
 * black-frame check that means anything for it), and publish dispatches
 * straight to `CarouselPublishProvider` rather than through the shared
 * `createPublishStage()` (built around one rendered video URL per
 * platform, not N image URLs).
 */
async function runCarouselJob(
  job: JobRow,
  project: ProjectT,
  deps: RunJobDeps,
  logger: Logger,
): Promise<void> {
  const config = job.manifest.carousel;
  if (!config) {
    throw new NonRetryableError('run-job: carousel jobs require manifest.carousel');
  }
  const resolvedJob = resolveJob(project, job.manifest);
  const storage = deps.createStorage(resolvedJob.providers.storage);
  const artifactsRepo = deps.createArtifactsRepo(job.org_id);
  const fetchFn = deps.fetchFn ?? fetch;

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), `ss-run-job-${job.id}-`));
  try {
    await advanceToRunning(deps.jobsRepo, job, logger);

    let watermarkLocalPath: string | undefined;
    if (config.watermarkImage) {
      watermarkLocalPath = await downloadRawAsset(
        storage,
        job.id,
        'watermark',
        config.watermarkImage,
        path.join(tmpDir, 'watermark'),
        fetchFn,
      );
    }

    const output = deps.compileCarousel({
      contentId: job.id,
      slides: config.slides,
      watermarkPath: watermarkLocalPath,
    });

    const renderOutDir = path.join(tmpDir, 'out');
    const localPaths = await withStage('render', () =>
      deps.renderCarouselStills(output, {
        outputDir: renderOutDir,
        watermarkPath: watermarkLocalPath,
      }),
    );

    const imageUrls: string[] = [];
    for (let i = 0; i < localPaths.length; i++) {
      const key = `jobs/${job.id}/rendered/slide-${String(i + 1).padStart(2, '0')}.png`;
      const { url } = await storage.put({ localPath: localPaths[i], key });
      imageUrls.push(url);
      await artifactsRepo.record(job.id, 'render', 'image', url, { slide: i + 1 });
    }
    logger.info(`rendered ${imageUrls.length} carousel slides`);

    if (postRenderGates(resolvedJob.gates).length === 0 && job.manifest.publish.length > 0) {
      const publishTargets: Record<string, string> = {};
      for (const target of project.publishTargets) {
        publishTargets[target.platform] = target.credentialRef;
      }
      // Marks that posting began, as StageRunner does for videos: a run that
      // dies after this must not be retried by itself (settle_dead_runs).
      const stageStore = deps.createStageStore(job.org_id);
      await stageStore.recordStart(job.id, 'publish');
      for (const platform of job.manifest.publish) {
        const credentialRef = publishTargets[platform];
        if (!credentialRef) {
          throw new NonRetryableError(
            `run-job: no publishTarget configured for platform "${platform}"`,
          );
        }
        const post = await deps.createCarouselPublishProviderFor(platform, credentialRef).post({
          platform,
          pageRef: credentialRef,
          images: imageUrls,
          caption: config.postCaption,
        });
        await artifactsRepo.record(job.id, 'publish', 'post', post.url ?? post.postId, {
          platform,
          postId: post.postId,
        });
        logger.info(`published ${platform}`, post);
      }
      await stageStore.recordEnd(job.id, 'publish', { hash: '', status: 'done' });
    }

    const afterRender = postRenderGates(resolvedJob.gates);
    if (afterRender.length > 0) {
      const next = `awaiting_review:${afterRender[0]}` as JobStatus;
      await leaveRunning(deps.jobsRepo, job.id, next);
      logger.info('job running -> awaiting_review (waiting for approval)', {
        gates: resolvedJob.gates,
      });
    } else {
      await leaveRunning(deps.jobsRepo, job.id, 'delivered');
      logger.info('job running -> delivered');
      await syncDeskPost(job.id, artifactsRepo, deps.confirmDeskPost, logger);
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

// Latest artifact per key — a job retried before reaching its gate can
// hold more than one render of the same output/slide.
// Facebook Reels take 9:16 videos of 3–90 s; anything else (or a render
// recorded before its shape was stored) posts as a plain Page video.
export function fitsReel(meta: Record<string, unknown>): boolean {
  const d = meta.durationSec;
  return meta.aspectRatio === '9:16' && typeof d === 'number' && d >= 3 && d <= 90;
}

function latestBy(rows: ArtifactRow[], key: (row: ArtifactRow) => string | undefined) {
  const latest = new Map<string, ArtifactRow>();
  for (const row of rows) {
    const k = key(row);
    if (k === undefined) continue;
    const prev = latest.get(k);
    if (!prev || row.created_at > prev.created_at) latest.set(k, row);
  }
  return latest;
}

/**
 * Publish-only run for a job whose last review gate was approved (apps/api's
 * `approveGate`). It rendered and passed QA before stopping at
 * `awaiting_review`, so this only posts those recorded `render` artifacts.
 * Platforms that already have a `publish` artifact are skipped, so a retry
 * after a partial failure never double-posts.
 */
async function runPublishOnly(
  job: JobRow,
  project: ProjectT,
  deps: RunJobDeps,
  logger: Logger,
): Promise<void> {
  const artifactsRepo = deps.createArtifactsRepo(job.org_id);
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), `ss-run-job-${job.id}-`));
  try {
    await advanceToRunning(deps.jobsRepo, job, logger);

    const artifacts = await artifactsRepo.listForJob(job.id);
    const alreadyPosted = new Set(
      artifacts.filter((a) => a.stage_name === 'publish').map((a) => a.metadata.platform as string),
    );
    const platforms = job.manifest.publish.filter((p) => !alreadyPosted.has(p));
    if (alreadyPosted.size > 0) {
      logger.info('skipping platforms already posted', { platforms: [...alreadyPosted] });
    }

    const publishTargets: Record<string, string> = {};
    for (const target of project.publishTargets) {
      publishTargets[target.platform] = target.credentialRef;
    }
    const renders = artifacts.filter((a) => a.stage_name === 'render');
    const scheduleAt = scheduledPublishTime(artifacts, deps.now?.() ?? Date.now(), logger);
    const scheduled = scheduleAt ? { scheduledFor: scheduleAt } : {};

    if (platforms.length > 0 && job.manifest.visual.mode === 'carousel') {
      const config = job.manifest.carousel;
      if (!config) throw new NonRetryableError('run-job: carousel jobs require manifest.carousel');
      const slides = [
        ...latestBy(
          renders.filter((a) => a.kind === 'image'),
          (a) => (typeof a.metadata.slide === 'number' ? String(a.metadata.slide) : undefined),
        ).values(),
      ].sort((a, b) => (a.metadata.slide as number) - (b.metadata.slide as number));
      if (slides.length === 0) {
        throw new NonRetryableError(
          `run-job: job "${job.id}" has no rendered carousel slides to publish`,
        );
      }
      for (const platform of platforms) {
        const credentialRef = publishTargets[platform];
        if (!credentialRef) {
          throw new NonRetryableError(
            `run-job: no publishTarget configured for platform "${platform}"`,
          );
        }
        const post = await deps.createCarouselPublishProviderFor(platform, credentialRef).post({
          platform,
          pageRef: credentialRef,
          images: slides.map((s) => s.url),
          caption: config.postCaption,
          scheduleAt,
        });
        await artifactsRepo.record(job.id, 'publish', 'post', post.url ?? post.postId, {
          platform,
          postId: post.postId,
          ...scheduled,
        });
        logger.info(`published ${platform}`, post);
      }
    } else if (platforms.length > 0) {
      const renderedVideoUrls: Record<string, string> = {};
      const reelVideos: Record<string, boolean> = {};
      const videos = latestBy(
        renders.filter((a) => a.kind === 'video'),
        (a) => a.metadata.outputId as string | undefined,
      );
      for (const [outputId, row] of videos) {
        const platform = OUTPUT_TO_PLATFORM[outputId];
        if (!platform) continue;
        renderedVideoUrls[platform] = row.url;
        reelVideos[platform] = fitsReel(row.metadata);
      }
      for (const platform of platforms) {
        if (!renderedVideoUrls[platform]) {
          throw new NonRetryableError(
            `run-job: job "${job.id}" has no rendered video for "${platform}" — it must render and pass QA before its gate can publish`,
          );
        }
      }

      // Reels are never scheduled on Facebook, or uploaded ahead of time:
      // with a publish time still ahead, the job waits at
      // `awaiting_publish_time` and the worker re-queues it once that time
      // has passed (`scheduledPublishTime` then returns nothing), so this
      // same run posts it start to finish.
      const deferred = scheduleAt ? platforms.filter((p) => reelVideos[p] && p === 'facebook') : [];

      const postNow = platforms.filter((p) => !deferred.includes(p));
      if (postNow.length > 0) {
        const publish = reelAwarePublish(
          (platform) => deps.createPublishProviderFor(platform, publishTargets[platform]),
          artifacts,
          (platform, videoId) =>
            artifactsRepo.record(job.id, 'publish-finish', REEL_FINISHED_KIND, '', {
              platform,
              videoId,
            }),
          coverUrls(artifacts),
          job.manifest,
        );
        const runner = new StageRunner(deps.createStageStore(job.org_id));
        runner.register(
          createPublishStage({
            publish,
            publishTargets,
            renderedVideoUrls,
            reelVideos,
            scheduleAt,
            disclosureText: project.brand?.disclosure,
          }),
        );
        const stageJob: Job = {
          id: job.id,
          manifest: { ...job.manifest, publish: postNow },
          workDir: tmpDir,
        };
        await assertNotCancelled(deps.jobsRepo, job.id);
        const publishOutputs = await runner.run(stageJob);
        const posts = publishOutputs.get('publish:') as
          { posts: Record<string, { postId: string; url?: string }> } | undefined;
        for (const [platform, post] of Object.entries(posts?.posts ?? {})) {
          await artifactsRepo.record(job.id, 'publish', 'post', post.url ?? post.postId, {
            platform,
            postId: post.postId,
            ...scheduled,
          });
          logger.info(`published ${platform}`, post);
        }
      }

      if (deferred.length > 0) {
        await leaveRunning(deps.jobsRepo, job.id, 'awaiting_publish_time');
        logger.info('job running -> awaiting_publish_time', { publishAt: scheduleAt, deferred });
        return;
      }
    }

    await leaveRunning(deps.jobsRepo, job.id, 'delivered');
    logger.info('job running -> delivered (publish-only)');
    await syncDeskPost(job.id, artifactsRepo, deps.confirmDeskPost, logger);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

// A Facebook reel whose finish went through, recorded before its publish is
// confirmed: a retry only confirms it, never posts it again.
export const REEL_FINISHED_KIND = 'reel-finished';
// The hook frame of a rendered output, set as a reel's cover.
export const COVER_KIND = 'cover';
// Track F: a case-file episode's mixed master track (`<out>.master-audio.m4a`).
export const MASTER_AUDIO_KIND = 'audio-master';
// Track F: an output's narration as a timed .srt (`<out>.<lang>.srt`).
export const CAPTIONS_SRT_KIND = 'captions-srt';

// The hook moment for the cover: 2 s in (a counter has finished counting),
// or the middle of a shorter first scene.
export function coverTimeSec(firstSceneSecs: number): number {
  return Math.min(2, firstSceneSecs / 2);
}

/**
 * The publish call for both runs: a reel gets its rendered cover, and the
 * `reel-finished` checkpoint (written through `recordFinished`, read back
 * from `artifacts` on a retry).
 */
function reelAwarePublish(
  providerFor: (platform: string) => PublishProvider,
  artifacts: ArtifactRow[],
  recordFinished: (platform: string, videoId: string) => Promise<unknown>,
  covers: Record<string, string> = coverUrls(artifacts),
  manifest?: ManifestT,
): PublishFn {
  const finished = latestBy(
    artifacts.filter((a) => a.kind === REEL_FINISHED_KIND),
    (a) => a.metadata.platform as string | undefined,
  );
  return (publishArgs) => {
    const args =
      publishArgs.platform === 'youtube' && manifest
        ? withYoutubeExtras(publishArgs, manifest, artifacts)
        : publishArgs;
    if (!args.reel) return providerFor(args.platform).post(args);
    const finishedVideoId = finished.get(args.platform)?.metadata.videoId;
    return providerFor(args.platform).post({
      ...args,
      cover: covers[args.platform],
      finishedVideoId: typeof finishedVideoId === 'string' ? finishedVideoId : undefined,
      onFinished: async (videoId) => {
        await recordFinished(args.platform, videoId);
      },
    });
  };
}

// Track F: what YouTube needs beyond the shared publish args — the job's
// synthetic-media / paid-placement / category settings, Short vs long-form
// (from the rendered yt video), and the .srt to add as a caption track.
export function withYoutubeExtras(
  args: Parameters<PublishFn>[0],
  manifest: ManifestT,
  artifacts: ArtifactRow[],
): Parameters<PublishProvider['post']>[0] {
  const settings = manifest.youtube ?? {};
  const forYt = (kind: string) =>
    latestBy(
      artifacts.filter((a) => a.kind === kind),
      (a) => a.metadata.outputId as string | undefined,
    ).get('yt');
  const video = forYt('video')?.metadata;
  const srt = forYt(CAPTIONS_SRT_KIND);
  const duration = video?.durationSec;
  return {
    ...args,
    aiDisclosure: settings.containsSyntheticMedia ?? args.aiDisclosure,
    youtube: {
      shortForm:
        video === undefined
          ? undefined
          : video.aspectRatio === '9:16' && typeof duration === 'number' && duration <= 180,
      hasPaidProductPlacement: settings.hasPaidProductPlacement ?? false,
      categoryId: settings.categoryId,
      captions:
        settings.uploadCaptionsSrt && srt
          ? { url: srt.url, language: String(srt.metadata.language ?? 'en') }
          : undefined,
    },
  };
}

function coverUrls(artifacts: ArtifactRow[]): Record<string, string> {
  const covers: Record<string, string> = {};
  const byOutput = latestBy(
    artifacts.filter((a) => a.kind === COVER_KIND),
    (a) => a.metadata.outputId as string | undefined,
  );
  for (const [outputId, row] of byOutput) {
    const platform = OUTPUT_TO_PLATFORM[outputId];
    if (platform) covers[platform] = row.url;
  }
  return covers;
}

// The owner's scheduled time, if it's still ahead. A time that has come
// within 10 minutes (the worker was down, the job was retried late, or a
// held reel's time has arrived) posts now.
function scheduledPublishTime(
  artifacts: Array<{ kind: string; metadata: Record<string, unknown>; created_at: string }>,
  now: number,
  logger: Logger,
): string | undefined {
  const publishAt = approvedPublishAt(artifacts);
  if (!publishAt) return undefined;
  if (Date.parse(publishAt) - now < 10 * 60 * 1000) {
    logger.info('scheduled time already passed or too close, publishing now', { publishAt });
    return undefined;
  }
  return publishAt;
}

// Names the step for failures outside `StageRunner` (which records its own
// stage names), so `jobs.error.stage` says "render" rather than "run-job".
async function withStage<T>(stage: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    recordFailedStage(err, stage);
    throw err;
  }
}

// The one place a job is marked failed: stores `{stage, error, retryable}`
// on the job, and mirrors failures that never went through `StageRunner`
// into job_log so the log tells the whole story too. Best-effort — a DB
// hiccup here must not hide the original error.
async function failJob(
  deps: RunJobDeps,
  job: JobRow,
  err: unknown,
  fallbackStage: string,
  logger: Logger,
) {
  if (err instanceof JobNotRunnableError) return;
  const failure = toFailedPayload(err, fallbackStage);
  try {
    await deps.jobsRepo.markFailed(job.id, failure);
    if (!failureWasLogged(err)) {
      await deps
        .createStageStore(job.org_id)
        .log(job.id, failure.stage, `failed: ${failure.error}`);
    }
  } catch (recordErr) {
    logger.error('could not record job failure', {
      jobId: job.id,
      error: recordErr instanceof Error ? recordErr.message : String(recordErr),
    });
  }
  try {
    await deps.alertJobFailed?.(job, failure);
  } catch (alertErr) {
    logger.error('job failure alert not sent', {
      jobId: job.id,
      error: alertErr instanceof Error ? alertErr.message : String(alertErr),
    });
  }
}

export async function runJob(opts: RunJobOptions, deps: RunJobDeps, logger: Logger): Promise<void> {
  const job = await deps.jobsRepo.getById(opts.jobId);
  if (!job) throw new NonRetryableError(`run-job: no job found with id "${opts.jobId}"`);
  const watch = watchForCancel(deps.jobsRepo, job.id, opts.cancelPollMs ?? 15_000, logger);
  try {
    await runLoadedJob(opts, job, deps, logger, watch.signal);
  } catch (err) {
    // Whatever stopped it (an aborted render, a stage loop), a cancelled job
    // is reported as cancelled, never recorded as failed.
    if (
      !(err instanceof JobNotRunnableError) &&
      (watch.signal.aborted || (await isCancelled(deps.jobsRepo, job.id).catch(() => false)))
    ) {
      throw new JobCancelledError(`run-job: job "${job.id}" was cancelled`);
    }
    await failJob(deps, job, err, opts.mode === 'publish' ? 'publish' : 'run-job', logger);
    throw err;
  } finally {
    watch.stop();
  }
}

async function runLoadedJob(
  opts: RunJobOptions,
  job: JobRow,
  deps: RunJobDeps,
  logger: Logger,
  signal: AbortSignal,
): Promise<void> {
  const projectRow = await deps.projectsRepo.getById(job.project_id);
  if (!projectRow)
    throw new NonRetryableError(
      `run-job: job "${job.id}" references missing project_id "${job.project_id}"`,
    );
  const project: ProjectT = projectRow.config;

  if (opts.mode === 'publish') {
    return runPublishOnly(job, project, deps, logger);
  }

  if (job.manifest.visual.mode === 'carousel') {
    return runCarouselJob(job, project, deps, logger);
  }

  const handler = TEMPLATE_HANDLERS[job.manifest.visual.mode];
  if (!handler) {
    throw new NonRetryableError(
      `run-job: unsupported visual.mode "${job.manifest.visual.mode}" (expected one of ${[...Object.keys(TEMPLATE_HANDLERS), 'carousel'].join(', ')})`,
    );
  }

  const resolvedJob = resolveJob(project, job.manifest);
  const storage = deps.createStorage(resolvedJob.providers.storage);
  const artifactsRepo = deps.createArtifactsRepo(job.org_id);
  const fetchFn = deps.fetchFn ?? fetch;

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), `ss-run-job-${job.id}-`));
  try {
    await advanceToRunning(deps.jobsRepo, job, logger);

    // Track P (ADR-003): fetch `shot.source` URLs into the job's uploads so
    // every handler reads them like uploaded files.
    const shots = await withStage('assets', () =>
      resolveShotSources({
        jobId: job.id,
        manifest: job.manifest,
        storage,
        fetchFn,
        tmpDir,
        logger,
        pexelsApiKey: process.env.PEXELS_API_KEY,
      }),
    );
    signal.throwIfAborted();
    const sourcedJob =
      shots === job.manifest.shots ? job : { ...job, manifest: { ...job.manifest, shots } };

    // Track P (P.4): an `assets_review` gate pauses here, before rendering,
    // until someone approves the fetched assets (proofs in the dashboard).
    if (
      resolvedJob.gates.includes(ASSETS_REVIEW_GATE) &&
      !(await assetsReviewApproved(artifactsRepo, job.id))
    ) {
      await withStage('assets', () =>
        recordAssetProofs({
          jobId: job.id,
          shots,
          storage,
          fetchFn,
          tmpDir,
          artifactsRepo,
          logger,
          drawProof: deps.drawProof,
        }),
      );
      await leaveRunning(deps.jobsRepo, job.id, `awaiting_review:${ASSETS_REVIEW_GATE}`);
      logger.info('job running -> awaiting_review (assets fetched, waiting for approval)');
      return;
    }

    const stageStore = deps.createStageStore(job.org_id);
    const runner = new StageRunner(stageStore);
    // compile and render don't run through StageRunner, so they log their
    // own start; get_job reads the latest line as the job's current stage.
    const progress = (stage: string, message: string) =>
      stageStore.log(job.id, stage, message).catch((err: unknown) => {
        logger.error('could not log job progress', { jobId: job.id, error: String(err) });
      });
    await progress('compile', 'running');
    const { timelines, engine } = await withStage('compile', () =>
      handler.compileOutputs({
        job: sourcedJob,
        project,
        resolvedJob,
        tmpDir,
        storage,
        fetchFn,
        runner,
        deps,
        logger,
        signal,
      }),
    );
    signal.throwIfAborted();
    if (engine === 'ffmpeg' && !deps.renderFfmpeg) {
      throw new Error('run-job: this template needs deps.renderFfmpeg, none was supplied');
    }
    const render = engine === 'ffmpeg' ? deps.renderFfmpeg! : deps.render;
    const engineFps = engine === 'ffmpeg' ? FFMPEG_FPS : REMOTION_FPS;

    // The same runner reruns the template's assets/tts stages before QA and
    // publish (skipped when unchanged), so it must see the shots with their
    // fetched clips: the raw manifest's source.url shots have none, which
    // reran assets and failed every finished reel after rendering (jobs
    // 5803ce52, 9779af62).
    const stageJob: Job = { id: job.id, manifest: sourcedJob.manifest, workDir: tmpDir };
    const renderOutDir = path.join(tmpDir, 'out');
    const renderedVideoUrls: Record<string, string> = {};
    const reelVideos: Record<string, boolean> = {};
    const covers: Record<string, string> = {};
    const outputLocalPaths: Record<string, string> = {};
    const outputExpected: Record<
      string,
      {
        durationSec: number;
        aspectRatio: string;
        highlights: Array<{ x: number; y: number; width: number; height: number }>;
        ignoreBlackAfterSec?: number;
        checkFirstFrame?: boolean;
        voice?: QaExpected['voice'];
      }
    > = {};
    for (const [outputId, timeline] of Object.entries(timelines)) {
      await progress('render', `running (${outputId})`);
      const localPath = await withStage('render', () =>
        render(timeline, { outputDir: renderOutDir, signal }),
      );
      outputLocalPaths[outputId] = localPath;
      // Real bug found running this for real (P3.6, 2026-09-24): the
      // actual rendered duration also includes `timeline.cta`'s own
      // duration (the end card) — `ClipsOverlay.tsx`'s own
      // `totalClipsOverlayFrames()` adds it separately from
      // `scenes[].durationSecs`, so omitting it here made every real
      // render "fail" QA's duration check by exactly the end card's length.
      const scenesDurationSec = timeline.scenes.reduce((sum, s) => sum + s.durationSecs, 0);
      const ctaDurationSec = timeline.cta?.durationSecs ?? 0;
      // Real bug found running the case-file handler for real (P3.7,
      // 2026-09-24): `CaseFile.tsx`'s own `totalCaseFileFrames()` adds a
      // fixed 2.5s outro card (`OUTRO_FRAMES = 75` @ 30fps) whenever
      // `caseMeta.showOutro` is set (the default) — a real duration this
      // template's Timeline carries no dedicated field for (`case-file`
      // has no `cta`), so it needs its own check here, same treatment as
      // clips-overlay's `cta` just above.
      const outroDurationSec =
        timeline.template === 'case-file' && timeline.caseMeta?.showOutro !== false ? 2.5 : 0;
      // Real bug found running the compilation handler for real (2026-09-24):
      // `Compilation.tsx`'s own `totalCompilationFrames()` doesn't just sum
      // every scene's `durationSecs` — each 'title' scene's own Sequence
      // ends `CROSSFADE_FRAMES` (6, i.e. 0.2s @ 30fps — duplicated here,
      // not exported by `render-remotion`) early so the episode body
      // crossfades in underneath it, shortening the real total by that
      // much per episode. Small enough (0.2s/episode) to slip under the
      // `qa` stage's 1.0s default duration tolerance rather than fail
      // outright — found by computing the exact figure, not by a failure.
      const titlePlateCount = timeline.scenes.filter((s) => s.sceneType === 'title').length;
      const compilationCrossfadeSec =
        timeline.template === 'compilation' ? titlePlateCount * (6 / REMOTION_FPS) : 0;
      const extraDurationSec = ctaDurationSec + outroDurationSec - compilationCrossfadeSec;
      outputExpected[outputId] = {
        durationSec: scenesDurationSec + extraDurationSec,
        aspectRatio: timeline.aspectRatio,
        highlights: timeline.scenes.flatMap((s) => s.highlights ?? []),
        // The end card (`EndCard.tsx`) is a deliberately near-black
        // (`#0B0B0F`) closing frame — `blackdetect` can't tell that apart
        // from an actual broken/missing-asset frame by darkness alone, and
        // the first real run of this wiring flagged exactly that.
        // Only `clips-overlay`'s own end card is near-black by design
        // (`#0B0B0F`) — `case-file`'s outro card is navy (`#1E3A5F`), real
        // enough content that a genuine black-frame defect there should
        // still fail, so `ctaDurationSec` alone gates this, not the wider
        // `extraDurationSec`.
        ignoreBlackAfterSec: ctaDurationSec > 0 ? scenesDurationSec : undefined,
        // A case-file reel's first frame is its fallback cover: it must be
        // drawn, not the start of a fade from black.
        checkFirstFrame: timeline.template === 'case-file',
        voice: deps.audioDurationSec
          ? await narrationWindows(timeline, deps.audioDurationSec).catch((err: unknown) => {
              logger.error('qa: could not measure narration, skipping the voiceless check', {
                jobId: job.id,
                outputId,
                error: String(err),
              });
              return undefined;
            })
          : undefined,
      };
      const key = `jobs/${job.id}/rendered/${outputId}.mp4`;
      const { url } = await storage.put({ localPath, key });
      const videoMeta = {
        outputId,
        aspectRatio: timeline.aspectRatio,
        durationSec: outputExpected[outputId]!.durationSec,
      };
      await artifactsRepo.record(job.id, 'render', 'video', url, videoMeta);
      logger.info(`uploaded ${outputId}`, { url });

      // Track F: the narration as a timed .srt beside the video (YouTube
      // closed captions), in the project's language.
      const srt = job.manifest.captions_export_srt ? timelineSrt(timeline) : undefined;
      if (srt) {
        const language = project.language ?? 'en';
        const srtPath = path.join(renderOutDir, `${outputId}.${language}.srt`);
        await writeFile(srtPath, srt, 'utf8');
        const stored = await storage.put({
          localPath: srtPath,
          key: `jobs/${job.id}/rendered/${outputId}.${language}.srt`,
        });
        await artifactsRepo.record(job.id, 'render', CAPTIONS_SRT_KIND, stored.url, {
          outputId,
          language,
        });
      }

      // Track F: the episode's master audio, kept so it can be remixed (or a
      // dub cut against it) without rendering the picture again.
      const masterAudio = localPath.replace(/\.mp4$/, '.master-audio.m4a');
      if (existsSync(masterAudio)) {
        const master = await storage.put({
          localPath: masterAudio,
          key: `jobs/${job.id}/rendered/${outputId}.master-audio.m4a`,
        });
        await artifactsRepo.record(job.id, 'render', MASTER_AUDIO_KIND, master.url, { outputId });
      }

      const platform = OUTPUT_TO_PLATFORM[outputId];
      if (platform) {
        renderedVideoUrls[platform] = url;
        reelVideos[platform] = fitsReel(videoMeta);
      }

      if (timeline.template === 'case-file' && deps.extractFrame) {
        const atSec = coverTimeSec(timeline.scenes[0]?.durationSecs ?? 0);
        const coverPath = path.join(renderOutDir, `${outputId}-cover.jpg`);
        await withStage('render', () => deps.extractFrame!(localPath, atSec, coverPath));
        const cover = await storage.put({
          localPath: coverPath,
          key: `jobs/${job.id}/rendered/${outputId}-cover.jpg`,
        });
        await artifactsRepo.record(job.id, 'render', COVER_KIND, cover.url, { outputId, atSec });
        if (platform) covers[platform] = cover.url;
      }
    }

    // QA runs for every output before gates/publish — a failure here marks
    // the whole job `failed`, the same as any other stage failure, and
    // blocks both the gates transition and publish below.
    runner.register(
      createQaStage({
        measure: (outputId) => deps.measureVideo(outputLocalPaths[outputId]),
        detectBlackFrames: (outputId) => deps.detectBlackFrames(outputLocalPaths[outputId]),
        firstFrameLuma: deps.firstFrameLuma
          ? (outputId) => deps.firstFrameLuma!(outputLocalPaths[outputId])
          : undefined,
        expected: (outputId) => {
          const canonical =
            CANONICAL_RESOLUTION[outputExpected[outputId].aspectRatio] ??
            CANONICAL_RESOLUTION['9:16'];
          return {
            durationSec: outputExpected[outputId].durationSec,
            width: canonical.width,
            height: canonical.height,
            fps: timelines[outputId]!.fps ?? engineFps,
            targetLufs: project.qa.targetLufs,
            maxTruePeakDb: project.qa.maxTruePeakDb,
            highlights: outputExpected[outputId].highlights,
            ignoreBlackAfterSec: outputExpected[outputId].ignoreBlackAfterSec,
            checkFirstFrame: outputExpected[outputId].checkFirstFrame,
            voice: outputExpected[outputId].voice,
          };
        },
        maxVoicelessSec: project.qa.maxVoicelessSec,
        voicelessWarnSec: project.qa.voicelessWarnSec,
        lufsFailTolerance: project.qa.lufsTolerance,
        visionCheck:
          project.qa.visionCheck && deps.visionCheck
            ? (outputId) => deps.visionCheck!(outputLocalPaths[outputId])
            : undefined,
      }),
    );
    await runner.run(stageJob, () => signal.aborted);

    // Publish only fires here for a gate-free job — a gated job stops at
    // `awaiting_review` and is published by `runPublishOnly` once approved.
    if (postRenderGates(resolvedJob.gates).length === 0 && job.manifest.publish.length > 0) {
      const publishTargets: Record<string, string> = {};
      for (const target of project.publishTargets) {
        publishTargets[target.platform] = target.credentialRef;
      }

      // createPublishStage itself already throws a clearer error when a
      // platform has no configured publishTarget at all — the provider
      // lookup can only be reached once that check has already passed.
      const publish = reelAwarePublish(
        (platform) => deps.createPublishProviderFor(platform, publishTargets[platform]),
        await artifactsRepo.listForJob(job.id),
        (platform, videoId) =>
          artifactsRepo.record(job.id, 'publish-finish', REEL_FINISHED_KIND, '', {
            platform,
            videoId,
          }),
        covers,
        job.manifest,
      );

      runner.register(
        createPublishStage({
          publish,
          publishTargets,
          renderedVideoUrls,
          reelVideos,
          disclosureText: project.brand?.disclosure,
        }),
      );
      await assertNotCancelled(deps.jobsRepo, job.id);
      const publishOutputs = await runner.run(stageJob);
      const posts = publishOutputs.get('publish:') as
        { posts: Record<string, { postId: string; url?: string }> } | undefined;
      if (posts) {
        for (const [platform, post] of Object.entries(posts.posts)) {
          await artifactsRepo.record(job.id, 'publish', 'post', post.url ?? post.postId, {
            platform,
            postId: post.postId,
          });
          logger.info(`published ${platform}`, post);
        }
      }
    }

    const afterRender = postRenderGates(resolvedJob.gates);
    if (afterRender.length > 0) {
      const next = `awaiting_review:${afterRender[0]}` as JobStatus;
      await leaveRunning(deps.jobsRepo, job.id, next);
      logger.info('job running -> awaiting_review (waiting for approval)', {
        gates: resolvedJob.gates,
      });
    } else {
      await leaveRunning(deps.jobsRepo, job.id, 'delivered');
      logger.info('job running -> delivered');
      await syncDeskPost(job.id, artifactsRepo, deps.confirmDeskPost, logger);
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

// When each scene's narration plays, for QA's voiceless-stretch check. A
// scene's narration starts at its `voStartSec` (clips-overlay, compilation)
// or its start (every other template). Title plates and end cards are meant
// to be silent. Compilation title plates overlap the next episode by 0.2 s;
// too small to matter here.
async function narrationWindows(
  timeline: TimelineT,
  durationOf: (localPath: string) => Promise<number>,
): Promise<QaExpected['voice']> {
  const narration: QaWindow[] = [];
  const quiet: QaWindow[] = [];
  let start = 0;
  for (const scene of timeline.scenes) {
    const end = start + scene.durationSecs;
    if (scene.sceneType === 'title' || scene.endCard) {
      quiet.push({ startSec: start, endSec: end });
    } else if (scene.narrationPath) {
      const from = start + (scene.voStartSec ?? 0);
      const length = await durationOf(scene.narrationPath);
      narration.push({ startSec: from, endSec: Math.min(end, from + length) });
    }
    start = end;
  }
  return narration.length ? { narration, quiet, endSec: start } : undefined;
}
