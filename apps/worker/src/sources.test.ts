import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { Manifest } from '@signal-studio/core/schemas';
import { NonRetryableError } from '@signal-studio/core/state';

import { createLogger } from './logger.ts';
import {
  isDriveFolder,
  isBlockedHost,
  pexelsMedia,
  resolveShotSources,
  shareLinkFileUrl,
  sniffType,
  sourceFileName,
} from './sources.ts';

const logger = createLogger({ level: 'error' });

function caseFileManifest(shots: unknown[]) {
  return Manifest.parse({
    version: '1',
    projectRef: 'p',
    template: 'case-file',
    visual: { mode: 'case-file' },
    shots,
    case_file: { caseId: 'c' },
    outputs: ['fb'],
    captions: {},
  });
}

function fakeStorage() {
  const stored = new Set<string>();
  return {
    stored,
    storage: {
      async signedUrl(key: string) {
        return `https://r2.test/${key}`;
      },
      async put({ key }: { localPath: string; key: string }) {
        stored.add(key);
        return { url: `https://r2.test/${key}` };
      },
      async presignUpload(key: string) {
        return `https://r2.test/${key}`;
      },
    },
  };
}

// R2 answers from `stored`; every other URL from `site`.
function fakeFetch(stored: Set<string>, site: (url: string) => Response) {
  const calls: string[] = [];
  const fn = (async (url: string) => {
    calls.push(url);
    if (url.startsWith('https://r2.test/')) {
      return new Response(stored.has(url.slice('https://r2.test/'.length)) ? 'x' : null, {
        status: stored.has(url.slice('https://r2.test/'.length)) ? 206 : 404,
      });
    }
    return site(url);
  }) as unknown as typeof fetch;
  return { fn, calls };
}

async function withTmp<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sources-test-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const PNG = () => new Response('png-bytes', { headers: { 'content-type': 'image/png' } });

test('a url source is downloaded, stored under the job uploads, and becomes shot.image', () =>
  withTmp(async (tmpDir) => {
    const { storage, stored } = fakeStorage();
    const { fn } = fakeFetch(stored, PNG);
    const manifest = caseFileManifest([
      { id: 's1', source: { url: 'https://example.com/a/page.png?x=1' } },
      { id: 's2', image: 'uploaded.jpg' },
    ]);

    const shots = await resolveShotSources({
      jobId: 'j1',
      manifest,
      storage,
      fetchFn: fn,
      tmpDir,
      logger,
    });

    const file = sourceFileName('https://example.com/a/page.png?x=1', 'image');
    assert.match(file, /^source-[0-9a-f]{12}\.png$/);
    assert.equal(shots[0]!.image, file);
    assert.equal(shots[1]!.image, 'uploaded.jpg');
    assert.deepEqual([...stored], [`jobs/j1/uploads/s1/${file}`]);
  }));

test('a retry reuses the stored copy and never hits the source site again', () =>
  withTmp(async (tmpDir) => {
    const { storage, stored } = fakeStorage();
    const url = 'https://example.com/page.png';
    stored.add(`jobs/j1/uploads/s1/${sourceFileName(url, 'image')}`);
    const { fn, calls } = fakeFetch(stored, () => {
      throw new Error('source site must not be called');
    });

    const manifest = caseFileManifest([{ id: 's1', source: { url } }]);
    await resolveShotSources({ jobId: 'j1', manifest, storage, fetchFn: fn, tmpDir, logger });
    assert.equal(calls.length, 1);
    assert.ok(calls[0]!.startsWith('https://r2.test/'));
  }));

test('a manifest with no sources is returned untouched, with no fetches', async () => {
  const { storage, stored } = fakeStorage();
  const { fn, calls } = fakeFetch(stored, PNG);
  const manifest = caseFileManifest([{ id: 's1', image: 'a.jpg' }]);
  const shots = await resolveShotSources({
    jobId: 'j1',
    manifest,
    storage,
    fetchFn: fn,
    tmpDir: os.tmpdir(),
    logger,
  });
  assert.equal(shots, manifest.shots);
  assert.equal(calls.length, 0);
});

