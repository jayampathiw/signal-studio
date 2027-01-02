// image-reel: each scene is one still with a slow linear push and its text,
// then one music bed under the whole video. Scenes are written without audio
// so their lengths stay frame-exact when joined (an AAC track per scene is
// padded past its video and shifts every later cut).

import { execFile } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import type { ReelSceneT, TimelineT } from '@signal-studio/core/schemas';

import { drawtextText } from './drawtext.ts';
import { SANS_BOLD_FONT } from './fonts.ts';

const execFileAsync = promisify(execFile);

type Format = { width: number; height: number; fps: number };

// zoompan positions its window in whole source pixels, so the still is
// enlarged first: at 3x each step is a third of an output pixel.
const ZOOM_CANVAS = 3;
const LINE_HEIGHT = 1.18;
// Lines are placed by baseline: drawtext's own y is the top of the tallest
// glyph, so "Il est entré" and "À Roussas" would sit at different heights.
const CAP_HEIGHT = 0.73;
// Behind-the-text brightness (0-255) where white text starts to need help,
// and the darkest the gradient gets on a white background.
const BRIGHT_FROM = 95;
const MAX_SHADE = 0.55;

const BT709 = ['-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709'];

function coverScale(width: number, height: number): string {
  return `scale=${width}:${height}:force_original_aspect_ratio=increase:flags=lanczos:out_color_matrix=bt709:out_range=tv,crop=${width}:${height},setsar=1`;
}

// Mean brightness of the part of the still the text sits on.
async function textAreaLuma(
  imagePath: string,
  band: { y: number; height: number },
  { width, height }: Format,
): Promise<number> {
  const { stdout } = await execFileAsync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-i',
      imagePath,
      '-vf',
      `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},crop=${width}:${band.height}:0:${band.y},format=gray,scale=1:1:flags=area`,
      '-frames:v',
      '1',
      '-f',
      'rawvideo',
      '-',
    ],
    { encoding: 'buffer' },
  );
  return stdout[0] ?? 0;
}

// The scene's text as a transparent PNG: a blurred dark copy (the soft
// shadow) under the white lines, over a top gradient on a bright still.
async function drawTextLayer(
  reel: ReelSceneT,
  out: string,
  format: Format,
  signal?: AbortSignal,
): Promise<void> {
  const { lines, fontSize, y } = reel.text!;
  const lineHeight = Math.round(fontSize * LINE_HEIGHT);
  const textHeight = lineHeight * lines.length;
  const luma = await textAreaLuma(reel.imagePath, { y, height: textHeight }, format);
  const shade = Math.min(
    MAX_SHADE,
    Math.max(0, ((luma - BRIGHT_FROM) / (255 - BRIGHT_FROM)) * MAX_SHADE * 1.6),
  );

  const draw = (color: string, offset = 0) =>
    lines.map(
      (line, i) =>
        `drawtext=${drawtextText(line)}:fontfile='${SANS_BOLD_FONT}':fontsize=${fontSize}:fontcolor=${color}:x=(w-text_w)/2+${offset}:y=${y + Math.round(fontSize * CAP_HEIGHT) + i * lineHeight + offset}-ascent`,
    );

  const fadeFrom = y + textHeight;
  const filters = [
    'format=rgba',
    ...(shade > 0
      ? [
          `geq=r=0:g=0:b=0:a='255*${shade.toFixed(3)}*clip(1-(Y-${fadeFrom})/${Math.round(textHeight * 1.5)}\\,0\\,1)'`,
        ]
      : []),
    'split[shade][blank]',
  ];
  const graph = [
    `[0:v]${filters.join(',')}`,
    `[blank]geq=r=0:g=0:b=0:a=0,${draw('black').join(',')},gblur=sigma=14,split[s1][s2]`,
    `[s1][s2]overlay=format=auto[wide]`,
    `[wide]${draw('black@0.55', 3).join(',')},gblur=sigma=2.5[shadow]`,
    `[shade][shadow]overlay=format=auto,${draw('white').join(',')},format=rgba[out]`,
  ].join(';');

  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-f',
      'lavfi',
      '-i',
      `color=c=black@0.0:s=${format.width}x${format.height}:d=1,format=rgba`,
      '-filter_complex',
      graph,
      '-map',
      '[out]',
      '-frames:v',
      '1',
      out,
    ],
    { signal },
  );
}

