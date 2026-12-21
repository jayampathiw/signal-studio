import { execFile } from 'child_process';
import { mkdirSync, copyFileSync, renameSync, rmSync, readdirSync, writeFileSync } from 'fs';
import { join, basename, dirname } from 'path';
import { fileURLToPath } from 'url';
import { promisify } from 'util';

import { bundle } from '@remotion/bundler';
import { makeCancelSignal, renderMedia, selectComposition } from '@remotion/renderer';
import type { TimelineT as Timeline } from '@signal-studio/core/schemas';
import { registerEngine } from '@signal-studio/render-core/engine';
import { mixEpisodeAudio, muxAudio } from '@signal-studio/render-ffmpeg/episode-mix';
// timeline.v1 (zod) — a strict superset of every field this file and its
// compositions actually read (contentId/aspectRatio/scenes/watermark/
// template/caseMeta all carry over from the old @signal-studio/types
// version, which this replaces per P2.1: "compositions read only
// timeline.v1"), plus the fields P1.1/P2.1 added specifically for
// clips-overlay (playbackRate, overlay, voStartSec, trimInSec, sourceMuted,
// music.gainDb, cta, watermark.position 'top-left').

const FONTS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'fonts');

const isRemoteUrl = (p: string) => /^https?:\/\//i.test(p);

const remotionEngine = {
  name: 'remotion',

  async render(
    timeline: Timeline,
    { outputDir, signal }: { outputDir: string; signal?: AbortSignal },
  ): Promise<string> {
    mkdirSync(outputDir, { recursive: true });

    // Headless Chrome refuses file:// asset loads, so local scene/narration/watermark
    // files must be served by Remotion's bundler static server instead. We stage a
    // *copy* of just the referenced files into a small scratch dir (never the assets'
    // own directory, which could be arbitrarily large/unrelated — e.g. a whole repo
    // root) and point `publicDir` at that. Remote (https) URLs pass through as-is.
    const stagingDir = join(outputDir, `.remotion-assets-${timeline.contentId}`);
    rmSync(stagingDir, { recursive: true, force: true });
    mkdirSync(stagingDir, { recursive: true });
    const assetRefs = stageLocalAssets(timeline, stagingDir);
    stageFonts(stagingDir);

    let bundled: string | undefined;
    try {
      bundled = await bundle({
        entryPoint: new URL('./index.ts', import.meta.url).pathname,
        publicDir: stagingDir,
      });

      // Map Timeline → Remotion composition props
      // Currently only NewsCard + CaseFile are implemented. Extend this switch as
      // compositions are built.
      const compositionId = resolveComposition(timeline);
      const inputProps = timelineToProps(timeline, assetRefs);
      // inputProps must also go to selectComposition — CaseFile's calculateMetadata
      // (variable episode length) needs the real scenes, not defaultProps, to compute
      // durationInFrames correctly.
      const composition = await selectComposition({
        serveUrl: bundled,
        id: compositionId,
        inputProps,
      });

      const outputPath = join(outputDir, `${timeline.contentId}.mp4`);
      // Track F: a timeline with an episode mix renders its picture muted;
      // the audio is mixed from stems and muxed in afterwards.
      const picturePath = timeline.audioMix
        ? join(outputDir, `${timeline.contentId}.picture.mp4`)
        : outputPath;
      // A cancelled job (cancel_job) stops the render mid-way.
      signal?.throwIfAborted();
      const { cancelSignal, cancel } = makeCancelSignal();
      signal?.addEventListener('abort', () => cancel(), { once: true });
      const options = {
        composition,
        serveUrl: bundled,
        codec: 'h264' as const,
        inputProps,
        cancelSignal,
        muted: timeline.muted === true,
        // Measured on 2 cores (2026-12-06): ~12% faster than the default
        // preset. Concurrency (+9%) and OffthreadVideo threads/cache (+11%,
        // 1 GB) weren't worth their memory; nearly all the time is Chrome
        // pulling full-size frames out of the clip.
        x264Preset: 'veryfast' as const,
        ...renderTuning(process.env),
      };
      // Track F: a long muted picture (an episode whose audio is mixed
      // separately) renders in chunks of REMOTION_CHUNK_FRAMES, joined
      // without re-encoding, so memory and temp disk stay bounded by a chunk
      // rather than the episode. Pictures with their own audio never chunk.
      const ranges =
        timeline.muted === true
          ? chunkRanges(composition.durationInFrames, Number(process.env.REMOTION_CHUNK_FRAMES))
          : [];
      if (ranges.length > 1) {
        const parts: string[] = [];
        for (const [i, frameRange] of ranges.entries()) {
          const part = join(outputDir, `${timeline.contentId}.part${i}.mp4`);
          await renderMedia({ ...options, frameRange, outputLocation: part });
          parts.push(part);
        }
        await concatParts(parts, picturePath, signal);
      } else {
        await renderMedia({ ...options, outputLocation: picturePath });
      }
      if (timeline.audioMix) {
        await mixAndMux(
          timeline,
          picturePath,
          outputPath,
          composition.durationInFrames / composition.fps,
          signal,
        );
      } else if (timeline.loudnorm) {
        await normaliseLoudness(outputPath, timeline.loudnorm, signal);
      }

      return outputPath;
    } finally {
      rmSync(stagingDir, { recursive: true, force: true });
      // bundle() writes a fresh ~30 MB webpack bundle to the OS temp dir on every
      // call and never cleans it up — on the long-lived worker that fills the disk.
      if (bundled) rmSync(bundled, { recursive: true, force: true });
    }
  },
};

