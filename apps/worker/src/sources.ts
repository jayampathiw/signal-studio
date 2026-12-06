import { createHash } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import path from 'node:path';

import type { ManifestT, ShotHighlightT, ShotT } from '@signal-studio/core/schemas';
import { NonRetryableError } from '@signal-studio/core/state';
import type { StorageProvider } from '@signal-studio/providers/contracts';

import {
  DocumentError,
  findQuote,
  readPdfPage,
  renderPdfPage,
  toShotHighlights,
} from './documents.ts';
import type { Logger } from './logger.ts';

/**
 * Track P (ADR-003) — resolves every `shot.source` into the same R2 key an
 * upload would have used (`jobs/<id>/uploads/<shot>/<file>`) and returns the
 * shots with `image`/`clip` filled in, so templates never see `source`.
 * Already-fetched files are reused (cheap ranged GET on R2), so a retry never
 * hits the source site again.
 */
export type ResolveSourcesParams = {
  jobId: string;
  manifest: ManifestT;
  storage: StorageProvider;
  fetchFn: typeof fetch;
  tmpDir: string;
  logger: Logger;
  maxBytes?: number;
  timeoutMs?: number;
  // Pexels links are turned into their direct file through the API (below).
  pexelsApiKey?: string;
};

type Kind = 'image' | 'clip';
// What a shot's link may turn out to be: case-file plays stock video as well
// as stills, so its link decides by what the site sends back.
type Wanted = Kind | 'either';

const DEFAULT_MAX_BYTES = 200 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;
const USER_AGENT = 'signal-studio-worker/0.1 (asset fetcher)';
const KNOWN_EXT: Record<Kind, string[]> = {
  image: ['.jpg', '.jpeg', '.png', '.webp', '.gif'],
  clip: ['.mp4', '.mov', '.webm', '.m4v'],
};

// Templates whose shots are video clips; case-file takes stills or stock
// video (CaseFile.tsx's StockVideo); every other template takes stills.
const CLIP_TEMPLATES = new Set(['clips-overlay', 'compilation']);
const STILL_OR_CLIP_TEMPLATES = new Set(['case-file']);

export async function resolveShotSources(
  params: ResolveSourcesParams,
): Promise<ManifestT['shots']> {
  const { manifest } = params;
  if (!manifest.shots.some((s) => s.source)) return manifest.shots;
  const mode = manifest.visual.mode;
  const wanted: Wanted = CLIP_TEMPLATES.has(mode)
    ? 'clip'
    : STILL_OR_CLIP_TEMPLATES.has(mode)
      ? 'either'
      : 'image';

  const shots: ManifestT['shots'] = [];
  for (const shot of manifest.shots) {
    if (!shot.source) {
      shots.push(shot);
      continue;
    }
    if (shot.source.page !== undefined) {
      if (wanted === 'clip') {
        throw new NonRetryableError(
          `run-job: shot "${shot.id}" — a PDF page source can't be used by "${manifest.visual.mode}", which needs video clips`,
        );
      }
      shots.push(await resolveDocument(params, shot));
      continue;
    }
    const portrait = manifest.case_file?.aspectRatio !== '16:9';
    const { kind, file } = await resolveUrl(params, shot.id, shot.source.url, wanted, portrait);
    shots.push({ ...shot, [kind]: file });
  }
  return shots;
}

function urlHash(s: string): string {
  return createHash('sha256').update(s).digest('hex').slice(0, 12);
}

export function sourceFileName(url: string, kind: Kind): string {
  const ext = path.extname(new URL(url).pathname).toLowerCase();
  return `source-${urlHash(url)}${KNOWN_EXT[kind].includes(ext) ? ext : kind === 'clip' ? '.mp4' : '.jpg'}`;
}

type Fetched = { file: string; localPath?: string };

/**
 * Makes sure `jobs/<id>/uploads/<shot>/<file>` holds the URL's bytes: reuses
 * the stored copy when there is one (downloading it only if `keepLocal`),
 * otherwise downloads from the site and stores it. `accept` names the file
 * from the response (null refuses it); `cachedFiles` are the names a stored
 * copy may already have, tried in order.
 */
