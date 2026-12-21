import { createWriteStream, createReadStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import type { PublishProvider, PublishResultT } from './contracts.ts';

// Quota units per call, as the Track F brief states YouTube's 2026 rules:
// `videos.insert` draws from its own daily bucket of 100 uploads; captions
// and thumbnails come out of the shared 10,000-unit project quota. Logged
// with each publish so a busy day's spend can be read back from the job.
export const YOUTUBE_QUOTA_UNITS = { videosInsert: 1, captionsInsert: 400, thumbnailsSet: 50 };
// captions.insert refuses larger files.
export const MAX_CAPTION_BYTES = 20 * 1024 * 1024;

/**
 * P3.5 — YouTube Shorts publish, rewritten clean against the
 * `PublishProvider` contract (ported in spirit, not verbatim, from
 * `apps/video/src/publishers/youtube.js` — that file also had the same
 * ambiguous `seo`/`ai_caption` DB-row caption source `publish-facebook.ts`'s
 * own header flags; this provider takes `caption`/`title` as plain
 * arguments instead).
 *
 * **AI-disclosure — real, verified, not the old file's gap**: the old
 * `youtube.js` never set anything for this at all, despite the plan's own
 * T-P checklist calling for a "'altered content' toggle." Confirmed via
 * YouTube Data API v3's own discovery document that `status.
 * containsSyntheticMedia` is a real, currently-documented boolean field for
 * exactly this — set here from `args.aiDisclosure`.
 *
 * `scheduleAt` uses YouTube's real scheduled-publish mechanism:
 * `privacyStatus: 'private'` + `status.publishAt` (RFC 3339) — YouTube
 * flips it to public on its own at that time, no second call needed.
 *
 * Dependency-injectable `youtubeClient` (a `googleapis` `youtube('v3')`-
 * shaped object) rather than constructing the OAuth2 client internally, so
 * this is testable without real Google credentials — same DI convention as
 * this package's other providers taking `fetchFn`.
 *
 * Track F additions: `paidProductPlacementDetails` is always sent (the API
 * stopped defaulting it to false), the category comes from the job (Sports,
 * 17, for football), a non-Short links to /watch, and an .srt can follow the
 * upload as a caption track (`captions.insert` needs the `youtube.force-ssl`
 * scope). `videos.list` may not echo `containsSyntheticMedia` back, so the
 * first private upload is checked in YouTube Studio ("Altered or synthetic
 * content: Yes"). A failed caption upload is reported in the result's
 * status, never a failed publish: the video is already live.
 */
export type YoutubeVideosInsertClient = {
  videos: {
    insert(args: {
      part: string[];
      requestBody: {
        snippet: { title: string; description: string; tags?: string[]; categoryId?: string };
        status: {
          privacyStatus: 'public' | 'private';
          publishAt?: string;
          selfDeclaredMadeForKids: boolean;
          containsSyntheticMedia?: boolean;
        };
        paidProductPlacementDetails?: { hasPaidProductPlacement: boolean };
      };
      media: { mimeType: string; body: NodeJS.ReadableStream };
    }): Promise<{ data: { id: string } }>;
  };
  captions?: {
    insert(args: {
      part: string[];
      requestBody: { snippet: { videoId: string; language: string; name: string } };
      media: { mimeType: string; body: NodeJS.ReadableStream };
    }): Promise<{ data: { id?: string } }>;
  };
};

export function createYoutubePublishProvider(opts: {
  youtubeClient: YoutubeVideosInsertClient;
  categoryId?: string;
  fetchFn?: typeof fetch;
}): PublishProvider {
  const fetchFn = opts.fetchFn ?? fetch;

  return {
    async post(args): Promise<PublishResultT> {
      const tmpPath = path.join(os.tmpdir(), `yt-upload-${Date.now()}.mp4`);
      const res = await fetchFn(args.video);
      if (!res.ok || !res.body) {
        throw new Error(
          `createYoutubePublishProvider: download failed (${res.status}): ${args.video}`,
        );
      }
      await pipeline(res.body, createWriteStream(tmpPath));

      try {
        const yt = args.youtube ?? {};
        const uploadRes = await opts.youtubeClient.videos.insert({
          part: ['snippet', 'status', 'paidProductPlacementDetails'],
          requestBody: {
            snippet: {
              title: args.title ?? 'Untitled',
              description: args.caption,
              tags: args.tags?.length ? args.tags : undefined,
              categoryId: yt.categoryId ?? opts.categoryId ?? '15', // 15 = Pets & Animals, this repo's own default
            },
            status: {
              privacyStatus: args.scheduleAt ? 'private' : 'public',
              publishAt: args.scheduleAt,
              selfDeclaredMadeForKids: false,
              containsSyntheticMedia: args.aiDisclosure,
            },
            paidProductPlacementDetails: {
              hasPaidProductPlacement: yt.hasPaidProductPlacement ?? false,
            },
          },
          media: { mimeType: 'video/mp4', body: createReadStream(tmpPath) },
        });

        const videoId = uploadRes.data.id;
        const quota: Record<string, number> = { videosInsert: YOUTUBE_QUOTA_UNITS.videosInsert };
        const status: Record<string, unknown> = { quotaUnits: quota };
        if (yt.captions) {
          status.captions = await uploadCaptions(opts, fetchFn, videoId, yt.captions);
          if (status.captions === 'uploaded')
            quota.captionsInsert = YOUTUBE_QUOTA_UNITS.captionsInsert;
        }
        const url =
          yt.shortForm === false
            ? `https://www.youtube.com/watch?v=${videoId}`
            : `https://www.youtube.com/shorts/${videoId}`;
        return { postId: videoId, url, status };
      } finally {
        await rm(tmpPath, { force: true });
      }
    },
  };
}

// The caption track: 'uploaded', or why not (the video is already up).
async function uploadCaptions(
  opts: { youtubeClient: YoutubeVideosInsertClient },
  fetchFn: typeof fetch,
  videoId: string,
  captions: { url: string; language: string; name?: string },
): Promise<string> {
  if (!opts.youtubeClient.captions) return 'skipped: client has no captions API';
  try {
    const res = await fetchFn(captions.url);
    if (!res.ok) return `failed: download ${res.status}`;
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length > MAX_CAPTION_BYTES) {
      return `failed: ${bytes.length} bytes is over the 20 MiB limit`;
    }
    await opts.youtubeClient.captions.insert({
      part: ['snippet'],
      requestBody: {
        snippet: { videoId, language: captions.language, name: captions.name ?? '' },
      },
      media: { mimeType: 'application/x-subrip', body: Readable.from(bytes) },
    });
    return 'uploaded';
  } catch (err) {
    return `failed: ${err instanceof Error ? err.message : String(err)}`;
  }
}
