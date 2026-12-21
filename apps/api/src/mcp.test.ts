import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Manifest } from '@signal-studio/core/schemas';
import type { JobStatus } from '@signal-studio/core/state';

import type { AppDeps } from './app.ts';
import { createMcpServer } from './mcp.ts';

const ORG_ID = 'org-1';
const OTHER_ORG_ID = 'org-2';
const PROJECT_ID = 'project-1';

function validManifest() {
  return {
    version: '1',
    projectRef: 'test-project',
    template: 'clips-overlay',
    visual: { mode: 'clips-overlay' },
    shots: [{ id: 's1', clip: 's1.mp4', overlay_out_s: 1.5, voiceover_text: 'A fact.' }],
    end_card: { subject: 'Test', disclosure: 'AI visualisation' },
    outputs: ['fb'],
  };
}

function fakeDeps(): AppDeps {
  const jobs = new Map<string, Record<string, unknown>>();
  let nextId = 1;

  const jobsRepo = {
    async create(orgId: string, projectId: string, manifest: unknown) {
      const id = `job-${nextId++}`;
      const row = {
        id,
        org_id: orgId,
        project_id: projectId,
        manifest,
        status: 'created',
        created_at: 't',
        updated_at: 't',
      };
      jobs.set(id, row);
      return row;
    },
    async getById(id: string) {
      return jobs.get(id) ?? null;
    },
    async listByProject(orgId: string, projectId: string) {
      return [...jobs.values()].filter((j) => j.org_id === orgId && j.project_id === projectId);
    },
    async updateStatus(id: string, status: string) {
      const job = jobs.get(id);
      if (job) job.status = status;
    },
  };

  const projectRows = new Map<string, Record<string, unknown>>([
    [
      'test-project',
      {
        id: PROJECT_ID,
        org_id: ORG_ID,
        slug: 'test-project',
        config: {
          slug: 'test-project',
          orgId: ORG_ID,
          gates: [],
          publishTargets: [{ platform: 'facebook', credentialRef: 'TEST' }],
          defaults: { template: 'clips-overlay', voice: 'bm_george', speed: 1, outputs: ['fb'] },
          providers: {
            tts: 'kokoro-js',
            captions: 'whisper',
            image: 'fal',
            storage: 'local',
            publish: 'facebook',
          },
        },
      },
    ],
    ...(['france-aujourdhui', 'vivere-in-italia'] as const).map((slug) => {
      const fa = slug === 'france-aujourdhui';
      return [
        slug,
        {
          id: `project-${slug}`,
          org_id: ORG_ID,
          slug,
          config: {
            slug,
            orgId: ORG_ID,
            displayName: fa ? "France Aujourd'hui" : 'Vivere in Italia',
            language: fa ? 'fr' : 'it',
            timezone: fa ? 'Europe/Paris' : 'Europe/Rome',
            refPrefix: fa ? 'FA_' : 'VI_',
            brand: {
              label: fa ? 'Visualisation IA' : 'Visualizzazione IA',
              watermark: `brand/${slug}/logo.png`,
            },
            gates: ['final_review'],
            publishTargets: [{ platform: 'facebook', credentialRef: fa ? 'FR' : 'VI' }],
            defaults: { template: 'clips-overlay', voice: 'none', speed: 1, outputs: ['fb'] },
            providers: {
              tts: 'kokoro-js',
              captions: 'whisper',
              image: 'fal',
              storage: 'local',
              publish: 'facebook',
            },
          },
        },
      ] as const;
    }),
  ]);
  const projectsRepo = {
    async getBySlug(orgId: string, slug: string) {
      const row = projectRows.get(slug);
      if (row && orgId === ORG_ID) return row;
      return null;
    },
    async getById(id: string) {
      for (const row of projectRows.values()) if (row.id === id) return row;
      return null;
    },
    async listByOrg(orgId: string) {
      if (orgId !== ORG_ID) return [];
      return [...projectRows.values()];
    },
    async updateConfig() {
      throw new Error('not used by mcp tools');
    },
  };

  return {
    jobsRepo: jobsRepo as never,
    projectsRepo: projectsRepo as never,
    apiKeysRepo: { findByHash: async () => null } as never,
    createStorage: () => ({
      async put() {
        return { url: 'file:///fake' };
      },
      async signedUrl() {
        return 'file:///fake';
      },
      async presignUpload(key: string) {
        return `https://fake-storage.example/${key}?signed=1`;
      },
    }),
    dispatcher: { dispatch: async () => {} },
    createJobStagesRepo: () =>
      ({ listRecent: async () => [], listForJob: async () => [] }) as never,
    createArtifactsRepo: () => ({ listForJob: async () => [] }) as never,
    createGenerationAttemptsRepo: () =>
      ({ create: async () => ({}), weeklyReport: async () => [] }) as never,
    userOrgsRepo: { getOrgIdForUser: async () => null } as never,
    engineSupabaseUrl: 'https://fake.supabase.co',
    engineSupabaseAnonKey: 'fake-anon-key',
  };
}