async function buildReelScene(
  scene: TimelineT['scenes'][number],
  out: string,
  workDir: string,
  format: Format,
  signal?: AbortSignal,
): Promise<void> {
  const reel = scene.reel!;
  const { width, height, fps } = format;
  const frames = Math.round(scene.durationSecs * fps);
  const inputs = ['-i', reel.imagePath];
  const zoom = `1+${(reel.zoomTo - 1).toFixed(4)}*on/${Math.max(1, frames - 1)}`;
  const graph = [
    `[0:v]${coverScale(width * ZOOM_CANVAS, height * ZOOM_CANVAS)},format=yuv444p,zoompan=z='${zoom}':x='(iw-iw/zoom)/2':y='(ih-ih/zoom)/2':d=${frames}:s=${width}x${height}:fps=${fps}[bg]`,
  ];
  if (reel.text) {
    const textPath = path.join(workDir, `${scene.id}_text.png`);
    await drawTextLayer(reel, textPath, format, signal);
    inputs.push('-i', textPath);
    graph.push('[bg][1:v]overlay=format=yuv444,format=yuv420p[v]');
  } else {
    graph.push('[bg]format=yuv420p[v]');
  }
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      ...inputs,
      '-filter_complex',
      graph.join(';'),
      '-map',
      '[v]',
      '-frames:v',
      String(frames),
      '-an',
      '-c:v',
      'libx264',
      '-preset',
      'fast',
      '-crf',
      '16',
      ...BT709,
      out,
    ],
    { signal },
  );
}

// The reel's only sound is the music, so its level is set once here (the gain
// comes from the track's measured loudness) instead of by a loudnorm pass,
// which would pull the fades back up.
function musicFilter(
  music: NonNullable<TimelineT['music']>,
  totalSecs: number,
  maxTruePeakDb: number,
): string {
  const limit = Math.pow(10, (maxTruePeakDb - 1) / 20).toFixed(5);
  const fadeOutAt = Math.max(0, totalSecs - music.fadeOutSecs).toFixed(3);
  return [
    `volume=${music.gainDb}dB`,
    `alimiter=limit=${limit}:level=false`,
    ...(music.fadeInSecs ? [`afade=t=in:d=${music.fadeInSecs}`] : []),
    `afade=t=out:st=${fadeOutAt}:d=${music.fadeOutSecs}`,
  ].join(',');
}

export const isImageReel = (timeline: TimelineT): boolean =>
  timeline.scenes.length > 0 && timeline.scenes.every((s) => s.reel);

/** Every scene joined, with the music (or a silent track) under it. */
export async function buildImageReel(
  timeline: TimelineT,
  workDir: string,
  format: Format,
  signal?: AbortSignal,
): Promise<string> {
  const scenePaths: string[] = [];
  for (const scene of timeline.scenes) {
    signal?.throwIfAborted();
    const out = path.join(workDir, `${scene.id}.mp4`);
    await buildReelScene(scene, out, workDir, format, signal);
    scenePaths.push(out);
  }

  const listPath = path.join(workDir, '_reel.txt');
  writeFileSync(listPath, scenePaths.map((p) => `file '${p}'`).join('\n'));
  const totalSecs = timeline.scenes.reduce(
    (sum, s) => sum + Math.round(s.durationSecs * format.fps) / format.fps,
    0,
  );
  const out = path.join(workDir, 'reel.mp4');
  const { music } = timeline;
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-f',
      'concat',
      '-safe',
      '0',
      '-i',
      listPath,
      ...(music
        ? ['-stream_loop', '-1', '-i', music.path]
        : ['-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000']),
      '-map',
      '0:v',
      '-map',
      '1:a:0',
      '-t',
      totalSecs.toFixed(3),
      '-c:v',
      'copy',
      ...(music
        ? ['-af', musicFilter(music, totalSecs, timeline.loudnorm?.maxTruePeakDb ?? -1)]
        : []),
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-ar',
      '48000',
      '-ac',
      '2',
      out,
    ],
    { signal },
  );
  return out;
}
