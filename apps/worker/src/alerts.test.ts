import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  alertTime,
  createDeskSyncWatch,
  DESK_STUCK_MS,
  formatJobFailed,
  formatTokenExpiry,
  runDeskSyncWatched,
} from './alerts.ts';
import { createLogger } from './logger.ts';

const AT = new Date('2026-12-21T01:05:00Z');
const logger = createLogger({ level: 'error' });

test('alertTime: Paris/Rome and IST', () => {
  assert.equal(alertTime(AT), '21 Dec, 02:05 Paris/Rome · 21 Dec, 06:35 IST');
});

test('formatJobFailed: names publish errors and QA fails, one line of error', () => {
  const ctx = { jobId: 'job-1', projectSlug: 'france-aujourdhui', pageRef: 'FR' };
  assert.equal(
    formatJobFailed(
      ctx,
      { stage: 'publish', error: 'Graph 500:\n  try again', retryable: true },
      AT,
    ),
    [
      '🔴 Publish error (will retry)',
      'page: FR · project: france-aujourdhui',
      'job: job-1',
      'Graph 500: try again',
      '21 Dec, 02:05 Paris/Rome · 21 Dec, 06:35 IST',
    ].join('\n'),
  );
  assert.match(
    formatJobFailed(ctx, { stage: 'qa', error: 'too quiet', retryable: false }, AT),
    /^🔴 QA failed\n/,
  );
  assert.match(
    formatJobFailed(
      { jobId: 'j' },
      { stage: 'render', error: 'x'.repeat(500), retryable: false },
      AT,
    ),
    /^🔴 Job failed at render\npage: \? · project: \?\njob: j\nx{299}…\n/,
  );
});

test('formatTokenExpiry: warns under 14 days, on a bad token, never on a Graph hiccup', () => {
  const base = { pageRef: 'VI', pageName: 'Vivere in Italia', tokenValid: true };
  assert.equal(
    formatTokenExpiry({ ...base, dataAccessExpiresAt: '2027-03-07T00:00:00Z' }, AT),
    undefined,
  );
  assert.equal(
    formatTokenExpiry({ ...base, dataAccessExpiresAt: '2027-01-02T00:00:00Z' }, AT),
    [
      '🟠 Facebook page token',
      'page: VI (Vivere in Italia)',
      'data access expires 2027-01-02, re-mint the page token',
      '21 Dec, 02:05 Paris/Rome · 21 Dec, 06:35 IST',
    ].join('\n'),
  );
  assert.match(formatTokenExpiry({ ...base, tokenValid: false }, AT) ?? '', /token invalid/);
  assert.equal(
    formatTokenExpiry({ ...base, tokenValid: false, temporary: true, error: '503' }, AT),
    undefined,
  );
});

test('createDeskSyncWatch: alerts once after a day of failures, again only after a recovery', () => {
  const watch = createDeskSyncWatch();
  const t0 = AT.getTime();
  assert.equal(watch(false, t0, 'boom'), undefined);
  assert.equal(watch(false, t0 + DESK_STUCK_MS - 1, 'boom'), undefined);
  assert.match(
    watch(false, t0 + DESK_STUCK_MS, 'boom') ?? '',
    /Desk sync failing for 24 h\n.*\nboom/,
  );
  assert.equal(watch(false, t0 + 2 * DESK_STUCK_MS, 'boom'), undefined);
  assert.equal(watch(true, t0 + 2 * DESK_STUCK_MS), undefined);
  assert.equal(watch(false, t0 + 3 * DESK_STUCK_MS, 'boom'), undefined);
  assert.ok(watch(false, t0 + 4 * DESK_STUCK_MS, 'boom'));
});

test('runDeskSyncWatched: pings views only after a clean run; alert from the watch', async () => {
  const sent: string[] = [];
  let pings = 0;
  const opts = (now: number) => ({
    watch,
    now: () => now,
    alert: async (text: string) => {
      sent.push(text);
    },
    pingViews: async () => {
      pings += 1;
    },
  });
  const watch = createDeskSyncWatch();
  const t0 = AT.getTime();

  await runDeskSyncWatched(async () => ({ failed: [] }), opts(t0), logger);
  assert.equal(pings, 1);

  const failing = async () => ({
    failed: [{ jobId: 'j', error: 'password authentication failed' }],
  });
  await runDeskSyncWatched(failing, opts(t0), logger);
  await runDeskSyncWatched(
    async () => {
      throw new Error('desk unreachable');
    },
    opts(t0 + DESK_STUCK_MS / 2),
    logger,
  );
  assert.equal(sent.length, 0);
  await runDeskSyncWatched(failing, opts(t0 + DESK_STUCK_MS), logger);
  assert.equal(pings, 1);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /1 job\(s\), e\.g\. password authentication failed/);
});
