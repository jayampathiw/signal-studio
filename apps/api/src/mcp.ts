import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { resolveJob } from '@signal-studio/core/resolve';
import { Manifest } from '@signal-studio/core/schemas';
import { z } from 'zod';

import type { AppDeps } from './app.ts';
import { ApproveError, approveGate } from './approve.ts';
import { queueJob } from './queue.ts';
import { buildReviewMedia, ffmpegReviewMedia, summarizeMedia } from './review-media.ts';

/**
 * P4.5 (optional) — the 5 tools the plan asks for (plus `queue_job`, Track P
 * P.1, and `get_review_media`, which `review-media.ts` explains), each a thin wrapper over
 * the exact same `deps` the REST routes in `app.ts` already use (not a
 * second implementation of job-creation/presigning logic). `approve_gate`
 * shares `POST /jobs/:id/approve`'s `approveGate()` and `queue_job` shares
 * `POST /jobs/:id/queue`'s `queueJob()` — "gate" is the plan's
 * name for what the rest of this codebase calls a review gate.
 *
 * One `McpServer` per request (`createMcpServer` is called fresh from the
 * `/mcp` route handler each time), with `orgId` closed over from
 * `combinedAuth` — same per-request-scoping reasoning as
 * `createJobStagesRepo(orgId)` etc. in `AppDeps`. This is why there's no
 * server-side session/tool state here: the Streamable HTTP transport in
 * `app.ts` runs in stateless mode (`sessionIdGenerator: undefined`), which
 * is enough for tool calls that are each a single request/response — no
 * server-initiated push (resources, sampling) is used by any of these 5
 * tools.
 */