// Track F: render tuning for long episodes on small hosts, from env; unset
// leaves Remotion's defaults (exactly as before). `REMOTION_CONCURRENCY` is a
// number or a percentage of cores; `REMOTION_MEDIA_CACHE_BYTES` caps the
// decoded-media caches; `REMOTION_DISALLOW_PARALLEL_ENCODING=true` encodes
// after rendering instead of alongside (less memory); `REMOTION_GL` picks
// Chrome's GL backend (e.g. `swangle`).
type GlBackend = 'swangle' | 'angle' | 'egl' | 'swiftshader' | 'vulkan' | 'angle-egl';
export function renderTuning(env: Record<string, string | undefined>) {
  const out: {
    concurrency?: number | string;
    offthreadVideoCacheSizeInBytes?: number;
    mediaCacheSizeInBytes?: number;
    disallowParallelEncoding?: boolean;
    chromiumOptions?: { gl: GlBackend };
  } = {};
  const c = env.REMOTION_CONCURRENCY?.trim();
  if (c) out.concurrency = /%$/.test(c) ? c : Number(c);
  const cache = Number(env.REMOTION_MEDIA_CACHE_BYTES);
  if (cache > 0) {
    out.offthreadVideoCacheSizeInBytes = cache;
    out.mediaCacheSizeInBytes = cache;
  }
  if (env.REMOTION_DISALLOW_PARALLEL_ENCODING === 'true') out.disallowParallelEncoding = true;
  const gl = env.REMOTION_GL?.trim();
  if (gl) out.chromiumOptions = { gl: gl as GlBackend };
  return out;
}

// The master track: narration at each scene's start, the music beds (the
// last one carried through the outro), ambience and SFX, mastered to the
// timeline's loudness — kept next to the video as `<contentId>.master-audio.m4a`
// so the audio can be redone without rendering the picture again.
async function mixAndMux(
  timeline: Timeline,
  picturePath: string,
  outputPath: string,
  durationSec: number,
  signal?: AbortSignal,
): Promise<void> {
  const mix = timeline.audioMix!;
  const lastSceneEnd = Math.max(...timeline.scenes.map((s) => (s.startSec ?? 0) + s.durationSecs));
  const music = mix.segments.map((seg) =>
    seg.toSec >= lastSceneEnd - 0.05 ? { ...seg, toSec: durationSec } : seg,
  );
  const masterPath = outputPath.replace(/\.mp4$/, '.master-audio.m4a');
  await mixEpisodeAudio({
    durationSec,
    narration: timeline.scenes
      .filter((s) => s.narrationPath)
      .map((s) => ({ path: s.narrationPath!, startSec: s.startSec ?? 0 })),
    music,
    ambience: mix.ambience,
    sfx: mix.sfx,
    outPath: masterPath,
    workDir: dirname(outputPath),
    targetLufs: timeline.loudnorm?.targetLufs ?? -14,
    maxTruePeakDb: timeline.loudnorm?.maxTruePeakDb ?? -1,
    signal,
  });
  await muxAudio(picturePath, masterPath, outputPath, signal);
  rmSync(picturePath, { force: true });
}

// [first, last] frame ranges of at most `size` frames; one range (no
// chunking) when `size` is unset or covers the whole video.
export function chunkRanges(total: number, size: number): Array<[number, number]> {
  if (!(size > 0) || total <= size) return [[0, total - 1]];
  const ranges: Array<[number, number]> = [];
  for (let start = 0; start < total; start += size) {
    ranges.push([start, Math.min(total, start + size) - 1]);
  }
  return ranges;
}

