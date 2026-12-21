import type { FailedPayload } from '@signal-studio/core/state';
import type { FacebookPageCheck } from '@signal-studio/providers/facebook-page';

/**
 * News pipeline step 1.5: Telegram messages for things the owner must act
 * on (a failed job, a desk sync stuck for a day, a page token close to
 * losing data access), alerts only, no success messages. Each says which
 * page, project and job, the one-line error, and the time in Paris/Rome
 * (the pages' own time) and IST (the owner's). Healthchecks.io heartbeats
 * cover the worker or the views sync going quiet, through Healthchecks'
 * own Telegram integration.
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

const oneLine = (s: string, max = 300) => {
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

export const TOKEN_WARN_DAYS = 14;

export function formatTokenExpiry(check: FacebookPageCheck, now: Date): string | undefined {
  if (check.temporary) return undefined;
  const problem =
    check.error ??
    (!check.tokenValid
      ? 'token invalid'
      : check.dataAccessExpiresAt &&
          Date.parse(check.dataAccessExpiresAt) - now.getTime() < TOKEN_WARN_DAYS * 86_400_000
        ? `data access expires ${check.dataAccessExpiresAt.slice(0, 10)}, re-mint the page token`
        : undefined);
  if (!problem) return undefined;
  return [
    `🟠 Facebook page token`,
    `page: ${check.pageRef}${check.pageName ? ` (${check.pageName})` : ''}`,
    oneLine(problem),
    alertTime(now),
  ].join('\n');
}

// Desk sync runs hourly; one bad run is noise, a day of them needs a person.
// Alerts once when failures have lasted a day, and again only after a clean
// run in between. In memory: a worker restart starts the count over.
export const DESK_STUCK_MS = 24 * 60 * 60 * 1000;

export function createDeskSyncWatch() {
  let failingSince: number | undefined;
  let alerted = false;
  return (ok: boolean, now: number, error?: string): string | undefined => {
    if (ok) {
      failingSince = undefined;
      alerted = false;
      return undefined;
    }
    failingSince ??= now;
    if (alerted || now - failingSince < DESK_STUCK_MS) return undefined;
    alerted = true;
    return [
      '🟠 Desk sync failing for 24 h',
      'post links / views are not reaching the desk shortlist',
      oneLine(error ?? 'see worker logs'),
      alertTime(new Date(now)),
    ].join('\n');
  };
}

type Log = { error: (msg: string, meta?: Record<string, unknown>) => void };

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

// An alert must never be why a job or tick fails: a send error is only logged.
export async function sendAlertSafely(
  send: SendAlert | undefined,
  text: string | undefined,
  logger: Log,
): Promise<void> {
  if (!send || !text) return;
  try {
    await send(text);
  } catch (err) {
    logger.error('alert not sent', { error: message(err) });
  }
}

// One watched desk sync run: alerts when it has been failing for a day, and
// pings the views heartbeat only after a clean run.
export async function runDeskSyncWatched(
  run: () => Promise<{ failed: Array<{ jobId: string; error: string }> }>,
  opts: {
    watch: ReturnType<typeof createDeskSyncWatch>;
    alert?: SendAlert;
    pingViews?: () => Promise<void>;
    now?: () => number;
  },
  logger: Log,
): Promise<void> {
  let error: string | undefined;
  try {
    const { failed } = await run();
    if (failed.length > 0) error = `${failed.length} job(s), e.g. ${failed[0].error}`;
  } catch (err) {
    error = message(err);
    logger.error('desk sync tick failed', { error });
  }
  const now = opts.now?.() ?? Date.now();
  await sendAlertSafely(opts.alert, opts.watch(!error, now, error), logger);
  if (!error && opts.pingViews) {
    try {
      await opts.pingViews();
    } catch (err) {
      logger.error('views heartbeat ping failed', { error: message(err) });
    }
  }
}

export async function pingHealthchecks(url: string, suffix = ''): Promise<void> {
  const res = await fetch(`${url.replace(/\/$/, '')}${suffix}`);
  if (!res.ok) throw new Error(`Healthchecks.io ping failed (${res.status})`);
}
