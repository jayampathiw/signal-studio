import assert from 'node:assert/strict';
import { test } from 'node:test';

import { JobsRepo } from './jobs.ts';

// `create`/`getById` had no test coverage before this file existed either;
// not backfilled, out of this task's scope.

test('listByProject: filters by org_id and project_id, orders newest first', async () => {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const chain = {
    select: (...args: unknown[]) => {
      calls.push({ method: 'select', args });
      return chain;
    },
    eq: (...args: unknown[]) => {
      calls.push({ method: 'eq', args });
      return chain;
    },
    order: (...args: unknown[]) => {
      calls.push({ method: 'order', args });
      return Promise.resolve({ data: [{ id: 'job-1' }], error: null });
    },
  };
  const client = { from: () => chain };
  const repo = new JobsRepo(client as never);

  const rows = await repo.listByProject('org-1', 'proj-1');

  assert.deepEqual(
    calls.filter((c) => c.method === 'eq').map((c) => c.args),
    [
      ['org_id', 'org-1'],
      ['project_id', 'proj-1'],
    ],
  );
  assert.deepEqual(calls.find((c) => c.method === 'order')?.args, [
    'created_at',
    { ascending: false },
  ]);
  assert.deepEqual(rows, [{ id: 'job-1' }]);
});

test('markDispatched: only updates rows currently queued, returns true when it wins', async () => {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const chain = {
    update: (...args: unknown[]) => {
      calls.push({ method: 'update', args });
      return chain;
    },
    eq: (...args: unknown[]) => {
      calls.push({ method: 'eq', args });
      return chain;
    },
    select: async (...args: unknown[]) => {
      calls.push({ method: 'select', args });
      return { data: [{ id: 'job-1' }], error: null };
    },
  };
  const client = { from: () => chain };
  const repo = new JobsRepo(client as never);

  const won = await repo.markDispatched('job-1');

  assert.equal(won, true);
  assert.deepEqual(
    calls.filter((c) => c.method === 'eq').map((c) => c.args),
    [
      ['id', 'job-1'],
      ['status', 'queued'],
    ],
  );
});

test('markDispatched: returns false when no row matched (already dispatched by a racer)', async () => {
  const chain = {
    update: () => chain,
    eq: () => chain,
    select: async () => ({ data: [], error: null }),
  };
  const client = { from: () => chain };
  const repo = new JobsRepo(client as never);

  assert.equal(await repo.markDispatched('job-1'), false);
});

test('heartbeat: sets heartbeat_at, scoped to the job id, does not touch updated_at', async () => {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const chain = {
    update: (...args: unknown[]) => {
      calls.push({ method: 'update', args });
      return chain;
    },
    eq: async (...args: unknown[]) => {
      calls.push({ method: 'eq', args });
      return { error: null };
    },
  };
  const client = { from: () => chain };
  const repo = new JobsRepo(client as never);

  await repo.heartbeat('job-1');

  const updateArgs = calls.find((c) => c.method === 'update')?.args[0] as Record<string, unknown>;
  assert.deepEqual(Object.keys(updateArgs), ['heartbeat_at']);
  assert.equal(typeof updateArgs.heartbeat_at, 'string');
  assert.deepEqual(calls.find((c) => c.method === 'eq')?.args, ['id', 'job-1']);
});

test('reapStaleRunning: only touches running jobs with a non-null, stale heartbeat; returns reaped rows', async () => {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const chain = {
    update: (...args: unknown[]) => {
      calls.push({ method: 'update', args });
      return chain;
    },
    eq: (...args: unknown[]) => {
      calls.push({ method: 'eq', args });
      return chain;
    },
    not: (...args: unknown[]) => {
      calls.push({ method: 'not', args });
      return chain;
    },
    lt: (...args: unknown[]) => {
      calls.push({ method: 'lt', args });
      return chain;
    },
    select: async (...args: unknown[]) => {
      calls.push({ method: 'select', args });
      return { data: [{ id: 'job-1', status: 'failed' }], error: null };
    },
  };
  const client = { from: () => chain };
  const repo = new JobsRepo(client as never);

  const staleBefore = new Date('2026-01-01T00:00:00Z');
  const reaped = await repo.reapStaleRunning(staleBefore, 'vm');

  assert.deepEqual(reaped, [{ id: 'job-1', status: 'failed' }]);
  const update = calls.find((c) => c.method === 'update')!.args[0] as {
    status: string;
    error: { stage: string; error: string; retryable: boolean };
  };
  assert.equal(update.status, 'failed');
  assert.equal(update.error.stage, 'worker');
  assert.equal(update.error.retryable, true);
  assert.match(update.error.error, /No worker heartbeat since before 2026-01-01T00:00:00.000Z/);
  assert.deepEqual(
    calls.filter((c) => c.method === 'eq').map((c) => c.args),
    [
      ['status', 'running'],
      ['runner', 'vm'],
    ],
  );
  assert.deepEqual(calls.find((c) => c.method === 'not')?.args, ['heartbeat_at', 'is', null]);
  assert.deepEqual(calls.find((c) => c.method === 'lt')?.args, [
    'heartbeat_at',
    '2026-01-01T00:00:00.000Z',
  ]);
});