async function connectedClient(deps: AppDeps, orgId: string) {
  const server = createMcpServer(deps, orgId);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

function firstText(result: { content: Array<{ type: string; text?: string }> }) {
  const block = result.content[0];
  assert.equal(block.type, 'text');
  return block.text as string;
}

test('create_job then get_job round-trips through real MCP tool calls', async () => {
  const deps = fakeDeps();
  const client = await connectedClient(deps, ORG_ID);

  const created = await client.callTool({
    name: 'create_job',
    arguments: { projectSlug: 'test-project', manifest: validManifest() },
  });
  assert.equal(created.isError, undefined);
  const job = JSON.parse(firstText(created as never));
  assert.equal(job.status, 'created');
  assert.equal(job.org_id, ORG_ID);

  const fetched = await client.callTool({ name: 'get_job', arguments: { id: job.id } });
  assert.equal(JSON.parse(firstText(fetched as never)).id, job.id);
});

test('list_jobs returns only jobs for the requested project', async () => {
  const deps = fakeDeps();
  const client = await connectedClient(deps, ORG_ID);
  await client.callTool({
    name: 'create_job',
    arguments: { projectSlug: 'test-project', manifest: validManifest() },
  });

  const listed = await client.callTool({
    name: 'list_jobs',
    arguments: { projectSlug: 'test-project' },
  });
  const jobs = JSON.parse(firstText(listed as never));
  assert.equal(jobs.length, 1);
});

test("get_job on another org's job returns an MCP tool error, not the job", async () => {
  const deps = fakeDeps();
  const ownerClient = await connectedClient(deps, ORG_ID);
  const created = await ownerClient.callTool({
    name: 'create_job',
    arguments: { projectSlug: 'test-project', manifest: validManifest() },
  });
  const job = JSON.parse(firstText(created as never));

  const intruderClient = await connectedClient(deps, OTHER_ORG_ID);
  const result = await intruderClient.callTool({ name: 'get_job', arguments: { id: job.id } });
  assert.equal(result.isError, true);
});

test('approve_gate rejects a job not awaiting review', async () => {
  const deps = fakeDeps();
  const client = await connectedClient(deps, ORG_ID);
  const created = await client.callTool({
    name: 'create_job',
    arguments: { projectSlug: 'test-project', manifest: validManifest() },
  });
  const job = JSON.parse(firstText(created as never));

  const result = await client.callTool({ name: 'approve_gate', arguments: { id: job.id } });
  assert.equal(result.isError, true);
  assert.match(firstText(result as never), /not awaiting review/);
});

test('approve_gate on the last gate queues the job for publish-only dispatch', async () => {
  const deps = fakeDeps();
  const dispatchCalls: Array<[string, string | undefined]> = [];
  deps.dispatcher = { dispatch: async (id, mode) => void dispatchCalls.push([id, mode]) };
  const client = await connectedClient(deps, ORG_ID);
  const created = await client.callTool({
    name: 'create_job',
    arguments: {
      projectSlug: 'test-project',
      manifest: { ...validManifest(), gates: ['review'], publish: ['facebook'] },
    },
  });
  const job = JSON.parse(firstText(created as never));
  await deps.jobsRepo.updateStatus(job.id, 'awaiting_review:review');

  const result = await client.callTool({ name: 'approve_gate', arguments: { id: job.id } });
  assert.equal(result.isError, undefined);
  assert.equal(JSON.parse(firstText(result as never)).status, 'queued');
  assert.deepEqual(dispatchCalls, [[job.id, 'publish']]);
});

test('approve_gate passes publishAt through, and reports a bad one as a tool error', async () => {
  const deps = fakeDeps();
  deps.dispatcher = { dispatch: async () => {} };
  const client = await connectedClient(deps, ORG_ID);
  const created = await client.callTool({
    name: 'create_job',
    arguments: {
      projectSlug: 'test-project',
      manifest: { ...validManifest(), gates: ['review'], publish: ['facebook'] },
    },
  });
  const job = JSON.parse(firstText(created as never));
  await deps.jobsRepo.updateStatus(job.id, 'awaiting_review:review');

  const bad = await client.callTool({
    name: 'approve_gate',
    arguments: { id: job.id, publishAt: '2026-10-31T19:00:00' },
  });
  assert.equal(bad.isError, true);
  assert.match(firstText(bad as never), /needs a timezone/);

  const recorded: unknown[] = [];
  deps.createArtifactsRepo = () =>
    ({ record: async (...args: unknown[]) => void recorded.push(args[4]) }) as never;
  const publishAt = new Date(Date.now() + 6 * 3600_000).toISOString();
  const ok = await client.callTool({ name: 'approve_gate', arguments: { id: job.id, publishAt } });
  assert.equal(ok.isError, undefined);
  assert.equal(JSON.parse(firstText(ok as never)).status, 'queued');
  assert.deepEqual(recorded, [{ gate: 'review', publishAt }]);
});

test('presign_upload returns a real presigned URL shape from the fake storage provider', async () => {
  const deps = fakeDeps();
  const client = await connectedClient(deps, ORG_ID);
  const created = await client.callTool({
    name: 'create_job',
    arguments: { projectSlug: 'test-project', manifest: validManifest() },
  });
  const job = JSON.parse(firstText(created as never));

  const result = await client.callTool({
    name: 'presign_upload',
    arguments: { id: job.id, shotId: 's1', filename: 'clip.mp4' },
  });
  const body = JSON.parse(firstText(result as never));
  assert.match(body.url, /^https:\/\/fake-storage\.example\//);
  assert.equal(body.key, `jobs/${job.id}/uploads/s1/clip.mp4`);
});

test('queue_job queues a created job and dispatches it', async () => {
  const deps = fakeDeps();
  const dispatchCalls: Array<[string, string | undefined]> = [];
  deps.dispatcher = { dispatch: async (id, mode) => void dispatchCalls.push([id, mode]) };
  const client = await connectedClient(deps, ORG_ID);
  const created = await client.callTool({
    name: 'create_job',
    arguments: { projectSlug: 'test-project', manifest: validManifest() },
  });
  const job = JSON.parse(firstText(created as never));

  const result = await client.callTool({ name: 'queue_job', arguments: { id: job.id } });
  assert.equal(result.isError, undefined);
  assert.equal(JSON.parse(firstText(result as never)).status, 'queued');
  assert.equal((await deps.jobsRepo.getById(job.id))!.status, 'queued');
  assert.deepEqual(dispatchCalls, [[job.id, undefined]]);
});

test('queue_job refuses a job that is not created/awaiting_assets, same error as the route', async () => {
  const deps = fakeDeps();
  let dispatched = false;
  deps.dispatcher = { dispatch: async () => void (dispatched = true) };
  const client = await connectedClient(deps, ORG_ID);
  const created = await client.callTool({
    name: 'create_job',
    arguments: { projectSlug: 'test-project', manifest: validManifest() },
  });
  const job = JSON.parse(firstText(created as never));
  await deps.jobsRepo.updateStatus(job.id, 'running');

  const result = await client.callTool({ name: 'queue_job', arguments: { id: job.id } });
  assert.equal(result.isError, true);
  assert.equal(firstText(result as never), 'Job is "running", not created/awaiting_assets');
  assert.equal(dispatched, false);
});

test("queue_job on another org's job returns not found and does not dispatch", async () => {
  const deps = fakeDeps();
  let dispatched = false;
  deps.dispatcher = { dispatch: async () => void (dispatched = true) };
  const ownerClient = await connectedClient(deps, ORG_ID);
  const created = await ownerClient.callTool({
    name: 'create_job',
    arguments: { projectSlug: 'test-project', manifest: validManifest() },
  });
  const job = JSON.parse(firstText(created as never));

  const intruderClient = await connectedClient(deps, OTHER_ORG_ID);
  const result = await intruderClient.callTool({ name: 'queue_job', arguments: { id: job.id } });
  assert.equal(result.isError, true);
  assert.equal(firstText(result as never), 'Job not found');
  assert.equal(dispatched, false);
});

function artifact(
  kind: string,
  url: string,
  metadata: Record<string, unknown>,
  created_at: string,
) {
  return {
    id: url,
    org_id: ORG_ID,
    job_id: 'job-1',
    stage_name: 's',
    kind,
    url,
    metadata,
    created_at,
    updated_at: created_at,
  };
}

async function jobWithArtifacts(
  status: JobStatus,
  artifacts: unknown[],
  frameBytes = Buffer.from('jpeg'),
) {
  const deps = fakeDeps();
  const grabbed: Array<{ url: string; atSec?: number; width: number }> = [];
  deps.createArtifactsRepo = () => ({ listForJob: async () => artifacts }) as never;
  deps.reviewMedia = {
    grabFrame: async (url, opts) => {
      grabbed.push({ url, ...opts });
      return frameBytes;
    },
    probeDuration: async () => 60,
  };
  const client = await connectedClient(deps, ORG_ID);
  const created = await client.callTool({
    name: 'create_job',
    arguments: { projectSlug: 'test-project', manifest: validManifest() },
  });
  const job = JSON.parse(firstText(created as never));
  await deps.jobsRepo.updateStatus(job.id, status);
  return { client, job, grabbed };
}

const PROOF_S2 = artifact('assets-proof', 'https://r2/s2.png', { shotId: 's2', page: 5 }, '1');
const PROOF_S3 = artifact('assets-proof', 'https://r2/s3.png', { shotId: 's3', page: 8 }, '2');
const APPROVAL = artifact('gate-approval', '', { gate: 'assets_review' }, '3');
const VIDEO = artifact('video', 'https://r2/fb.mp4', { outputId: 'fb' }, '4');
const POST = artifact(
  'post',
  'https://facebook.com/reel/1',
  { platform: 'facebook', postId: '1' },
  '5',
);

test('get_job includes the media links from its artifacts', async () => {
  const { client, job } = await jobWithArtifacts('delivered', [
    POST,
    VIDEO,
    APPROVAL,
    PROOF_S3,
    PROOF_S2,
  ]);
  const result = await client.callTool({ name: 'get_job', arguments: { id: job.id } });
  assert.deepEqual(JSON.parse(firstText(result as never)).media, {
    videos: [{ outputId: 'fb', url: 'https://r2/fb.mp4' }],
    proofs: [
      { shotId: 's2', url: 'https://r2/s2.png', page: 5 },
      { shotId: 's3', url: 'https://r2/s3.png', page: 8 },
    ],
    posts: [{ platform: 'facebook', url: 'https://facebook.com/reel/1' }],
  });
});

test('get_review_media at assets_review returns each proof as an image', async () => {
  const { client, job, grabbed } = await jobWithArtifacts('awaiting_review:assets_review', [
    PROOF_S2,
    PROOF_S3,
  ]);
  const result = (await client.callTool({
    name: 'get_review_media',
    arguments: { id: job.id },
  })) as {
    content: Array<{ type: string; text?: string; mimeType?: string }>;
  };
  const images = result.content.filter((b) => b.type === 'image');
  assert.equal(images.length, 2);
  assert.equal(images[0]!.mimeType, 'image/jpeg');
  assert.ok(result.content.some((b) => b.text === 'Proof for shot s2, page 5'));
  assert.deepEqual(
    grabbed.map((g) => g.url),
    ['https://r2/s2.png', 'https://r2/s3.png'],
  );
});

test('get_review_media after render returns evenly spaced video frames and the link', async () => {
  const { client, job, grabbed } = await jobWithArtifacts('awaiting_review:final_review', [
    PROOF_S2,
    APPROVAL,
    VIDEO,
  ]);
  const result = (await client.callTool({
    name: 'get_review_media',
    arguments: { id: job.id, frames: 4 },
  })) as { content: Array<{ type: string; text?: string }> };
  assert.equal(result.content.filter((b) => b.type === 'image').length, 4);
  assert.deepEqual(
    grabbed.map((g) => g.atSec),
    [7.5, 22.5, 37.5, 52.5],
  );
  assert.ok(grabbed.every((g) => g.url === 'https://r2/fb.mp4'));
  assert.match(firstText(result as never), /https:\/\/r2\/fb\.mp4/);
});

test('get_review_media reports an unreadable frame as text instead of failing', async () => {
  const { client, job } = await jobWithArtifacts(
    'awaiting_review:assets_review',
    [PROOF_S2],
    Buffer.alloc(0),
  );
  const result = (await client.callTool({
    name: 'get_review_media',
    arguments: { id: job.id },
  })) as {
    isError?: boolean;
    content: Array<{ type: string; text?: string }>;
  };
  assert.equal(result.isError, undefined);
  assert.equal(result.content.filter((b) => b.type === 'image').length, 0);
  assert.ok(
    result.content.some((b) => /could not be read \(https:\/\/r2\/s2\.png\)/.test(b.text ?? '')),
  );
});

test('the server advertises the planned tools plus queue/cancel/delete and get_review_media', async () => {
  const deps = fakeDeps();
  const client = await connectedClient(deps, ORG_ID);
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    'approve_gate',
    'cancel_job',
    'create_job',
    'delete_job',
    'get_job',
    'get_project',
    'get_review_media',
    'list_jobs',
    'list_projects',
    'presign_upload',
    'queue_job',
    'render_dub',
  ]);
});