export function createMcpServer(deps: AppDeps, orgId: string): McpServer {
  const server = new McpServer({ name: 'signal-studio-engine', version: '0.1.0' });

  server.registerTool(
    'create_job',
    {
      title: 'Create job',
      description: 'Create a new render job for a project from a manifest.v1 document.',
      inputSchema: { projectSlug: z.string().min(1), manifest: Manifest },
    },
    async ({ projectSlug, manifest }) => {
      const project = await deps.projectsRepo.getBySlug(orgId, projectSlug);
      if (!project) {
        return {
          content: [{ type: 'text', text: `No project "${projectSlug}" for this org` }],
          isError: true,
        };
      }
      const job = await deps.jobsRepo.create(orgId, project.id, manifest);
      return { content: [{ type: 'text', text: JSON.stringify(job) }] };
    },
  );

  server.registerTool(
    'get_job',
    {
      title: 'Get job',
      description:
        'Fetch a single job by id. `media` lists its rendered video links, assets_review proof images and published post links. `warnings` lists what QA flagged without failing the job (e.g. a long stretch with no narration) — mention them to the owner at review.',
      inputSchema: { id: z.string().min(1) },
    },
    async ({ id }) => {
      const job = await deps.jobsRepo.getById(id);
      if (!job || job.org_id !== orgId) {
        return { content: [{ type: 'text', text: 'Job not found' }], isError: true };
      }
      const media = summarizeMedia(await deps.createArtifactsRepo(orgId).listForJob(id));
      const warnings = (await deps.createJobStagesRepo(orgId).listForJob(id)).flatMap((s) =>
        (s.warnings ?? []).map(
          (w) => `${s.stage_name}${s.output_id ? ` (${s.output_id})` : ''}: ${w}`,
        ),
      );
      return { content: [{ type: 'text', text: JSON.stringify({ ...job, media, warnings }) }] };
    },
  );

  server.registerTool(
    'list_jobs',
    {
      title: 'List jobs',
      description: 'List jobs for a project, by project slug.',
      inputSchema: { projectSlug: z.string().min(1) },
    },
    async ({ projectSlug }) => {
      const project = await deps.projectsRepo.getBySlug(orgId, projectSlug);
      if (!project) {
        return {
          content: [{ type: 'text', text: `No project "${projectSlug}" for this org` }],
          isError: true,
        };
      }
      const jobs = await deps.jobsRepo.listByProject(orgId, project.id);
      return { content: [{ type: 'text', text: JSON.stringify(jobs) }] };
    },
  );

  server.registerTool(
    'queue_job',
    {
      title: 'Queue job',
      description:
        'Start rendering a job created with create_job (status created or awaiting_assets). The job moves to queued and the worker picks it up; poll get_job for progress.',
      inputSchema: { id: z.string().min(1) },
    },
    async ({ id }) => {
      const job = await deps.jobsRepo.getById(id);
      if (!job || job.org_id !== orgId) {
        return { content: [{ type: 'text', text: 'Job not found' }], isError: true };
      }
      const error = await queueJob(deps, job);
      if (error) return { content: [{ type: 'text', text: error }], isError: true };
      return { content: [{ type: 'text', text: JSON.stringify({ ...job, status: 'queued' }) }] };
    },
  );

  server.registerTool(
    'approve_gate',
    {
      title: 'Approve review gate',
      description:
        'Approve the review gate a job is waiting on. Moves it to the next gate, or publishes the already-rendered video (status queued), or marks it delivered when there is nothing to publish. On the last gate, optional `publishAt` (ISO 8601 with a timezone offset, 15 minutes to 29 days ahead) schedules the post instead of posting now (a Facebook reel waits at status awaiting_publish_time with nothing sent to Facebook, and the engine uploads and publishes it within about a minute of that time); without it the post goes live immediately.',
      inputSchema: { id: z.string().min(1), publishAt: z.string().min(1).optional() },
    },
    async ({ id, publishAt }) => {
      const job = await deps.jobsRepo.getById(id);
      if (!job || job.org_id !== orgId) {
        return { content: [{ type: 'text', text: 'Job not found' }], isError: true };
      }
      if (!job.status.startsWith('awaiting_review:')) {
        return {
          content: [{ type: 'text', text: `Job is "${job.status}", not awaiting review` }],
          isError: true,
        };
      }
      try {
        const status = await approveGate(deps, job, { publishAt });
        return { content: [{ type: 'text', text: JSON.stringify({ ...job, status }) }] };
      } catch (err) {
        if (!(err instanceof ApproveError)) throw err;
        return { content: [{ type: 'text', text: err.message }], isError: true };
      }
    },
  );

  server.registerTool(
    'get_review_media',
    {
      title: 'Get review media',
      description:
        "Show a job's review images. At assets_review: each shot's proof (the fetched page with its highlight boxes). After render: evenly spaced frames from the video, plus the video link — give the owner that link to watch it with sound. Use this before asking the owner to approve a gate; never approve on their behalf.",
      inputSchema: { id: z.string().min(1), frames: z.number().int().min(1).max(12).default(6) },
    },
    async ({ id, frames }) => {
      const job = await deps.jobsRepo.getById(id);
      if (!job || job.org_id !== orgId) {
        return { content: [{ type: 'text', text: 'Job not found' }], isError: true };
      }
      const media = summarizeMedia(await deps.createArtifactsRepo(orgId).listForJob(id));
      const content = await buildReviewMedia(
        deps.reviewMedia ?? ffmpegReviewMedia,
        job.status,
        media,
        frames,
      );
      return { content };
    },
  );

  server.registerTool(
    'presign_upload',
    {
      title: 'Presign upload',
      description:
        'Get a presigned upload URL for a shot asset on a job. If you can\'t reach the URL it returns, put a public link to the file in the shot\'s source.url instead — a Google Drive or Dropbox share link works when shared as "Anyone with the link".',
      inputSchema: {
        id: z.string().min(1),
        shotId: z.string().min(1),
        filename: z.string().min(1),
      },
    },
    async ({ id, shotId, filename }) => {
      const job = await deps.jobsRepo.getById(id);
      if (!job || job.org_id !== orgId) {
        return { content: [{ type: 'text', text: 'Job not found' }], isError: true };
      }
      const project = await deps.projectsRepo.getById(job.project_id);
      if (!project) {
        return { content: [{ type: 'text', text: 'Job not found' }], isError: true };
      }
      const resolvedJob = resolveJob(project.config, job.manifest);
      const storage = deps.createStorage(resolvedJob.providers.storage);
      const key = `jobs/${id}/uploads/${shotId}/${filename}`;
      const url = await storage.presignUpload(key);
      return { content: [{ type: 'text', text: JSON.stringify({ url, key }) }] };
    },
  );

  return server;
}