test('clips-overlay sources become clips and must be video', () =>
  withTmp(async (tmpDir) => {
    const { storage, stored } = fakeStorage();
    const manifest = Manifest.parse({
      version: '1',
      projectRef: 'p',
      template: 'clips-overlay',
      visual: { mode: 'clips-overlay' },
      shots: [{ id: 's1', source: { url: 'https://cdn.test/v' }, overlay_out_s: 2 }],
      end_card: { subject: 'x', disclosure: 'AI' },
      outputs: ['fb'],
      captions: {},
    });

    const ok = fakeFetch(
      stored,
      () => new Response('mp4', { headers: { 'content-type': 'video/mp4' } }),
    );
    const shots = await resolveShotSources({
      jobId: 'j1',
      manifest,
      storage,
      fetchFn: ok.fn,
      tmpDir,
      logger,
    });
    assert.match(shots[0]!.clip!, /^source-[0-9a-f]{12}\.mp4$/);

    stored.clear();
    const wrong = fakeFetch(stored, PNG);
    await assert.rejects(
      resolveShotSources({ jobId: 'j1', manifest, storage, fetchFn: wrong.fn, tmpDir, logger }),
      (err: Error) => err instanceof NonRetryableError && /expected video\/\*/.test(err.message),
    );
  }));

test('case-file: a link with no extension becomes a stock clip or a still by content-type', () =>
  withTmp(async (tmpDir) => {
    const { storage, stored } = fakeStorage();
    // Like pexels.com/download/video/<id>/, which redirects to the .mp4.
    const video = 'https://stock.test/download/video/8060389/';
    const photo = 'https://stock.test/download/photo/123/';
    const { fn } = fakeFetch(stored, (url) =>
      url === video ? new Response('mp4', { headers: { 'content-type': 'video/mp4' } }) : PNG(),
    );
    const manifest = caseFileManifest([
      { id: 's1', source: { url: video } },
      { id: 's2', source: { url: photo } },
    ]);
    const shots = await resolveShotSources({
      jobId: 'j1',
      manifest,
      storage,
      fetchFn: fn,
      tmpDir,
      logger,
    });
    assert.equal(shots[0]!.clip, sourceFileName(video, 'clip'));
    assert.match(shots[0]!.clip!, /\.mp4$/);
    assert.equal(shots[0]!.image, undefined);
    assert.equal(shots[1]!.image, sourceFileName(photo, 'image'));

    // A retry finds the stored .mp4 without asking the site.
    const again = fakeFetch(stored, () => {
      throw new Error('source site must not be called');
    });
    const retried = await resolveShotSources({
      jobId: 'j1',
      manifest,
      storage,
      fetchFn: again.fn,
      tmpDir,
      logger,
    });
    assert.equal(retried[0]!.clip, shots[0]!.clip);
    assert.ok(again.calls.every((c) => c.startsWith('https://r2.test/')));

    stored.clear();
    const html = fakeFetch(
      stored,
      () => new Response('<html>', { headers: { 'content-type': 'text/html' } }),
    );
    await assert.rejects(
      resolveShotSources({ jobId: 'j1', manifest, storage, fetchFn: html.fn, tmpDir, logger }),
      (err: Error) =>
        err instanceof NonRetryableError && /expected image\/\* or video\/\*/.test(err.message),
    );
  }));

test('failures name the shot and URL; 4xx is final, 5xx is retryable', () =>
  withTmp(async (tmpDir) => {
    const { storage, stored } = fakeStorage();
    const manifest = caseFileManifest([{ id: 's7', source: { url: 'https://example.com/x.png' } }]);
    const run = (status: number) =>
      resolveShotSources({
        jobId: 'j1',
        manifest,
        storage,
        fetchFn: fakeFetch(stored, () => new Response(null, { status })).fn,
        tmpDir,
        logger,
      });

    await assert.rejects(run(404), (err: Error) => {
      assert.ok(err instanceof NonRetryableError);
      assert.match(err.message, /shot "s7" source https:\/\/example\.com\/x\.png — .*HTTP 404/);
      return true;
    });
    await assert.rejects(run(503), (err: Error) => !(err instanceof NonRetryableError));
  }));

test('a non-image response (e.g. an HTML error page) is refused', () =>
  withTmp(async (tmpDir) => {
    const { storage, stored } = fakeStorage();
    const manifest = caseFileManifest([{ id: 's1', source: { url: 'https://example.com/x.png' } }]);
    const html = fakeFetch(
      stored,
      () => new Response('<html>', { headers: { 'content-type': 'text/html' } }),
    );
    await assert.rejects(
      resolveShotSources({ jobId: 'j1', manifest, storage, fetchFn: html.fn, tmpDir, logger }),
      /expected image\/\* .*got "text\/html"/,
    );
    assert.equal(stored.size, 0);
  }));

