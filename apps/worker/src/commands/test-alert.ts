import { alertTime, type SendAlert } from '../alerts.ts';
import type { Logger } from '../logger.ts';

/**
 * News pipeline step 1.5: `ss test-alert` proves each alert channel end to
 * end. Telegram gets one test message. Each Healthchecks.io check gets a
 * `/fail` signal (Healthchecks then sends its own "down" notification
 * through its Telegram integration) followed by a normal ping, so the check
 * comes straight back up.
 */

export type TestAlertDeps = {
  sendAlert?: SendAlert;
  healthchecks: Array<{ name: string; url: string | undefined }>;
  ping: (url: string, suffix?: string) => Promise<void>;
  now?: () => Date;
};

export type TestAlertResult = { sent: string[]; missing: string[]; failed: string[] };

export async function testAlertCommand(
  deps: TestAlertDeps,
  logger: Logger,
): Promise<TestAlertResult> {
  const result: TestAlertResult = { sent: [], missing: [], failed: [] };
  const attempt = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn();
      result.sent.push(name);
    } catch (err) {
      result.failed.push(name);
      logger.error('test alert failed', {
        channel: name,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const send = deps.sendAlert;
  if (send) {
    await attempt('telegram', () =>
      send(`🧪 Test alert from signal-studio\n${alertTime(deps.now?.() ?? new Date())}`),
    );
  } else {
    result.missing.push('telegram (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID)');
  }

  for (const hc of deps.healthchecks) {
    const url = hc.url;
    if (!url) {
      result.missing.push(hc.name);
      continue;
    }
    await attempt(hc.name, async () => {
      await deps.ping(url, '/fail');
      await deps.ping(url);
    });
  }

  logger.info('test alert done', { ...result });
  return result;
}
