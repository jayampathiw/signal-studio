import assert from 'node:assert/strict';
import { test } from 'node:test';

import { housekeepingCommand } from './housekeeping.ts';
import { createLogger } from '../logger.ts';

const logger = { ...createLogger(), info() {}, error() {} };
const at = (hour: number) => () => new Date(Date.UTC(2027, 0, 5, hour, 15));

function setup(hour: number, failed: Array<{ jobId: string; error: string }> = []) {
  const calls: string[] = [];
  return {
    calls,
    deps: {
      now: at(hour),
      deskSync: async () => {
        calls.push('desk');
        return { failed };
      },
      checkPageTokens: async () => void calls.push('tokens'),
      sendAlert: async (text: string) => void calls.push(text),
      pingViews: async () => void calls.push('ping'),
    },
  };
}

test('housekeeping: desk sync every time, page tokens once a day', async () => {
  const runs = [0, 6, 12, 18].map((hour) => setup(hour));
  for (const { deps } of runs) assert.equal(await housekeepingCommand(deps, logger), 0);
  assert.deepEqual(
    runs.map((r) => r.calls),
    [
      ['desk', 'ping'],
      ['desk', 'ping', 'tokens'],
      ['desk', 'ping'],
      ['desk', 'ping'],
    ],
  );
});

test('housekeeping: a failing desk sync skips the ping and alerts once a day', async () => {
  const failed = [{ jobId: 'job-1', error: 'graph 500' }];
  const night = setup(0, failed);
  assert.equal(await housekeepingCommand(night.deps, logger), 1);
  assert.deepEqual(night.calls, ['desk']);

  const morning = setup(6, failed);
  await housekeepingCommand(morning.deps, logger);
  assert.match(morning.calls[1], /graph 500/);
  assert.equal(morning.calls[2], 'tokens');
});