test('listByStatus: filters by runner only when one is given', async () => {
  const eqs: unknown[][] = [];
  const chain = {
    select: () => chain,
    eq: (...args: unknown[]) => {
      eqs.push(args);
      return chain;
    },
    then: (resolve: (v: unknown) => void) => resolve({ data: [{ id: 'job-1' }], error: null }),
  };
  const repo = new JobsRepo({ from: () => chain } as never);

  await repo.listByStatus('delivered');
  assert.deepEqual(eqs, [['status', 'delivered']]);

  eqs.length = 0;
  assert.deepEqual(await repo.listByStatus('awaiting_publish_time', 'vm'), [{ id: 'job-1' }]);
  assert.deepEqual(eqs, [
    ['status', 'awaiting_publish_time'],
    ['runner', 'vm'],
  ]);
});

test('countsByStatus: runs 3 real head-count queries scoped to org, awaiting_review uses a like filter', async () => {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const chain = {
    select: (...args: unknown[]) => {
      calls.push({ method: 'select', args });
      return chain;
    },
    eq: (...args: unknown[]) => {
      calls.push({ method: 'eq', args });
      if (args[0] === 'status') return Promise.resolve({ count: 3, error: null });
      return chain;
    },
    like: (...args: unknown[]) => {
      calls.push({ method: 'like', args });
      return Promise.resolve({ count: 1, error: null });
    },
  };
  const client = { from: () => chain };
  const repo = new JobsRepo(client as never);

  const counts = await repo.countsByStatus('org-1');

  assert.deepEqual(counts, { failed: 3, awaitingReview: 1, delivered: 3 });
  assert.deepEqual(
    calls.filter((c) => c.method === 'select').map((c) => c.args),
    [
      ['id', { count: 'exact', head: true }],
      ['id', { count: 'exact', head: true }],
      ['id', { count: 'exact', head: true }],
    ],
  );
  assert.ok(
    calls.some((c) => c.method === 'eq' && c.args[0] === 'org_id' && c.args[1] === 'org-1'),
  );
  assert.ok(
    calls.some((c) => c.method === 'eq' && c.args[0] === 'status' && c.args[1] === 'failed'),
  );
  assert.ok(
    calls.some((c) => c.method === 'eq' && c.args[0] === 'status' && c.args[1] === 'delivered'),
  );
  assert.ok(
    calls.some(
      (c) => c.method === 'like' && c.args[0] === 'status' && c.args[1] === 'awaiting_review:%',
    ),
  );
});

test('countsByStatus: throws a clear error when a query fails', async () => {
  const chain = {
    select: () => chain,
    eq: (col: string) =>
      col === 'status' ? Promise.resolve({ count: null, error: { message: 'timeout' } }) : chain,
    like: () => Promise.resolve({ count: 0, error: null }),
  };
  const client = { from: () => chain };
  const repo = new JobsRepo(client as never);

  await assert.rejects(() => repo.countsByStatus('org-1'), /timeout/);
});

function updateChain() {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const chain = {
    update: (...args: unknown[]) => {
      calls.push({ method: 'update', args });
      return chain;
    },
    eq: async (...args: unknown[]) => {
      calls.push({ method: 'eq', args });
      return { error: null };
    },
  };
  return { repo: new JobsRepo({ from: () => chain } as never), calls };
}

test('markFailed: sets status failed and the failure payload, scoped to the job', async () => {
  const { repo, calls } = updateChain();
  const failure = { stage: 'qa', error: 'blackFrames', retryable: false };
  await repo.markFailed('job-1', failure);
  const update = calls[0].args[0] as Record<string, unknown>;
  assert.equal(update.status, 'failed');
  assert.deepEqual(update.error, failure);
  assert.deepEqual(calls[1].args, ['id', 'job-1']);
});

test('updateStatus: clears error only when re-queueing', async () => {
  const queued = updateChain();
  await queued.repo.updateStatus('job-1', 'queued');
  assert.equal((queued.calls[0].args[0] as Record<string, unknown>).error, null);

  const running = updateChain();
  await running.repo.updateStatus('job-1', 'running');
  assert.equal('error' in (running.calls[0].args[0] as Record<string, unknown>), false);
});
