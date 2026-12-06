import type { ResolvedJob } from '@signal-studio/core/resolve';
import { Timeline, type ShotT, type TimelineT } from '@signal-studio/core/schemas';

/**
 * P2.1 — the `clips-overlay` template's `compile()`: `ResolvedJob → Timeline`
 * for one output variant (e.g. 'fb'/'ig'). Pure function, no I/O — the
 * `assets` (P2.3) and `tts` stages have already run by the time this is
 * called; their measured outputs (normalised clip path + duration, VO path +
 * duration) are supplied as `shotAssets`/`shotVoiceovers` rather than
 * re-derived here, the same "stage output feeds the next stage's input"
 * convention `packages/core/src/stages/assets.ts` already established.
 *
 * `contentId` isn't a manifest/project field (job identity is a DB/dispatch
 * concern — see `packages/templates/../../projects/assemblex-factory/packs/
 * blbl.v1.ts`'s header for the same reasoning about `post_id`), so the
 * caller supplies it directly rather than this function inventing one.
 */

export type ShotAssetT = {
  /** Local path to the shot's normalised clip (post `assets` stage). */
  clipPath: string;
  /** Measured duration of that normalised clip, seconds. */
  durationS: number;
};

export type ShotVoiceoverT = {
  /** Local path to the shot's synthesised, loudnorm'd narration. */
  path: string;
  /** Measured duration of that narration, seconds. */
  durationS: number;
};

export type CompileParams = {
  contentId: string;
  /** Which manifest output variant this Timeline instance renders. */
  outputId: string;
  shotAssets: Record<string, ShotAssetT>;
  shotVoiceovers: Record<string, ShotVoiceoverT>;
  /** Local path to the project's logo PNG, drawn bottom-right. */
  watermarkPath?: string;
  /** The top-left label; defaults to the manifest's `watermark.text`. */
  watermarkText?: string;
};

const END_CARD_DURATION_SECS = 1.5;
// Breath after the last word before a VO-fitted shot cuts.
const VO_TAIL_SECS = 0.5;

export class ClipsOverlayCompileError extends Error {}

function visibleShots(shots: ShotT[], outputId: string): ShotT[] {
  // Mirrors the pilot bridge's `visibleShots()` exactly: only the 'ig'
  // variant drops `ig_optional` shots — every other output keeps all of
  // them. Generalising further (e.g. a per-output allow-list) isn't
  // something any real manifest has asked for yet.
  return outputId === 'ig' ? shots.filter((s) => !s.ig_optional) : shots;
}

// Screen time is the clip's own length at the shot's speed (the pilot
// bridge's `shotDurationInFrames()`), cut short so a stock clip longer than
// its line doesn't leave dead air (the pearl post, job 6b32f136, had ~21 s
// of it). Never longer than the clip: the narration plays inside the shot,
// so a VO that outruns its clip is a script problem, not one to pad here.
export function shotDuration(
  shot: ShotT,
  asset: ShotAssetT,
  voiceover: ShotVoiceoverT | undefined,
): number {
  const clipSecs = asset.durationS / shot.speed;
  if (shot.durationSecs !== undefined) return Math.min(shot.durationSecs, clipSecs);
  if (!voiceover || shot.fit === 'clip') return clipSecs;
  return Math.min(shot.overlay_in_s + voiceover.durationS + VO_TAIL_SECS, clipSecs);
}

export function compile(resolvedJob: ResolvedJob, params: CompileParams): TimelineT {
  const { manifest } = resolvedJob;

  if (manifest.visual.mode !== 'clips-overlay') {
    throw new ClipsOverlayCompileError(
      `compile() is the clips-overlay template's compiler; got visual.mode="${manifest.visual.mode}"`,
    );
  }
  // The end card and each shot's on-screen fact are optional: a finished
  // reel (Grok, Flow) already has its own ending and text, and needs only
  // the label and logo (France Aujourd'hui, 2026-12-05).
  const shots = visibleShots(manifest.shots, params.outputId);

  const scenes = shots.map((shot) => {
    const asset = params.shotAssets[shot.id];
    if (!asset) {
      throw new ClipsOverlayCompileError(
        `compile(): missing shotAssets["${shot.id}"] — clips-overlay requires every shot's normalised clip + measured duration from the assets stage`,
      );
    }
    const voiceover = params.shotVoiceovers[shot.id];
    const durationSecs = shotDuration(shot, asset, voiceover);

    return {
      id: shot.id,
      durationSecs,
      source: { localPath: asset.clipPath, type: 'video' as const },
      trimInSec: shot.trim_in_s,
      playbackRate: shot.speed,
      sourceMuted: !shot.audio.keep_native_sfx,
      // Without overlay_out_s the fact stays up to the end of the shot.
      ...(shot.overlay_text
        ? {
            overlay: {
              text: shot.overlay_text,
              inSec: shot.overlay_in_s,
              outSec: Math.min(shot.overlay_out_s ?? durationSecs, durationSecs),
            },
          }
        : {}),
      ...(voiceover ? { narrationPath: voiceover.path, voStartSec: shot.overlay_in_s } : {}),
    };
  });

  const music = manifest.audio.music.file
    ? {
        path: manifest.audio.music.file,
        // The pilot bridge had no fade-out (an Remotion <Audio loop> just
        // gets cut at composition end) — Timeline.music.fadeOutSecs has no
        // manifest.v1 equivalent to source from, so this is a new,
        // deliberately modest default rather than 0 (an abrupt cut would be
        // a regression from the pilot's felt-fine-in-practice loop+cut).
        fadeOutSecs: 1.5,
        duckUnderVoice: manifest.audio.music.duck,
        gainDb: manifest.audio.music.gain_db,
      }
    : undefined;

  const timeline: TimelineT = Timeline.parse({
    contentId: params.contentId,
    // clips-overlay is vertical-shorts only in every real use so far (the
    // pilot bridge never rendered a horizontal variant of it) — hardcoded
    // rather than threaded through from a manifest/project field that
    // doesn't exist yet.
    aspectRatio: '9:16',
    scenes,
    music,
    // The pilot's EndCard (subject + pageName + disclosure, 3 lines) has no
    // dedicated Timeline field; CtaOverlay's {line1, line2, position:'end'}
    // is the closest existing fit. `pageName` is dropped — same as the
    // adapter dropping `post_id`/`subject`, there's no project-level
    // display-name field to source it from yet.
    cta: manifest.end_card
      ? {
          line1: manifest.end_card.subject,
          line2: manifest.end_card.disclosure,
          durationSecs: END_CARD_DURATION_SECS,
          position: 'end',
        }
      : undefined,
    // `position` places the text label; ClipsOverlay always draws the logo
    // (`path`) bottom-right, as shorts-916 does.
    watermark: {
      text: params.watermarkText ?? manifest.watermark.text,
      path: params.watermarkPath,
      position: 'top-left',
      opacity: 0.85,
    },
    template: 'clips-overlay',
    outputId: params.outputId,
  });

  return timeline;
}
