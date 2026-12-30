import type { FailedPayload } from './state/index.ts';

/**
 * Telegram messages and Healthchecks pings, shared by the worker and the API
 * (whose tick finds runs that died). The worker's own `alerts.ts` adds the
 * page token and desk sync messages.
 */

export type SendAlert = (text: string) => Promise<void>;

export function createTelegramSender(token: string, chatId: string): SendAlert {
  return async (text) => {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text }),
    });
    if (!res.ok) {
      throw new Error(`Telegram sendMessage failed (${res.status}): ${await res.text()}`);
    }
  };
}

function clock(at: Date, timeZone: string) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone,
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(at);
}

export function alertTime(at: Date): string {
  return `${clock(at, 'Europe/Paris')} Paris/Rome · ${clock(at, 'Asia/Kolkata')} IST`;
}

export const oneLine = (s: string, max = 300) => {
  const line = s.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

export type JobAlertContext = {
  jobId: string;
  projectSlug?: string;
  pageRef?: string;
};

export function formatJobFailed(ctx: JobAlertContext, failure: FailedPayload, at: Date): string {
  const what =
    failure.stage === 'publish'
      ? 'Publish error'
      : failure.stage === 'qa'
        ? 'QA failed'
        : `Job failed at ${failure.stage}`;
  return [
    `🔴 ${what}${failure.retryable ? ' (will retry)' : ''}`,
    `page: ${ctx.pageRef ?? '?'} · project: ${ctx.projectSlug ?? '?'}`,
    `job: ${ctx.jobId}`,
    oneLine(failure.error),
    alertTime(at),
  ].join('\n');
}

export type AlertLog = { error: (msg: string, meta?: Record<string, unknown>) => void };

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

// An alert must never be why a job or tick fails: a send error is only logged.
export async function sendAlertSafely(
  send: SendAlert | undefined,
  text: string | undefined,
  logger: AlertLog,
): Promise<void> {
  if (!send || !text) return;
  try {
    await send(text);
  } catch (err) {
    logger.error('alert not sent', { error: message(err) });
  }
}

export async function pingHealthchecks(url: string, suffix = ''): Promise<void> {
  const res = await fetch(`${url.replace(/\/$/, '')}${suffix}`);
  if (!res.ok) throw new Error(`Healthchecks.io ping failed (${res.status})`);
}
