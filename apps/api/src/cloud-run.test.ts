import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createCloudRunStarter, readCloudRunConfig, renderSize } from './cloud-run.ts';

const config = readCloudRunConfig({ CLOUD_RUN_PROJECT: 'proj', CLOUD_RUN_REGION: 'asia-south1' });
const run = (over = {}) =>
  ({
    id: 'run-1',
    job_id: 'job-1',
    kind: 'full',
    size: 'standard',
    token: 't-1',
    ...over,
  }) as never;

function fakeFetch(status = 200) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return url.startsWith('http://metadata')
      ? Response.json({ access_token: 'tok', expires_in: 3600 })
      : Response.json({ name: 'op', metadata: { name: 'exec-1' } }, { status });
  }) as typeof fetch;
  return { calls, fetchFn };
}

test('startRun: runs the right job with only the run id and token, reusing the access token', async () => {
  const { calls, fetchFn } = fakeFetch();
  const starter = createCloudRunStarter(config, fetchFn);
  assert.equal(await starter.startRun(run()), 'exec-1');
  await starter.startRun(run({ size: 'long' }));
  await starter.startRun(run({ kind: 'publish' }));
  await starter.startHousekeeping();

  const starts = calls.filter((c) => !c.url.startsWith('http://metadata'));
  assert.equal(calls.length - starts.length, 1, 'one token request');
  const base = 'https://run.googleapis.com/v2/projects/proj/locations/asia-south1/jobs/';
  assert.deepEqual(
    starts.map((c) => c.url.replace(base, '')),
    ['ss-render:run', 'ss-render-long:run', 'ss-publish:run', 'ss-publish:run'],
  );
  assert.equal((starts[0].init?.headers as Record<string, string>).Authorization, 'Bearer tok');
  const args = starts.map(
    (c) => JSON.parse(c.init?.body as string).overrides.containerOverrides[0].args,
  );
  assert.deepEqual(args[0], ['run-queued', '--run', 'run-1', '--token', 't-1']);
  assert.deepEqual(args[3], ['housekeeping']);
});

test('startRun: a refused start throws with the status', async () => {
  const starter = createCloudRunStarter(config, fakeFetch(429).fetchFn);
  await assert.rejects(starter.startRun(run()), /could not start ss-render \(429\)/);
});

test('readCloudRunConfig: needs project and region', () => {
  assert.throws(() => readCloudRunConfig({}), /CLOUD_RUN_PROJECT/);
});

test('renderSize: widescreen episodes and compilations are long, reels are not', () => {
  const size = (m: object) => renderSize(m as never);
  assert.equal(size({ visual: { mode: 'clips-overlay' } }), 'standard');
  assert.equal(size({ visual: { mode: 'compilation' } }), 'long');
  assert.equal(size({ visual: { mode: 'case-file' }, case_file: { aspectRatio: '16:9' } }), 'long');
  assert.equal(
    size({ visual: { mode: 'case-file' }, case_file: { aspectRatio: '9:16' } }),
    'standard',
  );
  assert.equal(
    size({ visual: { mode: 'stills-kenburns' }, stillsKenburns: { aspectRatio: '16:9' } }),
    'long',
  );
});
