import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { approvedPublishAt, type FailedPayload } from '@signal-studio/core/state';
import { createEngineClient } from '@signal-studio/db/client';
import {
  ArtifactsRepo,
  JobsRepo,
  JobStagesRepo,
  ProjectsRepo,
  RunsRepo,
  type JobRow,
} from '@signal-studio/db/repos';
import { createFasterWhisperCaptionsProvider } from '@signal-studio/providers/captions-faster-whisper';
import { createReelInsights } from '@signal-studio/providers/facebook-insights';
import { checkFacebookPage } from '@signal-studio/providers/facebook-page';
import { createAnthropicProvider } from '@signal-studio/providers/llm-anthropic';
import { getEngine } from '@signal-studio/render-core/engine';
import { fetchKitFiles } from '@signal-studio/render-ffmpeg/audio-mix';
import { measureLoudness, mixEpisodeAudio } from '@signal-studio/render-ffmpeg/episode-mix';
import { probeDuration } from '@signal-studio/render-ffmpeg/stills-render';
import { renderCarouselStills } from '@signal-studio/render-remotion/render-stills';
import { compile as compileCarousel } from '@signal-studio/template-carousel/compile';
import { compile as compileCaseFile } from '@signal-studio/template-case-file/compile';
import { compile as compileClipsOverlay } from '@signal-studio/template-clips-overlay/compile';
import { compile as compileCompilation } from '@signal-studio/template-compilation/compile';
import { compile as compileImageReel } from '@signal-studio/template-image-reel/compile';
import { compile as compileShorts916 } from '@signal-studio/template-shorts-916/compile';
import { compile as compileStillsKenburns } from '@signal-studio/template-stills-kenburns/compile';
import { parseShotlistText as parseShotlistV2 } from '@signal-studio/template-stills-kenburns/parsers/parse-shotlist-v2';
// Side-effect imports: register the 'remotion'/'ffmpeg' engines with render-core.
import '@signal-studio/render-remotion';
import '@signal-studio/render-ffmpeg';

import {
  createDeskSyncWatch,
  createTelegramSender,
  formatJobFailed,
  formatTokenExpiry,
  pingHealthchecks,
  runDeskSyncWatched,
  sendAlertSafely,
  type SendAlert,
} from './alerts.ts';
import type { BenchDeps } from './commands/bench.ts';
import { deskSyncCommand, type DeskSyncDeps } from './commands/desk-sync.ts';
import type { DigestDeps } from './commands/digest.ts';
import type { HousekeepingDeps } from './commands/housekeeping.ts';
import type { MarkFailedDeps } from './commands/mark-failed.ts';
import type { MusicDeps } from './commands/music.ts';
import type { RenderDubDeps } from './commands/render-dub.ts';
import type { RunJobDeps } from './commands/run-job.ts';
import type { RunLocalDeps } from './commands/run-local.ts';
import type { RunQueuedDeps } from './commands/run-queued.ts';
import type { TestAlertDeps } from './commands/test-alert.ts';
import type { UploadDeps } from './commands/upload.ts';
import type { BossQueue, WorkerDeps } from './commands/worker.ts';
import { createConfirmDeskPost, createDeskQuery } from './desk.ts';
import type { Logger } from './logger.ts';
import { createCarouselPublishProviderFor, createPublishProviderFor } from './publish.ts';
import {
  audioDurationSec,
  detectBlackFrames,
  extractFrame,
  firstFrameLuma,
  measureVideo,
} from './qa-measure.ts';
import { createVisionCheck } from './qa-vision.ts';
import { createErrorReporter } from './sentry.ts';
import { createStorageProviderFor } from './storage.ts';
import { createRealTts } from './tts.ts';
import { createConfirmDeskMetrics } from './views.ts';

/**
 * Real (non-test) dependency wiring for each command — kept in one file so
 * `cli.ts` stays a thin argv/dispatch layer and every command's own file
 * stays testable against fakes without importing any of this (importing
 * `@signal-studio/render-remotion` alone pulls in Remotion's bundler/
 * headless-Chrome toolchain — not something a command's own unit tests
 * should need just to load the module).
 */

function realTts() {
  return createRealTts();
}

function realRender() {
  return getEngine('remotion').render;
}

