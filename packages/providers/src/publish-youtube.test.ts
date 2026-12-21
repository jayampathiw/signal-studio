import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createYoutubePublishProvider, type YoutubeVideosInsertClient } from './publish-youtube.ts';

function fakeVideoBytes(): Response {
  return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
}

test('publish-youtube: uploads with title/description/containsSyntheticMedia, public by default', async () => {
  let captured: Parameters<YoutubeVideosInsertClient['videos']['insert']>[0] | undefined;
  const youtubeClient: YoutubeVideosInsertClient = {
    videos: {
      async insert(args) {
        captured = args;
        return { data: { id: 'yt123' } };
      },
    },
  };
  const fetchFn = (async () => fakeVideoBytes()) as typeof fetch;

  const provider = createYoutubePublishProvider({ youtubeClient, fetchFn });
  const result = await provider.post({
    platform: 'youtube',
    pageRef: 'EN',
    video: 'https://cdn/x.mp4',
    caption: 'A real description',
    title: 'A real title',
    tags: ['wildlife', 'octopus'],
    aiDisclosure: true,
  });

  assert.equal(captured?.requestBody.snippet.title, 'A real title');
  assert.equal(captured?.requestBody.snippet.description, 'A real description');
  assert.deepEqual(captured?.requestBody.snippet.tags, ['wildlife', 'octopus']);
  assert.equal(captured?.requestBody.status.containsSyntheticMedia, true);
  assert.equal(captured?.requestBody.status.privacyStatus, 'public');
  assert.equal(captured?.requestBody.status.publishAt, undefined);
  assert.deepEqual(result, {
    postId: 'yt123',
    url: 'https://www.youtube.com/shorts/yt123',
    status: { quotaUnits: { videosInsert: 1 } },
  });
});

test('publish-youtube: no tags supplied omits snippet.tags rather than sending an empty array', async () => {
  let captured: Parameters<YoutubeVideosInsertClient['videos']['insert']>[0] | undefined;
  const youtubeClient: YoutubeVideosInsertClient = {
    videos: {
      async insert(args) {
        captured = args;
        return { data: { id: 'yt2' } };
      },
    },
  };
  const fetchFn = (async () => fakeVideoBytes()) as typeof fetch;

  const provider = createYoutubePublishProvider({ youtubeClient, fetchFn });
  await provider.post({
    platform: 'youtube',
    pageRef: 'EN',
    video: 'https://cdn/x.mp4',
    caption: 'x',
    tags: [],
  });

  assert.equal(captured?.requestBody.snippet.tags, undefined);
});

test('publish-youtube: scheduleAt sets privacyStatus=private + publishAt (real YouTube scheduled-publish mechanism)', async () => {
  let captured: Parameters<YoutubeVideosInsertClient['videos']['insert']>[0] | undefined;
  const youtubeClient: YoutubeVideosInsertClient = {
    videos: {
      async insert(args) {
        captured = args;
        return { data: { id: 'yt1' } };
      },
    },
  };
  const fetchFn = (async () => fakeVideoBytes()) as typeof fetch;

  const provider = createYoutubePublishProvider({ youtubeClient, fetchFn });
  await provider.post({
    platform: 'youtube',
    pageRef: 'EN',
    video: 'https://cdn/x.mp4',
    caption: 'x',
    scheduleAt: '2026-01-01T00:00:00Z',
  });

  assert.equal(captured?.requestBody.status.privacyStatus, 'private');
  assert.equal(captured?.requestBody.status.publishAt, '2026-01-01T00:00:00Z');
});

test('publish-youtube: a failed download throws before ever calling videos.insert', async () => {
  let insertCalled = false;
  const youtubeClient: YoutubeVideosInsertClient = {
    videos: {
      async insert() {
        insertCalled = true;
        return { data: { id: 'x' } };
      },
    },
  };
  const fetchFn = (async () => new Response('not found', { status: 404 })) as typeof fetch;

  const provider = createYoutubePublishProvider({ youtubeClient, fetchFn });
  await assert.rejects(
    () =>
      provider.post({
        platform: 'youtube',
        pageRef: 'EN',
        video: 'https://cdn/missing.mp4',
        caption: 'x',
      }),
    /download failed \(404\)/,
  );
  assert.equal(insertCalled, false);
});