test('oversized downloads are refused', () =>
  withTmp(async (tmpDir) => {
    const { storage, stored } = fakeStorage();
    const manifest = caseFileManifest([{ id: 's1', source: { url: 'https://example.com/x.png' } }]);
    await assert.rejects(
      resolveShotSources({
        jobId: 'j1',
        manifest,
        storage,
        fetchFn: fakeFetch(stored, PNG).fn,
        tmpDir,
        logger,
        maxBytes: 3,
      }),
      /larger than 3 bytes/,
    );
  }));

test('private, loopback and metadata addresses are refused before any request', () =>
  withTmp(async (tmpDir) => {
    const { storage, stored } = fakeStorage();
    const { fn, calls } = fakeFetch(stored, PNG);
    const manifest = caseFileManifest([
      { id: 's1', source: { url: 'http://169.254.169.254/computeMetadata/v1/' } },
    ]);
    await assert.rejects(
      resolveShotSources({ jobId: 'j1', manifest, storage, fetchFn: fn, tmpDir, logger }),
      /private or local addresses/,
    );
    assert.ok(calls.every((u) => u.startsWith('https://r2.test/')));

    for (const h of [
      'localhost',
      '127.0.0.1',
      '10.1.2.3',
      '192.168.0.1',
      '172.20.0.1',
      '::1',
      'fd00::1',
      'metadata.google.internal',
    ]) {
      assert.equal(isBlockedHost(h), true, h);
    }
    for (const h of ['example.com', '8.8.8.8', '172.32.0.1', '2606:4700::1111']) {
      assert.equal(isBlockedHost(h), false, h);
    }
  }));

test('manifest: source cannot be combined with an uploaded image/clip, and must be http(s)', () => {
  assert.throws(
    () =>
      caseFileManifest([
        { id: 's1', image: 'a.jpg', source: { url: 'https://example.com/a.png' } },
      ]),
    /either source or an uploaded image\/clip/,
  );
  // Job 4e8b820c: the Project put Pexels links in `clip`.
  assert.throws(
    () => caseFileManifest([{ id: 's1', clip: 'https://www.pexels.com/download/video/8060389/' }]),
    /clip is the name of an uploaded file, not a link — put a link in source/,
  );
  assert.throws(
    () => caseFileManifest([{ id: 's1', image: 'http://example.com/a.jpg' }]),
    /image is the name of an uploaded file/,
  );
  assert.throws(
    () => caseFileManifest([{ id: 's1', source: { url: 'ftp://example.com/a.png' } }]),
    /http\(s\)/,
  );
  assert.throws(
    () =>
      caseFileManifest([{ id: 's1', source: { url: 'https://x.test/a.pdf', highlight: ['q'] } }]),
    /needs source.page/,
  );
  assert.throws(() =>
    caseFileManifest([{ id: 's1', source: { url: 'https://x.test/a.pdf', page: 0 } }]),
  );
  assert.throws(() =>
    caseFileManifest([{ id: 's1', source: { url: 'https://x.test/a.pdf', page: 1, extra: 1 } }]),
  );
});

// ---- document sources (P.3) ----

const PDF_FIXTURE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'complaint-p31.pdf',
);
const PDF_URL = 'https://court.example/complaint.pdf';
const poppler = (() => {
  try {
    execFileSync('pdftotext', ['-v'], { stdio: 'ignore' });
    return { skip: false };
  } catch {
    return { skip: 'poppler-utils not installed' };
  }
})();

// R2 serves whatever was `put` (the real bytes); the court site serves the
// fixture as application/octet-stream, as many sites do.
function documentWorld() {
  const files = new Map<string, Buffer>();
  const calls: string[] = [];
  const storage = {
    async signedUrl(key: string) {
      return `https://r2.test/${key}`;
    },
    async put({ localPath, key }: { localPath: string; key: string }) {
      files.set(key, await readFile(localPath));
      return { url: key };
    },
    async presignUpload(key: string) {
      return key;
    },
  };
  const fetchFn = (async (url: string) => {
    calls.push(url);
    if (url.startsWith('https://r2.test/')) {
      const body = files.get(url.slice('https://r2.test/'.length));
      return body
        ? new Response(new Uint8Array(body), { status: 200 })
        : new Response(null, { status: 404 });
    }
    if (url === PDF_URL) {
      return new Response(new Uint8Array(await readFile(PDF_FIXTURE)), {
        headers: { 'content-type': 'application/octet-stream' },
      });
    }
    return new Response('<html>', { headers: { 'content-type': 'text/html' } });
  }) as unknown as typeof fetch;
  return { files, calls, storage, fetchFn };
}