test("get_job lists its stages' QA warnings", async () => {
  const deps = fakeDeps();
  deps.createJobStagesRepo = () =>
    ({
      listRecent: async () => [],
      listForJob: async () => [
        { stage_name: 'tts', output_id: '', status: 'done', warnings: null },
        {
          stage_name: 'qa',
          output_id: 'fb',
          status: 'done',
          warnings: [
            'voicelessStretch: 1 stretch(es) with no narration over 4s: 33.0–45.4s (12.4s)',
          ],
        },
      ],
    }) as never;
  const client = await connectedClient(deps, ORG_ID);
  const created = await client.callTool({
    name: 'create_job',
    arguments: { projectSlug: 'test-project', manifest: validManifest() },
  });
  const job = JSON.parse(firstText(created as never));
  const result = await client.callTool({ name: 'get_job', arguments: { id: job.id } });
  assert.deepEqual(JSON.parse(firstText(result as never)).warnings, [
    'qa (fb): voicelessStretch: 1 stretch(es) with no narration over 4s: 33.0–45.4s (12.4s)',
  ]);
});

test('create_job dryRun checks the manifest and creates nothing', async () => {
  const deps = fakeDeps();
  const client = await connectedClient(deps, ORG_ID);
  const result = await client.callTool({
    name: 'create_job',
    arguments: { projectSlug: 'test-project', manifest: validManifest(), dryRun: true },
  });
  assert.equal(result.isError, undefined);
  assert.equal(JSON.parse(firstText(result as never)).valid, true);
  assert.deepEqual(await deps.jobsRepo.listByProject(ORG_ID, PROJECT_ID), []);
});

