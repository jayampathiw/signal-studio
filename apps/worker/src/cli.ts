#!/usr/bin/env node
import { parseFlags, requireFlag } from './args.ts';
import { benchCommand } from './commands/bench.ts';
import { deskSyncCommand } from './commands/desk-sync.ts';
import { digestCommand } from './commands/digest.ts';
import { housekeepingCommand } from './commands/housekeeping.ts';
import { markFailedCommand } from './commands/mark-failed.ts';
import { musicListCommand, musicSyncCommand } from './commands/music.ts';
import { renderDubCommand } from './commands/render-dub.ts';
import { runJob } from './commands/run-job.ts';
import { runLocal } from './commands/run-local.ts';
import { runQueuedCommand } from './commands/run-queued.ts';
import { testAlertCommand } from './commands/test-alert.ts';
import { uploadCommand } from './commands/upload.ts';
import { validateCommand } from './commands/validate.ts';
import { workerCommand, type DubPayload } from './commands/worker.ts';
import {
  fakeRunLocalDeps,
  realBenchDeps,
  realDeskSyncDeps,
  realDigestDeps,
  realHousekeepingDeps,
  realMarkFailedDeps,
  realRenderDubDeps,
  realTestAlertDeps,
  realMusicDeps,
  realRunJobDeps,
  realRunLocalDeps,
  realRunQueuedDeps,
  realUploadDeps,
  realWorkerDeps,
} from './deps.ts';
import { createLogger, type Logger, type LogLevel } from './logger.ts';

/**
 * P2.5 — the `ss` CLI's real command set (`validate`, `run-local`,
 * `run-job`, `upload`, `worker`). `packages/core/src/cli/ss.ts` (P1.1) stays
 * as a lighter, dependency-free `validate`-only tool; this is the one
 * `docker/Dockerfile`'s `ENTRYPOINT` now points at (P2.6 predates this and
 * pointed at core's), since only this package can depend on
 * `@signal-studio/db`/`@signal-studio/providers`/the render/template
 * packages without creating the cycle `packages/core` deliberately avoids.
 */

function runDub(logger: Logger) {
  return async ({ jobId, lang, tracks, scripts, trimSilence }: DubPayload) => {
    await renderDubCommand(
      { jobId, lang, tracks, scripts, trimSilence },
      realRenderDubDeps(),
      logger,
    );
  };
}

