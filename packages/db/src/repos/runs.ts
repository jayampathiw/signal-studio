import type { FailedPayload } from '@signal-studio/core/state';
import type { SupabaseClient } from '@supabase/supabase-js';

export type RunKind = 'full' | 'publish' | 'dub';
export type RunSize = 'standard' | 'long';
export type RunState = 'queued' | 'starting' | 'running' | 'done' | 'failed' | 'cancelled';

export type RunRow = {
  id: string;
  org_id: string;
  job_id: string;
  kind: RunKind;
  size: RunSize;
  payload: Record<string, unknown>;
  state: RunState;
  attempt: number;
  max_attempts: number;
  run_after: string;
  token: string | null;
  execution: string | null;
  error: FailedPayload | null;
};

export type DeadRun = {
  run_id: string;
  job_id: string;
  kind: RunKind;
  retrying: boolean;
  error: FailedPayload;
};

export type RunLimits = { renders: number; publishes: number };

// The job already has a run starting or running.
export class RunConflictError extends Error {}

/**
 * The Cloud Run queue (`job_runs`; its migration documents the states). The
 * multi-row steps are SQL functions so each is one transaction. Everything a
 * container does goes through its `token`: once the run was given to another
 * container, or cancelled, those calls match nothing and return false.
 */
export class RunsRepo {
  private client: SupabaseClient;

  constructor(client: SupabaseClient) {
    this.client = client;
  }

  // Moves the job `from` -> dispatched and queues its run together. Null
  // when the job had already left `from`.
  async enqueue(
    jobId: string,
    kind: RunKind,
    opts: {
      from?: 'queued' | 'awaiting_publish_time';
      payload?: Record<string, unknown>;
      size?: RunSize;
    } = {},
  ): Promise<string | null> {
    return this.rpc<string | null>('enqueue_run', {
      p_job_id: jobId,
      p_kind: kind,
      p_from: opts.from ?? 'queued',
      p_payload: opts.payload ?? {},
      p_size: opts.size ?? 'standard',
    });
  }

  async claimDue(limits: RunLimits): Promise<RunRow[]> {
    return this.rpc<RunRow[]>('claim_due_runs', {
      p_max_renders: limits.renders,
      p_max_publishes: limits.publishes,
    });
  }

  async settleDead(staleBefore: Date): Promise<DeadRun[]> {
    return this.rpc<DeadRun[]>('settle_dead_runs', { p_stale_before: staleBefore.toISOString() });
  }

  // The container reporting that it is being stopped.
  async settleInterrupted(runId: string, token: string): Promise<DeadRun[]> {
    return this.rpc<DeadRun[]>('settle_dead_runs', { p_run: runId, p_token: token });
  }

  async setExecution(runId: string, token: string, execution: string): Promise<void> {
    await this.update(runId, token, ['starting', 'running'], { execution });
  }

  // The execution could not be requested: queue the run again without
  // counting the attempt.
  async releaseStart(run: RunRow, delaySeconds: number): Promise<void> {
    if (!run.token) return;
    await this.update(run.id, run.token, ['starting'], {
      state: 'queued',
      token: null,
      attempt: run.attempt - 1,
      run_after: new Date(Date.now() + delaySeconds * 1000).toISOString(),
    });
  }

  // The container taking its run. Null when it is no longer this one's.
  async begin(runId: string, token: string): Promise<RunRow | null> {
    const now = new Date().toISOString();
    const rows = await this.update(runId, token, ['starting'], {
      state: 'running',
      started_at: now,
      heartbeat_at: now,
    });
    return rows[0] ?? null;
  }

  async heartbeat(runId: string, token: string): Promise<boolean> {
    const rows = await this.update(runId, token, ['running'], {
      heartbeat_at: new Date().toISOString(),
    });
    return rows.length > 0;
  }

  async finish(
    runId: string,
    token: string,
    state: 'done' | 'failed' | 'cancelled',
    error: FailedPayload | null = null,
  ): Promise<void> {
    await this.update(runId, token, ['running'], {
      state,
      error,
      finished_at: new Date().toISOString(),
    });
  }

  async retryLater(
    runId: string,
    token: string,
    error: FailedPayload,
    delaySeconds: number,
  ): Promise<void> {
    await this.update(runId, token, ['running'], {
      state: 'queued',
      token: null,
      error,
      run_after: new Date(Date.now() + delaySeconds * 1000).toISOString(),
    });
  }

  // A cancelled job's run that hasn't begun. One already running stops by
  // itself (run-job polls the job's status).
  async cancelPending(jobId: string): Promise<void> {
    const now = new Date().toISOString();
    const { error } = await this.client
      .from('job_runs')
      .update({ state: 'cancelled', token: null, finished_at: now, updated_at: now })
      .eq('job_id', jobId)
      .in('kind', ['full', 'publish'])
      .in('state', ['queued', 'starting']);
    if (error) throw new Error(`RunsRepo.cancelPending: ${error.message}`);
  }

  private async update(
    runId: string,
    token: string,
    states: RunState[],
    values: Record<string, unknown>,
  ): Promise<RunRow[]> {
    const { data, error } = await this.client
      .from('job_runs')
      .update({ ...values, updated_at: new Date().toISOString() })
      .eq('id', runId)
      .eq('token', token)
      .in('state', states)
      .select();
    if (error) throw new Error(`RunsRepo: ${error.message}`);
    return data as RunRow[];
  }

  private async rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
    const { data, error } = await this.client.rpc(fn, args);
    if (error?.code === '23505') throw new RunConflictError(`RunsRepo.${fn}: ${error.message}`);
    if (error) throw new Error(`RunsRepo.${fn}: ${error.message}`);
    return data as T;
  }
}
