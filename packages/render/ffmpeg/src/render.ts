// P3.1 — the `ffmpeg` render engine's real `render(timeline)`. Replaces the
// pre-P3.1 index.js/kenburns.js stub (zoompan-based, TODO-flagged, never
// wired to a real caller) with a genuine implementation for the
// `stills-kenburns` template: a scene is either a text card (no `cuts`) or
// a Ken Burns still-cut sequence (`cuts` present) — see timeline.v1.ts's
// own P3.1 schema additions for why those fields exist. Other templates
// (`clips-overlay`, `compilation`) render via `render-remotion`, not this
// engine — `resolveComposition`-style dispatch lives on the *template*
// side (P2.1's render.ts), not here; this engine only ever receives
// `stills-kenburns` timelines. Since then it also renders shorts-916, and
// clips-overlay jobs that are only clips (a finished reel): a scene with a
// video `source` is the clip itself, re-encoded to the frame.

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import type { TimelineT } from '@signal-studio/core/schemas';
import { registerEngine } from '@signal-studio/render-core/engine';

import { buildAudioMix } from './audio-mix.ts';
import { drawtextText } from './drawtext.ts';
import { buildEndCardScene } from './end-card.ts';
import { BEBAS_FONT } from './fonts.ts';
import { buildImageReel, isImageReel } from './image-reel-render.ts';
import { applySoundDesign } from './sound-design-mix.ts';
import { buildStillsScene, buildTextCard } from './stills-render.ts';

const execFileAsync = promisify(execFile);

// `stills-kenburns` (16:9 long-form) and `shorts-916` (9:16 portrait) both
// dispatch through this same engine (see this file's own top header) — the
// output frame size has to follow the Timeline's own `aspectRatio` rather
// than a single hardcoded default. `1:1` has no real caller yet; falls back
// to the 16:9 frame size rather than inventing an untested square format.
function resolveFormat(aspectRatio: TimelineT['aspectRatio']): {
  width: number;
  height: number;
  fps: number;
} {
  if (aspectRatio === '9:16') return { width: 1080, height: 1920, fps: 25 };
  return { width: 1920, height: 1080, fps: 25 };
}

