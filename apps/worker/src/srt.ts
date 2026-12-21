import type { TimelineT } from '@signal-studio/core/schemas';

/**
 * Track F: a timed `.srt` of the narration, for YouTube closed captions on a
 * documentary that doesn't burn its captions in. Built from the timeline's
 * script-aligned words (caption-words.ts: the script's spelling of every
 * name, Whisper's timing), never from raw ASR text. Cues follow YouTube's
 * readability norms: at most 2 lines of 42 characters, 1.2–5 s on screen,
 * in order and never overlapping.
 */

export const SRT_MAX_LINE_CHARS = 42;
export const SRT_MAX_LINES = 2;
export const SRT_MIN_CUE_SEC = 1.2;
export const SRT_MAX_CUE_SEC = 5.0;
// A pause this long in the narration starts a new cue.
const PAUSE_BREAK_SEC = 0.8;
// A cue this long breaks at a comma rather than running on to the 5 s limit.
const CLAUSE_BREAK_SEC = 2.5;

export type SrtWord = { text: string; start: number; end: number };
export type SrtCue = { start: number; end: number; lines: string[] };

// Every scene's words on the whole video's clock (scene words are timed from
// the scene's own start).
export function timelineWords(timeline: TimelineT): SrtWord[] {
  return timeline.scenes.flatMap((scene) =>
    (scene.words ?? []).map((w) => ({
      text: w.text,
      start: (scene.startSec ?? 0) + w.start,
      end: (scene.startSec ?? 0) + w.end,
    })),
  );
}

// Splits a cue's text into at most two lines of up to 42 characters, as
// evenly as the words allow. Returns undefined when it can't fit.
export function wrapCue(text: string): string[] | undefined {
  if (text.length <= SRT_MAX_LINE_CHARS) return [text];
  const words = text.split(' ');
  let best: string[] | undefined;
  for (let i = 1; i < words.length; i++) {
    const lines = [words.slice(0, i).join(' '), words.slice(i).join(' ')];
    if (lines.some((l) => l.length > SRT_MAX_LINE_CHARS)) continue;
    const spread = Math.abs(lines[0].length - lines[1].length);
    if (!best || spread < Math.abs(best[0].length - best[1].length)) best = lines;
  }
  return best;
}

export function buildCues(words: SrtWord[]): SrtCue[] {
  const groups: SrtWord[][] = [];
  let current: SrtWord[] = [];
  const flush = () => {
    if (current.length > 0) groups.push(current);
    current = [];
  };

  for (const word of words.filter((w) => w.text.trim())) {
    if (current.length > 0) {
      const prev = current[current.length - 1];
      const tooLong = !wrapCue([...current, word].map((w) => w.text).join(' '));
      const tooSlow = word.end - current[0].start > SRT_MAX_CUE_SEC;
      const sentenceDone =
        /[.!?]["')\]]*$/.test(prev.text) && prev.end - current[0].start >= SRT_MIN_CUE_SEC;
      const clauseDone =
        /[,;:]["')\]]*$/.test(prev.text) && prev.end - current[0].start >= CLAUSE_BREAK_SEC;
      const paused = word.start - prev.end >= PAUSE_BREAK_SEC;
      if (tooLong || tooSlow || sentenceDone || clauseDone || paused) flush();
    }
    current.push({ ...word, text: word.text.trim() });
  }
  flush();

  // A lone word left over by a forced break borrows the last word of the cue
  // before it ("the ball." rather than "ball."), when they are one phrase.
  for (let i = 1; i < groups.length; i++) {
    const [prev, cur] = [groups[i - 1], groups[i]];
    const joined = cur[0].start - prev[prev.length - 1].end < PAUSE_BREAK_SEC;
    const prevEndsSentence = /[.!?]["')\]]*$/.test(prev[prev.length - 1].text);
    if (cur.length === 1 && prev.length >= 3 && joined && !prevEndsSentence) {
      cur.unshift(prev.pop()!);
    }
  }

  const cues: SrtCue[] = groups.map((g) => {
    const text = g.map((w) => w.text).join(' ');
    return { start: g[0].start, end: g[g.length - 1].end, lines: wrapCue(text) ?? [text] };
  });

  // Hold short cues up to the minimum, never into the next one.
  for (let i = 0; i < cues.length; i++) {
    const next = cues[i + 1]?.start ?? Infinity;
    if (cues[i].end - cues[i].start < SRT_MIN_CUE_SEC) {
      cues[i].end = Math.min(cues[i].start + SRT_MIN_CUE_SEC, next);
    }
    cues[i].end = Math.min(cues[i].end, next);
  }
  return cues;
}

export function srtTime(sec: number): string {
  const ms = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms % 1000, 3)}`;
}

export function formatSrt(cues: SrtCue[]): string {
  return cues
    .map((c, i) => `${i + 1}\n${srtTime(c.start)} --> ${srtTime(c.end)}\n${c.lines.join('\n')}\n`)
    .join('\n');
}

const parseTime = (t: string) => {
  const [h, m, rest] = t.split(':');
  const [s, ms] = rest.split(',');
  return Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(ms) / 1000;
};

// Hard rules (errors) and the soft minimum length (warnings), for tests and
// the dub check.
export function validateSrt(text: string): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const blocks = text.trim().split(/\n\s*\n/);
  let prevEnd = -1;
  blocks.forEach((block, i) => {
    const [index, timing, ...lines] = block.split('\n');
    const n = i + 1;
    if (Number(index) !== n) errors.push(`cue ${n}: numbered ${index}`);
    const match = /^(\d\d:\d\d:\d\d,\d{3}) --> (\d\d:\d\d:\d\d,\d{3})$/.exec(timing ?? '');
    if (!match) {
      errors.push(`cue ${n}: bad timing line "${timing}"`);
      return;
    }
    const start = parseTime(match[1]);
    const end = parseTime(match[2]);
    if (end <= start) errors.push(`cue ${n}: ends before it starts`);
    if (start < prevEnd) errors.push(`cue ${n}: overlaps the cue before it`);
    if (end - start > SRT_MAX_CUE_SEC + 0.001) {
      errors.push(`cue ${n}: ${(end - start).toFixed(2)}s on screen (max ${SRT_MAX_CUE_SEC})`);
    }
    if (end - start < SRT_MIN_CUE_SEC - 0.001) {
      warnings.push(`cue ${n}: ${(end - start).toFixed(2)}s on screen (under ${SRT_MIN_CUE_SEC})`);
    }
    if (lines.length === 0 || lines.length > SRT_MAX_LINES) {
      errors.push(`cue ${n}: ${lines.length} lines`);
    }
    for (const line of lines) {
      if (line.length > SRT_MAX_LINE_CHARS) {
        errors.push(`cue ${n}: line over ${SRT_MAX_LINE_CHARS} characters`);
      }
    }
    prevEnd = end;
  });
  return { errors, warnings };
}

export function timelineSrt(timeline: TimelineT): string | undefined {
  const words = timelineWords(timeline);
  return words.length > 0 ? formatSrt(buildCues(words)) : undefined;
}