// Joins same-codec chunks with ffmpeg's concat demuxer (stream copy).
async function concatParts(parts: string[], outPath: string, signal?: AbortSignal) {
  const list = `${outPath}.parts.txt`;
  writeFileSync(list, parts.map((p) => `file '${p}'`).join('\n'));
  try {
    await execFileAsync(
      'ffmpeg',
      ['-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', outPath],
      { signal },
    );
  } finally {
    rmSync(list, { force: true });
    for (const p of parts) rmSync(p, { force: true });
  }
}

// The same final pass as render-ffmpeg's: the whole mix (clips' own sound,
// narration, music) brought to the project's loudness; video copied as is.
async function normaliseLoudness(
  file: string,
  target: { targetLufs: number; maxTruePeakDb: number },
  signal?: AbortSignal,
): Promise<void> {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v',
    'error',
    '-select_streams',
    'a',
    '-show_entries',
    'stream=index',
    '-of',
    'csv=p=0',
    file,
  ]);
  if (!stdout.trim()) return;
  const tmp = `${file}.loudnorm.mp4`;
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-i',
      file,
      '-c:v',
      'copy',
      '-af',
      finalLoudnessFilter(target.targetLufs, target.maxTruePeakDb),
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-ar',
      '48000',
      tmp,
    ],
    { signal },
  );
  renameSync(tmp, file);
}

// Kept in step with render-ffmpeg's finalLoudnessFilter: aim 1 dB under the
// ceiling and limit there, since loudnorm plus the AAC encode overshoots it.
function finalLoudnessFilter(targetLufs: number, maxTruePeakDb: number): string {
  const aimDb = maxTruePeakDb - 1;
  const limit = Math.pow(10, aimDb / 20).toFixed(5);
  return `loudnorm=I=${targetLufs}:TP=${aimDb}:LRA=11,alimiter=limit=${limit}:level=false`;
}

const execFileAsync = promisify(execFile);

registerEngine(remotionEngine);
export default remotionEngine;

function resolveComposition(timeline: Timeline): string {
  if (timeline.template === 'case-file')
    return timeline.aspectRatio === '9:16' ? 'CaseFileVertical' : 'CaseFile';
  if (timeline.template === 'tactical-pitch')
    return timeline.aspectRatio === '9:16' ? 'TacticalPitchVertical' : 'TacticalPitch';
  if (timeline.template === 'clips-overlay') return 'ClipsOverlay';
  if (timeline.template === 'compilation') return 'Compilation';
  if (timeline.template === 'news-card') return 'NewsCard';
  // No silent NewsCard fallback (P2.1) — an unrecognised template is a real
  // bug (a manifest/compile() producing a template this file doesn't know
  // about yet), not something to paper over by rendering the wrong content.
  throw new Error(
    `No Remotion composition registered for timeline.template "${timeline.template}"`,
  );
}

// Copies every local (non-http) asset path referenced by the timeline into stagingDir
// under a unique flat filename, and returns a map of original path -> staged filename
// (relative, for staticFile() in the composition).
function stageLocalAssets(timeline: Timeline, stagingDir: string): Map<string, string> {
  const refs = new Map<string, string>();
  let counter = 0;

  const stage = (localPath: string) => {
    if (refs.has(localPath)) return;
    const staged = `${counter++}-${sanitize(basename(localPath))}`;
    copyFileSync(localPath, join(stagingDir, staged));
    refs.set(localPath, staged);
  };

  for (const scene of timeline.scenes) {
    if (scene.source?.localPath && !isRemoteUrl(scene.source.localPath))
      stage(scene.source.localPath);
    if (scene.narrationPath && !isRemoteUrl(scene.narrationPath)) stage(scene.narrationPath);
  }
  if (timeline.watermark?.path && !isRemoteUrl(timeline.watermark.path))
    stage(timeline.watermark.path);
  if (timeline.music?.path && !isRemoteUrl(timeline.music.path)) stage(timeline.music.path);

  return refs;
}

// Fonts aren't referenced by path in any Timeline field (they're a
// composition-internal concern, loaded via loadFont()+staticFile() inside
// FactOverlay/EndCard) — copied unconditionally into every render's staging
// dir, unlike stageLocalAssets' per-timeline asset refs, under a fixed
// `fonts/` subpath so staticFile('fonts/<name>') always resolves.
function stageFonts(stagingDir: string): void {
  const fontsOut = join(stagingDir, 'fonts');
  mkdirSync(fontsOut, { recursive: true });
  for (const name of readdirSync(FONTS_DIR)) {
    copyFileSync(join(FONTS_DIR, name), join(fontsOut, name));
  }
}

function sanitize(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, '_');
}

