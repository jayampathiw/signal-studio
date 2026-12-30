import { timingSafeEqual } from 'node:crypto';

import {
  formatJobFailed,
  sendAlertSafely,
  type JobAlertContext,
  type SendAlert,
} from '@signal-studio/core/alerts';
import { approvedPublishAt } from '@signal-studio/core/state';
import type { ArtifactsRepo, JobsRepo, RunLimits, RunsRepo } from '@signal-studio/db/repos';

import type { CloudRunStarter } from './cloud-run.ts';
import type { Logger } from './logger.ts';

/**
 * What the always-on worker used to do on its timers, done once per call
 * from Supabase's cron (`POST /internal/tick`): recover runs whose container
 * died, release held posts whose time has come, start whatever may start.
 * Every step is safe to repeat and safe to run twice at once, because each
 * change is a single conditional update in the database.
 */

// A run that hasn't started, or sent a heartbeat (every 30 s), in this long.
export const STALE_AFTER_MS = 10 * 60_000;
const START_RETRY_SECONDS = 30;

export type StartDeps = {
  runsRepo: RunsRepo;
  starter: CloudRunStarter;
  limits: RunLimits;
  logger: Logger;
};

/** Starts the runs that are due, within the limits; returns what went wrong. */
export async function startDueRuns(deps: StartDeps): Promise<string[]> {
  const errors: string[] = [];
  for (const run of await deps.runsRepo.claimDue(deps.limits)) {
    try {
      const execution = await deps.starter.startRun(run);
      deps.logger.info('run started', { runId: run.id, jobId: run.job_id, execution });
      await deps.runsRepo.setExecution(run.id, run.token ?? '', execution);
    } catch (err) {
      const error = message(err);
      errors.push(error);
      deps.logger.error('run not started, queued again', { runId: run.id, error });
      await deps.runsRepo.releaseStart(run, START_RETRY_SECONDS);
    }
  }
  return errors;
}

export type TickDeps = StartDeps & {
  jobsRepo: Pick<JobsRepo, 'listByStatus'>;
  createArtifactsRepo: (orgId: string) => Pick<ArtifactsRepo, 'listForJob'>;
  alertContext: (jobId: string) => Promise<JobAlertContext>;
  sendAlert?: SendAlert;
  pingHealthcheck?: () => Promise<void>;
};

export async function tick(deps: TickDeps, now = new Date()): Promise<{ errors: string[] }> {
  const errors: string[] = [];
  const step = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      errors.push(`${name}: ${message(err)}`);
      deps.logger.error(`tick: ${name} failed`, { error: message(err) });
    }
  };

  await step('recover runs', async () => {
    for (const dead of await deps.runsRepo.settleDead(new Date(now.getTime() - STALE_AFTER_MS))) {
      deps.logger.error('run died', { ...dead });
      if (!deps.sendAlert) continue;
      const context = await deps.alertContext(dead.job_id);
      await sendAlertSafely(deps.sendAlert, formatJobFailed(context, dead.error, now), deps.logger);
    }
  });

  await step('release held posts', async () => {
    for (const job of await deps.jobsRepo.listByStatus('awaiting_publish_time', 'cloudrun')) {
      const publishAt = approvedPublishAt(
        await deps.createArtifactsRepo(job.org_id).listForJob(job.id),
      );
      if (publishAt && Date.parse(publishAt) > now.getTime()) continue;
      await step(`release ${job.id}`, async () => {
        const runId = await deps.runsRepo.enqueue(job.id, 'publish', {
          from: 'awaiting_publish_time',
        });
        if (runId) deps.logger.info('publish time reached, queued held reel', { jobId: job.id });
      });
    }
  });

  await step('start runs', async () => {
    errors.push(...(await startDueRuns(deps)));
  });

  // Silence is the alarm: Healthchecks alerts when the pings stop.
  const { pingHealthcheck } = deps;
  if (errors.length === 0 && pingHealthcheck) await step('healthcheck ping', pingHealthcheck);
  return { errors };
}

export function secretMatches(given: string | undefined, expected: string): boolean {
  const a = Buffer.from(given ?? '');
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
