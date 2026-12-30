import { RunConflictError, type JobsRepo, type RunsRepo } from '@signal-studio/db/repos';

import { renderSize } from './cloud-run.ts';
import { startDueRuns, type StartDeps } from './tick.ts';

/**
 * P2.7 — the `github` dispatcher: flips a job `queued` → `dispatched`
 * (atomically — `JobsRepo.markDispatched()` only succeeds if the row is
 * still `queued`, so two concurrent dispatch attempts can't both win) and
 * triggers `run-job.yml` via GitHub's `workflow_dispatch` REST endpoint.
 */

// `publish`: the job already rendered and passed QA, and its last review
// gate was approved — the worker only runs the publish stage on the
// rendered artifacts (see run-job.ts's `runPublishOnly`).
export type DispatchMode = 'full' | 'publish';

export type Dispatcher = {
  dispatch(jobId: string, mode?: DispatchMode): Promise<void>;
  // Track F: an audio-only dub of a finished job, straight onto the queue;
  // the job's own status doesn't change. Queue mode only.
  dispatchDub?(payload: DubDispatch): Promise<void>;
  // Drops a cancelled job's work that hasn't begun. Cloud Run mode only; the
  // pg-boss worker checks the job's status when it picks the job up.
  cancel?(jobId: string): Promise<void>;
};

export type DubDispatch = {
  jobId: string;
  lang: string;
  tracks?: Record<string, string>;
  scripts?: Record<string, string>;
  trimSilence?: boolean;
};

export type GithubDispatcherOptions = {
  owner: string;
  repo: string;
  workflowFile: string;
  ref: string;
  token: string;
  jobsRepo: JobsRepo;
  fetchFn?: typeof fetch;
};

export class DispatchError extends Error {}

export function createGithubDispatcher(opts: GithubDispatcherOptions): Dispatcher {
  const fetchFn = opts.fetchFn ?? fetch;

  return {
    async dispatch(jobId: string, mode: DispatchMode = 'full'): Promise<void> {
      // run-job.yml only takes a job_id; checked before markDispatched so a
      // refused call doesn't strand the job at `dispatched`.
      if (mode === 'publish') {
        throw new DispatchError(
          `publish-only dispatch for job "${jobId}" needs DISPATCH_MODE=queue — the github dispatcher can't pass a mode`,
        );
      }
      const won = await opts.jobsRepo.markDispatched(jobId);
      // Someone else already dispatched this job (or it was never `queued`)
      // — not an error, just nothing for this call to do.
      if (!won) return;

      const url = `https://api.github.com/repos/${opts.owner}/${opts.repo}/actions/workflows/${opts.workflowFile}/dispatches`;
      const res = await fetchFn(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${opts.token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ref: opts.ref, inputs: { job_id: jobId } }),
      });

      if (!res.ok) {
        throw new DispatchError(
          `workflow_dispatch failed for job "${jobId}" (${res.status}): ${await res.text()}`,
        );
      }
    },
  };
}

/**
 * P4.1 — the `queue` dispatcher: the real-queue counterpart to the
 * `github` one above, for the `DISPATCH_MODE=queue` production path
 * (P4.2's own VPS deployment, once it exists — `github` stays the
 * emergency/CI fallback per the plan's own T-G bullet, not replaced).
 * Same atomic `markDispatched()` race guard, then hands the job straight
 * to pg-boss via an injected `send` (mirrors `fetchFn`'s injection pattern
 * above — this file stays free of a direct `pg-boss` dependency, matching
 * `apps/worker`'s own `WorkerDeps.createBoss` injection so `apps/api` can
 * be tested without a real Postgres connection, same reasoning either
 * file's header already gives for its own injected primitive).
 */
export type QueueDispatcherOptions = {
  // The pg-boss queue name `ss worker` is listening on (`ss worker
  // --queue <name>`) — must match, or a dispatched job never gets picked
  // up. Not defaulted here; the caller wires both ends from one place
  // (`apps/api/src/index.ts`) rather than this file guessing a name that
  // could silently drift from the worker's own.
  queue: string;
  jobsRepo: JobsRepo;
  send: (
    queue: string,
    data: { jobId: string; mode: DispatchMode } | (DubDispatch & { mode: 'dub' }),
  ) => Promise<string | null>;
};

export function createQueueDispatcher(opts: QueueDispatcherOptions): Dispatcher {
  return {
    async dispatch(jobId: string, mode: DispatchMode = 'full'): Promise<void> {
      const won = await opts.jobsRepo.markDispatched(jobId);
      // Someone else already dispatched this job (or it was never `queued`)
      // — not an error, just nothing for this call to do, same as `github`.
      if (!won) return;

      const messageId = await opts.send(opts.queue, { jobId, mode });
      if (messageId === null) {
        throw new DispatchError(
          `queue dispatch failed for job "${jobId}": pg-boss send() returned null (queue "${opts.queue}" may not exist — has ss worker created it?)`,
        );
      }
    },
    async dispatchDub(payload: DubDispatch): Promise<void> {
      const messageId = await opts.send(opts.queue, { ...payload, mode: 'dub' });
      if (messageId === null) {
        throw new DispatchError(
          `queue dispatch failed for the ${payload.lang} dub of job "${payload.jobId}": pg-boss send() returned null`,
        );
      }
    },
  };
}

/**
 * The `cloudrun` dispatcher: queues a `job_runs` row together with the
 * job's `queued -> dispatched`, then starts whatever is due at once instead
 * of waiting for the next tick. Once the row is in, a failure to start is
 * only logged: the tick starts it within a minute.
 */
export type CloudRunDispatcherOptions = StartDeps & {
  jobsRepo: Pick<JobsRepo, 'getById'>;
  runsRepo: RunsRepo;
  conflictWaitMs?: number;
};

// A finished run is closed moments after its job reaches a review gate, so
// an approval that arrives in between waits for it.
const CONFLICT_TRIES = 5;

export function createCloudRunDispatcher(opts: CloudRunDispatcherOptions): Dispatcher {
  const { runsRepo, logger } = opts;

  async function enqueue(...args: Parameters<RunsRepo['enqueue']>): Promise<string | null> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await runsRepo.enqueue(...args);
      } catch (err) {
        if (!(err instanceof RunConflictError)) throw err;
        if (attempt === CONFLICT_TRIES) {
          throw new DispatchError(`job "${args[0]}" already has a run in progress`);
        }
        await new Promise((resolve) => setTimeout(resolve, opts.conflictWaitMs ?? 2000));
      }
    }
  }

  async function start(): Promise<void> {
    try {
      await startDueRuns(opts);
    } catch (err) {
      logger.error('could not start queued runs, the next tick will', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    async dispatch(jobId, mode = 'full') {
      const job = mode === 'full' ? await opts.jobsRepo.getById(jobId) : null;
      const size = job ? renderSize(job.manifest) : 'standard';
      if (await enqueue(jobId, mode, { size })) await start();
    },
    async dispatchDub({ jobId, ...payload }) {
      if (await enqueue(jobId, 'dub', { payload })) await start();
    },
    cancel: (jobId) => runsRepo.cancelPending(jobId),
  };
}
