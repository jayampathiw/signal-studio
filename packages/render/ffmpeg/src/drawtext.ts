import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// drawtext's inline `text='...'` goes through two rounds of filter-graph
// escaping, and quotes, colons, commas, backslashes and `%` in real text
// (l'Italia, c'è, "7 su 10 %", an end card's "Note: ...") broke renders or
// drew nothing. Every drawtext reads its text from a scratch file instead,
// with `%{...}` expansion off, so the text is drawn exactly as written.
const SCRATCH_DIR = path.join(os.tmpdir(), 'signal-studio-drawtext');

export function textFilePath(text: string): string {
  if (!existsSync(SCRATCH_DIR)) mkdirSync(SCRATCH_DIR, { recursive: true });
  const hash = createHash('sha1').update(text).digest('hex');
  const filePath = path.join(SCRATCH_DIR, `${hash}.txt`);
  if (!existsSync(filePath)) writeFileSync(filePath, text, 'utf-8');
  return filePath;
}

// The `textfile=...:expansion=none` options for a drawtext filter.
export function drawtextText(text: string): string {
  return `textfile='${textFilePath(text)}':expansion=none`;
}
