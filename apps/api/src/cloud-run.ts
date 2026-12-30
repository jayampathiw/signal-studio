import type { ManifestT } from '@signal-studio/core/schemas';
import type { RunRow, RunSize } from '@signal-studio/db/repos';

/**
 * Starts Cloud Run Jobs through the v2 REST API, as the API service's own
 * account (its token comes from the metadata server, so there is no key).
 * Each execution runs the worker image's `ss` with the arguments given here.
 */

export type CloudRunConfig = {
  project: string;
  region: string;
  jobs: { render: string; renderLong: string; publish: string };
};

export type CloudRunStarter = {
  // Both return the execution's name.
  startRun(run: RunRow): Promise<string>;
  startHousekeeping(): Promise<string>;
};

const TOKEN_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';

export function readCloudRunConfig(
  env: Record<string, string | undefined> = process.env,
): CloudRunConfig {
  const { CLOUD_RUN_PROJECT: project, CLOUD_RUN_REGION: region } = env;
  if (!project || !region) {
    throw new Error('DISPATCH_MODE=cloudrun requires CLOUD_RUN_PROJECT and CLOUD_RUN_REGION');
  }
  return {
    project,
    region,
    jobs: {
      render: env.CLOUD_RUN_JOB_RENDER ?? 'ss-render',
      renderLong: env.CLOUD_RUN_JOB_RENDER_LONG ?? 'ss-render-long',
      publish: env.CLOUD_RUN_JOB_PUBLISH ?? 'ss-publish',
    },
  };
}

export function createCloudRunStarter(
  config: CloudRunConfig,
  fetchFn: typeof fetch = fetch,
): CloudRunStarter {
  let cached: { token: string; expiresAt: number } | undefined;

  async function accessToken(): Promise<string> {
    if (cached && cached.expiresAt > Date.now()) return cached.token;
    const res = await fetchFn(TOKEN_URL, { headers: { 'Metadata-Flavor': 'Google' } });
    if (!res.ok) throw new Error(`Cloud Run token request failed (${res.status})`);
    const body = (await res.json()) as { access_token: string; expires_in: number };
    cached = { token: body.access_token, expiresAt: Date.now() + (body.expires_in - 60) * 1000 };
    return cached.token;
  }

  async function start(job: string, args: string[]): Promise<string> {
    const url = `https://run.googleapis.com/v2/projects/${config.project}/locations/${config.region}/jobs/${job}:run`;
    const res = await fetchFn(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${await accessToken()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ overrides: { containerOverrides: [{ args }] } }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      throw new Error(`Cloud Run could not start ${job} (${res.status}): ${await res.text()}`);
    }
    const operation = (await res.json()) as { name?: string; metadata?: { name?: string } };
    return operation.metadata?.name ?? operation.name ?? job;
  }

  return {
    startRun(run) {
      const job =
        run.kind === 'publish'
          ? config.jobs.publish
          : run.size === 'long'
            ? config.jobs.renderLong
            : config.jobs.render;
      return start(job, ['run-queued', '--run', run.id, '--token', run.token ?? '']);
    },
    startHousekeeping: () => start(config.jobs.publish, ['housekeeping']),
  };
}

// Widescreen documentaries and compilations run for minutes and need the
// bigger job; everything else is a short vertical reel.
export function renderSize(manifest: ManifestT): RunSize {
  const { mode } = manifest.visual;
  if (mode === 'compilation') return 'long';
  if (mode === 'case-file' && manifest.case_file?.aspectRatio === '16:9') return 'long';
  if (mode === 'stills-kenburns' && manifest.stillsKenburns?.aspectRatio === '16:9') return 'long';
  return 'standard';
}