// Track F — long-form documentaries.
function fakeYoutube(opts: { captionsFail?: boolean } = {}) {
  const calls: {
    insert: Array<Record<string, unknown>>;
    captions: Array<Record<string, unknown>>;
  } = { insert: [], captions: [] };
  return {
    calls,
    client: {
      videos: {
        async insert(args: Record<string, unknown>) {
          calls.insert.push(args);
          return { data: { id: 'vid123' } };
        },
      },
      captions: {
        async insert(args: Record<string, unknown>) {
          if (opts.captionsFail) throw new Error('insufficient scope');
          calls.captions.push(args);
          return { data: { id: 'cap1' } };
        },
      },
    } as never,
  };
}

const fetchVideoAndSrt = (srtBytes = 'srt') =>
  (async (url: string) =>
    url.endsWith('.srt')
      ? new Response(srtBytes)
      : new Response('fake-mp4')) as unknown as typeof fetch;

test('youtube: long-form gets /watch, paid placement false, its category, and the .srt track', async () => {
  const { client, calls } = fakeYoutube();
  const provider = createYoutubePublishProvider({
    youtubeClient: client,
    fetchFn: fetchVideoAndSrt(),
  });
  const result = await provider.post({
    platform: 'youtube',
    pageRef: 'UFA',
    video: 'https://r2.test/yt.mp4',
    caption: 'Paraguay 1998.',
    title: 'The keeper who took free kicks',
    aiDisclosure: true,
    youtube: {
      shortForm: false,
      categoryId: '17',
      captions: { url: 'https://r2.test/yt.en.srt', language: 'en' },
    },
  });
  assert.equal(result.url, 'https://www.youtube.com/watch?v=vid123');
  const body = calls.insert[0] as {
    part: string[];
    requestBody: Record<string, Record<string, unknown>>;
  };
  assert.deepEqual(body.part, ['snippet', 'status', 'paidProductPlacementDetails']);
  assert.equal(body.requestBody.snippet.categoryId, '17');
  assert.equal(body.requestBody.status.containsSyntheticMedia, true);
  assert.deepEqual(body.requestBody.paidProductPlacementDetails, {
    hasPaidProductPlacement: false,
  });
  const cap = calls.captions[0] as {
    requestBody: { snippet: Record<string, unknown> };
    media: { mimeType: string };
  };
  assert.deepEqual(cap.requestBody.snippet, { videoId: 'vid123', language: 'en', name: '' });
  assert.equal(cap.media.mimeType, 'application/x-subrip');
  assert.deepEqual(result.status, {
    quotaUnits: { videosInsert: 1, captionsInsert: 400 },
    captions: 'uploaded',
  });
});

test('youtube: a failed or oversized caption track never fails the published video', async () => {
  const failing = fakeYoutube({ captionsFail: true });
  const r1 = await createYoutubePublishProvider({
    youtubeClient: failing.client,
    fetchFn: fetchVideoAndSrt(),
  }).post({
    platform: 'youtube',
    pageRef: 'UFA',
    video: 'v',
    caption: 'c',
    youtube: { captions: { url: 'x.srt', language: 'en' } },
  });
  assert.equal(r1.status?.captions, 'failed: insufficient scope');
  assert.deepEqual(r1.status?.quotaUnits, { videosInsert: 1 });

  const big = fakeYoutube();
  const r2 = await createYoutubePublishProvider({
    youtubeClient: big.client,
    fetchFn: fetchVideoAndSrt('x'.repeat(20 * 1024 * 1024 + 1)),
  }).post({
    platform: 'youtube',
    pageRef: 'UFA',
    video: 'v',
    caption: 'c',
    youtube: { captions: { url: 'x.srt', language: 'en' } },
  });
  assert.match(String(r2.status?.captions), /over the 20 MiB limit/);
  assert.equal(big.calls.captions.length, 0);
});

test('youtube: without Track F extras a Short keeps its /shorts/ link and declares no paid placement', async () => {
  const { client, calls } = fakeYoutube();
  const r = await createYoutubePublishProvider({
    youtubeClient: client,
    fetchFn: fetchVideoAndSrt(),
  }).post({
    platform: 'youtube',
    pageRef: 'X',
    video: 'v',
    caption: 'c',
  });
  assert.equal(r.url, 'https://www.youtube.com/shorts/vid123');
  const body = calls.insert[0] as { requestBody: Record<string, Record<string, unknown>> };
  assert.equal(body.requestBody.snippet.categoryId, '15');
  assert.deepEqual(body.requestBody.paidProductPlacementDetails, {
    hasPaidProductPlacement: false,
  });
});