test('create_job dryRun refuses a tactical pitch off the 105 x 68 pitch or out of time order', async () => {
  const deps = fakeDeps();
  const client = await connectedClient(deps, ORG_ID);
  const caseFile = (visual: Record<string, unknown>) => ({
    ...validManifest(),
    template: 'case-file',
    visual: { mode: 'case-file' },
    case_file: { caseId: 'ep0', skin: 'football-archive' },
    shots: [{ id: 's1', voiceover_text: 'Kick-off.', visual }],
  });
  const teams = { home: { color: '#D52B1E' }, away: { color: '#002395' } };
  const dry = (visual: Record<string, unknown>) =>
    client.callTool({
      name: 'create_job',
      arguments: { projectSlug: 'test-project', manifest: caseFile(visual), dryRun: true },
    });

  const ok = await dry({ kind: 'tacticalPitch', teams, ball: { path: [[0, 50, 34]] } });
  assert.equal(ok.isError, undefined, firstText(ok as never));

  const offPitch = await dry({ kind: 'tacticalPitch', teams, ball: { path: [[0, 150, 34]] } });
  assert.equal(offPitch.isError, true);
  assert.match(firstText(offPitch as never), /shots.*visual.*ball.*path/);

  const unsorted = await dry({
    kind: 'tacticalPitch',
    teams,
    ball: {
      path: [
        [1, 50, 34],
        [0.5, 60, 34],
      ],
    },
  });
  assert.equal(unsorted.isError, true);
  assert.match(firstText(unsorted as never), /path times must go up/);
  assert.deepEqual(await deps.jobsRepo.listByProject(ORG_ID, PROJECT_ID), []);
});