function realRenderFfmpeg() {
  return getEngine('ffmpeg').render;
}

export function realRunLocalDeps(): RunLocalDeps {
  return {
    synthesise: realTts(),
    compileClipsOverlay,
    compileCaseFile,
    compileStillsKenburns,
    compileImageReel,
    compileShorts916,
    compileCarousel,
    parseShotlistV2,
    wordTimings: createFasterWhisperCaptionsProvider().wordTimings,
    render: realRender(),
    renderFfmpeg: realRenderFfmpeg(),
    renderCarouselStills,
  };
}

// P2's T-L gate ("ss run-local on examples/clips-overlay with fakes <
// 3 min"), generalized to all 4 templates run-local supports (P3's own T-L
// gate, 2026-10-16): the `assets` stage still runs for real (ffmpeg is fast
// against a tiny synthetic clip), but TTS synthesis and the actual
// Remotion/ffmpeg render — the genuinely slow, model/browser-loading steps
// — are swapped for instant stand-ins. This is for checking each
// template's pipeline wiring quickly, not for judging real output quality.
export function fakeRunLocalDeps(): RunLocalDeps {
  async function fakeRender(
    timeline: { contentId: string; scenes: unknown[] },
    opts: { outputDir: string },
  ) {
    await mkdir(opts.outputDir, { recursive: true });
    const outputPath = path.join(opts.outputDir, `${timeline.contentId}.mp4`);
    await writeFile(outputPath, `fake render of ${timeline.scenes.length} scene(s)`);
    return outputPath;
  }

  return {
    async synthesise({ text }) {
      const wavPath = path.join(
        os.tmpdir(),
        `fake-tts-${createHash('sha256').update(text).digest('hex').slice(0, 12)}.wav`,
      );
      await writeFile(wavPath, Buffer.alloc(44)); // a WAV header's worth of silence
      return { wavPath, durationSec: 2 };
    },
    compileClipsOverlay,
    compileCaseFile,
    compileStillsKenburns,
    compileImageReel,
    compileShorts916,
    compileCarousel,
    parseShotlistV2,
    render: fakeRender,
    renderFfmpeg: fakeRender,
    async renderCarouselStills(output, opts) {
      await mkdir(opts.outputDir, { recursive: true });
      const paths: string[] = [];
      for (let i = 0; i < output.slides.length; i++) {
        const slidePath = path.join(opts.outputDir, `${output.contentId}_slide${i + 1}.png`);
        await writeFile(slidePath, `fake slide ${i + 1}: ${output.slides[i].headline}`);
        paths.push(slidePath);
      }
      return paths;
    },
  };
}

export function realRunJobDeps(): RunJobDeps {
  const client = createEngineClient();
  return {
    jobsRepo: new JobsRepo(client),
    projectsRepo: new ProjectsRepo(client),
    createArtifactsRepo: (orgId: string) => new ArtifactsRepo(client, orgId),
    createStageStore: (orgId: string) => new JobStagesRepo(client, orgId),
    createStorage: createStorageProviderFor,
    synthesise: realTts(),
    wordTimings: createFasterWhisperCaptionsProvider().wordTimings,
    compileClipsOverlay,
    compileCaseFile,
    compileStillsKenburns,
    compileImageReel,
    compileShorts916,
    compileCompilation,
    compileCarousel,
    renderCarouselStills,
    createCarouselPublishProviderFor,
    parseShotlistV2,
    render: realRender(),
    renderFfmpeg: realRenderFfmpeg(),
    createPublishProviderFor,
    measureVideo,
    detectBlackFrames,
    firstFrameLuma,
    audioDurationSec,
    extractFrame,
    // `createAnthropicProvider()` validates `ANTHROPIC_KEY` at construction
    // time — deferred inside this closure so it's only ever called (and
    // only ever needs that env var) for a job whose project actually has
    // `qa.visionCheck` set; every other job never touches this at all.
    visionCheck: (localPath: string) => createVisionCheck(createAnthropicProvider())(localPath),
    confirmDeskPost: realConfirmDeskPost(),
    alertJobFailed: realAlertJobFailed(),
    fetchKitFiles,
    measureLufs: async (file: string) => Number((await measureLoudness(file, -14, -1)).input_i),
  };
}

