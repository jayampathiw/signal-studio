import type { DeadRun, RunsRepo } from '@signal-studio/db/repos';

import { runPayload, type DubPayload, type JobPayload, type WorkerDeps } from './worker.ts';
import type { Logger } from '../logger.ts';

/**
 * `ss run-queued --run <id> --token <t>`: one Cloud Run execution doing one
 * `job_runs` row. It takes the run only if the token is still current, so a
 * container that starts after the API gave up on it does nothing. The queue
 * decides about retries, so this exits 0 for a failure it has recorded; a
 * non-zero exit means the container itself broke.
 */

export const RETRY_DELAY_SECONDS = 60;

export type RunQueuedDeps = Pick<WorkerDeps, 'runJob' | 'runDub' | 'heartbeat' | 'reportError'> & {
  runsRepo: Pick<RunsRepo, 'begin' | 'heartbeat' | 'finish' | 'retryLater' | 'settleInterrupted'>;
  alertDeadRun?: (dead: DeadRun) => Promise<void>;
  onSigterm?: (handler: () => void) => void;
  exit?: (code: number) => void;
};

export async function runQueuedCommand(
  opts: { runId: string; token: string; heartbeatIntervalMs?: number },
  deps: RunQueuedDeps,
  logger: Logger,
): Promise<void> {
  const { runId, token } = opts;
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  const onSigterm =
    deps.onSigterm ?? ((handler: () => void) => void process.once('SIGTERM', handler));

  const run = await deps.runsRepo.begin(runId, token);
  if (!run) {
    logger.info('run is no longer waiting for this container, nothing to do', { runId });
    return;
  }
  logger.info('run started', {
    runId,
    jobId: run.job_id,
    kind: run.kind,
    attempt: run.attempt,
  });

  // Cloud Run sends SIGTERM 10 s before it kills a cancelled or timed-out
  // execution; recording it now saves waiting for the heartbeat to go stale.
  let stopping = false;
  onSigterm(() => {
    if (stopping) return;
    stopping = true;
    logger.error('run is being stopped', { runId, jobId: run.job_id });
    deps.runsRepo
      .settleInterrupted(runId, token)
      .then((dead) => Promise.all(dead.map((d) => deps.alertDeadRun?.(d))))
      .catch((err: unknown) => logger.error('could not record the stop', { error: String(err) }))
      .finally(() => exit(1));
  });

  const beat = setInterval(() => {
    deps.runsRepo
      .heartbeat(runId, token)
      .then((ours) => {
        // Given up on and possibly running elsewhere: two containers must
        // never render or post the same job.
        if (!ours && !stopping) {
          stopping = true;
          logger.error('run was taken over, stopping', { runId, jobId: run.job_id });
          exit(1);
        }
      })
      .catch((err: unknown) => logger.error('run heartbeat failed', { runId, error: String(err) }));
  }, opts.heartbeatIntervalMs ?? 30_000);

  const payload: JobPayload =
    run.kind === 'dub'
      ? ({ ...run.payload, jobId: run.job_id, mode: 'dub' } as DubPayload)
      : { jobId: run.job_id, mode: run.kind };
  try {
    const outcome = await runPayload(payload, deps, logger);
    clearInterval(beat);
    if (stopping) return;
    if (outcome.state !== 'retry') {
      await deps.runsRepo.finish(runId, token, outcome.state, outcome.error);
    } else if (run.attempt >= run.max_attempts) {
      await deps.runsRepo.finish(runId, token, 'failed', outcome.error);
    } else {
      const delay = RETRY_DELAY_SECONDS * 2 ** (run.attempt - 1);
      logger.info('will retry', { runId, delaySeconds: delay });
      await deps.runsRepo.retryLater(runId, token, outcome.error, delay);
    }
  } finally {
    clearInterval(beat);
  }
}
