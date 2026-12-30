import assert from 'node:assert/strict';
import { test } from 'node:test';

import { RunConflictError } from '@signal-studio/db/repos';

import { createCloudRunDispatcher, DispatchError } from './dispatcher.ts';
import { createLogger } from './logger.ts';
import { secretMatches, tick } from './tick.ts';

const NOW = new Date('2027-01-05T12:00:00Z');
const logger = { ...createLogger(), info() {}, error() {} };

function setup(
  opts: {
    claimed?: object[];
    dead?: object[];
    held?: Array<{ id: string; publishAt?: string }>;
    startFails?: boolean;
    enqueue?: (jobId: string) => string | null;
  } = {},
) {
  const calls: unknown[][] = [];
  const log =
    (name: string, result?: unknown) =>
    async (...args: unknown[]) => {
      calls.push([name, ...args]);
      return result;
    };
  const deps = {
    runsRepo: {
      claimDue: async () => opts.claimed ?? [],
      settleDead: log('settleDead', opts.dead ?? []),
      setExecution: log('setExecution'),
      releaseStart: log('releaseStart'),
      cancelPending: log('cancelPending'),
      enqueue: async (...args: unknown[]) => {
        calls.push(['enqueue', ...args]);
        return opts.enqueue ? opts.enqueue(args[0] as string) : 'run-1';
      },
    } as never,
    starter: {
      startRun: async () => {
        if (opts.startFails) throw new Error('quota');
        return 'exec-1';
      },
      startHousekeeping: async () => 'exec-h',
    },
    limits: { renders: 2, publishes: 2 },
    logger,
    jobsRepo: {
      listByStatus: async (...args: unknown[]) => {
        calls.push(['listByStatus', ...args]);
        return (opts.held ?? []).map((h) => ({ id: h.id, org_id: 'org-1' }));
      },
      getById: async () => ({ manifest: { visual: { mode: 'compilation' } } }),
    } as never,
    createArtifactsRepo: () =>
      ({
        listForJob: async (id: string) => [
          {
            kind: 'gate-approval',
            created_at: 't',
            metadata: { publishAt: opts.held?.find((h) => h.id === id)?.publishAt },
          },
        ],
      }) as never,
    alertContext: async (jobId: string) => ({ jobId, pageRef: 'TEST' }),
    sendAlert: async (text: string) => void calls.push(['alert', text]),
    pingHealthcheck: async () => void calls.push(['ping']),
  };
  const named = (name: string) => calls.filter((c) => c[0] === name);
  return { deps, named };
}

test('tick: queues only the Cloud Run posts whose time has come, then pings', async () => {
  const { deps, named } = setup({
    held: [
      { id: 'due', publishAt: '2027-01-05T11:59:00Z' },
      { id: 'later', publishAt: '2027-01-05T12:30:00Z' },
    ],
  });
  assert.deepEqual(await tick(deps, NOW), { errors: [] });
  assert.deepEqual(named('listByStatus')[0].slice(1), ['awaiting_publish_time', 'cloudrun']);
  assert.deepEqual(named('enqueue'), [
    ['enqueue', 'due', 'publish', { from: 'awaiting_publish_time' }],
  ]);
  assert.equal(named('ping').length, 1);
});

test('tick: one post that cannot be queued does not hold up the next, and stops the ping', async () => {
  const { deps, named } = setup({
    held: [{ id: 'bad' }, { id: 'good' }],
    enqueue: (id) => {
      if (id === 'bad') throw new Error('boom');
      return 'run-1';
    },
  });
  const { errors } = await tick(deps, NOW);
  assert.equal(errors.length, 1);
  assert.deepEqual(
    named('enqueue').map((c) => c[1]),
    ['bad', 'good'],
  );
  assert.equal(named('ping').length, 0);
});

test('tick: a dead run is looked for after 10 minutes and alerted', async () => {
  const { deps, named } = setup({
    dead: [
      {
        run_id: 'r',
        job_id: 'job-1',
        kind: 'publish',
        retrying: false,
        error: { stage: 'publish', error: 'may already be live', retryable: false },
      },
    ],
  });
  await tick(deps, NOW);
  assert.equal((named('settleDead')[0][1] as Date).toISOString(), '2027-01-05T11:50:00.000Z');
  assert.match(named('alert')[0][1] as string, /may already be live/);
});

test('tick: records the execution it started; a failed start goes back to the queue', async () => {
  const claimed = [{ id: 'run-1', job_id: 'job-1', token: 't' }];
  const ok = setup({ claimed });
  await tick(ok.deps, NOW);
  assert.deepEqual(ok.named('setExecution'), [['setExecution', 'run-1', 't', 'exec-1']]);

  const bad = setup({ claimed, startFails: true });
  assert.deepEqual(await tick(bad.deps, NOW), { errors: ['quota'] });
  assert.equal(bad.named('releaseStart').length, 1);
});

test('cloudrun dispatch: queues with the size the manifest needs; a failed start is not an error', async () => {
  const { deps, named } = setup({ claimed: [{ id: 'run-1', token: 't' }], startFails: true });
  const dispatcher = createCloudRunDispatcher(deps);
  await dispatcher.dispatch('job-1');
  await dispatcher.dispatch('job-1', 'publish');
  await dispatcher.dispatchDub?.({ jobId: 'job-1', lang: 'es' });
  assert.deepEqual(named('enqueue'), [
    ['enqueue', 'job-1', 'full', { size: 'long' }],
    ['enqueue', 'job-1', 'publish', { size: 'standard' }],
    ['enqueue', 'job-1', 'dub', { payload: { lang: 'es' } }],
  ]);
  assert.equal(named('releaseStart').length, 3);
  await dispatcher.cancel?.('job-1');
  assert.deepEqual(named('cancelPending'), [['cancelPending', 'job-1']]);
});

test('cloudrun dispatch: waits for the run that is just finishing, then gives up', async () => {
  let conflicts = 2;
  const enqueue = () => {
    if (conflicts-- > 0) throw new RunConflictError('active');
    return 'run-2';
  };
  const { deps, named } = setup({ enqueue });
  await createCloudRunDispatcher({ ...deps, conflictWaitMs: 1 }).dispatch('job-1', 'publish');
  assert.equal(named('enqueue').length, 3);

  conflicts = Infinity;
  await assert.rejects(
    createCloudRunDispatcher({ ...deps, conflictWaitMs: 1 }).dispatch('job-1', 'publish'),
    DispatchError,
  );
});

test('secretMatches: only the exact secret', () => {
  assert.equal(secretMatches('abc', 'abc'), true);
  assert.equal(secretMatches('abd', 'abc'), false);
  assert.equal(secretMatches('', 'abc'), false);
  assert.equal(secretMatches(undefined, 'abc'), false);
});