test('a document source renders the page, stores PDF + PNG, and places highlights', poppler, () =>
  withTmp(async (tmpDir) => {
    const w = documentWorld();
    const manifest = caseFileManifest([
      {
        id: 's1',
        source: {
          url: PDF_URL,
          page: 1,
          highlight: [
            '$418,141',
            { text: '7.1%', context: 'assumed interest rate of', fromFraction: 0.4 },
          ],
        },
      },
    ]);
    const [shot] = await resolveShotSources({
      jobId: 'j1',
      manifest,
      storage: w.storage,
      fetchFn: w.fetchFn,
      tmpDir,
      logger,
    });

    assert.match(shot!.image!, /^source-[0-9a-f]{12}\.png$/);
    const keys = [...w.files.keys()].sort();
    assert.equal(keys.length, 2);
    assert.match(keys[0]!, /^jobs\/j1\/uploads\/s1\/source-[0-9a-f]{12}\.pdf$/);
    assert.equal(keys[1], `jobs/j1/uploads/s1/${shot!.image}`);
    assert.equal(w.files.get(keys[1]!)!.subarray(1, 4).toString(), 'PNG');
    assert.equal(shot!.highlights!.length, 2);
    assert.ok(Math.abs(shot!.highlights![0]!.x - 0.2412) < 0.005);
    assert.equal(shot!.highlights![1]!.fromFraction, 0.4);

    // A retry reads the stored PDF and never calls the court site again.
    w.calls.length = 0;
    await resolveShotSources({
      jobId: 'j1',
      manifest,
      storage: w.storage,
      fetchFn: w.fetchFn,
      tmpDir,
      logger,
    });
    assert.ok(!w.calls.includes(PDF_URL));
  }),
);

test('hand-entered highlight boxes win over document quotes', poppler, () =>
  withTmp(async (tmpDir) => {
    const w = documentWorld();
    const hand = { x: 0.1, y: 0.1, width: 0.2, height: 0.05 };
    const manifest = caseFileManifest([
      { id: 's1', highlight: hand, source: { url: PDF_URL, page: 1, highlight: ['$418,141'] } },
    ]);
    const [shot] = await resolveShotSources({
      jobId: 'j1',
      manifest,
      storage: w.storage,
      fetchFn: w.fetchFn,
      tmpDir,
      logger,
    });
    assert.deepEqual(shot!.highlight, hand);
    assert.equal(shot!.highlights, undefined);
    assert.ok(shot!.image);
  }),
);

test('a quote that is not on the page fails the job naming shot, URL and page', poppler, () =>
  withTmp(async (tmpDir) => {
    const w = documentWorld();
    const manifest = caseFileManifest([
      { id: 's4', source: { url: PDF_URL, page: 1, highlight: ['not on this page at all'] } },
    ]);
    await assert.rejects(
      resolveShotSources({
        jobId: 'j1',
        manifest,
        storage: w.storage,
        fetchFn: w.fetchFn,
        tmpDir,
        logger,
      }),
      (err: Error) =>
        err instanceof NonRetryableError &&
        err.message.includes(`shot "s4" source ${PDF_URL} page 1`) &&
        /not found/.test(err.message),
    );
  }),
);

test('a page past the end of the PDF fails clearly', poppler, () =>
  withTmp(async (tmpDir) => {
    const w = documentWorld();
    const manifest = caseFileManifest([{ id: 's1', source: { url: PDF_URL, page: 9 } }]);
    await assert.rejects(
      resolveShotSources({
        jobId: 'j1',
        manifest,
        storage: w.storage,
        fetchFn: w.fetchFn,
        tmpDir,
        logger,
      }),
      (err: Error) => err instanceof NonRetryableError && /page 9/.test(err.message),
    );
  }),
);

test('a document link that is not a PDF is refused', () =>
  withTmp(async (tmpDir) => {
    const w = documentWorld();
    const manifest = caseFileManifest([
      { id: 's1', source: { url: 'https://court.example/page.html', page: 1 } },
    ]);
    await assert.rejects(
      resolveShotSources({
        jobId: 'j1',
        manifest,
        storage: w.storage,
        fetchFn: w.fetchFn,
        tmpDir,
        logger,
      }),
      /expected a PDF, got "text\/html"/,
    );
  }));