test('create_job refuses what the worker would fail on, before any job exists', async () => {
  const deps = fakeDeps();
  const client = await connectedClient(deps, ORG_ID);
  const refused = async (manifest: Record<string, unknown>) => {
    const result = await client.callTool({
      name: 'create_job',
      arguments: { projectSlug: 'test-project', manifest },
    });
    assert.equal(result.isError, true);
    return firstText(result as never);
  };
  // France Aujourd'hui test jobs: an unknown mode, an output nothing
  // publishes, and a platform the project has no target for.
  assert.match(
    await refused({ ...validManifest(), template: 'stills', visual: { mode: 'stills' } }),
    /clips-overlay/,
  );
  assert.match(
    await refused({ ...validManifest(), outputs: ['shorts-916'], publish: ['facebook'] }),
    /unknown output "shorts-916"/,
  );
  assert.match(
    await refused({ ...validManifest(), publish: ['instagram'], outputs: ['fb', 'ig'] }),
    /no publish target for instagram/,
  );
  assert.deepEqual(await deps.jobsRepo.listByProject(ORG_ID, PROJECT_ID), []);
});

test('cancel_job cancels a failed job and one that is rendering, not a delivered one', async () => {
  const deps = fakeDeps();
  const client = await connectedClient(deps, ORG_ID);
  const create = async () =>
    JSON.parse(
      firstText(
        (await client.callTool({
          name: 'create_job',
          arguments: { projectSlug: 'test-project', manifest: validManifest() },
        })) as never,
      ),
    );
  const failed = await create();
  await deps.jobsRepo.updateStatus(failed.id, 'failed');
  const ok = await client.callTool({ name: 'cancel_job', arguments: { id: failed.id } });
  assert.equal(ok.isError, undefined);
  assert.equal((await deps.jobsRepo.getById(failed.id))!.status, 'cancelled');

  // The worker sees the status and stops the render (run-job's own tests).
  const running = await create();
  await deps.jobsRepo.updateStatus(running.id, 'running');
  const stopped = await client.callTool({ name: 'cancel_job', arguments: { id: running.id } });
  assert.equal(stopped.isError, undefined);
  assert.equal((await deps.jobsRepo.getById(running.id))!.status, 'cancelled');

  const delivered = await create();
  await deps.jobsRepo.updateStatus(delivered.id, 'delivered');
  const refused = await client.callTool({ name: 'cancel_job', arguments: { id: delivered.id } });
  assert.equal(refused.isError, true);
  assert.equal((await deps.jobsRepo.getById(delivered.id))!.status, 'delivered');
});