async function fetchIntoStorage(
  params: ResolveSourcesParams,
  shotId: string,
  url: string,
  cachedFiles: string[],
  accept: { file: (type: string, body: Buffer) => string | null; expected: string },
  keepLocal: boolean,
  // Where to download from when it isn't `url` itself; only asked on a cache
  // miss, so a retry never calls it.
  downloadUrl?: () => Promise<string>,
): Promise<Fetched> {
  const { jobId, storage, fetchFn, tmpDir, logger } = params;
  const keyFor = (file: string) => `jobs/${jobId}/uploads/${shotId}/${file}`;
  const localPathFor = (file: string) => path.join(tmpDir, 'sources', shotId, file);
  const fail = (reason: string, retryable = false) => {
    const Err = retryable ? Error : NonRetryableError;
    return new Err(`run-job: shot "${shotId}" source ${url} — ${reason}`);
  };

  for (const file of cachedFiles) {
    const key = keyFor(file);
    const cached = await fetchFn(
      await storage.signedUrl(key),
      keepLocal ? undefined : { headers: { Range: 'bytes=0-0' } },
    ).catch(() => null);
    if (!cached?.ok) continue;
    logger.info('source already fetched', { jobId, shotId, key });
    if (!keepLocal) {
      await cached.body?.cancel();
      return { file };
    }
    const localPath = localPathFor(file);
    await mkdir(path.dirname(localPath), { recursive: true });
    await writeFile(localPath, Buffer.from(await cached.arrayBuffer()));
    return { file, localPath };
  }

  const fromUrl = downloadUrl ? await downloadUrl() : url;
  const host = new URL(fromUrl).hostname.replace(/^\[|\]$/g, '');
  if (isBlockedHost(host)) throw fail('private or local addresses are not allowed');

  let res: Response;
  try {
    res = await fetchFn(fromUrl, {
      // Some sites (Wikimedia, many CDNs) refuse requests with Node's default
      // user agent.
      headers: { 'user-agent': USER_AGENT },
      redirect: 'follow',
      signal: AbortSignal.timeout(params.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  } catch (err) {
    throw fail(`download failed (${(err as Error).message})`, true);
  }
  if (!res.ok) {
    throw fail(`download failed with HTTP ${res.status}`, res.status >= 500 || res.status === 429);
  }

  const maxBytes = params.maxBytes ?? DEFAULT_MAX_BYTES;
  if (Number(res.headers.get('content-length') ?? 0) > maxBytes) {
    await res.body?.cancel();
    throw fail(`larger than ${maxBytes} bytes`);
  }
  const type = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  const body = Buffer.from(await res.arrayBuffer());
  if (body.length > maxBytes) throw fail(`larger than ${maxBytes} bytes`);
  if (body.length === 0) throw fail('empty response');
  const file = accept.file(type, body);
  if (!file) throw fail(`expected ${accept.expected}, got "${type || 'no content-type'}"`);

  const key = keyFor(file);
  const localPath = localPathFor(file);
  await mkdir(path.dirname(localPath), { recursive: true });
  await writeFile(localPath, body);
  await storage.put({ localPath, key });
  logger.info('source fetched', { jobId, shotId, key, bytes: body.length });
  if (keepLocal) return { file, localPath };
  await rm(localPath, { force: true });
  return { file };
}

async function resolveUrl(
  params: ResolveSourcesParams,
  shotId: string,
  url: string,
  wanted: Wanted,
  portrait: boolean,
): Promise<{ kind: Kind; file: string }> {
  const kinds: Kind[] = wanted === 'either' ? ['image', 'clip'] : [wanted];
  // A link whose path ends in a known extension is that kind; otherwise
  // (e.g. pexels.com/download/video/<id>/, which redirects) the response's
  // content-type decides, so a stored copy may be under either name.
  const ext = path.extname(new URL(url).pathname).toLowerCase();
  const byExt = kinds.find((k) => KNOWN_EXT[k].includes(ext));
  const cachedKinds = byExt ? [byExt] : kinds;
  const kindOf = (type: string): Kind | undefined =>
    cachedKinds.find((k) => type.startsWith(k === 'clip' ? 'video/' : 'image/'));
  if (isDriveFolder(url)) {
    throw new NonRetryableError(
      `run-job: shot "${shotId}" source ${url} — this is a Google Drive folder; link each file instead (open the file, Share → "Anyone with the link" → Copy link)`,
    );
  }
  const shareFile = shareLinkFileUrl(url);
  const { file } = await fetchIntoStorage(
    params,
    shotId,
    url,
    cachedKinds.map((k) => sourceFileName(url, k)),
    {
      file: (type, body) => {
        const kind = kindOf(GENERIC_TYPES.has(type) ? sniffType(body) : type);
        return kind ? sourceFileName(url, kind) : null;
      },
      expected:
        `${cachedKinds.map((k) => (k === 'clip' ? 'video/*' : 'image/*')).join(' or ')} for this template` +
        (shareFile
          ? ' (a Google Drive or Dropbox file must be shared as "Anyone with the link")'
          : ''),
    },
    false,
    pexelsMedia(url)
      ? () => pexelsFileUrl(params, shotId, url, portrait)
      : shareFile
        ? async () => shareFile
        : undefined,
  );
  return { kind: KNOWN_EXT.clip.includes(path.extname(file)) ? 'clip' : 'image', file };
}

// File hosts that send the file under a type that names nothing (Dropbox's
// ?dl=1 answers application/binary); the bytes decide instead.
const GENERIC_TYPES = new Set([
  '',
  'application/octet-stream',
  'application/binary',
  'binary/octet-stream',
]);

export function sniffType(body: Buffer): string {
  const ascii = (from: number, to: number) => body.subarray(from, to).toString('latin1');
  if (ascii(4, 8) === 'ftyp') return 'video/mp4';
  if (body.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return 'video/webm';
  if (body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff) return 'image/jpeg';
  if (ascii(0, 8) === '\x89PNG\r\n\x1a\n') return 'image/png';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  return '';
}

export function isDriveFolder(url: string): boolean {
  const u = new URL(url);
  return u.hostname.toLowerCase() === 'drive.google.com' && /\/folders\//.test(u.pathname);
}

// A file the owner made elsewhere (e.g. a Google Flow clip) reaches the engine
// as a share link when claude.ai can't upload it. Drive's /file/d/<id>/view and
// Dropbox's ?dl=0 are preview pages, so the worker downloads the file itself.
export function shareLinkFileUrl(url: string): string | null {
  const u = new URL(url);
  const host = u.hostname.toLowerCase();
  if (host === 'drive.google.com') {
    const id =
      u.pathname.match(/^\/file\/d\/([\w-]+)/)?.[1] ??
      (/^\/(?:open|uc)$/.test(u.pathname) ? u.searchParams.get('id') : null);
    // confirm=t skips the "can't scan this file for viruses" page Drive puts
    // in front of large files.
    return id
      ? `https://drive.usercontent.google.com/download?id=${encodeURIComponent(id)}&export=download&confirm=t`
      : null;
  }
  if (host === 'dropbox.com' || host === 'www.dropbox.com') {
    if (!/^\/(?:s|scl\/fi)\//.test(u.pathname)) return null;
    u.searchParams.delete('raw');
    u.searchParams.set('dl', '1');
    return u.toString();
  }
  return null;
}

// Pexels' own pages and /download/ links sit behind a Cloudflare bot check
// that refuses servers (HTTP 403 from 2026-11-04, jobs 04fb3b10/51edc869/
// 797c5874), while its file hosts (videos.pexels.com, images.pexels.com) and
// API don't. So the API names the file and the worker downloads that.
const PEXELS_HOSTS = new Set(['pexels.com', 'www.pexels.com']);

export function pexelsMedia(url: string): { type: 'video' | 'photo'; id: string } | null {
  const u = new URL(url);
  if (!PEXELS_HOSTS.has(u.hostname.toLowerCase())) return null;
  // /download/video/<id>/, /video/<slug>-<id>/, and the same for photo.
  const m = u.pathname.match(
    /^\/(?:[a-z]{2}-[a-z]{2}\/)?(?:download\/)?(video|photo)\/(?:[^/]*-)?(\d+)\/?$/i,
  );
  return m ? { type: m[1]!.toLowerCase() as 'video' | 'photo', id: m[2]! } : null;
}

type PexelsVideoFile = { file_type?: string; link: string; width: number; height: number };

async function pexelsFileUrl(
  params: ResolveSourcesParams,
  shotId: string,
  url: string,
  portrait: boolean,
): Promise<string> {
  const { type, id } = pexelsMedia(url)!;
  const fail = (reason: string, retryable = false) => {
    const Err = retryable ? Error : NonRetryableError;
    return new Err(`run-job: shot "${shotId}" source ${url} — ${reason}`);
  };
  if (!params.pexelsApiKey) {
    throw fail(
      'Pexels blocks direct downloads from the engine and PEXELS_API_KEY is not set; use the file link (videos.pexels.com/… or images.pexels.com/…) instead',
    );
  }
  const api =
    type === 'video'
      ? `https://api.pexels.com/videos/videos/${id}`
      : `https://api.pexels.com/v1/photos/${id}`;
  let res: Response;
  try {
    res = await params.fetchFn(api, {
      headers: { Authorization: params.pexelsApiKey },
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    throw fail(`Pexels API request failed (${(err as Error).message})`, true);
  }
  if (!res.ok) {
    throw fail(
      res.status === 404
        ? `Pexels has no ${type} with id ${id}`
        : `Pexels API answered HTTP ${res.status}`,
      res.status >= 500 || res.status === 429,
    );
  }
  const data = (await res.json()) as {
    user?: { name?: string };
    photographer?: string;
    video_files?: PexelsVideoFile[];
    src?: { original?: string; large2x?: string };
  };

  let link: string | undefined;
  if (type === 'photo') {
    link = data.src?.large2x ?? data.src?.original;
  } else {
    // An mp4 in the frame's orientation, as close to 1080 on its short side
    // as there is (Pexels' 4K files are 25 MB+ for no gain at 1080×1920).
    const short = (f: PexelsVideoFile) => Math.min(f.width, f.height);
    const mp4s = (data.video_files ?? []).filter(
      (f) => (f.file_type ?? 'video/mp4') === 'video/mp4' && f.link,
    );
    const fits = mp4s.filter((f) => f.height > f.width === portrait);
    const pool = fits.length ? fits : mp4s;
    link = pool.sort((a, b) => Math.abs(short(a) - 1080) - Math.abs(short(b) - 1080))[0]?.link;
  }
  if (!link) throw fail(`Pexels lists no downloadable file for ${type} ${id}`);
  params.logger.info('pexels file resolved', {
    jobId: params.jobId,
    shotId,
    link,
    credit: data.user?.name ?? data.photographer,
  });
  return link;
}

// Servers often send PDFs as application/octet-stream, so the bytes decide.
function pdfAccept(file: string) {
  return {
    file: (_type: string, body: Buffer) => (body.subarray(0, 1024).includes('%PDF-') ? file : null),
    expected: 'a PDF',
  };
}

async function resolveDocument(params: ResolveSourcesParams, shot: ShotT): Promise<ShotT> {
  const { url, page, highlight } = shot.source!;
  const pdfFile = `source-${urlHash(url)}.pdf`;
  const pdf = await fetchIntoStorage(params, shot.id, url, [pdfFile], pdfAccept(pdfFile), true);
  const fail = (err: unknown) => {
    if (!(err instanceof DocumentError)) return err;
    return new NonRetryableError(
      `run-job: shot "${shot.id}" source ${url} page ${page} — ${err.message}`,
    );
  };

  const pngFile = `source-${urlHash(`${url}#page=${page}`)}.png`;
  let pdfPage;
  try {
    pdfPage = await readPdfPage(pdf.localPath!, page!);
    const prefix = path.join(params.tmpDir, 'sources', shot.id, pngFile.replace(/\.png$/, ''));
    const pngPath = await renderPdfPage(pdf.localPath!, page!, prefix);
    await params.storage.put({
      localPath: pngPath,
      key: `jobs/${params.jobId}/uploads/${shot.id}/${pngFile}`,
    });
  } catch (err) {
    throw fail(err);
  }

  const handEntered = shot.highlight !== undefined || shot.highlights !== undefined;
  if (!highlight || handEntered) return { ...shot, image: pngFile };

  const highlights: ShotHighlightT[] = [];
  for (const spec of highlight) {
    try {
      highlights.push(...toShotHighlights(pdfPage, findQuote(pdfPage, spec), spec));
    } catch (err) {
      throw fail(err);
    }
  }
  params.logger.info('document highlights placed', {
    jobId: params.jobId,
    shotId: shot.id,
    boxes: highlights.length,
  });
  return { ...shot, image: pngFile, highlights };
}

// Literal private/loopback/link-local addresses (incl. the cloud metadata
// endpoint) and localhost. Hostnames that resolve to one are still caught by
// the content checks: nothing there serves image/*, video/* or a PDF.
export function isBlockedHost(host: string): boolean {
  const h = host.toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.internal')) return true;
  const v = isIP(h);
  if (v === 4) {
    const [a, b] = h.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  if (v === 6) {
    return (
      h === '::1' ||
      h === '::' ||
      h.startsWith('fc') ||
      h.startsWith('fd') ||
      h.startsWith('fe80') ||
      h.startsWith('::ffff:')
    );
  }
  return false;
}
