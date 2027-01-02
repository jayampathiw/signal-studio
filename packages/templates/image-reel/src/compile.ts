import { imageReelDurations, type ManifestT, type TimelineT } from '@signal-studio/core/schemas';
import { SANS_BOLD_FONT } from '@signal-studio/render-ffmpeg/fonts';
import { measureTextWidth } from '@signal-studio/render-ffmpeg/text-metrics';

/**
 * The `image-reel` template: the news pages' 9:16 reels made from stills (one
 * per shot), each with a slow push and one or two lines of text, over a music
 * bed. No narration. It replaces assembling them in Grok, and keeps that
 * recipe: 30 fps, 1.00 to 1.08 zoom from a 3x canvas, white bold text with a
 * soft shadow in the top third.
 */

export type ImageReelCompileParams = {
  contentId: string;
  outputId: string;
  manifest: ManifestT;
  /** Local path of each shot's still, by shot id. */
  imagePaths: Record<string, string>;
  /** The track, with the gain that puts it at the project's loudness. */
  music?: { path: string; gainDb: number };
  watermarkPath?: string;
  watermarkText?: string;
};

export class ImageReelCompileError extends Error {}

const FPS = 30;
const ZOOM_TO = 1.08;
const MUSIC_FADE_IN_SECS = 0.4;
const MUSIC_FADE_OUT_SECS = 1.7;

const FRAME_WIDTH = 1080;
const TEXT_MAX_WIDTH = FRAME_WIDTH - 2 * 64;
const MAX_FONT_SIZE = 92;
const MIN_FONT_SIZE = 56;
// The AI label's box ends at about y=120 (render-ffmpeg draws it at y=60), so
// text starting here never touches it.
const TEXT_Y = 180;

// A line that ends on one of these reads badly ("Dimanche à / Roussas").
const isWeakLineEnd = (word: string) => word.length <= 3 || /^\d+$/.test(word);

/** One line when it fits at full size, else the two lines that read best. */
export function breakLines(text: string): string[] {
  if (text.includes('|')) {
    return text
      .split('|')
      .map((l) => l.trim())
      .filter(Boolean);
  }
  const clean = text.trim().replace(/\s+/g, ' ');
  const width = (s: string) => measureTextWidth(SANS_BOLD_FONT, MAX_FONT_SIZE, s);
  const words = clean.split(' ');
  if (words.length === 1 || width(clean) <= TEXT_MAX_WIDTH) return [clean];

  let best: { lines: string[]; cost: number } | undefined;
  for (let i = 1; i < words.length; i++) {
    const lines = [words.slice(0, i).join(' '), words.slice(i).join(' ')];
    const last = words[i - 1]!;
    // "Alexandre, 30 ans, / est arrivé", not "Alexandre, / 30 ans, est arrivé".
    const startsOnNumber = /^\d/.test(words[i]!) ? 1.15 : 1;
    const cost =
      Math.max(...lines.map(width)) *
      (isWeakLineEnd(last) ? 1.25 : /[,:;.!?]$/.test(last) ? 0.85 : 1) *
      startsOnNumber;
    if (!best || cost < best.cost) best = { lines, cost };
  }
  return best!.lines;
}

export function layoutText(text: string): { lines: string[]; fontSize: number; y: number } {
  const lines = breakLines(text);
  const widest = Math.max(...lines.map((l) => measureTextWidth(SANS_BOLD_FONT, MAX_FONT_SIZE, l)));
  const fontSize = Math.min(MAX_FONT_SIZE, Math.floor((MAX_FONT_SIZE * TEXT_MAX_WIDTH) / widest));
  if (fontSize < MIN_FONT_SIZE) {
    throw new ImageReelCompileError(
      `overlay_text "${text}" is too long to read on two lines; shorten it`,
    );
  }
  return { lines, fontSize, y: TEXT_Y };
}

export function compile(params: ImageReelCompileParams): TimelineT {
  const { manifest } = params;
  const durations = imageReelDurations(manifest.shots);

  return {
    contentId: params.contentId,
    aspectRatio: '9:16',
    template: 'image-reel',
    outputId: params.outputId,
    fps: FPS,
    scenes: manifest.shots.map((shot, i) => {
      const imagePath = params.imagePaths[shot.id];
      if (!imagePath) throw new ImageReelCompileError(`no image for shot "${shot.id}"`);
      return {
        id: shot.id,
        durationSecs: durations[i]!,
        sceneType: 'shot' as const,
        playbackRate: 1,
        trimInSec: 0,
        sourceMuted: false,
        reel: {
          imagePath,
          zoomTo: ZOOM_TO,
          ...(shot.overlay_text ? { text: layoutText(shot.overlay_text) } : {}),
        },
      };
    }),
    ...(params.music
      ? {
          music: {
            path: params.music.path,
            gainDb: params.music.gainDb,
            fadeInSecs: MUSIC_FADE_IN_SECS,
            fadeOutSecs: MUSIC_FADE_OUT_SECS,
            duckUnderVoice: false,
          },
        }
      : {}),
    watermark: {
      text: params.watermarkText ?? manifest.watermark.text,
      path: params.watermarkPath,
      position: 'top-left',
      opacity: 0.9,
    },
  };
}