test('delete_job removes a failed job but keeps one that posted', async () => {
  const deps = fakeDeps();
  const deleted: string[] = [];
  (deps.jobsRepo as unknown as { delete: (id: string) => Promise<void> }).delete = async (id) =>
    void deleted.push(id);
  const posted = new Set<string>();
  deps.createArtifactsRepo = () =>
    ({
      listForJob: async (id: string) =>
        posted.has(id) ? [{ kind: 'post', url: 'https://fb/p', metadata: {} }] : [],
    }) as never;
  const client = await connectedClient(deps, ORG_ID);
  const create = async () =>
    JSON.parse(
      firstText(
        (await client.callTool({
          name: 'create_job',
          arguments: { projectSlug: 'test-project', manifest: validManifest() },
        })) as never,
      ),
    );
  const a = await create();
  await deps.jobsRepo.updateStatus(a.id, 'failed');
  assert.equal(
    (await client.callTool({ name: 'delete_job', arguments: { id: a.id } })).isError,
    undefined,
  );

  const b = await create();
  await deps.jobsRepo.updateStatus(b.id, 'failed');
  posted.add(b.id);
  const c = await create();
  await deps.jobsRepo.updateStatus(c.id, 'awaiting_review:final_review');
  for (const id of [b.id, c.id]) {
    assert.equal((await client.callTool({ name: 'delete_job', arguments: { id } })).isError, true);
  }
  assert.deepEqual(deleted, [a.id]);
});

