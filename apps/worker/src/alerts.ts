import {
  alertTime,
  oneLine,
  sendAlertSafely,
  type AlertLog,
  type SendAlert,
} from '@signal-studio/core/alerts';
import type { FacebookPageCheck } from '@signal-studio/providers/facebook-page';

export {
  alertTime,
  createTelegramSender,
  formatJobFailed,
  pingHealthchecks,
  sendAlertSafely,
  type JobAlertContext,
  type SendAlert,
} from '@signal-studio/core/alerts';

/**
 * News pipeline step 1.5: Telegram messages for things the owner must act
 * on (a failed job, a desk sync stuck for a day, a page token close to
 * losing data access), alerts only, no success messages. Each says which
 * page, project and job, the one-line error, and the time in Paris/Rome
 * (the pages' own time) and IST (the owner's). Healthchecks.io heartbeats
 * cover the worker or the views sync going quiet, through Healthchecks'
 * own Telegram integration.
 */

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

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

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
  logger: AlertLog,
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
