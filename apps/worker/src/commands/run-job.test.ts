import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

import { Manifest, type TimelineT } from '@signal-studio/core/schemas';
import { compile as compileCarousel } from '@signal-studio/template-carousel/compile';
import { compile as compileCaseFile } from '@signal-studio/template-case-file/compile';
import { compile as compileClipsOverlay } from '@signal-studio/template-clips-overlay/compile';
import { compile as compileCompilation } from '@signal-studio/template-compilation/compile';
import { compile as compileImageReel } from '@signal-studio/template-image-reel/compile';
import { compile as compileShorts916 } from '@signal-studio/template-shorts-916/compile';
import { compile as compileStillsKenburns } from '@signal-studio/template-stills-kenburns/compile';
import { parseShotlistText as parseShotlistV2 } from '@signal-studio/template-stills-kenburns/parsers/parse-shotlist-v2';

import {
  coverTimeSec,
  fitsReel,
  JobCancelledError,
  runJob,
  withYoutubeExtras,
  type RunJobDeps,
} from './run-job.ts';
import { createLogger } from '../logger.ts';

const execFileAsync = promisify(execFile);

async function makeSyntheticClip(outFile: string, durationS = 2): Promise<void> {
  await execFileAsync('ffmpeg', [
    '-y',
    '-f',
    'lavfi',
    '-i',
    `testsrc2=size=640x480:rate=24:duration=${durationS}`,
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=440:duration=${durationS}`,
    '-shortest',
    outFile,
  ]);
}

function baseManifest(overrides: Record<string, unknown> = {}) {
  return {
    version: '1',
    projectRef: 'test-project',
    template: 'clips-overlay',
    visual: { mode: 'clips-overlay' },
    shots: [
      {
        id: 's1',
        clip: 's1.mp4',
        overlay_text: 'A fact',
        overlay_out_s: 1.5,
        voiceover_text: 'A fact about testing.',
        audio: { strip_native_audio: false, keep_native_sfx: true },
      },
    ],
    end_card: { subject: 'Test subject', disclosure: 'AI visualisation' },
    audio: { voice: 'bm_george', speed: 1 },
    outputs: ['fb'],
    gates: [],
    publish: [],
    captions: { facebook: 'FB body', hashtags_facebook: [] },
    ...overrides,
  };
}

const baseProject = {
  slug: 'test-project',
  orgId: 'org-test',
  defaults: { template: 'clips-overlay', voice: 'bm_george', speed: 1, outputs: ['fb'] },
  gates: [],
  publishTargets: [{ platform: 'facebook', credentialRef: 'TEST' }],
  providers: {
    tts: 'kokoro-js',
    captions: 'whisper',
    image: 'fal',
    storage: 'local',
    publish: 'facebook',
  },
  qa: { targetLufs: -14, maxTruePeakDb: -1.0, visionCheck: false },
};

type FakeDeps = RunJobDeps & {
  statusUpdates: string[];
  failures: Array<{ stage: string; error: string; retryable: boolean }>;
  artifacts: Array<{ kind: string; url: string }>;
  publishCalls: Array<{
    platform: string;
    pageRef: string;
    video: string;
    caption: string;
    scheduleAt?: string;
    reel?: boolean;
    aiDisclosure?: boolean;
  }>;
};

function fakeDeps(clipPath: string, manifestOverrides: Record<string, unknown> = {}): FakeDeps {
  const statusUpdates: string[] = [];
  const failures: Array<{ stage: string; error: string; retryable: boolean }> = [];
  const artifacts: Array<{ kind: string; url: string }> = [];
  const publishCalls: FakeDeps['publishCalls'] = [];
  const stageStore = new Map<
    string,
    { hash: string; status: 'done' | 'failed'; outputs?: unknown }
  >();
  const qaMeasurements = new Map<
    string,
    {
      durationSec: number;
      width: number;
      height: number;
      fps: number;
      integratedLufs: number;
      truePeakDb: number;
    }
  >();

  return {
    jobsRepo: {
      async getById() {
        return {
          id: 'job-1',
          org_id: 'org-test',
          project_id: 'proj-1',
          manifest: Manifest.parse(baseManifest(manifestOverrides)),
          status: 'created',
          created_at: '',
          updated_at: '',
        };
      },
      async updateStatus(_id: string, status: string) {
        statusUpdates.push(status);
      },
      async updateStatusIf(_id: string, _from: string, status: string) {
        statusUpdates.push(status);
        return true;
      },
      async markFailed(_id: string, failure: { stage: string; error: string; retryable: boolean }) {
        statusUpdates.push('failed');
        failures.push(failure);
      },
    } as never,
    projectsRepo: {
      async getById() {
        return { id: 'proj-1', org_id: 'org-test', slug: 'test-project', config: baseProject };
      },
    } as never,
    createArtifactsRepo: () =>
      ({
        async record(_jobId: string, _stage: string, kind: string, url: string) {
          artifacts.push({ kind, url });
        },
        async listForJob() {
          return [];
        },
      }) as never,
    createStageStore: () =>
      ({
        async getLastRun(_jobId: string, stageName: string, outputId?: string) {
          return stageStore.get(`${stageName}:${outputId ?? ''}`) ?? null;
        },
        async recordStart() {},
        async recordEnd(_jobId: string, stageName: string, result: never, outputId?: string) {
          stageStore.set(`${stageName}:${outputId ?? ''}`, result);
        },
        async log() {},
      }) as never,
    createStorage: () =>
      ({
        async signedUrl(key: string) {
          return `https://fake-storage.test/${key}`;
        },
        async put({ localPath, key }: { localPath: string; key: string }) {
          void localPath;
          return { url: `https://fake-storage.test/${key}` };
        },
        async presignUpload(key: string) {
          return `https://fake-storage.test/${key}`;
        },
      }) as never,
    synthesise: async ({ text }: { text: string }) => {
      void text;
      const wavPath = path.join(os.tmpdir(), `fake-vo-${Date.now()}.wav`);
      await writeFile(wavPath, 'fake-wav-bytes');
      return { wavPath, durationSec: 1.8 };
    },
    compileClipsOverlay,
    compileCaseFile: () => {
      throw new Error('compileCaseFile: not exercised by these clips-overlay tests');
    },
    compileStillsKenburns: () => {
      throw new Error('compileStillsKenburns: not exercised by these clips-overlay tests');
    },
    compileShorts916: () => {
      throw new Error('compileShorts916: not exercised by these clips-overlay tests');
    },
    compileCompilation: () => {
      throw new Error('compileCompilation: not exercised by these clips-overlay tests');
    },
    compileCarousel: () => {
      throw new Error('compileCarousel: not exercised by these clips-overlay tests');
    },
    renderCarouselStills: () => {
      throw new Error('renderCarouselStills: not exercised by these clips-overlay tests');
    },
    createCarouselPublishProviderFor: () => {
      throw new Error(
        'createCarouselPublishProviderFor: not exercised by these clips-overlay tests',
      );
    },
    parseShotlistV2: () => {
      throw new Error('parseShotlistV2: not exercised by these clips-overlay tests');
    },
    render: async (timeline, opts) => {
      await mkdir(opts.outputDir, { recursive: true });
      const outputPath = path.join(opts.outputDir, `${timeline.contentId}.mp4`);
      await writeFile(outputPath, 'fake-mp4-bytes');
      // Fed to the fake `measureVideo`/`detectBlackFrames` below, keyed by
      // this exact path — the fake render's own `timeline` is the only
      // place that knows what a real ffprobe measurement of its (fake)
      // output "should" say, since nothing here actually renders pixels.
      qaMeasurements.set(outputPath, {
        durationSec:
          timeline.scenes.reduce((sum, s) => sum + s.durationSecs, 0) +
          (timeline.cta?.durationSecs ?? 0),
        width: 1080,
        height: 1920,
        fps: 30,
        integratedLufs: -14,
        truePeakDb: -3,
      });
      return outputPath;
    },
    createPublishProviderFor: (platform: string) =>
      ({
        async post(args: { pageRef: string; video: string; caption: string }) {
          publishCalls.push({ platform, ...args });
          return { postId: 'p1', url: 'https://facebook.com/p1' };
        },
      }) as never,
    measureVideo: async (localPath: string) => {
      const m = qaMeasurements.get(localPath);
      if (!m) throw new Error(`no fake qa measurement recorded for ${localPath}`);
      return m;
    },
    detectBlackFrames: async () => [],
    fetchFn: (async () => {
      const bytes = await readFile(clipPath);
      return new Response(bytes, { status: 200 });
    }) as unknown as typeof fetch,
    statusUpdates,
    failures,
    artifacts,
    publishCalls,
  };
}

