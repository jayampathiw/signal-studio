import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { checkJobForProject, withDefaultGates } from '@signal-studio/core/project-guards';
import { resolveJob } from '@signal-studio/core/resolve';
import { Manifest, type ProjectT } from '@signal-studio/core/schemas';
import { checkFacebookPage, type FacebookPageCheck } from '@signal-studio/providers/facebook-page';
import { z } from 'zod';

import type { AppDeps } from './app.ts';
import { ApproveError, approveGate } from './approve.ts';
import { cancelJob, deleteJob, queueJob } from './queue.ts';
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
      description: CREATE_JOB_DESCRIPTION,
      inputSchema: {
        projectSlug: z.string().min(1),
        manifest: CreateJobManifest,
        // Some clients send booleans as strings.
        dryRun: z.preprocess(
          (v) => (v === 'true' ? true : v === 'false' ? false : v),
          z.boolean().optional(),
        ),
      },
    },
    async ({ projectSlug, manifest: given, dryRun }) => {
      const project = await deps.projectsRepo.getBySlug(orgId, projectSlug);
      if (!project) {
        return {
          content: [{ type: 'text', text: `No project "${projectSlug}" for this org` }],
          isError: true,
        };
      }
      const targets = new Set((project.config.publishTargets ?? []).map((t) => t.platform));
      const missing = given.publish.filter((p) => !targets.has(p));
      if (missing.length > 0) {
        return {
          content: [
            {
              type: 'text',
              text: `Project "${projectSlug}" has no publish target for ${missing.join(', ')} (it has ${[...targets].join(', ') || 'none'})`,
            },
          ],
          isError: true,
        };
      }
      const gatesGiven = !given.gates.includes(PROJECT_GATES);
      const manifest = gatesGiven ? given : withDefaultGates(given, project.config);
      const others = (await deps.projectsRepo.listByOrg(orgId)).map((p) => p.config);
      const problems = checkJobForProject(manifest, project.config, others, gatesGiven);
      if (problems.length > 0) {
        return {
          content: [{ type: 'text', text: `Not created: ${problems.join('; ')}` }],
          isError: true,
        };
      }
      if (dryRun) {
        return {
          content: [{ type: 'text', text: JSON.stringify({ valid: true, manifest }) }],
        };
      }
      const job = await deps.jobsRepo.create(orgId, project.id, manifest);
      return { content: [{ type: 'text', text: JSON.stringify(job) }] };
    },
  );

  server.registerTool(
    'list_projects',
    {
      title: 'List projects',
      description:
        'List the projects (pages) jobs can be created on: slug, name, language and timezone.',
      inputSchema: {},
    },
    async () => {
      const projects = (await deps.projectsRepo.listByOrg(orgId)).map(({ slug, config }) => ({
        slug,
        displayName: config.displayName,
        language: config.language,
        timezone: config.timezone,
        refPrefix: config.refPrefix,
      }));
      return { content: [{ type: 'text', text: JSON.stringify(projects) }] };
    },
  );

  server.registerTool(
    'get_project',
    {
      title: 'Get project',
      description:
        "A project's page settings and a live check of its Facebook page: the page name Graph returns for its token, whether the token is valid, its expiry and scopes (never the token). Call it before the first job of the day; stop and tell the owner if the page name is wrong, tokenValid is false or facebook.error is set.",
      inputSchema: { slug: z.string().min(1) },
    },
    async ({ slug }) => {
      const project = await deps.projectsRepo.getBySlug(orgId, slug);
      if (!project) {
        return {
          content: [{ type: 'text', text: `No project "${slug}" for this org` }],
          isError: true,
        };
      }
      const info = await projectInfo(project.config, deps.checkFacebookPage ?? cachedPageCheck);
      return { content: [{ type: 'text', text: JSON.stringify(info) }] };
    },
  );

  server.registerTool(
    'get_job',
    {
      title: 'Get job',
      description:
        'Fetch a single job by id. `media` lists its rendered video links (one per output), assets_review proof images and published post links. `warnings` lists what QA flagged without failing the job (e.g. a long stretch with no narration) — mention them to the owner at review. While it runs, `stage` is the latest step (assets, tts, compile, render, qa, publish) and when it started.',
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
      const stage = ['dispatched', 'running'].includes(job.status)
        ? await currentStage(deps, orgId, id)
        : undefined;
      return {
        content: [{ type: 'text', text: JSON.stringify({ ...job, stage, media, warnings }) }],
      };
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
    'render_dub',
    {
      title: 'Render dub',
      description:
        'Make an audio-only dub (e.g. Spanish) of a finished case-file episode for YouTube Studio\'s multi-language audio. The job must have rendered with its own mix (music segments, ambience or SFX), which locks each shot\'s place in the picture. Give one translated narration per narrated shot: upload each with presign_upload (shotId "dub-<lang>", file "<shotId>.wav", .mp3, .m4a or raw .pcm) or pass links in tracks. Each read goes in its shot\'s slot; one up to 12% too long is sped up, anything longer fails with the shots to cut. scripts (translated text per shot) gives the .srt the right spelling. The dub runs on the worker; get_job then lists it under media.audio and media.captions. Upload it by hand in YouTube Studio → Languages → Add language → Dub.',
      inputSchema: {
        id: z.string().min(1),
        lang: z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/, 'a language code such as es, pt or fr'),
        tracks: z.record(z.string(), z.string().url()).optional(),
        scripts: z.record(z.string(), z.string().min(1)).optional(),
        trimSilence: z.boolean().optional(),
      },
    },
    async ({ id, lang, tracks, scripts, trimSilence }) => {
      const job = await deps.jobsRepo.getById(id);
      if (!job || job.org_id !== orgId) {
        return { content: [{ type: 'text', text: 'Job not found' }], isError: true };
      }
      const artifacts = await deps.createArtifactsRepo(orgId).listForJob(id);
      if (!artifacts.some((a) => a.kind === 'master-timings')) {
        return {
          content: [
            {
              type: 'text',
              text: 'This job has no picture lock: only a case-file episode rendered with its own mix (music segments, ambience or SFX) can be dubbed.',
            },
          ],
          isError: true,
        };
      }
      if (!deps.dispatcher.dispatchDub) {
        return {
          content: [{ type: 'text', text: 'Dubs need DISPATCH_MODE=queue or cloudrun.' }],
          isError: true,
        };
      }
      await deps.dispatcher.dispatchDub({ jobId: id, lang, tracks, scripts, trimSilence });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              queued: true,
              jobId: id,
              lang,
              next: 'get_job lists the dub under media.audio (and its .srt under media.captions) once the worker has made it',
            }),
          },
        ],
      };
    },
  );

  server.registerTool(
    'cancel_job',
    {
      title: 'Cancel job',
      description:
        'Cancel a job before it is delivered: created, queued, rendering (the worker stops it within about 15 seconds), waiting for review or a publish time, or failed (stops further retries). Nothing is posted afterwards.',
      inputSchema: { id: z.string().min(1) },
    },
    async ({ id }) => {
      const job = await deps.jobsRepo.getById(id);
      if (!job || job.org_id !== orgId) {
        return { content: [{ type: 'text', text: 'Job not found' }], isError: true };
      }
      const error = await cancelJob(deps, job);
      if (error) return { content: [{ type: 'text', text: error }], isError: true };
      return { content: [{ type: 'text', text: JSON.stringify({ ...job, status: 'cancelled' }) }] };
    },
  );

  server.registerTool(
    'delete_job',
    {
      title: 'Delete job',
      description:
        'Permanently delete a job and its log (e.g. a test or a failed attempt). Only for created, awaiting_assets, failed or cancelled jobs that posted nothing; cancel a waiting job first. Confirm with the owner before deleting.',
      inputSchema: { id: z.string().min(1) },
    },
    async ({ id }) => {
      const job = await deps.jobsRepo.getById(id);
      if (!job || job.org_id !== orgId) {
        return { content: [{ type: 'text', text: 'Job not found' }], isError: true };
      }
      const error = await deleteJob(deps, job);
      if (error) return { content: [{ type: 'text', text: error }], isError: true };
      return { content: [{ type: 'text', text: JSON.stringify({ deleted: id }) }] };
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

// A job that leaves `gates` out is marked during parsing, so create_job can
// tell it from an explicit `gates: []` and give it the project's gates.
const PROJECT_GATES = '__project_gates__';
const CreateJobManifest = z.preprocess(
  (raw) =>
    raw && typeof raw === 'object' && !Array.isArray(raw) && !('gates' in raw)
      ? { ...raw, gates: [PROJECT_GATES] }
      : raw,
  Manifest,
);

async function projectInfo(
  config: ProjectT,
  check: (pageRef: string) => Promise<FacebookPageCheck>,
) {
  const target = config.publishTargets.find((t) => t.platform === 'facebook');
  let facebook: Record<string, unknown> | undefined;
  if (target) {
    const c = await check(target.credentialRef);
    facebook = {
      pageId: c.tokenPageId ?? c.configuredPageId,
      pageNameFromGraph: c.pageName,
      tokenValid: c.tokenValid && !c.error,
      tokenExpiresAt: c.tokenExpiresAt,
      dataAccessExpiresAt: c.dataAccessExpiresAt,
      scopes: c.scopes,
      ...(c.error ? { error: c.error } : {}),
    };
  }
  return {
    slug: config.slug,
    displayName: config.displayName,
    language: config.language,
    timezone: config.timezone,
    refPrefix: config.refPrefix,
    facebook,
    label: config.brand.label,
    disclosure: config.brand.disclosure,
    logo: config.brand.watermark,
    defaults: { outputs: config.defaults.outputs, gates: config.gates },
  };
}

// Graph is asked at most every 10 minutes per page.
const PAGE_CHECK_TTL_MS = 10 * 60 * 1000;
const pageChecks = new Map<string, { at: number; check: Promise<FacebookPageCheck> }>();
function cachedPageCheck(pageRef: string): Promise<FacebookPageCheck> {
  const hit = pageChecks.get(pageRef);
  if (hit && Date.now() - hit.at < PAGE_CHECK_TTL_MS) return hit.check;
  const check = checkFacebookPage(pageRef).catch((err: unknown) => {
    pageChecks.delete(pageRef);
    throw err;
  });
  pageChecks.set(pageRef, { at: Date.now(), check });
  return check;
}

// The latest job_log line: StageRunner logs assets/tts/qa/publish, run-job
// logs compile and render itself.
async function currentStage(deps: AppDeps, orgId: string, jobId: string) {
  const [last] = await deps.createJobStagesRepo(orgId).listRecent(jobId, 1);
  return last ? { name: last.stage_name, message: last.message, at: last.created_at } : undefined;
}

const CREATE_JOB_DESCRIPTION = `Create a render job for a project from a manifest.v1 document; queue_job then starts it. With dryRun: true it only checks the manifest (schema, each template's rules, the project's publish targets) and creates nothing; use it before creating a job you're unsure of.

Fields that trip people up:
- visual.mode picks the template: clips-overlay, case-file, stills-kenburns, shorts-916, compilation, carousel or image-reel. template must name the same one.
- outputs are fb (the Facebook reel), ig or yt. Publishing to facebook needs "fb" in outputs.
- A shot gets its picture or video from source.url (a public link; a Google Drive or Dropbox file shared as "Anyone with the link" works, a folder link doesn't) or from a file uploaded with presign_upload, named in shot.image or shot.clip. Never both. Narration is shot.voiceover_text.

clips-overlay (video clips): overlay_text (the on-screen fact) and end_card are optional. For a finished reel (already edited, e.g. from Grok or Flow) send one shot with source.url and fit "clip", no overlay_text, no voiceover_text and no end_card. The result is the reel with the project's label (top left) and logo (bottom right) added and its loudness set to the project's target, rendered in a minute or two; watermark.logo: false leaves the logo off. Keep audio.music.mode "none" (a music bed sends it through the slower full renderer). Example: {"version":"1","projectRef":"P2","template":"clips-overlay","visual":{"mode":"clips-overlay"},"outputs":["fb"],"publish":["facebook"],"audio":{"music":{"mode":"none"}},"shots":[{"id":"s1","fit":"clip","source":{"url":"https://drive.google.com/file/d/<id>/view?usp=sharing"}}],"captions":{"facebook":"…"}}

shorts-916 (stills with Ken Burns, titles and narration): each shorts916.scenes[].image is the id of a shot with source.url, or a key of shorts916.images (uploaded file names; not links). Example: {"version":"1","projectRef":"P1","template":"shorts-916","visual":{"mode":"shorts-916"},"outputs":["fb"],"publish":["facebook"],"shots":[{"id":"s1","source":{"url":"https://drive.google.com/file/d/<id1>/view?usp=sharing"}},{"id":"s2","source":{"url":"https://drive.google.com/file/d/<id2>/view?usp=sharing"}}],"shorts916":{"output":"fb","scenes":[{"image":"s1","title":"…","vo":"…","target_duration_sec":6},{"image":"s2","vo":"…","target_duration_sec":6}]},"captions":{"facebook":"…"}}

image-reel (the news pages' reels made from still images: on-screen text and music, no narration): one shot per image, in order, each with source.url and its overlay_text. 6 shots make the 34 s reel and 4 shots the 19 s one, with preset scene timings; any other count needs durationSecs on every shot. overlay_text is one or two lines and breaks by itself; "|" forces the break. audio.music.file is a library track, by id or by the file name in the page's music plan; the job fails rather than render silent if it can't be loaded. The label, logo, slow zoom, text shadow and loudness are automatic. Example: {"version":"1","projectRef":"FA_2027-01-02_P1_example","template":"image-reel","visual":{"mode":"image-reel"},"outputs":["fb"],"publish":["facebook"],"audio":{"music":{"file":"Solidarity_Heroes_Soft_Epic_02.mp3"}},"shots":[{"id":"s1","source":{"url":"https://drive.google.com/file/d/<id1>/view?usp=sharing"},"overlay_text":"La charpente était|déjà en feu"},{"id":"s2","source":{"url":"https://drive.google.com/file/d/<id2>/view?usp=sharing"},"overlay_text":"…"},{"id":"s3","source":{"url":"https://drive.google.com/file/d/<id3>/view?usp=sharing"},"overlay_text":"…"},{"id":"s4","source":{"url":"https://drive.google.com/file/d/<id4>/view?usp=sharing"},"overlay_text":"…"}],"captions":{"facebook":"…"}}

Which page: call list_projects for the slugs and get_project to check a page before the day's first job. create_job refuses a job meant for another page: a projectRef with another project's prefix (FA_ on vivere-in-italia, VI_ on france-aujourdhui) or a caption in another project's language.

Review and posting: leave gates out and the job gets the project's gates (e.g. final_review), which stop it at awaiting_review:<gate> once rendered. gates: [] is only accepted with publish: [] (a review-only job). Check it with get_review_media, then approve_gate; its publishAt (e.g. "2026-12-08T18:00:00+01:00") schedules the post, and the job waits at awaiting_publish_time until then.`;