// Resolves a local asset path to its staged relative filename (for staticFile() in
// the composition); remote URLs and empty values pass through unchanged.
function toAssetRef(localPath: string | null | undefined, assetRefs: Map<string, string>): string {
  if (!localPath) return '';
  if (isRemoteUrl(localPath)) return localPath;
  return assetRefs.get(localPath) ?? '';
}

function timelineToProps(
  timeline: Timeline,
  assetRefs: Map<string, string>,
): Record<string, unknown> {
  if (timeline.template === 'case-file') {
    return {
      caseMeta: timeline.caseMeta ?? null,
      burnCaptions: timeline.burnCaptions !== false,
      skin: timeline.skin ?? null,
      wordmark: timeline.wordmark ?? null,
      endScreenSecs: timeline.endScreenSecs ?? null,
      watermarkUrl: toAssetRef(timeline.watermark?.path, assetRefs),
      scenes: timeline.scenes.map((scene) => ({
        id: scene.id,
        durationSecs: scene.durationSecs,
        imageUrl: toAssetRef(scene.source?.localPath, assetRefs),
        captionText: scene.captionText ?? '',
        highlights: scene.highlights ?? null,
        zoomFrom: scene.zoomFrom ?? null,
        zoomTo: scene.zoomTo ?? null,
        visual: scene.visual ?? null,
        waveformOverlay: scene.waveformOverlay ?? false,
        words: scene.words ?? null,
        narrationUrl: toAssetRef(scene.narrationPath, assetRefs),
        overlay: scene.overlay ?? null,
        sourceDurationSec: scene.sourceDurationSec ?? null,
        aiLabel: scene.aiLabel ?? null,
        scorebug: scene.scorebug ?? null,
        lowerThird: scene.lowerThird ?? null,
        motion: scene.motion ?? null,
      })),
    };
  }

  // Track F: one tactical diagram on its own — the timeline's first scene's
  // `visual` is the payload.
  if (timeline.template === 'tactical-pitch') {
    return { payload: timeline.scenes[0]?.visual, durationSecs: timeline.scenes[0]?.durationSecs };
  }

  if (timeline.template === 'clips-overlay') {
    return {
      scenes: timeline.scenes.map((scene) => ({
        id: scene.id,
        durationSecs: scene.durationSecs,
        clipUrl: toAssetRef(scene.source?.localPath, assetRefs),
        trimInSec: scene.trimInSec,
        playbackRate: scene.playbackRate,
        sourceMuted: scene.sourceMuted,
        overlay: scene.overlay,
        narrationUrl: scene.narrationPath ? toAssetRef(scene.narrationPath, assetRefs) : undefined,
        voStartSec: scene.voStartSec,
      })),
      musicUrl: timeline.music ? toAssetRef(timeline.music.path, assetRefs) : undefined,
      musicGainDb: timeline.music?.gainDb ?? -18,
      musicDuck: timeline.music?.duckUnderVoice ?? true,
      musicFadeOutSecs: timeline.music?.fadeOutSecs ?? 1.5,
      cta: timeline.cta,
      watermarkText: timeline.watermark?.text,
      watermarkUrl: toAssetRef(timeline.watermark?.path, assetRefs),
    };
  }

  if (timeline.template === 'compilation') {
    return {
      scenes: timeline.scenes.map((scene) => ({
        id: scene.id,
        sceneType: scene.sceneType,
        durationSecs: scene.durationSecs,
        captionText: scene.captionText,
        clipUrl: scene.source?.localPath
          ? toAssetRef(scene.source.localPath, assetRefs)
          : undefined,
        trimInSec: scene.trimInSec,
        playbackRate: scene.playbackRate,
        sourceMuted: scene.sourceMuted,
        overlay: scene.overlay,
        narrationUrl: scene.narrationPath ? toAssetRef(scene.narrationPath, assetRefs) : undefined,
        voStartSec: scene.voStartSec,
      })),
      musicUrl: timeline.music ? toAssetRef(timeline.music.path, assetRefs) : undefined,
      musicGainDb: timeline.music?.gainDb ?? -18,
      musicDuck: timeline.music?.duckUnderVoice ?? true,
      musicFadeOutSecs: timeline.music?.fadeOutSecs ?? 1.5,
      cta: timeline.cta,
      watermarkText: timeline.watermark?.text,
    };
  }

  const first = timeline.scenes[0];
  return {
    headline: first?.id ?? '',
    source: '',
    imageUrl: toAssetRef(first?.source?.localPath, assetRefs),
    watermarkUrl: toAssetRef(timeline.watermark?.path, assetRefs),
  };
}
