import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

/**
 * Track F — a documentary's episode audio, mixed from stems after a muted
 * picture render: narration (placed at each scene's start), chapter music
 * beds (2 s crossfades, ducked under the narration), an ambience loop and
 * one-shot SFX, all on the whole video's clock. Every branch is brought to
 * 48 kHz stereo float first so ffmpeg never negotiates formats inside the
 * graph. Loudness is two-pass `loudnorm` on the finished mix only (never on
 * stems), then a limiter 1 dB under the true-peak ceiling (the same margin
 * as the v0.1.23 fix: loudnorm and the AAC encode both overshoot).
 *
 * The legacy `audio-mix.ts` (stills-kenburns, 44.1 kHz, voice taken from a
 * video) is left as it is.
 */

const execFileAsync = promisify(execFile);
const ff = (args: string[], signal?: AbortSignal) =>
  execFileAsync('ffmpeg', ['-hide_banner', '-nostats', ...args], {
    maxBuffer: 64 * 1024 * 1024,
    signal,
  });

export const SAMPLE_RATE = 48000;
const FORMAT = `aformat=sample_fmts=fltp:sample_rates=${SAMPLE_RATE}:channel_layouts=stereo`;
export const CROSSFADE_SEC = 2;
// Below this the mix is effectively silent: gain would only lift hiss.
export const SILENCE_LUFS = -60;

// ffmpeg's defaults (threshold 0.125 ≈ -18 dBFS, release 250 ms) miss quiet
// narration and pump between sentences; these give ~15-18 dB of ducking.
export type DuckingConfig = { threshold: number; ratio: number; attack: number; release: number };
export const DUCKING: DuckingConfig = { threshold: 0.03, ratio: 8, attack: 20, release: 500 };

export type NarrationClip = { path: string; startSec: number };
export type MusicSegment = { fromSec: number; toSec: number; path: string; gainDb: number };
export type SfxCue = { path: string; atSec: number; gainDb: number };

export type EpisodeMixInput = {
  durationSec: number;
  narration: NarrationClip[];
  music?: MusicSegment[];
  ambience?: { path: string; gainDb: number };
  sfx?: SfxCue[];
  outPath: string;
  workDir: string;
  targetLufs: number;
  maxTruePeakDb: number;
  ducking?: DuckingConfig;
  signal?: AbortSignal;
};

export type LoudnormStats = {
  input_i: string;
  input_tp: string;
  input_lra: string;
  input_thresh: string;
  target_offset: string;
};

export type EpisodeMixResult = { stats: LoudnormStats; gainSkipped: boolean };

// The premix graph: inputs in order narration..., music..., ambience, sfx...
// Returns the ffmpeg args that write the premix WAV.
export function premixArgs(input: EpisodeMixInput, premixPath: string): string[] {
  const d = input.ducking ?? DUCKING;
  const total = input.durationSec.toFixed(3);
  const args: string[] = ['-y'];
  const filters: string[] = [];
  let n = 0;

  const vo: string[] = [];
  for (const clip of input.narration) {
    args.push('-i', clip.path);
    const ms = Math.max(0, Math.round(clip.startSec * 1000));
    filters.push(`[${n}:a]${FORMAT},adelay=${ms}:all=1[vo${n}]`);
    vo.push(`[vo${n}]`);
    n++;
  }
  if (vo.length > 0) {
    filters.push(
      `${vo.join('')}amix=inputs=${vo.length}:normalize=0:duration=longest,apad=whole_dur=${total},atrim=0:${total}[vo]`,
    );
  } else {
    filters.push(`anullsrc=r=${SAMPLE_RATE}:cl=stereo,atrim=0:${total}[vo]`);
  }

  const beds: string[] = [];
  for (const [i, seg] of (input.music ?? []).entries()) {
    // Each bed overlaps its neighbours by half a crossfade on each side.
    const start = Math.max(0, seg.fromSec - CROSSFADE_SEC / 2);
    const end = Math.min(input.durationSec, seg.toSec + CROSSFADE_SEC / 2);
    const len = Math.max(0.1, end - start);
    const fade = Math.min(CROSSFADE_SEC, len / 2);
    args.push('-stream_loop', '-1', '-i', seg.path);
    filters.push(
      `[${n}:a]${FORMAT},atrim=0:${len.toFixed(3)},asetpts=N/SR/TB,` +
        `afade=t=in:d=${fade.toFixed(3)},afade=t=out:st=${(len - fade).toFixed(3)}:d=${fade.toFixed(3)},` +
        `volume=${seg.gainDb}dB,adelay=${Math.round(start * 1000)}:all=1[bed${i}]`,
    );
    beds.push(`[bed${i}]`);
    n++;
  }

  const layers: string[] = [];
  let voForMix = '[vo]';
  if (beds.length > 0) {
    filters.push(
      `${beds.join('')}amix=inputs=${beds.length}:normalize=0:duration=longest,apad=whole_dur=${total},atrim=0:${total}[music]`,
    );
    filters.push('[vo]asplit=2[vomix][vokey]');
    filters.push(
      `[music][vokey]sidechaincompress=threshold=${d.threshold}:ratio=${d.ratio}:attack=${d.attack}:release=${d.release}[ducked]`,
    );
    layers.push('[ducked]');
    voForMix = '[vomix]';
  }

  if (input.ambience) {
    args.push('-stream_loop', '-1', '-i', input.ambience.path);
    filters.push(
      `[${n}:a]${FORMAT},atrim=0:${total},asetpts=N/SR/TB,volume=${input.ambience.gainDb}dB[amb]`,
    );
    layers.push('[amb]');
    n++;
  }

  const fx: string[] = [];
  for (const cue of input.sfx ?? []) {
    args.push('-i', cue.path);
    const ms = Math.max(0, Math.round(cue.atSec * 1000));
    filters.push(`[${n}:a]${FORMAT},volume=${cue.gainDb}dB,adelay=${ms}:all=1[fx${n}]`);
    fx.push(`[fx${n}]`);
    n++;
  }
  if (fx.length > 0) {
    filters.push(`${fx.join('')}amix=inputs=${fx.length}:normalize=0:duration=longest[sfx]`);
    layers.push('[sfx]');
  }

  layers.push(voForMix);
  filters.push(
    `${layers.join('')}amix=inputs=${layers.length}:normalize=0:duration=longest,` +
      `apad=whole_dur=${total},atrim=0:${total}[premix]`,
  );

  args.push(
    '-filter_complex',
    filters.join(';'),
    '-map',
    '[premix]',
    '-ar',
    String(SAMPLE_RATE),
    '-ac',
    '2',
    '-c:a',
    'pcm_f32le',
    premixPath,
  );
  return args;
}