test('get_job shows the stage a running job is on, and one video per output', async () => {
  const deps = fakeDeps();
  deps.createJobStagesRepo = () =>
    ({
      listRecent: async () => [
        { id: 1, stage_name: 'render', message: 'running (fb)', created_at: '2026-12-05T09:50Z' },
      ],
      listForJob: async () => [],
    }) as never;
  deps.createArtifactsRepo = () =>
    ({
      listForJob: async () =>
        ['2026-12-05T09:59Z', '2026-12-05T10:15Z'].map((created_at, i) => ({
          kind: 'video',
          url: `https://r2/fb-${i}.mp4`,
          metadata: { outputId: 'fb' },
          created_at,
        })),
    }) as never;
  const client = await connectedClient(deps, ORG_ID);
  const job = JSON.parse(
    firstText(
      (await client.callTool({
        name: 'create_job',
        arguments: { projectSlug: 'test-project', manifest: validManifest() },
      })) as never,
    ),
  );
  await deps.jobsRepo.updateStatus(job.id, 'running');
  const got = JSON.parse(
    firstText((await client.callTool({ name: 'get_job', arguments: { id: job.id } })) as never),
  );
  assert.deepEqual(got.stage, { name: 'render', message: 'running (fb)', at: '2026-12-05T09:50Z' });
  assert.deepEqual(got.media.videos, [{ outputId: 'fb', url: 'https://r2/fb-1.mp4' }]);
});

test('the create_job examples are valid manifests', () => {
  const description = String(
    (
      createMcpServer(fakeDeps(), ORG_ID) as unknown as {
        _registeredTools: Record<string, { description: string }>;
      }
    )._registeredTools.create_job.description,
  );
  const examples = [...description.matchAll(/Example: (\{.*\})$/gm)].map((m) => JSON.parse(m[1]!));
  assert.equal(examples.length, 2);
  for (const example of examples) {
    const result = Manifest.safeParse(example);
    assert.equal(result.success, true, JSON.stringify(!result.success && result.error.issues));
  }
});

function viManifest(overrides: Record<string, unknown> = {}) {
  return {
    version: '1',
    projectRef: 'VI_2026-12-08_P1_immacolata',
    template: 'clips-overlay',
    visual: { mode: 'clips-overlay' },
    outputs: ['fb'],
    publish: ['facebook'],
    audio: { music: { mode: 'none' } },
    shots: [{ id: 's1', fit: 'clip', source: { url: 'https://drive.google.com/file/d/x/view' } }],
    captions: {
      facebook: "L'IMMACOLATA\n\nOggi si accende l'albero.\n\nImmagini generate con IA.",
      hashtags_facebook: ['#VivereInItalia'],
    },
    ...overrides,
  };
}

test("create_job: a VI job without gates gets the project's final_review", async () => {
  const deps = fakeDeps();
  const client = await connectedClient(deps, ORG_ID);
  const result = await client.callTool({
    name: 'create_job',
    arguments: { projectSlug: 'vivere-in-italia', manifest: viManifest() },
  });
  assert.equal(result.isError, undefined, firstText(result as never));
  assert.deepEqual(JSON.parse(firstText(result as never)).manifest.gates, ['final_review']);
});

test('create_job: gates: [] with publish, an FA ref and a French caption on VI are refused', async () => {
  const deps = fakeDeps();
  const client = await connectedClient(deps, ORG_ID);
  const refused = async (manifest: Record<string, unknown>) => {
    const result = await client.callTool({
      name: 'create_job',
      arguments: { projectSlug: 'vivere-in-italia', manifest, dryRun: true },
    });
    assert.equal(result.isError, true);
    return firstText(result as never);
  };
  assert.match(await refused(viManifest({ gates: [] })), /gates: \[\] with publish/);
  assert.match(
    await refused(viManifest({ projectRef: 'FA_test' })),
    /France Aujourd'hui reference/,
  );
  assert.match(
    await refused(viManifest({ captions: { facebook: 'Un titre\n\nImages générées par IA' } })),
    /images générées par ia/,
  );
  assert.deepEqual(await deps.jobsRepo.listByProject(ORG_ID, 'project-vivere-in-italia'), []);
});

test('create_job: gates: [] is fine for a review-only job, and dryRun may come as a string', async () => {
  const deps = fakeDeps();
  const client = await connectedClient(deps, ORG_ID);
  const result = await client.callTool({
    name: 'create_job',
    arguments: {
      projectSlug: 'vivere-in-italia',
      manifest: viManifest({ gates: [], publish: [] }),
      dryRun: 'true',
    },
  });
  assert.equal(result.isError, undefined, firstText(result as never));
  assert.equal(JSON.parse(firstText(result as never)).valid, true);
  assert.deepEqual(await deps.jobsRepo.listByProject(ORG_ID, 'project-vivere-in-italia'), []);
});

