import assert from 'node:assert/strict';
import { test } from 'node:test';

import { NonRetryableError } from '@signal-studio/core/state';

import { JobCancelledError } from './run-job.ts';
import { runQueuedCommand, type RunQueuedDeps } from './run-queued.ts';
import { createLogger } from '../logger.ts';

const logger = { ...createLogger(), info() {}, error() {} };
const OPTS = { runId: 'run-1', token: 't-1' };

function setup(
  opts: { run?: object | null; runJob?: () => Promise<void>; stillOurs?: boolean } = {},
) {
  const calls: unknown[][] = [];
  let sigterm: () => void = () => {};
  const run =
    opts.run === null
      ? null
      : { id: 'run-1', job_id: 'job-1', kind: 'full', payload: {}, attempt: 1, max_attempts: 3 };
  const record =
    (name: string, result?: unknown) =>
    async (...args: unknown[]) => {
      calls.push([name, ...args]);
      return result;
    };
  const deps = {
    runsRepo: {
      begin: record('begin', run && { ...run, ...opts.run }),
      heartbeat: record('runHeartbeat', opts.stillOurs ?? true),
      finish: record('finish'),
      retryLater: record('retryLater'),
      settleInterrupted: record('settleInterrupted', [{ job_id: 'job-1' }]),
    },
    runJob: async (jobId: string, mode: string) => {
      calls.push(['runJob', jobId, mode]);
      await opts.runJob?.();
    },
    runDub: record('runDub'),
    heartbeat: async () => {},
    alertDeadRun: record('alert'),
    onSigterm: (handler: () => void) => void (sigterm = handler),
    exit: (code: number) => void calls.push(['exit', code]),
  } as unknown as RunQueuedDeps;
  const named = (name: string) => calls.filter((c) => c[0] === name);
  return { deps, named, sigterm: () => sigterm() };
}
const fails = (err: Error) => async () => {
  throw err;
};
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

test('run-queued: does the run and closes it', async () => {
  const { deps, named } = setup({ run: { kind: 'publish' } });
  await runQueuedCommand(OPTS, deps, logger);
  assert.deepEqual(named('runJob'), [['runJob', 'job-1', 'publish']]);
  assert.deepEqual(named('finish'), [['finish', 'run-1', 't-1', 'done', undefined]]);
});

test('run-queued: a dub gets its payload', async () => {
  const { deps, named } = setup({ run: { kind: 'dub', payload: { lang: 'es' } } });
  await runQueuedCommand(OPTS, deps, logger);
  assert.deepEqual(named('runDub'), [['runDub', { lang: 'es', jobId: 'job-1', mode: 'dub' }]]);
});

test('run-queued: a container whose token is stale does nothing', async () => {
  const { deps, named } = setup({ run: null });
  await runQueuedCommand(OPTS, deps, logger);
  assert.equal(named('runJob').length + named('finish').length, 0);
});

test('run-queued: retries after 60 s, then 120 s, then gives up', async () => {
  const runJob = fails(new Error('network'));
  for (const [attempt, delay] of [
    [1, 60],
    [2, 120],
  ]) {
    const { deps, named } = setup({ run: { attempt }, runJob });
    await runQueuedCommand(OPTS, deps, logger);
    assert.equal(named('retryLater')[0].at(-1), delay);
    assert.equal(named('finish').length, 0);
  }
  const { deps, named } = setup({ run: { attempt: 3 }, runJob });
  await runQueuedCommand(OPTS, deps, logger);
  assert.equal(named('finish')[0][3], 'failed');
});

test('run-queued: no retry when it would fail again, or was cancelled', async () => {
  const bad = setup({ runJob: fails(new NonRetryableError('qa')) });
  await runQueuedCommand(OPTS, bad.deps, logger);
  assert.equal(bad.named('finish')[0][3], 'failed');

  const cancelled = setup({ runJob: fails(new JobCancelledError('cancelled')) });
  await runQueuedCommand(OPTS, cancelled.deps, logger);
  assert.equal(cancelled.named('finish')[0][3], 'cancelled');
});

test('run-queued: SIGTERM records the stop, alerts and exits, once', async () => {
  const { deps, named, sigterm } = setup({
    runJob: async () => {
      sigterm();
      sigterm();
      await settle();
    },
  });
  await runQueuedCommand(OPTS, deps, logger);
  assert.deepEqual(named('settleInterrupted'), [['settleInterrupted', 'run-1', 't-1']]);
  assert.equal(named('alert').length, 1);
  assert.deepEqual(named('exit'), [['exit', 1]]);
  assert.equal(named('finish').length, 0);
});

test('run-queued: stops at once when another container took the run over', async () => {
  const { deps, named } = setup({ stillOurs: false, runJob: settle });
  await runQueuedCommand({ ...OPTS, heartbeatIntervalMs: 2 }, deps, logger);
  assert.deepEqual(named('exit'), [['exit', 1]]);
  assert.equal(named('finish').length, 0);
});