// Pass 2: linear loudnorm with pass 1's measurements, aiming 1 dB under the
// ceiling, then the limiter there. -ar is pinned: loudnorm works at 192 kHz.
export function masterFilter(
  stats: LoudnormStats,
  targetLufs: number,
  maxTruePeakDb: number,
): string {
  const aimDb = maxTruePeakDb - 1;
  const limit = Math.pow(10, aimDb / 20).toFixed(5);
  return [
    `loudnorm=I=${targetLufs}:TP=${aimDb}:LRA=11:linear=true`,
    `measured_I=${stats.input_i}`,
    `measured_TP=${stats.input_tp}`,
    `measured_LRA=${stats.input_lra}`,
    `measured_thresh=${stats.input_thresh}`,
    `offset=${stats.target_offset}`,
    `print_format=summary,alimiter=limit=${limit}:level=false`,
  ].join(':');
}

export function parseLoudnormJson(stderr: string): LoudnormStats {
  const match = stderr.match(/\{[^{}]*"input_i"[^{}]*\}/);
  if (!match) throw new Error('loudnorm measurement produced no JSON');
  return JSON.parse(match[0]) as LoudnormStats;
}

export async function measureLoudness(
  file: string,
  targetLufs: number,
  maxTruePeakDb: number,
  signal?: AbortSignal,
): Promise<LoudnormStats> {
  const { stderr } = await ff(
    [
      '-i',
      file,
      '-af',
      `loudnorm=I=${targetLufs}:TP=${maxTruePeakDb - 1}:LRA=11:print_format=json`,
      '-f',
      'null',
      '-',
    ],
    signal,
  );
  return parseLoudnormJson(stderr);
}

export async function mixEpisodeAudio(input: EpisodeMixInput): Promise<EpisodeMixResult> {
  const premix = `${input.workDir}/episode-premix.wav`;
  await ff(premixArgs(input, premix), input.signal);

  const stats = await measureLoudness(premix, input.targetLufs, input.maxTruePeakDb, input.signal);
  const gainSkipped = !(Number(stats.input_i) > SILENCE_LUFS);
  await ff(
    [
      '-y',
      '-i',
      premix,
      ...(gainSkipped ? [] : ['-af', masterFilter(stats, input.targetLufs, input.maxTruePeakDb)]),
      '-ar',
      String(SAMPLE_RATE),
      '-ac',
      '2',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      input.outPath,
    ],
    input.signal,
  );
  return { stats, gainSkipped };
}

// The muted picture plus the mixed audio; the video stream is copied.
export async function muxAudio(
  videoPath: string,
  audioPath: string,
  outPath: string,
  signal?: AbortSignal,
): Promise<void> {
  await ff(
    [
      '-y',
      '-i',
      videoPath,
      '-i',
      audioPath,
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
      '-c:v',
      'copy',
      '-c:a',
      'copy',
      '-shortest',
      '-movflags',
      '+faststart',
      outPath,
    ],
    signal,
  );
}