const ffmpegEngine = {
  name: 'ffmpeg',

  async render(
    timeline: TimelineT,
    opts: { outputDir: string; signal?: AbortSignal },
  ): Promise<string> {
    // A cancelled job (cancel_job) stops between scenes and passes, and the
    // clip, logo and loudness passes kill their ffmpeg.
    const signal = opts.signal;
    mkdirSync(opts.outputDir, { recursive: true });
    const workDir = path.join(opts.outputDir, `_work_${timeline.contentId}`);
    mkdirSync(workDir, { recursive: true });
    const base = resolveFormat(timeline.aspectRatio);
    const format = { ...base, fps: timeline.fps ?? base.fps };

    try {
      const reelPath = isImageReel(timeline)
        ? await buildImageReel(timeline, workDir, format, signal)
        : undefined;
      const scenePaths: string[] = reelPath ? [reelPath] : [];
      for (const scene of reelPath ? [] : timeline.scenes) {
        signal?.throwIfAborted();
        if (scene.source?.type === 'video') {
          scenePaths.push(await buildVideoScene(scene, workDir, format, signal));
        } else if (scene.cuts?.length) {
          const out = await buildStillsScene(
            scene.id,
            scene.cuts,
            scene.kenBurnsOverlays ?? [],
            scene.narrationPath,
            workDir,
            format,
          );
          scenePaths.push(out);
        } else if (scene.endCard) {
          const out = await buildEndCardScene(
            scene.id,
            scene.endCard.title,
            scene.endCard.subtitle,
            scene.durationSecs,
            scene.narrationPath,
            workDir,
            format,
          );
          scenePaths.push(out);
        } else {
          const out = path.join(workDir, `${scene.id}.mp4`);
          await buildTextCard(
            scene.captionText ?? '',
            scene.durationSecs,
            out,
            scene.bgImagePath,
            format,
          );
          scenePaths.push(out);
        }
      }
      if (!scenePaths.length) throw new Error('render-ffmpeg: timeline has no scenes');
      signal?.throwIfAborted();

      const concatPath = path.join(workDir, 'concat.mp4');
      if (scenePaths.length === 1) {
        await execFileAsync('ffmpeg', ['-y', '-i', scenePaths[0], '-c', 'copy', concatPath]);
      } else {
        const { writeFileSync } = await import('node:fs');
        const listPath = path.join(workDir, '_concat.txt');
        writeFileSync(listPath, scenePaths.map((p) => `file '${p}'`).join('\n'));
        await execFileAsync('ffmpeg', [
          '-y',
          '-f',
          'concat',
          '-safe',
          '0',
          '-i',
          listPath,
          '-c',
          'copy',
          concatPath,
        ]);
      }

      let finalPath = concatPath;

      if (timeline.musicPlan?.length) {
        const mixedPath = path.join(workDir, 'mixed.mp4');
        const clips = timeline.scenes.map((s) => ({
          scene_n: Number(s.id.replace(/\D/g, '')) || 0,
          duration_sec: s.durationSecs,
          sfx: (s.sfx ?? []).map((e) => ({ key: e.key, at_sec: e.atSec, hold_sec: e.holdSec })),
        }));
        const audioPlan = timeline.musicPlan.map((seg) => ({
          from_sec: seg.fromSec,
          to_sec: seg.toSec,
          track: seg.track,
          gain_db: seg.gainDb,
        }));
        await buildAudioMix({ concatPath, clips, audioPlan, outputPath: mixedPath, workDir });
        finalPath = mixedPath;
      } else if (timeline.soundDesign?.layers.length) {
        const mixedPath = path.join(workDir, 'sound_design_mixed.mp4');
        await applySoundDesign({
          videoPath: finalPath,
          layers: timeline.soundDesign.layers,
          outputPath: mixedPath,
          workDir,
        });
        finalPath = mixedPath;
      }

      signal?.throwIfAborted();
      const wm = timeline.watermark;
      const logoPath = wm?.path && existsSync(wm.path) ? wm.path : undefined;
      if (logoPath || wm?.text) {
        const wmPath = path.join(workDir, 'watermarked.mp4');
        const inputs = ['-i', finalPath];
        const filters: string[] = [];
        let last = '0:v';
        if (logoPath) {
          inputs.push('-i', logoPath);
          filters.push(
            `[1:v]scale=160:-1,format=rgba,colorchannelmixer=aa=${wm!.opacity}[wm]`,
            `[${last}][wm]overlay=W-w-30:H-h-30:format=auto[logo]`,
          );
          last = 'logo';
        }
        if (wm?.text) {
          filters.push(
            `[${last}]drawtext=${drawtextText(wm.text)}:fontfile='${BEBAS_FONT}':fontsize=46:fontcolor=white:box=1:boxcolor=black@0.45:boxborderw=14:x=40:y=60[lbl]`,
          );
          last = 'lbl';
        }
        await execFileAsync(
          'ffmpeg',
          [
            '-y',
            ...inputs,
            '-filter_complex',
            filters.join(';'),
            '-map',
            `[${last}]`,
            '-map',
            '0:a?',
            '-c:v',
            'libx264',
            '-preset',
            'fast',
            '-pix_fmt',
            'yuv420p',
            '-c:a',
            'copy',
            wmPath,
          ],
          { signal },
        );
        finalPath = wmPath;
      }

      // An image reel's music is already set to its level (see musicFilter).
      if (timeline.loudnorm && !reelPath && (await hasAudio(finalPath))) {
        const normPath = path.join(workDir, 'loudnorm.mp4');
        const { targetLufs, maxTruePeakDb } = timeline.loudnorm;
        await execFileAsync(
          'ffmpeg',
          [
            '-y',
            '-i',
            finalPath,
            '-c:v',
            'copy',
            '-af',
            finalLoudnessFilter(targetLufs, maxTruePeakDb),
            '-c:a',
            'aac',
            '-b:a',
            '192k',
            '-ar',
            '48000',
            normPath,
          ],
          { signal },
        );
        finalPath = normPath;
      }

      const outputPath = path.join(opts.outputDir, `${timeline.contentId}.mp4`);
      await execFileAsync('ffmpeg', ['-y', '-i', finalPath, '-c', 'copy', outputPath]);
      return outputPath;
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  },
};

// Single-pass loudnorm can overshoot its own TP target, and the AAC encode
// after it adds inter-sample peaks: real reels measured -0.96 and -0.88 dBTP
// against a -1 ceiling and failed QA. Aiming 1 dB lower and catching what's
// left with a limiter keeps the encoded file under the ceiling.
function finalLoudnessFilter(targetLufs: number, maxTruePeakDb: number): string {
  const aimDb = maxTruePeakDb - 1;
  const limit = Math.pow(10, aimDb / 20).toFixed(5);
  return `loudnorm=I=${targetLufs}:TP=${aimDb}:LRA=11,alimiter=limit=${limit}:level=false`;
}

async function hasAudio(file: string): Promise<boolean> {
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
  return stdout.trim().length > 0;
}

// A clip scene: `trimInSec` + `durationSecs` of the clip, fitted to the frame
// (letterboxed, never cropped) at the engine's fps. Its own audio is kept
// unless `sourceMuted`; a silent track is added otherwise, so scenes concat.
async function buildVideoScene(
  scene: TimelineT['scenes'][number],
  workDir: string,
  format: { width: number; height: number; fps: number },
  signal?: AbortSignal,
): Promise<string> {
  const out = path.join(workDir, `${scene.id}.mp4`);
  const { width: w, height: h, fps } = format;
  const clip = scene.source!.localPath;
  const keepAudio = !scene.sourceMuted && (await hasAudio(clip));
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-ss',
      String(scene.trimInSec ?? 0),
      '-t',
      String(scene.durationSecs),
      '-i',
      clip,
      '-f',
      'lavfi',
      '-t',
      String(scene.durationSecs),
      '-i',
      'anullsrc=channel_layout=stereo:sample_rate=48000',
      '-map',
      '0:v',
      '-map',
      keepAudio ? '0:a:0' : '1:a',
      '-vf',
      `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fps}`,
      '-c:v',
      'libx264',
      '-preset',
      'fast',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-ar',
      '48000',
      '-ac',
      '2',
      '-shortest',
      out,
    ],
    { signal },
  );
  return out;
}

registerEngine(ffmpegEngine);
export default ffmpegEngine;