async function main(): Promise<number> {
  const [command, ...rest] = process.argv.slice(2);
  const flags = parseFlags(rest);
  const logger = createLogger({
    level: (typeof flags.level === 'string' ? flags.level : 'info') as LogLevel,
    json: flags.json === true,
  });

  switch (command) {
    case 'validate':
      return validateCommand(
        rest.find((a) => !a.startsWith('--')),
        logger,
      );

    case 'run-local': {
      const result = await runLocal(
        {
          manifestPath: requireFlag(flags, 'manifest'),
          projectPath: requireFlag(flags, 'project'),
          outDir: requireFlag(flags, 'out'),
          workDir: typeof flags['work-dir'] === 'string' ? flags['work-dir'] : undefined,
          contentId: typeof flags['content-id'] === 'string' ? flags['content-id'] : undefined,
        },
        // --fake: swaps TTS synthesis + the Remotion render for instant
        // stand-ins (assets still run for real) — P2's T-L gate wants
        // examples/clips-overlay runnable in under 3 minutes, which the
        // real kokoro-js/Remotion path can't do on its own.
        flags.fake === true ? fakeRunLocalDeps() : realRunLocalDeps(),
        logger,
      );
      logger.info('done', { outputs: result.outputs });
      return 0;
    }

    case 'run-job': {
      await runJob(
        {
          jobId: requireFlag(flags, 'id'),
          mode: flags['publish-only'] === true ? 'publish' : 'full',
        },
        realRunJobDeps(),
        logger,
      );
      return 0;
    }

    case 'upload': {
      await uploadCommand(
        {
          jobId: requireFlag(flags, 'job'),
          shotId: requireFlag(flags, 'shot'),
          filePath: requireFlag(flags, 'file'),
        },
        realUploadDeps(),
        logger,
      );
      return 0;
    }

    case 'worker': {
      const jobDeps = realRunJobDeps();
      const num = (key: string) =>
        typeof flags[key] === 'string' ? Number(flags[key]) : undefined;
      await workerCommand(
        {
          queue: typeof flags.queue === 'string' ? flags.queue : 'render-jobs',
          connectionString: requireFlag(flags, 'connection-string'),
          // P4.1 — all optional; `workerCommand` itself applies the plan's
          // own real defaults (retryLimit 2, retryDelay 60s, backoff on,
          // expireInHours 6, 30s heartbeat, 60s reaper tick, 10min stale
          // threshold) when these flags aren't passed.
          retryLimit: num('retry-limit'),
          retryDelaySeconds: num('retry-delay-seconds'),
          retryBackoff: typeof flags['no-retry-backoff'] === 'boolean' ? false : undefined,
          expireInHours: num('expire-in-hours'),
          heartbeatIntervalMs: num('heartbeat-interval-ms'),
          reapIntervalMs: num('reap-interval-ms'),
          reapStaleAfterMs: num('reap-stale-after-ms'),
          releaseIntervalMs: num('release-interval-ms'),
          shutdownTimeoutMs: num('shutdown-timeout-ms'),
        },
        realWorkerDeps((jobId, mode) => runJob({ jobId, mode }, jobDeps, logger), runDub(logger)),
        logger,
      );
      return 0;
    }

    case 'run-queued': {
      const jobDeps = realRunJobDeps();
      await runQueuedCommand(
        { runId: requireFlag(flags, 'run'), token: requireFlag(flags, 'token') },
        realRunQueuedDeps(
          (jobId, mode) => runJob({ jobId, mode }, jobDeps, logger),
          runDub(logger),
        ),
        logger,
      );
      return 0;
    }

    case 'housekeeping':
      return housekeepingCommand(realHousekeepingDeps(logger), logger);

    case 'digest': {
      await digestCommand({ orgId: requireFlag(flags, 'org') }, realDigestDeps(), logger);
      return 0;
    }

    case 'desk-sync': {
      const days = typeof flags.days === 'string' ? Number(flags.days) : 8;
      if (!Number.isFinite(days) || days <= 0) throw new Error('--days must be a positive number');
      const result = await deskSyncCommand({ days }, realDeskSyncDeps(), logger);
      return result.failed.length > 0 ? 1 : 0;
    }

    case 'bench': {
      const minutes = typeof flags.minutes === 'string' ? Number(flags.minutes) : 10;
      const aspect = flags.aspect === '9:16' ? '9:16' : '16:9';
      await benchCommand(
        {
          minutes,
          aspect,
          outDir: requireFlag(flags, 'out'),
          dub: typeof flags.dub === 'string' ? flags.dub : undefined,
        },
        realBenchDeps(),
        logger,
      );
      return 0;
    }

    case 'render-dub': {
      const result = await renderDubCommand(
        {
          jobId: requireFlag(flags, 'job'),
          lang: requireFlag(flags, 'lang'),
          trimSilence: flags['trim-silence'] === true,
        },
        realRenderDubDeps(),
        logger,
      );
      logger.info('dub ready', { ...result });
      return 0;
    }

    case 'test-alert': {
      const result = await testAlertCommand(realTestAlertDeps(), logger);
      return result.missing.length + result.failed.length > 0 ? 1 : 0;
    }

    case 'mark-failed': {
      await markFailedCommand(
        {
          jobId: requireFlag(flags, 'id'),
          runUrl: typeof flags['run-url'] === 'string' ? flags['run-url'] : undefined,
        },
        realMarkFailedDeps(),
        logger,
      );
      return 0;
    }

    case 'music': {
      const sub = rest[0];
      const deps = realMusicDeps(typeof flags.storage === 'string' ? flags.storage : 'r2');
      if (sub === 'sync') {
        const dir = typeof flags.dir === 'string' ? flags.dir : process.env.MUSIC_LIBRARY_DIR;
        if (!dir) throw new Error('Missing required flag: --dir (or set MUSIC_LIBRARY_DIR)');
        await musicSyncCommand(
          {
            libraryPath:
              typeof flags.library === 'string' ? flags.library : 'projects/music/library.yaml',
            dir,
            force: flags.force === true,
            dryRun: flags['dry-run'] === true,
          },
          deps,
          logger,
        );
        return 0;
      }
      if (sub === 'list') {
        await musicListCommand(deps, logger);
        return 0;
      }
      logger.error(`Unknown music subcommand: ${sub ?? '(none)'}`, {
        available: [
          'music sync --dir <folder> [--library <yaml>] [--force] [--dry-run]',
          'music list',
        ],
      });
      return 1;
    }

    default:
      logger.error(`Unknown command: ${command ?? '(none)'}`, {
        available: [
          'validate <manifest.json>',
          'run-local',
          'run-job',
          'upload',
          'worker',
          'run-queued --run <id> --token <t>',
          'housekeeping',
          'digest',
          'desk-sync [--days 8]',
          'test-alert',
          'render-dub --job <id> --lang <es|pt|fr> [--trim-silence]',
          'bench --out <dir> [--minutes 10] [--aspect 16:9|9:16] [--dub es]',
          'mark-failed',
          'music sync|list',
        ],
      });
      return 1;
  }
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(err instanceof Error ? (err.stack ?? err.message) : err);
    process.exit(1);
  });
