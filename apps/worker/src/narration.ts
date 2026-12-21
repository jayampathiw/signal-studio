import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { NonRetryableError } from '@signal-studio/core/state';

import { isBlockedHost, isDriveFolder, shareLinkFileUrl } from './sources.ts';

/**
 * Track F: narration someone recorded or generated elsewhere (e.g. a Google
 * AI Studio read) instead of Kokoro. It arrives as an uploaded file or a
 * link (https, Google Drive, Dropbox) as WAV, MP3, M4A or raw PCM — AI
 * Studio's streaming `audio/L16` is headerless 16-bit little-endian mono at
 * 24 kHz — and leaves here as a 48 kHz mono WAV the rest of the job (word
 * timing, the episode mix, dubs) can treat like any TTS file.
 */

const execFileAsync = promisify(execFile);
const MAX_BYTES = 100 * 1024 * 1024;
const TIMEOUT_MS = 120_000;
export const NARRATION_RATE = 48000;
// Raw L16 from AI Studio, when the link doesn't say otherwise.
const L16_DEFAULT_RATE = 24000;

export type RawAudio = { path: string; pcmRate?: number };

// What a downloaded file is, from its type or its first bytes.
export function audioKind(contentType: string, body: Buffer, name: string): 'pcm' | 'audio' | null {
  const type = contentType.toLowerCase();
  if (type.startsWith('audio/l16') || /\.(pcm|raw|l16)$/i.test(name)) return 'pcm';
  if (type.startsWith('audio/')) return 'audio';
  const ascii = (from: number, to: number) => body.subarray(from, to).toString('latin1');
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return 'audio';
  if (ascii(0, 3) === 'ID3' || (body[0] === 0xff && (body[1] & 0xe0) === 0xe0)) return 'audio';
  if (ascii(4, 8) === 'ftyp' || ascii(0, 4) === 'fLaC' || ascii(0, 4) === 'OggS') return 'audio';
  return null;
}

export function pcmRateFrom(contentType: string): number | undefined {
  const rate = /rate=(\d+)/i.exec(contentType)?.[1];
  return rate ? Number(rate) : undefined;
}

// A narration link → a local file. Share links become their direct download;
// private/internal hosts are refused, like shot sources.
export async function downloadNarration(
  url: string,
  shotId: string,
  destDir: string,
  fetchFn: typeof fetch,
): Promise<RawAudio> {
  if (isDriveFolder(url)) {
    throw new NonRetryableError(
      `run-job: shot "${shotId}" narration ${url} is a Google Drive folder; link the audio file itself`,
    );
  }
  const target = shareLinkFileUrl(url) ?? url;
  if (isBlockedHost(new URL(target).hostname)) {
    throw new NonRetryableError(
      `run-job: shot "${shotId}" narration link points at a private host`,
    );
  }
  const res = await fetchFn(target, {
    signal: AbortSignal.timeout(TIMEOUT_MS),
    redirect: 'follow',
  });
  if (!res.ok) {
    const Err = res.status === 403 || res.status === 404 ? NonRetryableError : Error;
    throw new Err(`run-job: shot "${shotId}" narration ${url} → HTTP ${res.status}`);
  }
  const body = Buffer.from(await res.arrayBuffer());
  if (body.length > MAX_BYTES) {
    throw new NonRetryableError(`run-job: shot "${shotId}" narration is over 100 MB`);
  }
  const type = res.headers.get('content-type') ?? '';
  const name = new URL(url).pathname;
  const kind = audioKind(type, body, name);
  if (!kind) {
    throw new NonRetryableError(
      `run-job: shot "${shotId}" narration ${url} isn't audio (got "${type || 'unknown'}"; WAV, MP3, M4A or raw L16 PCM` +
        (shareLinkFileUrl(url) ? ', shared as "Anyone with the link")' : ')'),
    );
  }
  await mkdir(destDir, { recursive: true });
  const file = path.join(destDir, `${shotId}.${kind === 'pcm' ? 'pcm' : 'src'}`);
  await writeFile(file, body);
  return kind === 'pcm'
    ? { path: file, pcmRate: pcmRateFrom(type) ?? L16_DEFAULT_RATE }
    : { path: file };
}

// ffmpeg args turning any supplied narration into a 48 kHz mono WAV, the
// edges' dead air optionally trimmed (−45 dB, keeping 150 ms so breaths
// and word onsets survive).
export function normaliseArgs(raw: RawAudio, outPath: string, trimSilence: boolean): string[] {
  const input = raw.pcmRate
    ? ['-f', 's16le', '-ar', String(raw.pcmRate), '-ac', '1', '-i', raw.path]
    : ['-i', raw.path];
  const trim =
    'silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.15,areverse,' +
    'silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.15,areverse';
  return [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    ...input,
    ...(trimSilence ? ['-af', trim] : []),
    '-ar',
    String(NARRATION_RATE),
    '-ac',
    '1',
    '-c:a',
    'pcm_s16le',
    outPath,
  ];
}

export async function normaliseNarration(
  raw: RawAudio,
  outPath: string,
  trimSilence: boolean,
): Promise<string> {
  await mkdir(path.dirname(outPath), { recursive: true });
  try {
    await execFileAsync('ffmpeg', normaliseArgs(raw, outPath, trimSilence));
  } catch (err) {
    throw new NonRetryableError(
      `run-job: narration ${path.basename(raw.path)} couldn't be read as audio: ${(err as { stderr?: string }).stderr?.trim() || String(err)}`,
    );
  }
  return outPath;
}
