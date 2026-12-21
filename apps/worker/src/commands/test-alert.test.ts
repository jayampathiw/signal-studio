import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createLogger } from '../logger.ts';
import { testAlertCommand } from './test-alert.ts';

test('testAlertCommand: one Telegram message, and a fail then up ping per check', async () => {
  const messages: string[] = [];
  const pings: string[] = [];
  const result = await testAlertCommand(
    {
      sendAlert: async (text) => {
        messages.push(text);
      },
      healthchecks: [
        { name: 'HC_PING_WORKER', url: 'https://hc-ping.com/w' },
        { name: 'HC_PING_VIEWS', url: undefined },
      ],
      ping: async (url, suffix = '') => {
        pings.push(`${url}${suffix}`);
      },
      now: () => new Date('2026-12-21T07:30:00Z'),
    },
    createLogger({ level: 'error' }),
  );

  assert.deepEqual(messages, [
    '🧪 Test alert from signal-studio\n21 Dec, 08:30 Paris/Rome · 21 Dec, 13:00 IST',
  ]);
  assert.deepEqual(pings, ['https://hc-ping.com/w/fail', 'https://hc-ping.com/w']);
  assert.deepEqual(result, {
    sent: ['telegram', 'HC_PING_WORKER'],
    missing: ['HC_PING_VIEWS'],
    failed: [],
  });
});

test('testAlertCommand: reports a missing or failing channel instead of throwing', async () => {
  const result = await testAlertCommand(
    {
      healthchecks: [{ name: 'HC_PING_WORKER', url: 'https://hc-ping.com/w' }],
      ping: async () => {
        throw new Error('Healthchecks.io ping failed (404)');
      },
    },
    createLogger({ level: 'error' }),
  );
  assert.deepEqual(result, {
    sent: [],
    missing: ['telegram (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID)'],
    failed: ['HC_PING_WORKER'],
  });
});
