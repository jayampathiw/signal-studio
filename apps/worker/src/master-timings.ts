import type { ManifestT, TimelineT } from '@signal-studio/core/schemas';

/**
 * Track F picture lock: where every shot of a case-file episode sits in the
 * finished video, and what its music, ambience and SFX were made from. A dub
 * (render-dub.ts) is cut against this without rendering the picture again:
 * each translated read goes in its shot's slot, and the same beds and cues
 * are mixed under it. Stored once per render at
 * `jobs/<id>/meta/master-timings.json`.
 */

export const MASTER_TIMINGS_KIND = 'master-timings';
export const masterTimingsKey = (jobId: string) => `jobs/${jobId}/meta/master-timings.json`;

// CaseFile.tsx's outro card (OUTRO_FRAMES = 75 at 30 fps).
const OUTRO_FRAMES = 75;
const FPS = 30;

export type MusicSource =
  { kind: 'kit'; key: string } | { kind: 'storage'; key: string } | { kind: 'url'; url: string };

export type MasterTimings = {
  version: 1;
  jobId: string;
  fps: number;
  durationMs: number;
  language: string;
  loudness: { targetLufs: number; maxTruePeakDb: number };
  shots: Array<{ id: string; startMs: number; durationMs: number; narrated: boolean }>;
  music: Array<{ fromSec: number; toSec: number; gainDb: number; source: MusicSource }>;
  ambience?: { key: string; gainDb: number };
  sfx: Array<{ key: string; atSec: number; gainDb: number }>;
};

export function buildMasterTimings(args: {
  jobId: string;
  manifest: ManifestT;
  timeline: TimelineT;
  language: string;
  musicSources: MusicSource[];
  sfxGainDb: number;
}): MasterTimings {
  const { timeline, manifest } = args;
  const frames = (sec: number) => Math.max(1, Math.round(sec * FPS));
  const sceneFrames = timeline.scenes.reduce((n, s) => n + frames(s.durationSecs), 0);
  const outro = timeline.caseMeta?.showOutro === false ? 0 : OUTRO_FRAMES;
  const ms = (sec: number) => Math.round(sec * 1000);
  const start = new Map(timeline.scenes.map((s) => [s.id, s.startSec ?? 0]));
  const mix = timeline.audioMix;
  return {
    version: 1,
    jobId: args.jobId,
    fps: FPS,
    durationMs: Math.round(((sceneFrames + outro) / FPS) * 1000),
    language: args.language,
    loudness: timeline.loudnorm ?? { targetLufs: -14, maxTruePeakDb: -1 },
    shots: timeline.scenes.map((s) => ({
      id: s.id,
      startMs: ms(s.startSec ?? 0),
      durationMs: ms(frames(s.durationSecs) / FPS),
      narrated: !!s.narrationPath,
    })),
    music: (mix?.segments ?? []).map((seg, i) => ({
      fromSec: seg.fromSec,
      toSec: seg.toSec,
      gainDb: seg.gainDb,
      source: args.musicSources[i],
    })),
    ambience: manifest.audio.ambience
      ? { key: manifest.audio.ambience.key, gainDb: manifest.audio.ambience.gain_db }
      : undefined,
    sfx: manifest.shots.flatMap((shot) =>
      (shot.sfx ?? []).map((cue) => ({
        key: cue.key,
        atSec: (start.get(shot.id) ?? 0) + cue.atSec,
        gainDb: cue.gainDb ?? args.sfxGainDb,
      })),
    ),
  };
}