test('a PDF page source is refused for clip templates', async () => {
  const w = documentWorld();
  const manifest = Manifest.parse({
    version: '1',
    projectRef: 'p',
    template: 'clips-overlay',
    visual: { mode: 'clips-overlay' },
    shots: [{ id: 's1', source: { url: PDF_URL, page: 1 }, overlay_out_s: 2 }],
    end_card: { subject: 'x', disclosure: 'AI' },
    outputs: ['fb'],
    captions: {},
  });
  await assert.rejects(
    resolveShotSources({
      jobId: 'j1',
      manifest,
      storage: w.storage,
      fetchFn: w.fetchFn,
      tmpDir: os.tmpdir(),
      logger,
    }),
    /needs video clips/,
  );
});

test('pexelsMedia reads the id from page and download links only', () => {
  assert.deepEqual(pexelsMedia('https://www.pexels.com/download/video/8060389/'), {
    type: 'video',
    id: '8060389',
  });
  assert.deepEqual(
    pexelsMedia('https://www.pexels.com/video/close-up-footage-of-a-cellphone-ringing-8060389/'),
    { type: 'video', id: '8060389' },
  );
  assert.deepEqual(pexelsMedia('https://www.pexels.com/photo/an-old-man-123/'), {
    type: 'photo',
    id: '123',
  });
  assert.equal(
    pexelsMedia('https://videos.pexels.com/video-files/1/1-hd_1080_1920_25fps.mp4'),
    null,
  );
  assert.equal(pexelsMedia('https://www.pexels.com/search/phone/'), null);
});

test('case-file: a Pexels link is fetched from the file the API names, never pexels.com', () =>
  withTmp(async (tmpDir) => {
    const { storage, stored } = fakeStorage();
    const link = 'https://www.pexels.com/download/video/8878247/';
    const portraitHd = 'https://videos.pexels.com/video-files/8878247/hd_1080_1920.mp4';
    const { fn, calls } = fakeFetch(stored, (url) => {
      if (url === 'https://api.pexels.com/videos/videos/8878247') {
        return Response.json({
          user: { name: 'A Videographer' },
          video_files: [
            {
              file_type: 'video/mp4',
              link: 'https://videos.pexels.com/4k.mp4',
              width: 2160,
              height: 4096,
            },
            {
              file_type: 'video/mp4',
              link: 'https://videos.pexels.com/land.mp4',
              width: 1920,
              height: 1080,
            },
            { file_type: 'video/mp4', link: portraitHd, width: 1080, height: 1920 },
          ],
        });
      }
      if (url === portraitHd)
        return new Response('mp4', { headers: { 'content-type': 'video/mp4' } });
      throw new Error(`unexpected fetch ${url}`);
    });
    const manifest = {
      ...caseFileManifest([{ id: 's1', source: { url: link } }]),
      case_file: { caseId: 'c', aspectRatio: '9:16' as const },
    } as ReturnType<typeof caseFileManifest>;
    const params = {
      jobId: 'j1',
      manifest,
      storage,
      fetchFn: fn,
      tmpDir,
      logger,
      pexelsApiKey: 'k',
    };
    const shots = await resolveShotSources(params);
    assert.equal(shots[0]!.clip, sourceFileName(link, 'clip'));
    assert.ok(!calls.some((c) => c.includes('www.pexels.com')));

    // A retry reuses the stored copy without asking the API again.
    const again = fakeFetch(stored, () => {
      throw new Error('must not be called');
    });
    await resolveShotSources({ ...params, fetchFn: again.fn });
  }));

test('case-file: a Pexels link without an API key, or an unknown id, fails for good', () =>
  withTmp(async (tmpDir) => {
    const { storage, stored } = fakeStorage();
    const { fn } = fakeFetch(stored, () => new Response(null, { status: 404 }));
    const manifest = caseFileManifest([
      { id: 's1', source: { url: 'https://www.pexels.com/download/video/1/' } },
    ]);
    const params = { jobId: 'j1', manifest, storage, fetchFn: fn, tmpDir, logger };
    await assert.rejects(resolveShotSources(params), (err: Error) => {
      assert.ok(err instanceof NonRetryableError);
      assert.match(err.message, /PEXELS_API_KEY is not set/);
      return true;
    });
    await assert.rejects(resolveShotSources({ ...params, pexelsApiKey: 'k' }), (err: Error) => {
      assert.ok(err instanceof NonRetryableError);
      assert.match(err.message, /Pexels has no video with id 1/);
      return true;
    });
  }));