test('runJob: publishes to facebook and delivers when publish[] is set and there are no gates', async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'run-job-test-'));
  try {
    const clipPath = path.join(workDir, 's1.mp4');
    await makeSyntheticClip(clipPath);

    const deps = fakeDeps(clipPath, { publish: ['facebook'] });

    await runJob({ jobId: 'job-1' }, deps, createLogger({ level: 'error' }));

    assert.deepEqual(deps.statusUpdates, ['queued', 'dispatched', 'running', 'delivered']);
    assert.equal(deps.publishCalls.length, 1);
    assert.equal(deps.publishCalls[0].platform, 'facebook');
    assert.equal(deps.publishCalls[0].pageRef, 'TEST');
    // Manifest.parse() defaults `disclosure: true`, so the publish stage's
    // buildCaption() correctly appends end_card.disclosure — this is real
    // caption-building behavior, not a test fixture bug.
    assert.equal(deps.publishCalls[0].caption, 'FB body\n\nAI visualisation');
    assert.ok(deps.publishCalls[0].video.includes('rendered/fb.mp4'));

    const publishArtifact = deps.artifacts.find((a) => a.kind === 'post');
    assert.ok(publishArtifact, 'expected a publish artifact to be recorded');
    assert.equal(publishArtifact?.url, 'https://facebook.com/p1');
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('runJob: does not publish when the job has gates, even if publish[] is set', async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'run-job-test-'));
  try {
    const clipPath = path.join(workDir, 's1.mp4');
    await makeSyntheticClip(clipPath);

    const deps = fakeDeps(clipPath, { publish: ['facebook'], gates: ['image-quality'] });

    await runJob({ jobId: 'job-1' }, deps, createLogger({ level: 'error' }));

    assert.deepEqual(deps.statusUpdates, [
      'queued',
      'dispatched',
      'running',
      'awaiting_review:image-quality',
    ]);
    assert.equal(deps.publishCalls.length, 0);
    assert.equal(
      deps.artifacts.find((a) => a.kind === 'post'),
      undefined,
    );
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('runJob: skips publish entirely when publish[] is empty', async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'run-job-test-'));
  try {
    const clipPath = path.join(workDir, 's1.mp4');
    await makeSyntheticClip(clipPath);

    const deps = fakeDeps(clipPath);

    await runJob({ jobId: 'job-1' }, deps, createLogger({ level: 'error' }));

    assert.deepEqual(deps.statusUpdates, ['queued', 'dispatched', 'running', 'delivered']);
    assert.equal(deps.publishCalls.length, 0);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('runJob: a qa stage failure marks the job failed and blocks publish', async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'run-job-test-'));
  try {
    const clipPath = path.join(workDir, 's1.mp4');
    await makeSyntheticClip(clipPath);

    const deps = fakeDeps(clipPath, { publish: ['facebook'] });
    // Real render duration is correct; simulate a real render/measurement
    // mismatch (e.g. a truncated file) by reporting a wildly wrong duration.
    deps.measureVideo = async () => ({
      durationSec: 0.1,
      width: 1080,
      height: 1920,
      fps: 30,
      integratedLufs: -14,
      truePeakDb: -3,
    });

    await assert.rejects(
      () => runJob({ jobId: 'job-1' }, deps, createLogger({ level: 'error' })),
      /qa stage failed.*duration/,
    );

    assert.deepEqual(deps.statusUpdates, ['queued', 'dispatched', 'running', 'failed']);
    assert.equal(deps.publishCalls.length, 0);
    assert.equal(deps.failures.length, 1);
    assert.equal(deps.failures[0].stage, 'qa');
    assert.equal(deps.failures[0].retryable, false);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('runJob: case-file handler compiles, renders, and delivers using the real compileCaseFile(), fetching a source.url shot', async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'run-job-case-file-test-'));
  try {
    const imagePath = path.join(workDir, 'doc1.png');
    await writeFile(imagePath, 'fake-image-bytes');

    const manifest = Manifest.parse({
      version: '1',
      projectRef: 'test-project',
      template: 'case-file',
      visual: { mode: 'case-file' },
      shots: [
        {
          id: 's1',
          image: 'doc1.png',
          voiceover_text: 'This is a real narration line for the case file.',
          text: 'Fallback caption text.',
        },
        {
          id: 's3',
          source: { url: 'https://example.com/docs/ruling-page.png' },
          voiceover_text: 'A page fetched from a link, not uploaded.',
        },
        {
          id: 's2',
          durationSecs: 4.5,
          visual: { kind: 'counter', value: 180, suffix: ' DAYS', label: 'TO FILE AN APPEAL' },
        },
        // Stock footage from a link (job 4e8b820c's Pexels clips).
        { id: 's4', source: { url: 'https://stock.test/download/video/1/' }, durationSecs: 3 },
      ],
      case_file: { caseId: 'test-case', aspectRatio: '16:9' },
      outputs: ['fb'],
      gates: [],
      publish: [],
      captions: {},
      audio: { voice: 'bm_george', speed: 1 },
    });

    const qaMeasurements = new Map<
      string,
      {
        durationSec: number;
        width: number;
        height: number;
        fps: number;
        integratedLufs: number;
        truePeakDb: number;
      }
    >();
    const statusUpdates: string[] = [];
    const failures: Array<{ stage: string; error: string; retryable: boolean }> = [];
    const renderedTimelines: Array<{ scenes: Array<Record<string, unknown>> }> = [];
    const storedKeys = new Set<string>();
    let sourceFetches = 0;
    const transcribed: string[] = [];
    const coverFrames: Array<{ atSec: number; file: string }> = [];
    const stageStore = new Map<
      string,
      { hash: string; status: 'done' | 'failed'; outputs?: unknown }
    >();

    const deps: RunJobDeps = {
      jobsRepo: {
        async getById() {
          return {
            id: 'job-1',
            org_id: 'org-test',
            project_id: 'proj-1',
            manifest,
            status: 'created',
            created_at: '',
            updated_at: '',
          };
        },
        async updateStatus(_id: string, status: string) {
          statusUpdates.push(status);
        },
        async updateStatusIf(_id: string, _from: string, status: string) {
          statusUpdates.push(status);
          return true;
        },
        async markFailed(
          _id: string,
          failure: { stage: string; error: string; retryable: boolean },
        ) {
          statusUpdates.push('failed');
          failures.push(failure);
        },
      } as never,
      projectsRepo: {
        async getById() {
          return {
            id: 'proj-1',
            org_id: 'org-test',
            slug: 'test-project',
            config: {
              slug: 'test-project',
              orgId: 'org-test',
              defaults: { template: 'case-file', voice: 'bm_george', speed: 1, outputs: ['fb'] },
              gates: [],
              publishTargets: [],
              providers: {
                tts: 'kokoro-js',
                captions: 'whisper',
                image: 'fal',
                storage: 'local',
                publish: 'facebook',
              },
              qa: { targetLufs: -14, maxTruePeakDb: -1.0, visionCheck: false },
            },
          };
        },
      } as never,
      createArtifactsRepo: () =>
        ({
          async record() {},
          async listForJob() {
            return [];
          },
        }) as never,
      createStageStore: () =>
        ({
          async getLastRun(_jobId: string, stageName: string, outputId?: string) {
            return stageStore.get(`${stageName}:${outputId ?? ''}`) ?? null;
          },
          async recordStart() {},
          async recordEnd(_jobId: string, stageName: string, result: never, outputId?: string) {
            stageStore.set(`${stageName}:${outputId ?? ''}`, result);
          },
          async log() {},
        }) as never,
      createStorage: () =>
        ({
          async signedUrl(key: string) {
            return `https://fake-storage.test/${key}`;
          },
          async put({ key }: { localPath: string; key: string }) {
            storedKeys.add(key);
            return { url: `https://fake-storage.test/${key}` };
          },
          async presignUpload(key: string) {
            return `https://fake-storage.test/${key}`;
          },
        }) as never,
      synthesise: async ({ text }: { text: string }) => {
        void text;
        const wavPath = path.join(os.tmpdir(), `fake-vo-${Date.now()}.wav`);
        await writeFile(wavPath, 'fake-wav-bytes');
        return { wavPath, durationSec: 3.0 };
      },
      wordTimings: async ({ wavPath, hintText }) => {
        transcribed.push(path.basename(wavPath));
        if (wavPath.endsWith('s3.wav')) throw new Error('whisper crashed');
        assert.equal(hintText, 'This is a real narration line for the case file.');
        return [
          { text: 'This', start: 0.1, end: 0.3 },
          { text: 'is', start: 0.3, end: 0.4 },
        ];
      },
      compileClipsOverlay: () => {
        throw new Error('compileClipsOverlay: not exercised by this case-file test');
      },
      compileCaseFile,
      compileStillsKenburns: () => {
        throw new Error('compileStillsKenburns: not exercised by this case-file test');
      },
      compileShorts916: () => {
        throw new Error('compileShorts916: not exercised by this case-file test');
      },
      compileCompilation: () => {
        throw new Error('compileCompilation: not exercised by this case-file test');
      },
      compileCarousel: () => {
        throw new Error('compileCarousel: not exercised by this case-file test');
      },
      renderCarouselStills: () => {
        throw new Error('renderCarouselStills: not exercised by this case-file test');
      },
      createCarouselPublishProviderFor: () => {
        throw new Error('createCarouselPublishProviderFor: not exercised by this case-file test');
      },
      parseShotlistV2: () => {
        throw new Error('parseShotlistV2: not exercised by this case-file test');
      },
      render: async (timeline, opts) => {
        await mkdir(opts.outputDir, { recursive: true });
        const outputPath = path.join(opts.outputDir, `${timeline.contentId}.mp4`);
        await writeFile(outputPath, 'fake-mp4-bytes');
        renderedTimelines.push(timeline as never);
        qaMeasurements.set(outputPath, {
          // case-file's real CaseFile.tsx adds a fixed 2.5s outro card
          // whenever caseMeta.showOutro is set (the default) — matches
          // run-job.ts's own real "expected duration" fix for the same gap.
          durationSec:
            timeline.scenes.reduce((sum, s) => sum + s.durationSecs, 0) +
            (timeline.caseMeta?.showOutro !== false ? 2.5 : 0),
          width: 1920,
          height: 1080,
          fps: 30,
          integratedLufs: -14,
          truePeakDb: -3,
        });
        return outputPath;
      },
      createPublishProviderFor: () =>
        ({
          async post() {
            return { postId: 'x' };
          },
        }) as never,
      measureVideo: async (localPath: string) => {
        const m = qaMeasurements.get(localPath);
        if (!m) throw new Error(`no fake qa measurement recorded for ${localPath}`);
        return m;
      },
      detectBlackFrames: async () => [],
      firstFrameLuma: async () => 58,
      extractFrame: async (_localPath, atSec, outPath) => {
        coverFrames.push({ atSec, file: path.basename(outPath) });
      },
      fetchFn: (async (url: string) => {
        const bytes = await readFile(imagePath);
        if (url === 'https://example.com/docs/ruling-page.png') {
          sourceFetches++;
          return new Response(bytes, { status: 200, headers: { 'content-type': 'image/png' } });
        }
        if (url === 'https://stock.test/download/video/1/') {
          return new Response('fake-mp4', {
            status: 200,
            headers: { 'content-type': 'video/mp4' },
          });
        }
        const key = new URL(url).pathname.replace(/^\//, '');
        if (key.includes('/source-') && !storedKeys.has(key)) {
          return new Response(null, { status: 404 });
        }
        return new Response(bytes, { status: 200 });
      }) as unknown as typeof fetch,
    };

    await runJob({ jobId: 'job-1' }, deps, createLogger({ level: 'error' }));

    assert.deepEqual(statusUpdates, ['queued', 'dispatched', 'running', 'delivered']);
    // The cover: the hook frame 2s in (or mid first scene), stored beside the video.
    const firstSceneSecs = renderedTimelines[0]!.scenes[0]!.durationSecs as number;
    assert.deepEqual(coverFrames, [
      { atSec: Math.min(2, firstSceneSecs / 2), file: 'fb-cover.jpg' },
    ]);
    assert.ok(storedKeys.has('jobs/job-1/rendered/fb-cover.jpg'));
    // Track P (P.2): the `source.url` shot was fetched once, stored under the
    // job's uploads, and rendered from that local copy like an upload.
    assert.equal(sourceFetches, 1);
    const [sourceKey] = [...storedKeys].filter((k) => k.includes('/s3/source-'));
    assert.match(sourceKey!, /^jobs\/job-1\/uploads\/s3\/source-[0-9a-f]{12}\.png$/);
    const sourcedScene = renderedTimelines[0]!.scenes[1]! as {
      source?: { localPath: string };
    };
    assert.ok(sourcedScene.source?.localPath.endsWith(path.basename(sourceKey!)));
    // On-video captions: s1 shows its script, timed by Whisper's two words and
    // spread over the rest of its audio; s3's transcription failed, so its
    // narration is spread evenly over its 3s of audio instead.
    assert.deepEqual(transcribed, ['s1.wav', 's3.wav']);
    const [s1Scene, s3Scene] = renderedTimelines[0]!.scenes as Array<{
      captionText?: string;
      words?: Array<{ text: string; start: number; end: number }>;
    }>;
    assert.equal(s1Scene!.captionText, 'This is a real narration line for the case file.');
    assert.equal(s1Scene!.words![1]!.start, 0.3);
    assert.equal(s1Scene!.words![9]!.end, 3);
    assert.equal(s3Scene!.captionText, 'A page fetched from a link, not uploaded.');
    assert.equal(s3Scene!.words!.length, 8);
    assert.equal(s3Scene!.words![7]!.end, 3);
    const silentScene = renderedTimelines[0]!.scenes[2]!;
    assert.equal(silentScene.durationSecs, 4.5);
    assert.equal(silentScene.words, undefined);
    assert.deepEqual(silentScene.visual, {
      kind: 'counter',
      value: 180,
      suffix: ' DAYS',
      label: 'TO FILE AN APPEAL',
    });
    const stockScene = renderedTimelines[0]!.scenes[3]! as {
      source?: { localPath: string; type: string };
    };
    assert.equal(stockScene.source?.type, 'video');
    assert.match(stockScene.source!.localPath, /images\/source-[0-9a-f]{12}\.mp4$/);
    // Track F opt-in: no segments, ambience or SFX, so the picture keeps its
    // own audio exactly as before (no muted render, no episode mix).
    const plain = renderedTimelines[0] as unknown as TimelineT;
    assert.equal(plain.audioMix, undefined);
    assert.equal(plain.muted, undefined);
    assert.equal(plain.loudnorm, undefined);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('runJob: a case-file episode with music segments, ambience and SFX renders muted and stores its master audio', async () => {
  const manifest = Manifest.parse({
    version: '1',
    projectRef: 'UFA_ep0',
    template: 'case-file',
    visual: { mode: 'case-file' },
    case_file: { caseId: 'ep0', skin: 'football-archive' },
    shots: [
      { id: 'a', voiceover_text: 'Kick-off in Asuncion.', durationSecs: 2 },
      {
        id: 'b',
        voiceover_text: 'Then the whistle.',
        sfx: [{ key: 'ref_whistle', atSec: 1.5 }],
        ai_label: true,
      },
      {
        id: 'c',
        voiceover_text: 'And the silence after.',
        narration: 'c-ai-studio.wav',
        visual: {
          kind: 'tacticalPitch',
          teams: { home: { color: '#D52B1E' }, away: { color: '#002395' } },
          arrows: [{ from: [50, 30], to: [80, 34] }],
        },
      },
    ],
    audio: {
      voice: 'bm_george',
      music: {
        segments: [
          { fromShotId: 'a', toShotId: 'b', kit: 'tension' },
          { fromShotId: 'c', toShotId: 'c', file: 'https://cdn.test/reflective.mp3', gain_db: -20 },
        ],
      },
      ambience: { key: 'stadium_hum' },
    },
    outputs: ['yt'],
    captions_burned: { yt: false },
    captions_export_srt: true,
  });
  const rendered: TimelineT[] = [];
  const stored: string[] = [];
  const records: Array<{ kind: string; meta: unknown }> = [];
  const kitRequests: string[][] = [];
  const synthesised: string[] = [];
  const stageRuns = new Map<string, unknown>();
  const savedJson: Record<string, string> = {};
  // A real (tiny) WAV for shot c's supplied narration.
  const narrationWav = path.join(os.tmpdir(), `ufa-narration-${Date.now()}.wav`);
  await promisify(execFile)('ffmpeg', [
    '-y',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=300:duration=1',
    '-ar',
    '24000',
    narrationWav,
  ]);
  const project = {
    slug: 'ufa',
    orgId: 'org',
    defaults: { template: 'case-file', voice: 'bm_george', speed: 1, outputs: ['yt'] },
    gates: [],
    publishTargets: [],
    providers: {
      tts: 'kokoro-js',
      captions: 'whisper',
      image: 'fal',
      storage: 'local',
      publish: 'youtube',
    },
    qa: { targetLufs: -14, maxTruePeakDb: -1, visionCheck: false, lufsTolerance: 1 },
  };
  const deps = {
    jobsRepo: {
      getById: async () => ({
        id: 'job-9',
        org_id: 'org',
        project_id: 'p',
        manifest,
        status: 'created',
      }),
      updateStatus: async () => {},
      updateStatusIf: async () => true,
      markFailed: async (_id: string, f: { error: string }) => {
        throw new Error(`unexpected failure: ${f.error}`);
      },
    },
    projectsRepo: {
      getById: async () => ({ id: 'p', org_id: 'org', slug: 'ufa', config: project }),
    },
    createArtifactsRepo: () => ({
      record: async (_j: string, _s: string, kind: string, _u: string, meta: unknown) => {
        records.push({ kind, meta });
      },
      listForJob: async () => [],
    }),
    createStageStore: () => ({
      getLastRun: async (_j: string, stage: string, out?: string) =>
        stageRuns.get(`${stage}:${out ?? ''}`) ?? null,
      recordStart: async () => {},
      recordEnd: async (_j: string, stage: string, result: never, out?: string) =>
        void stageRuns.set(`${stage}:${out ?? ''}`, result),
      log: async () => {},
    }),
    createStorage: () => ({
      signedUrl: async (key: string) => `https://storage.test/${key}`,
      put: async ({ key, localPath }: { key: string; localPath: string }) => {
        stored.push(key);
        if (key.endsWith('.json')) savedJson[key] = await readFile(localPath, 'utf8');
        return { url: `https://storage.test/${key}` };
      },
    }),
    synthesise: async ({ text }: { text: string }) => {
      synthesised.push(text);
      const wavPath = path.join(os.tmpdir(), `ufa-vo-${Math.random()}.wav`);
      await writeFile(wavPath, 'wav');
      return { wavPath, durationSec: 3 };
    },
    fetchKitFiles: async (keys: string[], dir: string) => {
      kitRequests.push(keys);
      return Object.fromEntries(keys.map((k) => [k, path.join(dir, `kit_${k}.mp3`)]));
    },
    measureLufs: async (file: string) => (file.includes('tension') ? -16 : -30),
    audioDurationSec: async (file: string) => (file.endsWith('c.wav') ? 2.4 : 3),
    fetchFn: (async (url: string) =>
      url.includes('/uploads/c/c-ai-studio.wav')
        ? new Response(await readFile(narrationWav))
        : new Response('mp3-bytes')) as unknown as typeof fetch,
    compileCaseFile,
    render: async (timeline: TimelineT, opts: { outputDir: string }) => {
      await mkdir(opts.outputDir, { recursive: true });
      const out = path.join(opts.outputDir, `${timeline.contentId}.mp4`);
      await writeFile(out, 'mp4');
      await writeFile(out.replace(/\.mp4$/, '.master-audio.m4a'), 'm4a');
      rendered.push(timeline);
      return out;
    },
    measureVideo: async () => ({
      durationSec: rendered[0].scenes.reduce((n, s) => n + s.durationSecs, 0) + 2.5,
      width: 1920,
      height: 1080,
      fps: 30,
      integratedLufs: -14.2,
      truePeakDb: -2.1,
    }),
    detectBlackFrames: async () => [],
  } as unknown as RunJobDeps;

  await runJob({ jobId: 'job-9' }, deps, createLogger({ level: 'error' }));

  assert.deepEqual(kitRequests, [['tension', 'stadium_hum', 'ref_whistle']]);
  // Shot c's AI Studio read replaced Kokoro, and its measured 2.4 s timed it.
  assert.deepEqual(synthesised, ['Kick-off in Asuncion.', 'Then the whistle.']);
  assert.equal(rendered[0].scenes[2].durationSecs, 2.4 + 0.5);
  // The picture lock: every shot's place, and what the beds were made from.
  const lock = JSON.parse(savedJson['jobs/job-9/meta/master-timings.json']);
  assert.deepEqual(
    lock.shots.map((s: { id: string; startMs: number }) => [s.id, s.startMs]),
    [
      ['a', 0],
      ['b', 3500],
      ['c', 7000],
    ],
  );
  assert.equal(lock.durationMs, Math.round(((105 + 105 + 87 + 75) / 30) * 1000));
  assert.deepEqual(
    lock.music.map((m: { source: unknown }) => m.source),
    [
      { kind: 'kit', key: 'tension' },
      { kind: 'url', url: 'https://cdn.test/reflective.mp3' },
    ],
  );
  assert.deepEqual(lock.sfx, [{ key: 'ref_whistle', atSec: 5, gainDb: -14 }]);
  assert.ok(records.some((r) => r.kind === 'master-timings'));
  const timeline = rendered[0];
  assert.equal(timeline.muted, true);
  assert.deepEqual(timeline.loudnorm, { targetLufs: -14, maxTruePeakDb: -1 });
  // The football skin on 16:9: the default 18 s end screen; ai_label: true
  // becomes the standard badge text.
  assert.equal(timeline.skin, 'football-archive');
  assert.equal(timeline.endScreenSecs, 18);
  assert.equal(timeline.scenes[1].aiLabel, 'AI Illustration');
  // The tactical diagram reaches the renderer with its defaults filled in
  // (a missing arrow drawSec once made the animation NaN).
  const pitch = timeline.scenes[2].visual as {
    arrows: Array<Record<string, unknown>>;
    players: unknown[];
  };
  assert.deepEqual(pitch.arrows[0], {
    from: [50, 30],
    to: [80, 34],
    at: 0,
    drawSec: 0.6,
    style: 'pass',
  });
  assert.deepEqual(pitch.players, []);
  const [first, second] = timeline.audioMix!.segments;
  // The kit bed is levelled to bed_lufs (-24) from its measured -16; the
  // URL bed keeps its own gain.
  assert.match(first.path, /kit_tension\.mp3$/);
  assert.equal(first.gainDb, -8);
  assert.match(second.path, /music\/segment-1\.mp3$/);
  assert.equal(second.gainDb, -20);
  assert.equal(timeline.audioMix!.ambience!.gainDb, -36);
  // Shot b starts after a's 3.5 s (3 s narration + 0.5 s tail); its whistle 1.5 s in.
  assert.deepEqual(
    timeline.audioMix!.sfx.map((c) => [path.basename(c.path), c.atSec, c.gainDb]),
    [['kit_ref_whistle.mp3', 3.5 + 1.5, -14]],
  );
  assert.ok(stored.includes('jobs/job-9/rendered/yt.master-audio.m4a'));
  // Captions off the 16:9 picture, shipped as an .srt in the project's language.
  assert.equal(timeline.burnCaptions, false);
  assert.ok(stored.includes('jobs/job-9/rendered/yt.en.srt'));
  assert.deepEqual(
    records.filter((r) => r.kind === 'captions-srt').map((r) => r.meta),
    [{ outputId: 'yt', language: 'en' }],
  );
  assert.deepEqual(
    records.filter((r) => r.kind === 'audio-master').map((r) => r.meta),
    [{ outputId: 'yt' }],
  );
});

test('runJob: throws a clear error for an unsupported visual.mode', async () => {
  // The schema refuses an unknown mode now; this is a row stored before that.
  const manifest = {
    ...Manifest.parse({
      version: '1',
      projectRef: 'test-project',
      template: 'stills-kenburns',
      visual: { mode: 'stills-kenburns' },
      shots: [{ id: 's1', text: 'x' }],
      outputs: ['fb'],
      gates: [],
      publish: [],
      captions: {},
    }),
    template: 'longform-brief',
    visual: { mode: 'longform-brief' },
  } as never;

  const deps: RunJobDeps = {
    jobsRepo: {
      async getById() {
        return {
          id: 'job-1',
          org_id: 'org-test',
          project_id: 'proj-1',
          manifest,
          status: 'created',
          created_at: '',
          updated_at: '',
        };
      },
      async updateStatus() {},
      async updateStatusIf() {
        return true;
      },
      async markFailed() {},
    } as never,
    projectsRepo: {
      async getById() {
        return {
          id: 'proj-1',
          org_id: 'org-test',
          slug: 'test-project',
          config: {
            slug: 'test-project',
            orgId: 'org-test',
            defaults: {
              template: 'longform-brief',
              voice: 'bm_george',
              speed: 1,
              outputs: ['fb'],
            },
            gates: [],
            publishTargets: [],
            providers: {
              tts: 'kokoro-js',
              captions: 'whisper',
              image: 'fal',
              storage: 'local',
              publish: 'facebook',
            },
            qa: { targetLufs: -14, maxTruePeakDb: -1.0, visionCheck: false },
          },
        };
      },
    } as never,
    createArtifactsRepo: () => ({ async record() {} }) as never,
    createStageStore: () => ({}) as never,
    createStorage: () => ({}) as never,
    synthesise: async () => ({ wavPath: '', durationSec: 0 }),
    compileClipsOverlay: () => {
      throw new Error('unreachable');
    },
    compileCaseFile: () => {
      throw new Error('unreachable');
    },
    compileStillsKenburns: () => {
      throw new Error('unreachable');
    },
    compileShorts916: () => {
      throw new Error('unreachable');
    },
    compileCompilation: () => {
      throw new Error('unreachable');
    },
    compileCarousel: () => {
      throw new Error('compileCarousel: not exercised by this test');
    },
    renderCarouselStills: () => {
      throw new Error('renderCarouselStills: not exercised by this test');
    },
    createCarouselPublishProviderFor: () => {
      throw new Error('createCarouselPublishProviderFor: not exercised by this test');
    },
    parseShotlistV2: () => {
      throw new Error('unreachable');
    },
    render: async () => '',
    createPublishProviderFor: () =>
      ({
        async post() {
          return { postId: 'x' };
        },
      }) as never,
    measureVideo: async () => {
      throw new Error('unreachable');
    },
    detectBlackFrames: async () => [],
  };

  await assert.rejects(
    () => runJob({ jobId: 'job-1' }, deps, createLogger({ level: 'error' })),
    /unsupported visual\.mode "longform-brief"/,
  );
});

test('runJob: stills-kenburns handler compiles, renders (real render-ffmpeg), and delivers using the real compileStillsKenburns()', async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'run-job-stills-kenburns-test-'));
  try {
    // Real, minimal shotlist-v2 text (the same shape parse-shotlist-v2.test.ts's
    // own SAMPLE uses) — 2 scenes, each with real stills + narration.
    const shotlistText = `**TITLE:** Test Documentary
**TARGET_DURATION_SEC:** 20

## COLD OPEN

**SCENE 1 — 0:00–0:06 (6s)**
🖼️ STILL A: A goalkeeper alone under stadium lights [WIDE]
🎞️ PUSH
🎙️ "Imagine you are twenty-six years old."

**SCENE 2 — 0:06–0:21 (15s)** · WARM
🖼️ STILL A: Close on his hands
🖼️ STILL B: Wide shot of the pitch
🎞️ A: PUSH B: micro-PUSH
🎙️ "He was the best in the world, briefly."
`;

    const stillA1 = path.join(workDir, 's1a.jpg');
    const stillA2 = path.join(workDir, 's2a.jpg');
    const stillB2 = path.join(workDir, 's2b.jpg');
    await writeFile(stillA1, 'fake-image-bytes');
    await writeFile(stillA2, 'fake-image-bytes');
    await writeFile(stillB2, 'fake-image-bytes');

    const manifest = Manifest.parse({
      version: '1',
      projectRef: 'test-project',
      template: 'stills-kenburns',
      visual: { mode: 'stills-kenburns' },
      stillsKenburns: {
        shotlistText,
        aspectRatio: '16:9',
        stillImages: {
          'S01-A': 's1a.jpg',
          'S02-A': 's2a.jpg',
          'S02-B': 's2b.jpg',
        },
      },
      outputs: ['fb'],
      gates: [],
      publish: [],
      captions: {},
      audio: { voice: 'bm_george', speed: 1 },
    });

    const uploadedFiles: Record<string, string> = {
      'jobs/job-1/uploads/S01-A/s1a.jpg': stillA1,
      'jobs/job-1/uploads/S02-A/s2a.jpg': stillA2,
      'jobs/job-1/uploads/S02-B/s2b.jpg': stillB2,
    };

    const qaMeasurements = new Map<
      string,
      {
        durationSec: number;
        width: number;
        height: number;
        fps: number;
        integratedLufs: number;
        truePeakDb: number;
      }
    >();
    const statusUpdates: string[] = [];
    const failures: Array<{ stage: string; error: string; retryable: boolean }> = [];
    const stageStore = new Map<
      string,
      { hash: string; status: 'done' | 'failed'; outputs?: unknown }
    >();

    const transcribed: string[] = [];
    const rendered: TimelineT[] = [];
    const deps: RunJobDeps = {
      jobsRepo: {
        async getById() {
          return {
            id: 'job-1',
            org_id: 'org-test',
            project_id: 'proj-1',
            manifest,
            status: 'created',
            created_at: '',
            updated_at: '',
          };
        },
        async updateStatus(_id: string, status: string) {
          statusUpdates.push(status);
        },
        async updateStatusIf(_id: string, _from: string, status: string) {
          statusUpdates.push(status);
          return true;
        },
        async markFailed(
          _id: string,
          failure: { stage: string; error: string; retryable: boolean },
        ) {
          statusUpdates.push('failed');
          failures.push(failure);
        },
      } as never,
      projectsRepo: {
        async getById() {
          return {
            id: 'proj-1',
            org_id: 'org-test',
            slug: 'test-project',
            config: {
              slug: 'test-project',
              orgId: 'org-test',
              defaults: {
                template: 'stills-kenburns',
                voice: 'bm_george',
                speed: 1,
                outputs: ['fb'],
              },
              gates: [],
              publishTargets: [],
              providers: {
                tts: 'kokoro-js',
                captions: 'whisper',
                image: 'fal',
                storage: 'local',
                publish: 'facebook',
              },
              qa: { targetLufs: -14, maxTruePeakDb: -1.0, visionCheck: false },
            },
          };
        },
      } as never,
      createArtifactsRepo: () =>
        ({
          async record() {},
          async listForJob() {
            return [];
          },
        }) as never,
      createStageStore: () =>
        ({
          async getLastRun(_jobId: string, stageName: string, outputId?: string) {
            return stageStore.get(`${stageName}:${outputId ?? ''}`) ?? null;
          },
          async recordStart() {},
          async recordEnd(_jobId: string, stageName: string, result: never, outputId?: string) {
            stageStore.set(`${stageName}:${outputId ?? ''}`, result);
          },
          async log() {},
        }) as never,
      createStorage: () =>
        ({
          async signedUrl(key: string) {
            return `https://fake-storage.test/${key}`;
          },
          async put({ key }: { localPath: string; key: string }) {
            return { url: `https://fake-storage.test/${key}` };
          },
          async presignUpload(key: string) {
            return `https://fake-storage.test/${key}`;
          },
        }) as never,
      synthesise: async ({ text }: { text: string }) => {
        void text;
        const wavPath = path.join(os.tmpdir(), `fake-vo-${Date.now()}-${Math.random()}.wav`);
        await writeFile(wavPath, 'fake-wav-bytes');
        return { wavPath, durationSec: 3.0 };
      },
      wordTimings: async ({ hintText }) => {
        transcribed.push(hintText ?? '');
        return (hintText ?? '').split(' ').map((text, i) => ({
          text,
          start: 0.2 + i * 0.25,
          end: 0.4 + i * 0.25,
        }));
      },
      compileClipsOverlay: () => {
        throw new Error('compileClipsOverlay: not exercised by this stills-kenburns test');
      },
      compileCaseFile: () => {
        throw new Error('compileCaseFile: not exercised by this stills-kenburns test');
      },
      compileStillsKenburns,
      compileShorts916: () => {
        throw new Error('compileShorts916: not exercised by this stills-kenburns test');
      },
      compileCompilation: () => {
        throw new Error('compileCompilation: not exercised by this stills-kenburns test');
      },
      compileCarousel: () => {
        throw new Error('compileCarousel: not exercised by this stills-kenburns test');
      },
      renderCarouselStills: () => {
        throw new Error('renderCarouselStills: not exercised by this stills-kenburns test');
      },
      createCarouselPublishProviderFor: () => {
        throw new Error(
          'createCarouselPublishProviderFor: not exercised by this stills-kenburns test',
        );
      },
      parseShotlistV2,
      render: async () => {
        throw new Error('render (remotion): not exercised by this stills-kenburns test');
      },
      renderFfmpeg: async (timeline, opts) => {
        rendered.push(timeline);
        await mkdir(opts.outputDir, { recursive: true });
        const outputPath = path.join(opts.outputDir, `${timeline.contentId}.mp4`);
        await writeFile(outputPath, 'fake-mp4-bytes');
        qaMeasurements.set(outputPath, {
          durationSec: timeline.scenes.reduce((sum, s) => sum + s.durationSecs, 0),
          width: 1920,
          height: 1080,
          fps: 25,
          integratedLufs: -14,
          truePeakDb: -3,
        });
        return outputPath;
      },
      createPublishProviderFor: () =>
        ({
          async post() {
            return { postId: 'x' };
          },
        }) as never,
      measureVideo: async (localPath: string) => {
        const m = qaMeasurements.get(localPath);
        if (!m) throw new Error(`no fake qa measurement recorded for ${localPath}`);
        return m;
      },
      detectBlackFrames: async () => [],
      fetchFn: (async (url: string) => {
        const key = new URL(url).pathname.replace(/^\//, '');
        const localPath = uploadedFiles[key];
        if (!localPath) return new Response(null, { status: 404 });
        const bytes = await readFile(localPath);
        return new Response(bytes, { status: 200 });
      }) as unknown as typeof fetch,
    };

    await runJob({ jobId: 'job-1' }, deps, createLogger({ level: 'error' }));

    assert.deepEqual(statusUpdates, ['queued', 'dispatched', 'running', 'delivered']);

    // Each narrated scene is captioned from its own audio, script words on
    // Whisper's timing, as lines placed at the scene's start.
    assert.deepEqual(transcribed, [
      'Imagine you are twenty-six years old.',
      'He was the best in the world, briefly.',
    ]);
    const [s1, s2] = rendered[0]!.scenes;
    assert.deepEqual(
      s1!.kenBurnsOverlays!.flatMap((o) => o.words!.map((w) => w.text)),
      ['Imagine', 'you', 'are', '26', 'years', 'old.'],
    );
    assert.equal(s1!.kenBurnsOverlays![0]!.atSec, 0.2);
    assert.equal(s1!.kenBurnsOverlays![0]!.words![0]!.offsetStartSec, 0);
    assert.deepEqual(
      s2!.kenBurnsOverlays!.map((o) => o.words!.map((w) => w.text).join(' ')),
      ['He was the best in the world,', 'briefly.'],
    );
    assert.equal(s2!.kenBurnsOverlays![0]!.atSec, 0.2);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('runJob: shorts-916 handler compiles, renders (real render-ffmpeg), and delivers using the real compileShorts916()', async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'run-job-shorts-916-test-'));
  try {
    const stillHook = path.join(workDir, 'hook.jpg');
    const stillSilent = path.join(workDir, 'silent.jpg');
    await writeFile(stillHook, 'fake-image-bytes');
    await writeFile(stillSilent, 'fake-image-bytes');

    // Real minimal shorts-916 config shape (matching content/shorts/*.json's
    // own shape) — a hook scene (VO-reconciled), a silent music-only scene,
    // and an end_card_v2 close, exercising every branch of compile() except
    // `vo_parts` (that path calls real ffmpeg pause-concat outside this
    // handler's own compileOutputs — real-verified separately against real
    // Kokoro TTS + a real DB job, not this fast fake-tts unit test).
    const manifest = Manifest.parse({
      version: '1',
      projectRef: 'test-project',
      template: 'shorts-916',
      visual: { mode: 'shorts-916' },
      shorts916: {
        output: 'test.mp4',
        images: { 'S01-A': 'hook.jpg', 'S02-A': 'silent.jpg' },
        scenes: [
          {
            image: 'S01-A',
            motion: 'push',
            vo: 'This is the hook.',
            target_duration_sec: 3,
            hook: { amber_word: 'hook' },
          },
          { image: 'S02-A', motion: 'hold', target_duration_sec: 2 },
          {
            image: 'S02-A',
            motion: 'push',
            vo: 'Twenty-one shots faced. One miss decided it.',
            target_duration_sec: 3,
          },
          {
            end_card_v2: true,
            title: 'Underdog',
            subtitle: 'More on the channel',
            target_duration_sec: 4,
          },
        ],
      },
      outputs: ['fb'],
      gates: [],
      publish: [],
      captions: {},
      audio: { voice: 'am_adam', speed: 1 },
    });

    const uploadedFiles: Record<string, string> = {
      'jobs/job-1/uploads/S01-A/hook.jpg': stillHook,
      'jobs/job-1/uploads/S02-A/silent.jpg': stillSilent,
      'brand/test/logo.png': stillHook,
    };

    const qaMeasurements = new Map<
      string,
      {
        durationSec: number;
        width: number;
        height: number;
        fps: number;
        integratedLufs: number;
        truePeakDb: number;
      }
    >();
    const statusUpdates: string[] = [];
    const failures: Array<{ stage: string; error: string; retryable: boolean }> = [];
    const stageStore = new Map<
      string,
      { hash: string; status: 'done' | 'failed'; outputs?: unknown }
    >();

    const transcribed: string[] = [];
    const rendered: TimelineT[] = [];
    const deps: RunJobDeps = {
      jobsRepo: {
        async getById() {
          return {
            id: 'job-1',
            org_id: 'org-test',
            project_id: 'proj-1',
            manifest,
            status: 'created',
            created_at: '',
            updated_at: '',
          };
        },
        async updateStatus(_id: string, status: string) {
          statusUpdates.push(status);
        },
        async updateStatusIf(_id: string, _from: string, status: string) {
          statusUpdates.push(status);
          return true;
        },
        async markFailed(
          _id: string,
          failure: { stage: string; error: string; retryable: boolean },
        ) {
          statusUpdates.push('failed');
          failures.push(failure);
        },
      } as never,
      projectsRepo: {
        async getById() {
          return {
            id: 'proj-1',
            org_id: 'org-test',
            slug: 'test-project',
            config: {
              slug: 'test-project',
              orgId: 'org-test',
              defaults: {
                template: 'shorts-916',
                voice: 'am_adam',
                speed: 1,
                outputs: ['fb'],
              },
              gates: [],
              publishTargets: [],
              brand: {
                fonts: [],
                colours: [],
                musicBeds: [],
                watermark: 'brand/test/logo.png',
                label: 'AI visualisation',
              },
              providers: {
                tts: 'kokoro-js',
                captions: 'whisper',
                image: 'fal',
                storage: 'local',
                publish: 'facebook',
              },
              qa: { targetLufs: -14, maxTruePeakDb: -1.0, visionCheck: false, maxVoicelessSec: 2 },
            },
          };
        },
      } as never,
      createArtifactsRepo: () =>
        ({
          async record() {},
          async listForJob() {
            return [];
          },
        }) as never,
      createStageStore: () =>
        ({
          async getLastRun(_jobId: string, stageName: string, outputId?: string) {
            return stageStore.get(`${stageName}:${outputId ?? ''}`) ?? null;
          },
          async recordStart() {},
          async recordEnd(_jobId: string, stageName: string, result: never, outputId?: string) {
            stageStore.set(`${stageName}:${outputId ?? ''}`, result);
          },
          async log() {},
        }) as never,
      createStorage: () =>
        ({
          async signedUrl(key: string) {
            return `https://fake-storage.test/${key}`;
          },
          async put({ key }: { localPath: string; key: string }) {
            return { url: `https://fake-storage.test/${key}` };
          },
          async presignUpload(key: string) {
            return `https://fake-storage.test/${key}`;
          },
        }) as never,
      synthesise: async ({ text }: { text: string }) => {
        void text;
        const wavPath = path.join(os.tmpdir(), `fake-vo-${Date.now()}-${Math.random()}.wav`);
        await writeFile(wavPath, 'fake-wav-bytes');
        return { wavPath, durationSec: 2.5 };
      },
      audioDurationSec: async () => 2.5,
      wordTimings: async ({ hintText }) => {
        transcribed.push(hintText ?? '');
        return (hintText ?? '').split(' ').map((text, i) => ({
          text,
          start: 0.2 + i * 0.25,
          end: 0.4 + i * 0.25,
        }));
      },
      compileClipsOverlay: () => {
        throw new Error('compileClipsOverlay: not exercised by this shorts-916 test');
      },
      compileCaseFile: () => {
        throw new Error('compileCaseFile: not exercised by this shorts-916 test');
      },
      compileStillsKenburns: () => {
        throw new Error('compileStillsKenburns: not exercised by this shorts-916 test');
      },
      compileShorts916,
      compileCompilation: () => {
        throw new Error('compileCompilation: not exercised by this shorts-916 test');
      },
      compileCarousel: () => {
        throw new Error('compileCarousel: not exercised by this shorts-916 test');
      },
      renderCarouselStills: () => {
        throw new Error('renderCarouselStills: not exercised by this shorts-916 test');
      },
      createCarouselPublishProviderFor: () => {
        throw new Error('createCarouselPublishProviderFor: not exercised by this shorts-916 test');
      },
      parseShotlistV2: () => {
        throw new Error('parseShotlistV2: not exercised by this shorts-916 test');
      },
      render: async () => {
        throw new Error('render (remotion): not exercised by this shorts-916 test');
      },
      renderFfmpeg: async (timeline, opts) => {
        rendered.push(timeline);
        await mkdir(opts.outputDir, { recursive: true });
        const outputPath = path.join(opts.outputDir, `${timeline.contentId}.mp4`);
        await writeFile(outputPath, 'fake-mp4-bytes');
        qaMeasurements.set(outputPath, {
          durationSec: timeline.scenes.reduce((sum, s) => sum + s.durationSecs, 0),
          width: 1080,
          height: 1920,
          fps: 25,
          integratedLufs: -14,
          truePeakDb: -3,
        });
        return outputPath;
      },
      createPublishProviderFor: () =>
        ({
          async post() {
            return { postId: 'x' };
          },
        }) as never,
      measureVideo: async (localPath: string) => {
        const m = qaMeasurements.get(localPath);
        if (!m) throw new Error(`no fake qa measurement recorded for ${localPath}`);
        return m;
      },
      detectBlackFrames: async () => [],
      fetchFn: (async (url: string) => {
        const key = new URL(url).pathname.replace(/^\//, '');
        const localPath = uploadedFiles[key];
        if (!localPath) return new Response(null, { status: 404 });
        const bytes = await readFile(localPath);
        return new Response(bytes, { status: 200 });
      }) as unknown as typeof fetch,
    };

    await runJob({ jobId: 'job-1' }, deps, createLogger({ level: 'error' }));

    assert.deepEqual(statusUpdates, ['queued', 'dispatched', 'running', 'delivered']);

    // Only the plain narrated scene is transcribed: the hook draws its own
    // text and the end card has none.
    assert.deepEqual(transcribed, ['Twenty-one shots faced. One miss decided it.']);
    const scenes = rendered[0]!.scenes;
    assert.ok(scenes[0]!.kenBurnsOverlays!.every((o) => o.format !== 'tiered' || o.tier !== 2));
    const narrated = scenes[2]!;
    assert.deepEqual(
      narrated.kenBurnsOverlays!.map((o) => o.words!.map((w) => w.text).join(' ')),
      ['21 shots faced.', 'One miss decided it.'],
    );
    assert.equal(narrated.kenBurnsOverlays![0]!.atSec, 0.2);

    // The project's logo (downloaded from storage) and label reach the render.
    const wm = rendered[0]!.watermark!;
    assert.equal(path.basename(wm.path!), 'logo.png');
    assert.equal(wm.text, 'AI visualisation');
    assert.equal(wm.position, 'bottom-right');

    // Hook 0–3 s (voice to 2.5 s), a silent 2 s scene, then narration again
    // at 5 s: 2.5 s with no voice, over this project's 2 s limit. The end
    // card is meant to be silent and doesn't count.
    const qa = stageStore.get('qa:fb') as { warnings?: string[] } | undefined;
    assert.deepEqual(qa?.warnings, [
      "voicelessStretch: 1 stretch(es) with no narration over 2s: 2.5–5.0s (2.5s) — dead air; check that shot's length against its voiceover",
    ]);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('runJob: compilation handler compiles, renders, and delivers using the real compileClipsOverlay()+compileCompilation()', async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'run-job-compilation-test-'));
  try {
    // 2 episodes, 2 shots each — every shot is a real clips-overlay-shaped
    // shot (clip + overlay_text + overlay_out_s), pooled into one
    // manifest's shots[] and split back into episodes by episodeRef.
    const clipPaths: Record<string, string> = {};
    for (const id of ['s1', 's2', 's3', 's4']) {
      const clipPath = path.join(workDir, `${id}.mp4`);
      await makeSyntheticClip(clipPath);
      clipPaths[id] = clipPath;
    }

    const manifest = Manifest.parse({
      version: '1',
      projectRef: 'test-project',
      template: 'compilation',
      visual: { mode: 'compilation' },
      shots: [
        {
          id: 's1',
          clip: 's1.mp4',
          overlay_text: 'Episode one, shot one',
          overlay_out_s: 1.5,
          episodeRef: 'ep1',
        },
        {
          id: 's2',
          clip: 's2.mp4',
          overlay_text: 'Episode one, shot two',
          overlay_out_s: 1.5,
          episodeRef: 'ep1',
        },
        {
          id: 's3',
          clip: 's3.mp4',
          overlay_text: 'Episode two, shot one',
          overlay_out_s: 1.5,
          episodeRef: 'ep2',
        },
        {
          id: 's4',
          clip: 's4.mp4',
          overlay_text: 'Episode two, shot two',
          overlay_out_s: 1.5,
          episodeRef: 'ep2',
        },
      ],
      compilation: {
        episodes: [
          { ref: 'ep1', title: 'Episode One' },
          { ref: 'ep2', title: 'Episode Two' },
        ],
      },
      end_card: { subject: 'Test compilation', disclosure: 'AI visualisation' },
      outputs: ['fb'],
      gates: [],
      publish: [],
      captions: {},
      audio: { voice: 'bm_george', speed: 1 },
    });

    const uploadedFiles: Record<string, string> = {
      'jobs/job-1/uploads/s1/s1.mp4': clipPaths.s1,
      'jobs/job-1/uploads/s2/s2.mp4': clipPaths.s2,
      'jobs/job-1/uploads/s3/s3.mp4': clipPaths.s3,
      'jobs/job-1/uploads/s4/s4.mp4': clipPaths.s4,
    };

    const qaMeasurements = new Map<
      string,
      {
        durationSec: number;
        width: number;
        height: number;
        fps: number;
        integratedLufs: number;
        truePeakDb: number;
      }
    >();
    const statusUpdates: string[] = [];
    const failures: Array<{ stage: string; error: string; retryable: boolean }> = [];
    const stageStore = new Map<
      string,
      { hash: string; status: 'done' | 'failed'; outputs?: unknown }
    >();

    const deps: RunJobDeps = {
      jobsRepo: {
        async getById() {
          return {
            id: 'job-1',
            org_id: 'org-test',
            project_id: 'proj-1',
            manifest,
            status: 'created',
            created_at: '',
            updated_at: '',
          };
        },
        async updateStatus(_id: string, status: string) {
          statusUpdates.push(status);
        },
        async updateStatusIf(_id: string, _from: string, status: string) {
          statusUpdates.push(status);
          return true;
        },
        async markFailed(
          _id: string,
          failure: { stage: string; error: string; retryable: boolean },
        ) {
          statusUpdates.push('failed');
          failures.push(failure);
        },
      } as never,
      projectsRepo: {
        async getById() {
          return {
            id: 'proj-1',
            org_id: 'org-test',
            slug: 'test-project',
            config: {
              slug: 'test-project',
              orgId: 'org-test',
              defaults: {
                template: 'compilation',
                voice: 'bm_george',
                speed: 1,
                outputs: ['fb'],
              },
              gates: [],
              publishTargets: [],
              providers: {
                tts: 'kokoro-js',
                captions: 'whisper',
                image: 'fal',
                storage: 'local',
                publish: 'facebook',
              },
              qa: { targetLufs: -14, maxTruePeakDb: -1.0, visionCheck: false },
            },
          };
        },
      } as never,
      createArtifactsRepo: () =>
        ({
          async record() {},
          async listForJob() {
            return [];
          },
        }) as never,
      createStageStore: () =>
        ({
          async getLastRun(_jobId: string, stageName: string, outputId?: string) {
            return stageStore.get(`${stageName}:${outputId ?? ''}`) ?? null;
          },
          async recordStart() {},
          async recordEnd(_jobId: string, stageName: string, result: never, outputId?: string) {
            stageStore.set(`${stageName}:${outputId ?? ''}`, result);
          },
          async log() {},
        }) as never,
      createStorage: () =>
        ({
          async signedUrl(key: string) {
            return `https://fake-storage.test/${key}`;
          },
          async put({ key }: { localPath: string; key: string }) {
            return { url: `https://fake-storage.test/${key}` };
          },
          async presignUpload(key: string) {
            return `https://fake-storage.test/${key}`;
          },
        }) as never,
      synthesise: async ({ text }: { text: string }) => {
        void text;
        const wavPath = path.join(os.tmpdir(), `fake-vo-${Date.now()}-${Math.random()}.wav`);
        await writeFile(wavPath, 'fake-wav-bytes');
        return { wavPath, durationSec: 1.8 };
      },
      compileClipsOverlay,
      compileCaseFile: () => {
        throw new Error('compileCaseFile: not exercised by this compilation test');
      },
      compileStillsKenburns: () => {
        throw new Error('compileStillsKenburns: not exercised by this compilation test');
      },
      compileShorts916: () => {
        throw new Error('compileShorts916: not exercised by this compilation test');
      },
      compileCompilation,
      compileCarousel: () => {
        throw new Error('compileCarousel: not exercised by this compilation test');
      },
      renderCarouselStills: () => {
        throw new Error('renderCarouselStills: not exercised by this compilation test');
      },
      createCarouselPublishProviderFor: () => {
        throw new Error('createCarouselPublishProviderFor: not exercised by this compilation test');
      },
      parseShotlistV2: () => {
        throw new Error('parseShotlistV2: not exercised by this compilation test');
      },
      render: async (timeline, opts) => {
        await mkdir(opts.outputDir, { recursive: true });
        const outputPath = path.join(opts.outputDir, `${timeline.contentId}.mp4`);
        await writeFile(outputPath, 'fake-mp4-bytes');
        qaMeasurements.set(outputPath, {
          durationSec:
            timeline.scenes.reduce((sum, s) => sum + s.durationSecs, 0) +
            (timeline.cta?.durationSecs ?? 0),
          width: 1080,
          height: 1920,
          fps: 30,
          integratedLufs: -14,
          truePeakDb: -3,
        });
        return outputPath;
      },
      renderFfmpeg: async () => {
        throw new Error('renderFfmpeg: not exercised by this compilation test');
      },
      createPublishProviderFor: () =>
        ({
          async post() {
            return { postId: 'x' };
          },
        }) as never,
      measureVideo: async (localPath: string) => {
        const m = qaMeasurements.get(localPath);
        if (!m) throw new Error(`no fake qa measurement recorded for ${localPath}`);
        return m;
      },
      detectBlackFrames: async () => [],
      fetchFn: (async (url: string) => {
        const key = new URL(url).pathname.replace(/^\//, '');
        const localPath = uploadedFiles[key];
        if (!localPath) return new Response(null, { status: 404 });
        const bytes = await readFile(localPath);
        return new Response(bytes, { status: 200 });
      }) as unknown as typeof fetch,
    };

    await runJob({ jobId: 'job-1' }, deps, createLogger({ level: 'error' }));

    assert.deepEqual(statusUpdates, ['queued', 'dispatched', 'running', 'delivered']);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('runJob: carousel handler renders N stills (real compileCarousel()), uploads them, and posts a real carousel via the carousel publish provider', async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'run-job-carousel-test-'));
  try {
    const watermarkPath = path.join(workDir, 'logo.png');
    await writeFile(watermarkPath, 'fake-png-bytes');

    const manifest = Manifest.parse({
      version: '1',
      projectRef: 'test-project',
      template: 'carousel',
      visual: { mode: 'carousel' },
      carousel: {
        postCaption: 'A real carousel caption.',
        watermarkImage: 'logo.png',
        slides: [
          { headline: 'Slide one', showFolder: true },
          { headline: 'Slide two', body: 'Some body text.' },
          { headline: 'Slide three', showFolder: true },
        ],
      },
      outputs: ['fb'],
      gates: [],
      publish: ['facebook'],
      captions: {},
    });

    const uploadedFiles: Record<string, string> = {
      'jobs/job-1/uploads/watermark/logo.png': watermarkPath,
    };
    const statusUpdates: string[] = [];
    const failures: Array<{ stage: string; error: string; retryable: boolean }> = [];
    const artifacts: Array<{ kind: string; url: string }> = [];
    const stages: string[] = [];
    const publishCalls: Array<{
      platform: string;
      pageRef: string;
      images: string[];
      caption: string;
    }> = [];

    const deps: RunJobDeps = {
      jobsRepo: {
        async getById() {
          return {
            id: 'job-1',
            org_id: 'org-test',
            project_id: 'proj-1',
            manifest,
            status: 'created',
            created_at: '',
            updated_at: '',
          };
        },
        async updateStatus(_id: string, status: string) {
          statusUpdates.push(status);
        },
        async updateStatusIf(_id: string, _from: string, status: string) {
          statusUpdates.push(status);
          return true;
        },
        async markFailed(
          _id: string,
          failure: { stage: string; error: string; retryable: boolean },
        ) {
          statusUpdates.push('failed');
          failures.push(failure);
        },
      } as never,
      projectsRepo: {
        async getById() {
          return {
            id: 'proj-1',
            org_id: 'org-test',
            slug: 'test-project',
            config: {
              slug: 'test-project',
              orgId: 'org-test',
              defaults: { template: 'carousel', voice: 'bm_george', speed: 1, outputs: ['fb'] },
              gates: [],
              publishTargets: [{ platform: 'facebook', credentialRef: 'TEST' }],
              providers: {
                tts: 'kokoro-js',
                captions: 'whisper',
                image: 'fal',
                storage: 'local',
                publish: 'facebook',
              },
              qa: { targetLufs: -14, maxTruePeakDb: -1.0, visionCheck: false },
            },
          };
        },
      } as never,
      createArtifactsRepo: () =>
        ({
          async record(_jobId: string, _stage: string, kind: string, url: string) {
            artifacts.push({ kind, url });
          },
        }) as never,
      createStageStore: () =>
        ({
          recordStart: async (_jobId: string, stage: string) => void stages.push(`${stage} start`),
          recordEnd: async (_jobId: string, stage: string) => void stages.push(`${stage} end`),
        }) as never,
      createStorage: () =>
        ({
          async signedUrl(key: string) {
            return `https://fake-storage.test/${key}`;
          },
          async put({ localPath, key }: { localPath: string; key: string }) {
            void localPath;
            return { url: `https://fake-storage.test/${key}` };
          },
          async presignUpload(key: string) {
            return `https://fake-storage.test/${key}`;
          },
        }) as never,
      synthesise: async () => {
        throw new Error('synthesise: not exercised by this carousel test');
      },
      compileClipsOverlay: () => {
        throw new Error('unreachable');
      },
      compileCaseFile: () => {
        throw new Error('unreachable');
      },
      compileStillsKenburns: () => {
        throw new Error('unreachable');
      },
      compileShorts916: () => {
        throw new Error('unreachable');
      },
      compileCompilation: () => {
        throw new Error('unreachable');
      },
      compileCarousel,
      renderCarouselStills: async (output, opts) => {
        await mkdir(opts.outputDir, { recursive: true });
        const outPaths: string[] = [];
        for (let i = 0; i < output.slides.length; i++) {
          const p = path.join(opts.outputDir, `slide-${i + 1}.png`);
          await writeFile(p, `fake-png-${i + 1}`);
          outPaths.push(p);
        }
        return outPaths;
      },
      createCarouselPublishProviderFor: (platform: string) =>
        ({
          async post(args: { pageRef: string; images: string[]; caption: string }) {
            publishCalls.push({ platform, ...args });
            return { postId: 'post-1', url: 'https://www.facebook.com/post-1' };
          },
        }) as never,
      parseShotlistV2: () => {
        throw new Error('unreachable');
      },
      render: async () => {
        throw new Error('render: not exercised by this carousel test');
      },
      createPublishProviderFor: () => {
        throw new Error('createPublishProviderFor: not exercised by this carousel test');
      },
      measureVideo: async () => {
        throw new Error('unreachable');
      },
      detectBlackFrames: async () => [],
      fetchFn: (async (url: string) => {
        const key = new URL(url).pathname.replace(/^\//, '');
        const localPath = uploadedFiles[key];
        if (!localPath) return new Response(null, { status: 404 });
        const bytes = await readFile(localPath);
        return new Response(bytes, { status: 200 });
      }) as unknown as typeof fetch,
    };

    await runJob({ jobId: 'job-1' }, deps, createLogger({ level: 'error' }));

    assert.deepEqual(statusUpdates, ['queued', 'dispatched', 'running', 'delivered']);
    assert.equal(artifacts.filter((a) => a.kind === 'image').length, 3);
    assert.deepEqual(stages, ['publish start', 'publish end']);
    assert.equal(publishCalls.length, 1);
    assert.equal(publishCalls[0].platform, 'facebook');
    assert.equal(publishCalls[0].pageRef, 'TEST');
    assert.equal(publishCalls[0].caption, 'A real carousel caption.');
    assert.equal(publishCalls[0].images.length, 3);
    const publishArtifact = artifacts.find((a) => a.kind === 'post');
    assert.equal(publishArtifact?.url, 'https://www.facebook.com/post-1');
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('runJob: carousel handler stops at awaiting_review when the job has gates, without publishing', async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'run-job-carousel-gated-test-'));
  try {
    const manifest = Manifest.parse({
      version: '1',
      projectRef: 'test-project',
      template: 'carousel',
      visual: { mode: 'carousel' },
      carousel: {
        postCaption: 'x',
        slides: [{ headline: 'A' }, { headline: 'B' }],
      },
      outputs: ['fb'],
      gates: ['image-quality'],
      publish: ['facebook'],
      captions: {},
    });

    const statusUpdates: string[] = [];

    const failures: Array<{ stage: string; error: string; retryable: boolean }> = [];
    let publishCalled = false;

    const deps: RunJobDeps = {
      jobsRepo: {
        async getById() {
          return {
            id: 'job-1',
            org_id: 'org-test',
            project_id: 'proj-1',
            manifest,
            status: 'created',
            created_at: '',
            updated_at: '',
          };
        },
        async updateStatus(_id: string, status: string) {
          statusUpdates.push(status);
        },
        async updateStatusIf(_id: string, _from: string, status: string) {
          statusUpdates.push(status);
          return true;
        },
        async markFailed(
          _id: string,
          failure: { stage: string; error: string; retryable: boolean },
        ) {
          statusUpdates.push('failed');
          failures.push(failure);
        },
      } as never,
      projectsRepo: {
        async getById() {
          return {
            id: 'proj-1',
            org_id: 'org-test',
            slug: 'test-project',
            config: {
              slug: 'test-project',
              orgId: 'org-test',
              defaults: { template: 'carousel', voice: 'bm_george', speed: 1, outputs: ['fb'] },
              gates: ['image-quality'],
              publishTargets: [{ platform: 'facebook', credentialRef: 'TEST' }],
              providers: {
                tts: 'kokoro-js',
                captions: 'whisper',
                image: 'fal',
                storage: 'local',
                publish: 'facebook',
              },
              qa: { targetLufs: -14, maxTruePeakDb: -1.0, visionCheck: false },
            },
          };
        },
      } as never,
      createArtifactsRepo: () =>
        ({
          async record() {},
          async listForJob() {
            return [];
          },
        }) as never,
      createStageStore: () => ({}) as never,
      createStorage: () =>
        ({
          async signedUrl(key: string) {
            return `https://fake-storage.test/${key}`;
          },
          async put({ key }: { localPath: string; key: string }) {
            return { url: `https://fake-storage.test/${key}` };
          },
          async presignUpload(key: string) {
            return `https://fake-storage.test/${key}`;
          },
        }) as never,
      synthesise: async () => {
        throw new Error('unreachable');
      },
      compileClipsOverlay: () => {
        throw new Error('unreachable');
      },
      compileCaseFile: () => {
        throw new Error('unreachable');
      },
      compileStillsKenburns: () => {
        throw new Error('unreachable');
      },
      compileShorts916: () => {
        throw new Error('unreachable');
      },
      compileCompilation: () => {
        throw new Error('unreachable');
      },
      compileCarousel,
      renderCarouselStills: async (output, opts) => {
        await mkdir(opts.outputDir, { recursive: true });
        const outPaths: string[] = [];
        for (let i = 0; i < output.slides.length; i++) {
          const p = path.join(opts.outputDir, `slide-${i + 1}.png`);
          await writeFile(p, `fake-png-${i + 1}`);
          outPaths.push(p);
        }
        return outPaths;
      },
      createCarouselPublishProviderFor: () =>
        ({
          async post() {
            publishCalled = true;
            return { postId: 'x' };
          },
        }) as never,
      parseShotlistV2: () => {
        throw new Error('unreachable');
      },
      render: async () => {
        throw new Error('unreachable');
      },
      createPublishProviderFor: () => {
        throw new Error('unreachable');
      },
      measureVideo: async () => {
        throw new Error('unreachable');
      },
      detectBlackFrames: async () => [],
    };

    await runJob({ jobId: 'job-1' }, deps, createLogger({ level: 'error' }));

    assert.deepEqual(statusUpdates, [
      'queued',
      'dispatched',
      'running',
      'awaiting_review:image-quality',
    ]);
    assert.equal(publishCalled, false);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

function publishOnlyDeps(
  rows: Array<{
    stage_name: string;
    kind: string;
    url: string;
    metadata: Record<string, unknown>;
    created_at: string;
  }>,
) {
  const deps = fakeDeps('/unused.mp4', { publish: ['facebook'], gates: ['review'] });
  const recorded: Array<{ stage: string; kind: string; url: string }> = [];
  deps.createArtifactsRepo = () =>
    ({
      async listForJob() {
        return rows;
      },
      async record(_jobId: string, stage: string, kind: string, url: string) {
        recorded.push({ stage, kind, url });
      },
    }) as never;
  deps.render = async () => {
    throw new Error('publish-only mode must not render');
  };
  deps.synthesise = async () => {
    throw new Error('publish-only mode must not synthesise');
  };
  return { deps, recorded };
}

test('runJob publish mode: posts the latest rendered video without re-rendering, then delivers', async () => {
  const { deps, recorded } = publishOnlyDeps([
    {
      stage_name: 'render',
      kind: 'video',
      url: 'https://r2.test/old/fb.mp4',
      metadata: { outputId: 'fb' },
      created_at: '2026-10-14T06:00:00Z',
    },
    {
      stage_name: 'render',
      kind: 'video',
      url: 'https://r2.test/new/fb.mp4',
      metadata: { outputId: 'fb' },
      created_at: '2026-10-14T07:00:00Z',
    },
  ]);

  await runJob({ jobId: 'job-1', mode: 'publish' }, deps, createLogger({ level: 'error' }));

  assert.equal(deps.statusUpdates.at(-1), 'delivered');
  assert.equal(deps.publishCalls.length, 1);
  assert.equal(deps.publishCalls[0].video, 'https://r2.test/new/fb.mp4');
  assert.equal(deps.publishCalls[0].pageRef, 'TEST');
  assert.deepEqual(recorded, [{ stage: 'publish', kind: 'post', url: 'https://facebook.com/p1' }]);
});

// News pipeline step 1.2: the recorded post goes onto the desk shortlist row.
function deskDeps() {
  const rows = [
    {
      stage_name: 'render',
      kind: 'video',
      url: 'https://r2.test/fb.mp4',
      metadata: { outputId: 'fb' } as Record<string, unknown>,
      created_at: '2026-12-09T06:00:00Z',
    },
  ];
  const { deps } = publishOnlyDeps(rows);
  deps.createArtifactsRepo = () =>
    ({
      async listForJob() {
        return rows;
      },
      async record(_jobId: string, stage_name: string, kind: string, url: string, metadata = {}) {
        rows.push({ stage_name, kind, url, metadata, created_at: '2026-12-09T07:01:30Z' });
      },
    }) as never;
  return deps;
}

test('runJob publish mode: links the delivered post on the desk shortlist row', async () => {
  const deps = deskDeps();
  const synced: Array<{ jobId: string; postUrl: string; publishedAt: string }> = [];
  deps.confirmDeskPost = async (jobId, post) => {
    assert.equal(deps.statusUpdates.at(-1), 'delivered');
    synced.push({ jobId, ...post });
    return 'updated';
  };

  await runJob({ jobId: 'job-1', mode: 'publish' }, deps, createLogger({ level: 'error' }));

  assert.deepEqual(synced, [
    { jobId: 'job-1', postUrl: 'https://facebook.com/p1', publishedAt: '2026-12-09T07:01:30Z' },
  ]);
});

test('runJob publish mode: a desk sync failure leaves the job delivered', async () => {
  const deps = deskDeps();
  deps.confirmDeskPost = async () => {
    throw new Error('desk unreachable');
  };

  await runJob({ jobId: 'job-1', mode: 'publish' }, deps, createLogger({ level: 'error' }));

  assert.equal(deps.statusUpdates.at(-1), 'delivered');
  assert.ok(!deps.statusUpdates.includes('failed'));
});

test('runJob publish mode: never re-posts a platform that already has a publish artifact', async () => {
  const { deps } = publishOnlyDeps([
    {
      stage_name: 'render',
      kind: 'video',
      url: 'https://r2.test/fb.mp4',
      metadata: { outputId: 'fb' },
      created_at: '2026-10-14T07:00:00Z',
    },
    {
      stage_name: 'publish',
      kind: 'post',
      url: 'https://facebook.com/p0',
      metadata: { platform: 'facebook', postId: 'p0' },
      created_at: '2026-10-14T07:01:00Z',
    },
  ]);

  await runJob({ jobId: 'job-1', mode: 'publish' }, deps, createLogger({ level: 'error' }));

  assert.equal(deps.publishCalls.length, 0);
  assert.equal(deps.statusUpdates.at(-1), 'delivered');
});

function scheduledRows(publishAt: string) {
  return [
    {
      stage_name: 'render',
      kind: 'video',
      url: 'https://r2.test/fb.mp4',
      metadata: { outputId: 'fb' },
      created_at: '2026-10-30T07:00:00Z',
    },
    {
      stage_name: 'review',
      kind: 'gate-approval',
      url: '',
      metadata: { gate: 'review', publishAt },
      created_at: '2026-10-30T08:00:00Z',
    },
  ];
}

test("runJob publish mode: schedules the post for the approval's publishAt", async () => {
  const { deps } = publishOnlyDeps(scheduledRows('2026-10-30T23:00:00.000Z'));
  deps.now = () => Date.parse('2026-10-30T08:01:00Z');

  await runJob({ jobId: 'job-1', mode: 'publish' }, deps, createLogger({ level: 'error' }));

  assert.equal(deps.publishCalls[0].scheduleAt, '2026-10-30T23:00:00.000Z');
  assert.equal(deps.statusUpdates.at(-1), 'delivered');
});

test('runJob publish mode: a scheduled time that has already come posts now', async () => {
  const { deps } = publishOnlyDeps(scheduledRows('2026-10-30T08:05:00.000Z'));
  deps.now = () => Date.parse('2026-10-30T08:01:00Z');

  await runJob({ jobId: 'job-1', mode: 'publish' }, deps, createLogger({ level: 'error' }));

  assert.equal(deps.publishCalls[0].scheduleAt, undefined);
  assert.equal(deps.statusUpdates.at(-1), 'delivered');
});

function reelRows(publishAt: string) {
  const [render, approval] = scheduledRows(publishAt);
  return [
    { ...render, metadata: { outputId: 'fb', aspectRatio: '9:16', durationSec: 30 } },
    approval,
  ];
}

function reelProvider(
  deps: ReturnType<typeof publishOnlyDeps>['deps'],
  onPost?: (args: Record<string, unknown>) => Promise<void>,
) {
  const calls: Array<Record<string, unknown>> = [];
  deps.createPublishProviderFor = () =>
    ({
      async post(args: Record<string, unknown>) {
        calls.push(args);
        await onPost?.(args);
        return { postId: 'v77', url: 'https://www.facebook.com/reel/v77' };
      },
    }) as never;
  return calls;
}

test('runJob publish mode: a reel with a future publishAt is held, with nothing sent to Facebook', async () => {
  const { deps, recorded } = publishOnlyDeps(reelRows('2026-10-30T23:00:00.000Z'));
  deps.now = () => Date.parse('2026-10-30T08:01:00Z');
  const calls = reelProvider(deps);

  await runJob({ jobId: 'job-1', mode: 'publish' }, deps, createLogger({ level: 'error' }));

  assert.equal(calls.length, 0);
  assert.deepEqual(recorded, []);
  assert.equal(deps.statusUpdates.at(-1), 'awaiting_publish_time');
});

const coverRow = {
  stage_name: 'render',
  kind: 'cover',
  url: 'https://r2.test/fb-cover.jpg',
  metadata: { outputId: 'fb', atSec: 2 },
  created_at: '2026-10-30T07:00:01Z',
};

test('runJob publish mode: once publishAt has passed, a held reel is posted with its cover', async () => {
  const { deps, recorded } = publishOnlyDeps([...reelRows('2026-10-30T23:00:00.000Z'), coverRow]);
  deps.now = () => Date.parse('2026-10-30T23:00:30Z');
  const calls = reelProvider(deps, async (args) => {
    await (args.onFinished as (id: string) => Promise<void>)('v77');
  });

  await runJob({ jobId: 'job-1', mode: 'publish' }, deps, createLogger({ level: 'error' }));

  assert.equal(calls.length, 1);
  assert.equal(calls[0].scheduleAt, undefined);
  assert.equal(calls[0].reel, true);
  assert.equal(calls[0].cover, 'https://r2.test/fb-cover.jpg');
  assert.equal(calls[0].finishedVideoId, undefined);
  assert.deepEqual(recorded, [
    { stage: 'publish-finish', kind: 'reel-finished', url: '' },
    { stage: 'publish', kind: 'post', url: 'https://www.facebook.com/reel/v77' },
  ]);
  assert.equal(deps.statusUpdates.at(-1), 'delivered');
});

test('runJob publish mode: a retry after finish went through only confirms the reel', async () => {
  const { deps } = publishOnlyDeps([
    ...reelRows('2026-10-30T23:00:00.000Z'),
    {
      stage_name: 'publish-finish',
      kind: 'reel-finished',
      url: '',
      metadata: { platform: 'facebook', videoId: 'v77' },
      created_at: '2026-10-30T23:00:40Z',
    },
  ]);
  deps.now = () => Date.parse('2026-10-30T23:02:30Z');
  const calls = reelProvider(deps);

  await runJob({ jobId: 'job-1', mode: 'publish' }, deps, createLogger({ level: 'error' }));

  assert.equal(calls[0].finishedVideoId, 'v77');
  assert.equal(deps.statusUpdates.at(-1), 'delivered');
});

test('runJob publish mode: fails clearly when the job has no rendered video', async () => {
  const { deps } = publishOnlyDeps([]);

  await assert.rejects(
    () => runJob({ jobId: 'job-1', mode: 'publish' }, deps, createLogger({ level: 'error' })),
    /no rendered video for "facebook"/,
  );
  assert.equal(deps.publishCalls.length, 0);
  assert.equal(deps.statusUpdates.at(-1), 'failed');
  assert.deepEqual(
    { stage: deps.failures[0].stage, retryable: deps.failures[0].retryable },
    { stage: 'publish', retryable: false },
  );
});

test('runJob: a missing upload fails at the assets step, not retryable', async () => {
  const deps = fakeDeps('/unused.mp4');
  deps.fetchFn = (async () =>
    new Response('not found', { status: 404 })) as unknown as typeof fetch;

  await assert.rejects(
    () => runJob({ jobId: 'job-1' }, deps, createLogger({ level: 'error' })),
    /raw asset not found for shot "s1"/,
  );
  assert.equal(deps.statusUpdates.at(-1), 'failed');
  assert.deepEqual(
    { stage: deps.failures[0].stage, retryable: deps.failures[0].retryable },
    { stage: 'assets', retryable: false },
  );
});

test('runJob: a failed job sends one alert; a failing alert never hides the job error', async () => {
  const deps = fakeDeps('/unused.mp4');
  deps.fetchFn = (async () =>
    new Response('not found', { status: 404 })) as unknown as typeof fetch;
  const alerts: Array<{ jobId: string; stage: string; retryable: boolean }> = [];
  deps.alertJobFailed = async (job, failure) => {
    alerts.push({ jobId: job.id, stage: failure.stage, retryable: failure.retryable });
  };

  await assert.rejects(
    () => runJob({ jobId: 'job-1' }, deps, createLogger({ level: 'error' })),
    /raw asset not found/,
  );
  assert.deepEqual(alerts, [{ jobId: 'job-1', stage: 'assets', retryable: false }]);

  const again = fakeDeps('/unused.mp4');
  again.fetchFn = deps.fetchFn;
  again.alertJobFailed = async () => {
    throw new Error('telegram down');
  };
  await assert.rejects(
    () => runJob({ jobId: 'job-1' }, again, createLogger({ level: 'error' })),
    /raw asset not found/,
  );
  assert.equal(again.statusUpdates.at(-1), 'failed');
});

test('runJob: clips-overlay mixes in a library music bed picked by mood, and records it', async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'run-job-test-'));
  try {
    const clipPath = path.join(workDir, 's1.mp4');
    await makeSyntheticClip(clipPath);

    const deps = fakeDeps(clipPath, {
      audio: { voice: 'bm_george', speed: 1, music: { mood: 'tension' } },
    });
    const library = {
      version: 1,
      tracks: [
        {
          id: 'tension-01',
          file: 'tension-01.mp3',
          source: 'pixabay',
          licence: 'pixabay-content-license',
          moods: ['tension'],
        },
        {
          id: 'hope-01',
          file: 'hope-01.mp3',
          source: 'pixabay',
          licence: 'pixabay-content-license',
          moods: ['hope'],
        },
      ],
    };
    const clipFetch = deps.fetchFn!;
    deps.fetchFn = (async (url: string) => {
      if (url.endsWith('music/library.json')) return new Response(JSON.stringify(library));
      if (url.endsWith('music/tension-01.mp3')) return new Response('tension-bytes');
      return clipFetch(url);
    }) as typeof fetch;
    const rendered: Array<string | undefined> = [];
    const render = deps.render;
    deps.render = async (timeline, opts) => {
      rendered.push(timeline.music?.path);
      return render(timeline, opts);
    };

    await runJob({ jobId: 'job-1' }, deps, createLogger({ level: 'error' }));

    assert.equal(deps.statusUpdates.at(-1), 'delivered');
    assert.equal(rendered.length, 1);
    assert.match(rendered[0] ?? '', /music[\\/]tension-01\.mp3$/);
    assert.ok(
      deps.artifacts.some((a) => a.kind === 'music-bed' && a.url === 'music/tension-01.mp3'),
    );
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

// ---- Track P (P.4): assets_review gate + case-file brand watermark ----

function gatedCaseFileWorld(imagePath: string, logoPath: string) {
  const manifest = Manifest.parse({
    version: '1',
    projectRef: 'test-project',
    template: 'case-file',
    visual: { mode: 'case-file' },
    shots: [
      {
        id: 's1',
        image: 'doc1.png',
        voiceover_text: 'A narrated page.',
        highlights: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.05 }],
      },
    ],
    case_file: { caseId: 'test-case', aspectRatio: '16:9' },
    outputs: ['fb'],
    gates: ['assets_review'],
    publish: [],
    captions: {},
  });
  const statusUpdates: string[] = [];
  const failures: Array<{ stage: string; error: string }> = [];
  const artifacts: Array<{ stage_name: string; kind: string; url: string }> = [];
  const rendered: Array<{ watermark?: { path?: string } }> = [];
  const drawn: string[] = [];
  let status = 'queued';
  const stageStore = new Map<string, unknown>();

  const deps: RunJobDeps = {
    jobsRepo: {
      async getById() {
        return {
          id: 'job-1',
          org_id: 'org-test',
          project_id: 'proj-1',
          manifest,
          status,
          created_at: '',
          updated_at: '',
        };
      },
      async updateStatus(_id: string, s: string) {
        statusUpdates.push(s);
        status = s;
      },
      async updateStatusIf(_id: string, from: string, s: string) {
        if (status !== from) return false;
        statusUpdates.push(s);
        status = s;
        return true;
      },
      async markFailed(_id: string, failure: { stage: string; error: string }) {
        statusUpdates.push('failed');
        failures.push(failure);
      },
    } as never,
    projectsRepo: {
      async getById() {
        return {
          id: 'proj-1',
          org_id: 'org-test',
          slug: 'test-project',
          config: {
            slug: 'test-project',
            orgId: 'org-test',
            brand: { fonts: [], colours: [], musicBeds: [], watermark: 'brand/test/logo.png' },
            defaults: { template: 'case-file', voice: 'bm_george', speed: 1, outputs: ['fb'] },
            gates: [],
            publishTargets: [],
            providers: {
              tts: 'kokoro-js',
              captions: 'whisper',
              image: 'fal',
              storage: 'local',
              publish: 'facebook',
            },
            qa: { targetLufs: -14, maxTruePeakDb: -1.0, visionCheck: false },
          },
        };
      },
    } as never,
    createArtifactsRepo: () =>
      ({
        async record(_job: string, stage_name: string, kind: string, url: string) {
          artifacts.push({ stage_name, kind, url });
          return {};
        },
        async listForJob() {
          return artifacts;
        },
      }) as never,
    createStageStore: () =>
      ({
        async getLastRun(_jobId: string, stageName: string, outputId?: string) {
          return stageStore.get(`${stageName}:${outputId ?? ''}`) ?? null;
        },
        async recordStart() {},
        async recordEnd(_jobId: string, stageName: string, result: never, outputId?: string) {
          stageStore.set(`${stageName}:${outputId ?? ''}`, result);
        },
        async log() {},
      }) as never,
    createStorage: () =>
      ({
        async signedUrl(key: string) {
          return `https://fake-storage.test/${key}`;
        },
        async put({ key }: { localPath: string; key: string }) {
          return { url: `https://fake-storage.test/${key}` };
        },
        async presignUpload(key: string) {
          return key;
        },
      }) as never,
    synthesise: async () => {
      const wavPath = path.join(os.tmpdir(), `fake-vo-${Date.now()}.wav`);
      await writeFile(wavPath, 'fake-wav-bytes');
      return { wavPath, durationSec: 3.0 };
    },
    compileClipsOverlay: () => {
      throw new Error('not used');
    },
    compileCaseFile,
    compileStillsKenburns: () => {
      throw new Error('not used');
    },
    compileShorts916: () => {
      throw new Error('not used');
    },
    compileCompilation: () => {
      throw new Error('not used');
    },
    compileCarousel: () => {
      throw new Error('not used');
    },
    renderCarouselStills: () => {
      throw new Error('not used');
    },
    createCarouselPublishProviderFor: () => {
      throw new Error('not used');
    },
    parseShotlistV2: () => {
      throw new Error('not used');
    },
    render: async (timeline, opts) => {
      await mkdir(opts.outputDir, { recursive: true });
      const outputPath = path.join(opts.outputDir, `${timeline.contentId}.mp4`);
      await writeFile(outputPath, 'fake-mp4-bytes');
      rendered.push(timeline as never);
      return outputPath;
    },
    createPublishProviderFor: () => {
      throw new Error('not used');
    },
    measureVideo: async () => ({
      durationSec: 3 + 2.5,
      width: 1920,
      height: 1080,
      fps: 30,
      integratedLufs: -14,
      truePeakDb: -3,
    }),
    detectBlackFrames: async () => [],
    drawProof: async ({ output }) => {
      drawn.push(output);
      await writeFile(output, 'proof');
    },
    fetchFn: (async (url: string) => {
      const file = url.endsWith('/logo.png') ? logoPath : imagePath;
      return new Response(new Uint8Array(await readFile(file)), { status: 200 });
    }) as unknown as typeof fetch,
  };
  return { deps, statusUpdates, failures, artifacts, rendered, drawn };
}

test('runJob: assets_review stops before rendering with proofs, then renders (with the brand watermark) once approved', async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'run-job-assets-review-'));
  try {
    const imagePath = path.join(workDir, 'doc1.png');
    const logoPath = path.join(workDir, 'logo.png');
    await writeFile(imagePath, 'fake-image-bytes');
    await writeFile(logoPath, 'fake-logo-bytes');
    const w = gatedCaseFileWorld(imagePath, logoPath);
    const logger = createLogger({ level: 'error' });

    await runJob({ jobId: 'job-1' }, w.deps, logger);
    assert.deepEqual(w.statusUpdates, ['dispatched', 'running', 'awaiting_review:assets_review']);
    assert.equal(w.rendered.length, 0);
    assert.equal(w.drawn.length, 1);
    assert.deepEqual(
      w.artifacts.map((a) => [a.stage_name, a.kind, a.url]),
      [
        [
          'assets_review',
          'assets-proof',
          'https://fake-storage.test/jobs/job-1/review/assets_review/s1.png',
        ],
      ],
    );

    // What approveGate does for a pre-render gate: record + re-queue.
    w.artifacts.push({ stage_name: 'assets_review', kind: 'gate-approval', url: '' });
    await w.deps.jobsRepo.updateStatus('job-1', 'queued');
    w.statusUpdates.length = 0;

    await runJob({ jobId: 'job-1' }, w.deps, logger);
    assert.deepEqual(w.failures, []);
    assert.deepEqual(w.statusUpdates, ['dispatched', 'running', 'delivered']);
    assert.equal(w.rendered.length, 1);
    assert.equal(w.drawn.length, 1, 'no new proofs once approved');
    assert.ok(w.rendered[0]!.watermark?.path?.endsWith(`${path.sep}logo.png`));
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('runJob: a brand watermark that cannot be downloaded fails the job, never renders unbranded', async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'run-job-watermark-'));
  try {
    const imagePath = path.join(workDir, 'doc1.png');
    await writeFile(imagePath, 'fake-image-bytes');
    const w = gatedCaseFileWorld(imagePath, path.join(workDir, 'missing.png'));
    w.artifacts.push({ stage_name: 'assets_review', kind: 'gate-approval', url: '' });
    w.deps.fetchFn = (async (url: string) =>
      url.endsWith('/logo.png')
        ? new Response(null, { status: 404 })
        : new Response(new Uint8Array(await readFile(imagePath)))) as unknown as typeof fetch;

    await runJob({ jobId: 'job-1' }, w.deps, createLogger({ level: 'error' })).catch(() => {});
    assert.equal(w.rendered.length, 0);
    assert.equal(w.statusUpdates.at(-1), 'failed');
    assert.match(
      w.failures[0]!.error,
      /brand watermark "brand\/test\/logo.png" could not be downloaded/,
    );
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('fitsReel: 9:16 and 3–90 s only; a render without its shape stays a plain video', () => {
  assert.equal(fitsReel({ outputId: 'fb', aspectRatio: '9:16', durationSec: 76 }), true);
  assert.equal(fitsReel({ outputId: 'fb', aspectRatio: '16:9', durationSec: 76 }), false);
  assert.equal(fitsReel({ outputId: 'fb', aspectRatio: '9:16', durationSec: 95 }), false);
  assert.equal(fitsReel({ outputId: 'fb' }), false);
});

test('runJob publish mode: a 9:16 render under 90 s publishes as a reel with the AI label', async () => {
  const { deps } = publishOnlyDeps([
    {
      stage_name: 'render',
      kind: 'video',
      url: 'https://r2.test/fb.mp4',
      metadata: { outputId: 'fb', aspectRatio: '9:16', durationSec: 64 },
      created_at: '2026-11-05T07:00:00Z',
    },
  ]);
  await runJob({ jobId: 'job-1', mode: 'publish' }, deps, createLogger({ level: 'error' }));
  assert.equal(deps.publishCalls[0]!.reel, true);
  assert.equal(deps.publishCalls[0]!.aiDisclosure, true);
});

test('the reel cover frame always shows the case-file title, before it fades', () => {
  for (const firstSceneSecs of [1, 2.5, 4, 6, 12]) {
    const timeline = compileCaseFile({
      contentId: 'c',
      caseId: 'cover-title',
      aspectRatio: '9:16',
      scenes: [
        { id: 's1', durationSecs: firstSceneSecs, overlayText: 'His therapy stopped early' },
      ],
      findNarrationPath: () => null,
      narrationDurationSec: () => 0,
      transcribedWords: () => null,
    });
    const overlay = timeline.scenes[0]!.overlay!;
    const at = coverTimeSec(firstSceneSecs);
    // TitleOverlay.tsx fades over the last 0.25 s before outSec.
    assert.ok(
      at >= overlay.inSec && at < overlay.outSec - 0.25,
      `${firstSceneSecs}s scene: cover at ${at}`,
    );
  }
});

// France Aujourd'hui, 2026-12-05 (jobs 5803ce52, 9779af62): a finished reel
// from a Drive link rendered, then QA reran the assets stage on the raw
// manifest (no clip), failed it and retried for ~80 min. It also needed an
// end card and a fake 0.1 s overlay just to compile.
test('runJob: a finished reel from source.url renders once with ffmpeg and stops at final review, with only the label, logo and loudness added', async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'run-job-test-'));
  try {
    const clipPath = path.join(workDir, 'reel.mp4');
    await makeSyntheticClip(clipPath);
    const deps = fakeDeps(clipPath, {
      shots: [
        {
          id: 's1',
          fit: 'clip',
          source: { url: 'https://drive.google.com/file/d/abc123/view?usp=sharing' },
        },
      ],
      end_card: undefined,
      gates: ['final_review'],
      publish: ['facebook'],
    });
    deps.projectsRepo = {
      async getById() {
        return {
          id: 'proj-1',
          org_id: 'org-test',
          slug: 'test-project',
          config: {
            ...baseProject,
            brand: {
              fonts: [],
              colours: [],
              musicBeds: [],
              watermark: 'brand/test/logo.png',
              label: 'Visualisation IA',
            },
          },
        };
      },
    } as never;
    const rendered: TimelineT[] = [];
    const render = deps.render;
    deps.render = async () => {
      throw new Error('a finished reel should not go through Remotion');
    };
    deps.renderFfmpeg = async (timeline, opts) => {
      rendered.push(timeline);
      return render(timeline, opts);
    };
    const measure = deps.measureVideo;
    deps.measureVideo = async (p) => ({ ...(await measure(p)), fps: 25 });

    await runJob({ jobId: 'job-1' }, deps, createLogger({ level: 'error' }));

    assert.deepEqual(deps.failures, []);
    assert.deepEqual(deps.statusUpdates, [
      'queued',
      'dispatched',
      'running',
      'awaiting_review:final_review',
    ]);
    assert.deepEqual(rendered[0]!.loudnorm, { targetLufs: -14, maxTruePeakDb: -1 });
    assert.equal(deps.artifacts.filter((a) => a.kind === 'video').length, 1);
    assert.equal(deps.publishCalls.length, 0);
    const [timeline] = rendered;
    assert.equal(timeline!.cta, undefined);
    assert.equal(timeline!.scenes[0]!.overlay, undefined);
    assert.equal(timeline!.watermark!.text, 'Visualisation IA');
    assert.equal(path.basename(timeline!.watermark!.path!), 'logo.png');
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('runJob: watermark.logo false leaves the logo off a clips-overlay reel, which still gets the loudness target', async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'run-job-test-'));
  try {
    const clipPath = path.join(workDir, 's1.mp4');
    await makeSyntheticClip(clipPath);
    const deps = fakeDeps(clipPath, { watermark: { text: 'AI visualisation', logo: false } });
    deps.projectsRepo = {
      async getById() {
        return {
          id: 'proj-1',
          org_id: 'org-test',
          slug: 'test-project',
          config: {
            ...baseProject,
            brand: { fonts: [], colours: [], musicBeds: [], watermark: 'brand/test/logo.png' },
          },
        };
      },
    } as never;
    const rendered: TimelineT[] = [];
    const render = deps.render;
    deps.render = async (timeline, opts) => {
      rendered.push(timeline);
      return render(timeline, opts);
    };

    await runJob({ jobId: 'job-1' }, deps, createLogger({ level: 'error' }));

    assert.equal(deps.statusUpdates.at(-1), 'delivered');
    assert.equal(rendered[0]!.watermark!.path, undefined);
    assert.equal(rendered[0]!.watermark!.text, 'AI visualisation');
    // A reel with text and narration still goes through Remotion, and gets
    // the same loudness pass as a finished reel.
    assert.deepEqual(rendered[0]!.loudnorm, { targetLufs: -14, maxTruePeakDb: -1 });
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

// France Aujourd'hui, 2026-12-05 (jobs 9b36920b, 547f27ef): shorts-916 read
// only shorts916.images, so images fetched from source.url were never used.
test('runJob: shorts-916 uses each shot’s source.url image under its shot id', async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'run-job-test-'));
  try {
    const stillPath = path.join(workDir, 'still.png');
    await execFileAsync('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:s=1080x1920',
      '-frames:v',
      '1',
      stillPath,
    ]);
    const deps = fakeDeps(stillPath, {
      template: 'shorts-916',
      visual: { mode: 'shorts-916' },
      end_card: undefined,
      gates: ['final_review'],
      shots: [
        { id: 's1', source: { url: 'https://drive.google.com/file/d/img1/view?usp=sharing' } },
        { id: 's2', source: { url: 'https://drive.google.com/file/d/img2/view?usp=sharing' } },
      ],
      shorts916: {
        output: 'fb',
        scenes: [
          { image: 's1', title: 'Sainte-Barbe', vo: 'Un.', target_duration_sec: 3 },
          { image: 's2', vo: 'Deux.', target_duration_sec: 3 },
        ],
      },
    });
    const resolved: string[] = [];
    deps.compileShorts916 = (params) => {
      for (const key of ['s1', 's2']) resolved.push(params.resolveImagePath(key));
      return compileShorts916(params);
    };
    deps.renderFfmpeg = deps.render;
    const measure = deps.measureVideo;
    deps.measureVideo = async (p) => ({ ...(await measure(p)), fps: 25 });

    await runJob({ jobId: 'job-1' }, deps, createLogger({ level: 'error' }));

    assert.deepEqual(deps.failures, []);
    assert.equal(deps.statusUpdates.at(-1), 'awaiting_review:final_review');
    assert.equal(resolved.length, 2);
    for (const [i, p] of resolved.entries()) {
      assert.match(p, new RegExp(`stills/source-[0-9a-f]{12}\\.jpg$`));
      assert.ok(p.includes(path.sep + 'stills' + path.sep), `s${i + 1}: ${p}`);
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

// cancel_job on a running job: the worker polls the status, stops the render,
// and leaves the job cancelled (never failed, never posted).
function cancellable(deps: FakeDeps) {
  let cancelled = false;
  const getById = deps.jobsRepo.getById.bind(deps.jobsRepo);
  deps.jobsRepo.getById = (async (id: string) => {
    const job = await getById(id);
    return job && { ...job, status: cancelled ? 'cancelled' : job.status };
  }) as never;
  return () => void (cancelled = true);
}

test('runJob: a job cancelled mid-render stops the render and stays cancelled', async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'run-job-test-'));
  try {
    const clipPath = path.join(workDir, 's1.mp4');
    await makeSyntheticClip(clipPath);
    const deps = fakeDeps(clipPath, { publish: ['facebook'] });
    const cancel = cancellable(deps);
    let renderStopped = false;
    deps.render = async (_timeline, opts) => {
      cancel();
      // A long render that only ends when the job's signal aborts it.
      await new Promise<void>((resolve) => {
        if (opts.signal?.aborted) return resolve();
        opts.signal?.addEventListener('abort', () => resolve(), { once: true });
        setTimeout(resolve, 5_000);
      });
      renderStopped = opts.signal?.aborted ?? false;
      opts.signal?.throwIfAborted();
      throw new Error('render was not stopped');
    };

    await assert.rejects(
      runJob({ jobId: 'job-1', cancelPollMs: 20 }, deps, createLogger({ level: 'error' })),
      (err) => err instanceof JobCancelledError,
    );
    assert.equal(renderStopped, true);
    assert.deepEqual(deps.failures, []);
    assert.equal(deps.publishCalls.length, 0);
    assert.ok(!deps.statusUpdates.includes('delivered'));
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('runJob: a cancel that lands after the render is checked before posting', async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'run-job-test-'));
  try {
    const clipPath = path.join(workDir, 's1.mp4');
    await makeSyntheticClip(clipPath);
    const deps = fakeDeps(clipPath, { publish: ['facebook'] });
    const cancel = cancellable(deps);
    const render = deps.render;
    deps.render = async (timeline, opts) => {
      const out = await render(timeline, opts);
      cancel();
      return out;
    };

    // Polling far too slowly to notice: the check before posting catches it.
    await assert.rejects(
      runJob({ jobId: 'job-1', cancelPollMs: 60_000 }, deps, createLogger({ level: 'error' })),
      (err) => err instanceof JobCancelledError,
    );
    assert.equal(deps.publishCalls.length, 0);
    assert.deepEqual(deps.failures, []);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('runJob: a cancel that lands as the job finishes is not overwritten by review', async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'run-job-test-'));
  try {
    const clipPath = path.join(workDir, 's1.mp4');
    await makeSyntheticClip(clipPath);
    const deps = fakeDeps(clipPath, { gates: ['final_review'] });
    const cancel = cancellable(deps);
    deps.jobsRepo.updateStatusIf = (async (_id: string, from: string, to: string) => {
      if (from !== 'running') return true;
      cancel();
      void to;
      return false;
    }) as never;

    await assert.rejects(
      runJob({ jobId: 'job-1', cancelPollMs: 60_000 }, deps, createLogger({ level: 'error' })),
      (err) => err instanceof JobCancelledError,
    );
    assert.deepEqual(deps.failures, []);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('withYoutubeExtras: long-form vs Short, the job settings, and the .srt only when asked', () => {
  const row = (kind: string, url: string, metadata: Record<string, unknown>) =>
    ({ kind, url, metadata, created_at: '2026-12-21T10:00:00Z' }) as never;
  const base = {
    platform: 'youtube',
    pageRef: 'UFA',
    video: 'v',
    caption: 'c',
    aiDisclosure: true,
  };
  const manifest = (youtube?: Record<string, unknown>) =>
    Manifest.parse({
      version: '1',
      projectRef: 'UFA_ep1',
      template: 'case-file',
      visual: { mode: 'case-file' },
      case_file: { caseId: 'ep1' },
      shots: [{ id: 's1', voiceover_text: 'x' }],
      outputs: ['yt'],
      youtube,
    });
  const longForm = [
    row('video', 'https://r2/yt.mp4', { outputId: 'yt', aspectRatio: '16:9', durationSec: 612 }),
    row('captions-srt', 'https://r2/yt.en.srt', { outputId: 'yt', language: 'en' }),
  ];

  const full = withYoutubeExtras(
    base,
    manifest({ containsSyntheticMedia: false, uploadCaptionsSrt: true, categoryId: '17' }),
    longForm,
  );
  assert.equal(full.aiDisclosure, false);
  assert.deepEqual(full.youtube, {
    shortForm: false,
    hasPaidProductPlacement: false,
    categoryId: '17',
    captions: { url: 'https://r2/yt.en.srt', language: 'en' },
  });

  const short = withYoutubeExtras(base, manifest(), [
    row('video', 'https://r2/yt.mp4', { outputId: 'yt', aspectRatio: '9:16', durationSec: 58 }),
  ]);
  assert.equal(short.aiDisclosure, true);
  assert.equal(short.youtube?.shortForm, true);
  assert.equal(short.youtube?.captions, undefined);
  // An .srt exists but the job didn't ask to upload it.
  assert.equal(withYoutubeExtras(base, manifest(), longForm).youtube?.captions, undefined);
});

async function imageReelDeps(workDir: string, library: unknown) {
  const stillPath = path.join(workDir, 'still.jpg');
  await execFileAsync('ffmpeg', [
    '-y',
    '-f',
    'lavfi',
    '-i',
    'color=c=blue:s=1080x1920',
    '-frames:v',
    '1',
    stillPath,
  ]);
  const musicPath = path.join(workDir, 'music.mp3');
  await execFileAsync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'sine=duration=3', musicPath]);
  const deps = fakeDeps(stillPath, {
    template: 'image-reel',
    visual: { mode: 'image-reel' },
    end_card: undefined,
    gates: ['final_review'],
    audio: { music: { file: 'Solidarity_Heroes_Soft_Epic_02.mp3' } },
    shots: ['s1', 's2', 's3', 's4'].map((id) => ({
      id,
      source: { url: `https://drive.google.com/file/d/${id}/view?usp=sharing` },
      overlay_text: 'Il est entré dans la maison',
    })),
  });
  const fetchFn = deps.fetchFn!;
  deps.fetchFn = (async (url: string, init?: RequestInit) => {
    if (String(url).endsWith('music/library.json')) return new Response(JSON.stringify(library));
    if (/music\/.*\.mp3$/.test(String(url))) return new Response(await readFile(musicPath));
    return fetchFn(url, init);
  }) as typeof fetch;
  deps.compileImageReel = compileImageReel;
  deps.renderFfmpeg = deps.render;
  const measure = deps.measureVideo;
  deps.measureVideo = async (p) => ({ ...(await measure(p)), fps: 30 });
  return deps;
}

test('runJob: image-reel takes one linked image per shot and the named track', async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'run-job-test-'));
  try {
    const deps = await imageReelDeps(workDir, {
      version: 1,
      tracks: [
        {
          id: 'solidarity-heroes-soft-epic-02',
          file: 'solidarity-heroes-soft-epic-02.mp3',
          source: 'pixabay',
          licence: 'pixabay-content-license',
        },
      ],
    });
    let compiled: Parameters<typeof compileImageReel>[0] | undefined;
    deps.compileImageReel = (params) => {
      compiled = params;
      return compileImageReel(params);
    };

    await runJob({ jobId: 'job-1' }, deps, createLogger({ level: 'error' }));

    assert.deepEqual(deps.failures, []);
    assert.equal(deps.statusUpdates.at(-1), 'awaiting_review:final_review');
    assert.deepEqual(Object.keys(compiled!.imagePaths), ['s1', 's2', 's3', 's4']);
    assert.match(compiled!.music!.path, /solidarity-heroes-soft-epic-02\.mp3$/);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('runJob: image-reel fails rather than render silent when its track is missing', async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'run-job-test-'));
  try {
    const deps = await imageReelDeps(workDir, { version: 1, tracks: [] });
    await assert.rejects(
      runJob({ jobId: 'job-1' }, deps, createLogger({ level: 'error' })),
      /Solidarity_Heroes_Soft_Epic_02\.mp3.*could not be loaded/,
    );
    assert.equal(deps.statusUpdates.at(-1), 'failed');
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});
