import { serve } from '@hono/node-server';
import { createTelegramSender, pingHealthchecks } from '@signal-studio/core/alerts';
import { createEngineClient } from '@signal-studio/db/client';
import {
  ApiKeysRepo,
  ArtifactsRepo,
  GenerationAttemptsRepo,
  JobsRepo,
  JobStagesRepo,
  ProjectsRepo,
  RunsRepo,
  UserOrgsRepo,
} from '@signal-studio/db/repos';

import { createApp, type AppDeps } from './app.ts';
import { createCloudRunStarter, readCloudRunConfig } from './cloud-run.ts';
import {
  createCloudRunDispatcher,
  createGithubDispatcher,
  createQueueDispatcher,
  type Dispatcher,
} from './dispatcher.ts';
import { createLogger } from './logger.ts';
import { createErrorReporter } from './sentry.ts';
import { createStorageProviderFor } from './storage.ts';
import { tick } from './tick.ts';

const client = createEngineClient();
const jobsRepo = new JobsRepo(client);
const projectsRepo = new ProjectsRepo(client);
const logger = createLogger({
  level: (process.env.LOG_LEVEL as 'debug' | 'info' | 'warn' | 'error' | undefined) ?? 'info',
  json: process.env.LOG_JSON !== 'false',
});

/**
 * P4.1 — `DISPATCH_MODE` selects which real dispatcher the API uses.
 * `github` (the default, unchanged from P2.7) triggers `run-job.yml` via
 * GitHub's `workflow_dispatch` — the plan's own T-G bullet keeps this as
 * the CI/emergency path even once `queue` exists, not something `queue`
 * replaces. `queue` sends straight to pg-boss (`ss worker`'s own real
 * queue, P4.1) — the real production path once P4.2's VPS worker exists.
 * `DISPATCH_QUEUE_CONNECTION_STRING` must point at the **same** Postgres
 * `ss worker --connection-string` uses, and `DISPATCH_QUEUE_NAME` must
 * match its `--queue` value, or a dispatched job is sent into a queue
 * nothing is listening on. `cloudrun` queues in Supabase (`job_runs`) and
 * runs each job as a Cloud Run execution; it also turns on `/internal/*`,
 * which Supabase's cron calls with `TICK_SECRET`.
 */
async function createDispatcher(): Promise<{
  dispatcher: Dispatcher;
  internal?: AppDeps['internal'];
}> {
  const mode = process.env.DISPATCH_MODE ?? 'github';

  if (mode === 'cloudrun') return createCloudRun();

  if (mode === 'queue') {
    const connectionString = process.env.DISPATCH_QUEUE_CONNECTION_STRING;
    if (!connectionString) {
      throw new Error('DISPATCH_MODE=queue requires DISPATCH_QUEUE_CONNECTION_STRING');
    }
    const PgBoss = (await import('pg-boss')).default;
    const boss = new PgBoss(connectionString);
    await boss.start();
    const dispatcher = createQueueDispatcher({
      queue: process.env.DISPATCH_QUEUE_NAME ?? 'render-jobs',
      jobsRepo,
      send: (queue, data) => boss.send(queue, data),
    });
    return { dispatcher };
  }

  const dispatcher = createGithubDispatcher({
    owner: process.env.GITHUB_REPO_OWNER ?? 'jayampathiw',
    repo: process.env.GITHUB_REPO_NAME ?? 'signal-studio',
    workflowFile: 'run-job.yml',
    ref: process.env.GITHUB_REF ?? 'refactor',
    token: process.env.GITHUB_PAT ?? '',
    jobsRepo,
  });
  return { dispatcher };
}

function createCloudRun(): { dispatcher: Dispatcher; internal: AppDeps['internal'] } {
  const secret = process.env.TICK_SECRET;
  if (!secret) throw new Error('DISPATCH_MODE=cloudrun requires TICK_SECRET');
  const { TELEGRAM_BOT_TOKEN: botToken, TELEGRAM_CHAT_ID: chatId } = process.env;
  const pingUrl = process.env.HC_PING_WORKER || process.env.HEALTHCHECKS_PING_URL;
  const starter = createCloudRunStarter(readCloudRunConfig());
  const start = {
    runsRepo: new RunsRepo(client),
    starter,
    limits: {
      renders: Number(process.env.MAX_RENDERS ?? 2),
      publishes: Number(process.env.MAX_PUBLISHES ?? 2),
    },
    logger,
  };
  return {
    dispatcher: createCloudRunDispatcher({ ...start, jobsRepo }),
    internal: {
      secret,
      startHousekeeping: () => starter.startHousekeeping(),
      tick: () =>
        tick({
          ...start,
          jobsRepo,
          createArtifactsRepo: (orgId) => new ArtifactsRepo(client, orgId),
          alertContext,
          sendAlert: botToken && chatId ? createTelegramSender(botToken, chatId) : undefined,
          pingHealthcheck: pingUrl ? () => pingHealthchecks(pingUrl) : undefined,
        }),
    },
  };
}

async function alertContext(jobId: string) {
  const job = await jobsRepo.getById(jobId);
  const project = job && (await projectsRepo.getById(job.project_id));
  const target =
    project?.config.publishTargets.find((t) => t.platform === 'facebook') ??
    project?.config.publishTargets[0];
  return { jobId, projectSlug: project?.slug, pageRef: target?.credentialRef };
}

const engineSupabaseUrl = process.env.ENGINE_SUPABASE_URL;
const engineSupabaseAnonKey = process.env.ENGINE_SUPABASE_ANON_KEY;
if (!engineSupabaseUrl || !engineSupabaseAnonKey) {
  throw new Error('ENGINE_SUPABASE_URL and ENGINE_SUPABASE_ANON_KEY are required');
}

const app = createApp({
  jobsRepo,
  projectsRepo,
  apiKeysRepo: new ApiKeysRepo(client),
  createStorage: createStorageProviderFor,
  ...(await createDispatcher()),
  createJobStagesRepo: (orgId: string) => new JobStagesRepo(client, orgId),
  createArtifactsRepo: (orgId: string) => new ArtifactsRepo(client, orgId),
  createGenerationAttemptsRepo: () => new GenerationAttemptsRepo(client),
  userOrgsRepo: new UserOrgsRepo(client),
  engineSupabaseUrl,
  engineSupabaseAnonKey,
  corsOrigins: process.env.CORS_ORIGINS?.split(','),
  logger,
  reportError: createErrorReporter(process.env.SENTRY_DSN),
});

const port = Number(process.env.PORT ?? 8787);
serve({ fetch: app.fetch, port }, (info) => {
  logger.info(`signal-studio API listening on :${info.port}`);
});