test('shareLinkFileUrl turns Drive and Dropbox share pages into their file download', () => {
  const drive = (id: string) =>
    `https://drive.usercontent.google.com/download?id=${id}&export=download&confirm=t`;
  assert.equal(
    shareLinkFileUrl('https://drive.google.com/file/d/1aB-c_D2/view?usp=sharing'),
    drive('1aB-c_D2'),
  );
  assert.equal(shareLinkFileUrl('https://drive.google.com/open?id=1aB-c_D2'), drive('1aB-c_D2'));
  assert.equal(
    shareLinkFileUrl('https://drive.google.com/uc?id=1aB-c_D2&export=download'),
    drive('1aB-c_D2'),
  );
  assert.equal(
    shareLinkFileUrl('https://www.dropbox.com/scl/fi/abc123/clip.mp4?rlkey=xyz&st=q1&dl=0'),
    'https://www.dropbox.com/scl/fi/abc123/clip.mp4?rlkey=xyz&st=q1&dl=1',
  );
  assert.equal(
    shareLinkFileUrl('https://www.dropbox.com/s/abc123/clip.mp4?raw=1'),
    'https://www.dropbox.com/s/abc123/clip.mp4?dl=1',
  );
  assert.equal(shareLinkFileUrl('https://drive.google.com/drive/folders/1aB'), null);
  assert.equal(shareLinkFileUrl('https://www.dropbox.com/home/clips'), null);
  assert.equal(shareLinkFileUrl('https://cdn.test/clip.mp4'), null);
});

test('sniffType recognises video and image files by their first bytes', () => {
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypisom')]);
  assert.equal(sniffType(mp4), 'video/mp4');
  assert.equal(sniffType(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0])), 'video/webm');
  assert.equal(sniffType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(
    sniffType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])),
    'image/png',
  );
  assert.equal(sniffType(Buffer.from('RIFF\0\0\0\0WEBPVP8 ')), 'image/webp');
  assert.equal(sniffType(Buffer.from('<!DOCTYPE html>')), '');
});

test('case-file: a Drive share link is downloaded from Drive, typed by its bytes, and kept for retries', () =>
  withTmp(async (tmpDir) => {
    const { storage, stored } = fakeStorage();
    const link = 'https://drive.google.com/file/d/1FlowClip/view?usp=sharing';
    const file =
      'https://drive.usercontent.google.com/download?id=1FlowClip&export=download&confirm=t';
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypisom')]);
    const { fn, calls } = fakeFetch(stored, (url) => {
      if (url === file) {
        return new Response(mp4, { headers: { 'content-type': 'application/octet-stream' } });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    const manifest = caseFileManifest([{ id: 's1', source: { url: link } }]);
    const params = { jobId: 'j1', manifest, storage, fetchFn: fn, tmpDir, logger };
    const shots = await resolveShotSources(params);
    assert.equal(shots[0]!.clip, sourceFileName(link, 'clip'));
    assert.ok(!calls.includes(link));

    const again = fakeFetch(stored, () => {
      throw new Error('must not be called');
    });
    const retried = await resolveShotSources({ ...params, fetchFn: again.fn });
    assert.equal(retried[0]!.clip, shots[0]!.clip);
  }));

test('a share link that is not public (a sign-in page) fails for good and says how to share it', () =>
  withTmp(async (tmpDir) => {
    const { storage, stored } = fakeStorage();
    const { fn } = fakeFetch(
      stored,
      () => new Response('<html>Sign in', { headers: { 'content-type': 'text/html' } }),
    );
    const manifest = caseFileManifest([
      { id: 's1', source: { url: 'https://drive.google.com/file/d/1Private/view' } },
    ]);
    await assert.rejects(
      resolveShotSources({ jobId: 'j1', manifest, storage, fetchFn: fn, tmpDir, logger }),
      (err: Error) => {
        assert.ok(err instanceof NonRetryableError);
        assert.match(err.message, /Anyone with the link/);
        return true;
      },
    );
  }));

test('isDriveFolder spots a Drive folder link, which has no file to download', () => {
  assert.equal(isDriveFolder('https://drive.google.com/drive/folders/1AbC?usp=sharing'), true);
  assert.equal(isDriveFolder('https://drive.google.com/drive/u/0/folders/1AbC'), true);
  assert.equal(isDriveFolder('https://drive.google.com/file/d/1AbC/view?usp=sharing'), false);
});