test("get_project reports the page Graph returns for the project's token, never the token", async () => {
  const deps: AppDeps = {
    ...fakeDeps(),
    checkFacebookPage: async (pageRef) => ({
      pageRef,
      configuredPageId: '1149687218219932',
      tokenPageId: '1149687218219932',
      pageName: 'Vivere in Italia',
      tokenValid: true,
      tokenExpiresAt: null,
      scopes: ['pages_manage_posts'],
    }),
  };
  const client = await connectedClient(deps, ORG_ID);
  const result = await client.callTool({
    name: 'get_project',
    arguments: { slug: 'vivere-in-italia' },
  });
  const info = JSON.parse(firstText(result as never));
  assert.equal(info.language, 'it');
  assert.equal(info.timezone, 'Europe/Rome');
  assert.equal(info.label, 'Visualizzazione IA');
  assert.deepEqual(info.defaults, { outputs: ['fb'], gates: ['final_review'] });
  assert.deepEqual(info.facebook, {
    pageId: '1149687218219932',
    pageNameFromGraph: 'Vivere in Italia',
    tokenValid: true,
    tokenExpiresAt: null,
    scopes: ['pages_manage_posts'],
  });

  const list = await client.callTool({ name: 'list_projects', arguments: {} });
  assert.deepEqual(
    JSON.parse(firstText(list as never)).map((p: { slug: string }) => p.slug),
    ['test-project', 'france-aujourdhui', 'vivere-in-italia'],
  );
});

test('render_dub: needs a picture lock, then queues the dub without touching the job; get_job lists dub media', async () => {
  const deps = fakeDeps();
  const client = await connectedClient(deps, ORG_ID);
  const created = await client.callTool({
    name: 'create_job',
    arguments: { projectSlug: 'test-project', manifest: validManifest() },
  });
  const job = JSON.parse(firstText(created as never));

  const refused = await client.callTool({
    name: 'render_dub',
    arguments: { id: job.id, lang: 'es' },
  });
  assert.equal(refused.isError, true);
  assert.match(firstText(refused as never), /no picture lock/);

  const dubs: unknown[] = [];
  deps.dispatcher = {
    dispatch: async () => {
      throw new Error('a dub must not re-dispatch the job');
    },
    dispatchDub: async (p) => void dubs.push(p),
  };
  const row = (kind: string, url: string, metadata: Record<string, unknown>) => ({
    kind,
    url,
    metadata,
    created_at: '2026-12-21T10:00:00Z',
  });
  deps.createArtifactsRepo = () =>
    ({
      listForJob: async () => [
        row('master-timings', 'https://r2/m.json', {}),
        row('video', 'https://r2/yt.mp4', { outputId: 'yt' }),
        row('audio-master', 'https://r2/yt.master-audio.m4a', { outputId: 'yt' }),
        row('captions-srt', 'https://r2/yt.en.srt', { outputId: 'yt', language: 'en' }),
        row('dub-audio', 'https://r2/dub-es.m4a', { lang: 'es' }),
        row('dub-srt', 'https://r2/dub-es.srt', { lang: 'es' }),
      ],
    }) as never;

  const bad = await client.callTool({
    name: 'render_dub',
    arguments: { id: job.id, lang: 'Spanish' },
  });
  assert.equal(bad.isError, true);

  const ok = await client.callTool({
    name: 'render_dub',
    arguments: {
      id: job.id,
      lang: 'es',
      tracks: { s1: 'https://drive.google.com/file/d/abc/view' },
      scripts: { s1: 'Un dato sobre el pulpo.' },
    },
  });
  assert.equal(ok.isError, undefined, firstText(ok as never));
  assert.deepEqual(dubs, [
    {
      jobId: job.id,
      lang: 'es',
      tracks: { s1: 'https://drive.google.com/file/d/abc/view' },
      scripts: { s1: 'Un dato sobre el pulpo.' },
      trimSilence: undefined,
    },
  ]);
  assert.equal((await deps.jobsRepo.getById(job.id))!.status, 'created');

  const got = JSON.parse(
    firstText((await client.callTool({ name: 'get_job', arguments: { id: job.id } })) as never),
  );
  assert.deepEqual(got.media.audio, [
    { kind: 'master', outputId: 'yt', url: 'https://r2/yt.master-audio.m4a' },
    { kind: 'dub', lang: 'es', url: 'https://r2/dub-es.m4a' },
  ]);
  assert.deepEqual(got.media.captions, [
    { outputId: 'yt', lang: 'en', url: 'https://r2/yt.en.srt' },
    { lang: 'es', url: 'https://r2/dub-es.srt' },
  ]);
});