function realSendAlert() {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  return token && chatId ? createTelegramSender(token, chatId) : undefined;
}

// The page (Facebook credentialRef) and project a job belongs to, for alerts.
async function jobAlertContext(projectsRepo: ProjectsRepo, job: JobRow) {
  const project = await projectsRepo.getById(job.project_id).catch(() => null);
  return {
    jobId: job.id,
    projectSlug: project?.slug,
    pageRef:
      project?.config.publishTargets.find((t) => t.platform === 'facebook')?.credentialRef ??
      project?.config.publishTargets[0]?.credentialRef,
  };
}

function realAlertJobFailed(): RunJobDeps['alertJobFailed'] {
  const send = realSendAlert();
  if (!send) return undefined;
  const projectsRepo = new ProjectsRepo(createEngineClient());
  return async (job, failure) =>
    send(formatJobFailed(await jobAlertContext(projectsRepo, job), failure, new Date()));
}

function realConfirmDeskPost() {
  const url = process.env.DESK_DATABASE_URL;
  return url ? createConfirmDeskPost(createDeskQuery(url)) : undefined;
}

export function realDeskSyncDeps(): DeskSyncDeps {
  const url = process.env.DESK_DATABASE_URL;
  if (!url) throw new Error('desk-sync: DESK_DATABASE_URL is not set');
  const query = createDeskQuery(url);
  const client = createEngineClient();
  const jobsRepo = new JobsRepo(client);
  const projectsRepo = new ProjectsRepo(client);
  return {
    listDelivered: () => jobsRepo.listByStatus('delivered'),
    createArtifactsRepo: (orgId: string) => new ArtifactsRepo(client, orgId),
    confirmDeskPost: createConfirmDeskPost(query),
    views: {
      async facebookPageRef(job) {
        const project = await projectsRepo.getById(job.project_id);
        return project?.config.publishTargets.find((t) => t.platform === 'facebook')?.credentialRef;
      },
      reelInsights: createReelInsights(),
      confirmDeskMetrics: createConfirmDeskMetrics(query),
    },
  };
}

export function realUploadDeps(): UploadDeps {
  const client = createEngineClient();
  return {
    jobsRepo: new JobsRepo(client),
    projectsRepo: new ProjectsRepo(client),
    createArtifactsRepo: (orgId: string) => new ArtifactsRepo(client, orgId),
    createStorage: createStorageProviderFor,
  };
}

export function realMarkFailedDeps(): MarkFailedDeps {
  const client = createEngineClient();
  return {
    jobsRepo: new JobsRepo(client),
    createArtifactsRepo: (orgId: string) => new ArtifactsRepo(client, orgId),
  };
}

export function realDigestDeps(): DigestDeps {
  const client = createEngineClient();
  const jobsRepo = new JobsRepo(client);

  const githubPat = process.env.GITHUB_PAT;
  const githubUsername = process.env.GITHUB_USERNAME ?? process.env.GITHUB_REPO_OWNER;
  const telegramToken = process.env.TELEGRAM_BOT_TOKEN;
  const telegramChatId = process.env.TELEGRAM_CHAT_ID;
  const smtpHost = process.env.SMTP_HOST;

  return {
    countsByStatus: (orgId: string) => jobsRepo.countsByStatus(orgId),
    // P4.3 — `GET /users/{username}/settings/billing/actions`. Verified
    // for real against the live API (not guessed, and not just trusted
    // from docs search results — an initial web search suggested
    // `/users/{username}/billing/actions`, which real-checking via `gh api`
    // showed is a genuinely wrong path (404); this one returns a real 403
    // "Resource not accessible by personal access token" whose
    // `documentation_url` confirms it's the exact right endpoint — just
    // needs a classic PAT with the `user` scope, which `GITHUB_PAT`
    // (scoped for `workflow_dispatch`) may not have — `digestCommand`
    // already treats a failure here as best-effort, not fatal.
    getActionsMinutesUsed:
      githubPat && githubUsername
        ? async () => {
            const res = await fetch(
              `https://api.github.com/users/${githubUsername}/settings/billing/actions`,
              {
                headers: {
                  Authorization: `Bearer ${githubPat}`,
                  Accept: 'application/vnd.github+json',
                  'X-GitHub-Api-Version': '2022-11-28',
                },
              },
            );
            if (!res.ok) {
              throw new Error(`GitHub Actions billing request failed (${res.status})`);
            }
            const data = (await res.json()) as { total_minutes_used: number };
            return data.total_minutes_used;
          }
        : undefined,
    sendTelegram:
      telegramToken && telegramChatId
        ? createTelegramSender(telegramToken, telegramChatId)
        : undefined,
    sendEmail: smtpHost
      ? async (subject: string, text: string) => {
          const nodemailer = (await import('nodemailer')).default;
          const transport = nodemailer.createTransport({
            host: smtpHost,
            port: Number(process.env.SMTP_PORT ?? 587),
            auth: process.env.SMTP_USER
              ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
              : undefined,
          });
          const from = process.env.DIGEST_EMAIL_FROM ?? 'signal-studio@localhost';
          const to = process.env.DIGEST_EMAIL_TO;
          if (!to) throw new Error('SMTP_HOST is set but DIGEST_EMAIL_TO is missing');
          await transport.sendMail({ from, to, subject, text });
        }
      : undefined,
  };
}

