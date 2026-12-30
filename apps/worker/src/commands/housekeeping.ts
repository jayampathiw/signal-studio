import { sendAlertSafely, type SendAlert } from '@signal-studio/core/alerts';

import type { DeskSyncResult } from './desk-sync.ts';
import { TOKEN_CHECK_HOUR_UTC } from './worker.ts';
import type { Logger } from '../logger.ts';

/**
 * `ss housekeeping`: the worker's slow timers as one short run, started every
 * 6 hours by Supabase's cron. Desk sync runs every time (a views snapshot has
 * a 24-hour window); page tokens are checked, and a failing desk sync is
 * reported, once a day.
 */

export type HousekeepingDeps = {
  deskSync?: () => Promise<Pick<DeskSyncResult, 'failed'>>;
  checkPageTokens?: () => Promise<void>;
  sendAlert?: SendAlert;
  pingViews?: () => Promise<void>;
  now?: () => Date;
};

export async function housekeepingCommand(deps: HousekeepingDeps, logger: Logger): Promise<number> {
  const hour = (deps.now?.() ?? new Date()).getUTCHours();
  const daily = hour >= TOKEN_CHECK_HOUR_UTC && hour < TOKEN_CHECK_HOUR_UTC + 6;
  const problems: string[] = [];

  if (deps.deskSync) {
    try {
      const { failed } = await deps.deskSync();
      if (failed.length > 0) problems.push(`${failed.length} job(s), e.g. ${failed[0].error}`);
      else await deps.pingViews?.();
    } catch (err) {
      problems.push(err instanceof Error ? err.message : String(err));
    }
    if (problems.length > 0) {
      logger.error('desk sync failed', { error: problems[0] });
      if (daily) {
        await sendAlertSafely(deps.sendAlert, `🟠 Desk sync failing\n${problems[0]}`, logger);
      }
    }
  }

  if (daily && deps.checkPageTokens) {
    try {
      await deps.checkPageTokens();
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      problems.push(error);
      logger.error('page token check failed', { error });
    }
  }
  return problems.length > 0 ? 1 : 0;
}