export function realWorkerDeps(
  runJob: WorkerDeps['runJob'],
  runDub?: WorkerDeps['runDub'],
): WorkerDeps {
  const client = createEngineClient();
  const jobsRepo = new JobsRepo(client);
  const projectsRepo = new ProjectsRepo(client);
  const healthchecksUrl = process.env.HC_PING_WORKER || process.env.HEALTHCHECKS_PING_URL;
  const viewsPingUrl = process.env.HC_PING_VIEWS;
  const sendAlert = realSendAlert();
  const deskWatch = createDeskSyncWatch();
  return {
    runJob,
    runDub,
    heartbeat: (jobId: string) => jobsRepo.heartbeat(jobId),
    async reapStaleRunning(staleBefore: Date) {
      const reaped = await jobsRepo.reapStaleRunning(staleBefore, 'vm');
      for (const job of reaped) {
        if (!sendAlert || !job.error) continue;
        const text = formatJobFailed(
          await jobAlertContext(projectsRepo, job),
          job.error as FailedPayload,
          new Date(),
        );
        await sendAlertSafely(sendAlert, text, console);
      }
      return reaped;
    },
    async releaseDuePublishes(now: Date) {
      const released: string[] = [];
      for (const job of await jobsRepo.listByStatus('awaiting_publish_time', 'vm')) {
        const artifacts = await new ArtifactsRepo(client, job.org_id).listForJob(job.id);
        const publishAt = approvedPublishAt(artifacts);
        if (publishAt && Date.parse(publishAt) > now.getTime()) continue;
        if (
          (await jobsRepo.updateStatusIf(job.id, 'awaiting_publish_time', 'queued')) &&
          (await jobsRepo.markDispatched(job.id))
        ) {
          released.push(job.id);
        }
      }
      return released;
    },
    async createBoss(connectionString: string) {
      const PgBoss = (await import('pg-boss')).default;
      // pg-boss's own real type is a superset of `BossQueue` (this file's
      // own minimal, testable shape) — no adapter needed, only the fields
      // `worker.ts` actually calls are typed here.
      const boss = new PgBoss(connectionString);
      return boss as unknown as BossQueue;
    },
    // P4.3 — genuinely `undefined`, not a no-op function, when
    // HEALTHCHECKS_PING_URL isn't set (no Healthchecks.io account exists
    // for this deployment yet) — `workerCommand` skips the whole ping loop
    // in that case rather than starting a timer that would silently do
    // nothing on every tick.
    pingHealthcheck: healthchecksUrl ? () => pingHealthchecks(healthchecksUrl) : undefined,
    reportError: createErrorReporter(process.env.SENTRY_DSN),
    deskSync: process.env.DESK_DATABASE_URL
      ? (logger) =>
          runDeskSyncWatched(
            () => deskSyncCommand({ days: 8 }, realDeskSyncDeps(), logger),
            {
              watch: deskWatch,
              alert: sendAlert,
              pingViews: viewsPingUrl ? () => pingHealthchecks(viewsPingUrl) : undefined,
            },
            logger,
          )
      : undefined,
    checkPageTokens: realCheckPageTokens(projectsRepo, sendAlert),
  };
}

function realCheckPageTokens(
  projectsRepo: ProjectsRepo,
  sendAlert: SendAlert | undefined,
): WorkerDeps['checkPageTokens'] {
  if (!sendAlert) return undefined;
  return async (logger) => {
    const now = new Date();
    for (const pageRef of await facebookPageRefs(projectsRepo)) {
      const text = formatTokenExpiry(await checkFacebookPage(pageRef), now);
      await sendAlertSafely(sendAlert, text, logger);
    }
  };
}

export function realRunQueuedDeps(
  runJob: WorkerDeps['runJob'],
  runDub: WorkerDeps['runDub'],
): RunQueuedDeps {
  const client = createEngineClient();
  const jobsRepo = new JobsRepo(client);
  const projectsRepo = new ProjectsRepo(client);
  const sendAlert = realSendAlert();
  return {
    runsRepo: new RunsRepo(client),
    runJob,
    runDub,
    heartbeat: (jobId: string) => jobsRepo.heartbeat(jobId),
    reportError: createErrorReporter(process.env.SENTRY_DSN),
    alertDeadRun: sendAlert
      ? async (dead) => {
          const job = await jobsRepo.getById(dead.job_id);
          if (!job) return;
          const context = await jobAlertContext(projectsRepo, job);
          await sendAlertSafely(
            sendAlert,
            formatJobFailed(context, dead.error, new Date()),
            console,
          );
        }
      : undefined,
  };
}

export function realHousekeepingDeps(logger: Logger): HousekeepingDeps {
  const sendAlert = realSendAlert();
  const checkPageTokens = realCheckPageTokens(new ProjectsRepo(createEngineClient()), sendAlert);
  const viewsPingUrl = process.env.HC_PING_VIEWS;
  return {
    deskSync: process.env.DESK_DATABASE_URL
      ? () => deskSyncCommand({ days: 8 }, realDeskSyncDeps(), logger)
      : undefined,
    checkPageTokens: checkPageTokens ? () => checkPageTokens(logger) : undefined,
    sendAlert,
    pingViews: viewsPingUrl ? () => pingHealthchecks(viewsPingUrl) : undefined,
  };
}

// Track F benchmark: the production job deps, with the database and R2
// swapped out by the bench itself (memory and a local folder).
export function realBenchDeps(): BenchDeps {
  const {
    jobsRepo: _jobs,
    projectsRepo: _projects,
    createArtifactsRepo: _artifacts,
    createStageStore: _stages,
    createStorage: _storage,
    ...rest
  } = realRunJobDeps();
  return {
    ...rest,
    createLocalStorage: (root: string) => createStorageProviderFor('local', { localRoot: root }),
  };
}

export function realRenderDubDeps(): RenderDubDeps {
  const client = createEngineClient();
  return {
    jobsRepo: new JobsRepo(client),
    projectsRepo: new ProjectsRepo(client),
    createArtifactsRepo: (orgId: string) => new ArtifactsRepo(client, orgId),
    createStorage: createStorageProviderFor,
    fetchFn: fetch,
    fetchKitFiles,
    audioDurationSec,
    mixEpisodeAudio,
    measureLoudness,
    wordTimings: createFasterWhisperCaptionsProvider().wordTimings,
  };
}

export function realTestAlertDeps(): TestAlertDeps {
  return {
    sendAlert: realSendAlert(),
    healthchecks: [
      {
        name: 'HC_PING_WORKER',
        url: process.env.HC_PING_WORKER || process.env.HEALTHCHECKS_PING_URL,
      },
      { name: 'HC_PING_VIEWS', url: process.env.HC_PING_VIEWS },
    ],
    ping: pingHealthchecks,
  };
}

// Every Facebook credentialRef any project posts with.
async function facebookPageRefs(projectsRepo: ProjectsRepo): Promise<string[]> {
  const refs = new Set<string>();
  for (const project of await projectsRepo.listAll()) {
    for (const t of project.config.publishTargets) {
      if (t.platform === 'facebook') refs.add(t.credentialRef);
    }
  }
  return [...refs];
}

export function realMusicDeps(storageProviderId: string): MusicDeps {
  return {
    storage: createStorageProviderFor(storageProviderId),
    fetchFn: fetch,
    probeDuration,
  };
}
