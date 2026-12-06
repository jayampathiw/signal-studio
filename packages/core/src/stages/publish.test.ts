import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createPublishStage, type PublishFn } from './publish.ts';
import type { Job } from '../runner/index.ts';

function job(manifestOverrides: Record<string, unknown> = {}): Job {
  return {
    id: 'job-1',
    workDir: '/tmp/job-1',
    manifest: {
      outputs: ['fb'],
      publish: ['facebook'],
      disclosure: true,
      end_card: { disclosure: 'AI-narrated.' },
      captions: {
        facebook: 'Real caption body.',
        facebook_question: 'What do you think?',
        hashtags_facebook: ['wildlife', 'ocean'],
      },
      ...manifestOverrides,
    },
  };
}

test('publish stage: builds a real Facebook caption (body + question + hashtags + disclosure) and calls publish()', async () => {
  const calls: Parameters<PublishFn>[0][] = [];
  const publish: PublishFn = async (args) => {
    calls.push(args);
    return { postId: 'p1', url: 'https://facebook.com/p1' };
  };

  const stage = createPublishStage({
    publish,
    publishTargets: { facebook: 'EN' },
    renderedVideoUrls: { facebook: 'https://cdn/fb.mp4' },
  });

  const result = await stage.run({ job: job(), cancelled: () => false });
  assert.deepEqual(result?.outputs, {
    posts: { facebook: { postId: 'p1', url: 'https://facebook.com/p1' } },
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].pageRef, 'EN');
  assert.equal(calls[0].video, 'https://cdn/fb.mp4');
  assert.equal(
    calls[0].caption,
    'Real caption body.\n\nWhat do you think?\n\n#wildlife #ocean\n\nAI-narrated.',
  );
});

test('publish stage: youtube caption uses youtube_description + title from youtube_shorts_title', async () => {
  const calls: Parameters<PublishFn>[0][] = [];
  const publish: PublishFn = async (args) => {
    calls.push(args);
    return { postId: 'yt1' };
  };

  const stage = createPublishStage({
    publish,
    publishTargets: { youtube: 'EN' },
    renderedVideoUrls: { youtube: 'https://cdn/yt.mp4' },
  });

  await stage.run({
    job: job({
      publish: ['youtube'],
      captions: {
        youtube_shorts_title: 'A real Short title',
        youtube_description: 'A real Short description.',
        youtube_tags: ['wildlife', 'octopus'],
      },
    }),
    cancelled: () => false,
  });

  assert.equal(calls[0].title, 'A real Short title');
  assert.equal(calls[0].caption, 'A real Short description.\n\nAI-narrated.');
  assert.deepEqual(calls[0].tags, ['wildlife', 'octopus']);
});

test('publish stage: throws a clear error when no publishTarget is configured for a platform', async () => {
  const stage = createPublishStage({
    publish: async () => ({ postId: 'x' }),
    publishTargets: {},
    renderedVideoUrls: { facebook: 'https://cdn/fb.mp4' },
  });
  await assert.rejects(
    () => stage.run({ job: job(), cancelled: () => false }),
    /no publishTarget configured for platform "facebook"/,
  );
});

test('publish stage: throws a clear error when no rendered video URL was supplied', async () => {
  const stage = createPublishStage({
    publish: async () => ({ postId: 'x' }),
    publishTargets: { facebook: 'EN' },
    renderedVideoUrls: {},
  });
  await assert.rejects(
    () => stage.run({ job: job(), cancelled: () => false }),
    /no rendered video URL supplied for platform "facebook"/,
  );
});

test('publish stage: throws rather than publish an empty caption', async () => {
  const stage = createPublishStage({
    publish: async () => ({ postId: 'x' }),
    publishTargets: { facebook: 'EN' },
    renderedVideoUrls: { facebook: 'https://cdn/fb.mp4' },
  });
  await assert.rejects(
    () =>
      stage.run({
        job: job({ disclosure: false, end_card: {}, captions: {} }),
        cancelled: () => false,
      }),
    /empty caption for platform "facebook"/,
  );
});

test('publish stage: publishes to multiple platforms in one run, each with its own caption', async () => {
  const calls: Parameters<PublishFn>[0][] = [];
  const publish: PublishFn = async (args) => {
    calls.push(args);
    return { postId: args.platform };
  };

  const stage = createPublishStage({
    publish,
    publishTargets: { facebook: 'EN', instagram: 'EN' },
    renderedVideoUrls: { facebook: 'https://cdn/fb.mp4', instagram: 'https://cdn/ig.mp4' },
  });

  const result = await stage.run({
    job: job({
      publish: ['facebook', 'instagram'],
      captions: { facebook: 'FB body', instagram: 'IG body' },
    }),
    cancelled: () => false,
  });

  assert.equal(calls.length, 2);
  assert.deepEqual(Object.keys((result?.outputs as { posts: Record<string, unknown> }).posts), [
    'facebook',
    'instagram',
  ]);
});

test('publish stage: cancellation stops before publishing the next platform', async () => {
  let calls = 0;
  const publish: PublishFn = async () => {
    calls++;
    return { postId: 'x' };
  };
  const stage = createPublishStage({
    publish,
    publishTargets: { facebook: 'EN', instagram: 'EN' },
    renderedVideoUrls: { facebook: 'https://cdn/fb.mp4', instagram: 'https://cdn/ig.mp4' },
  });

  await stage.run({
    job: job({ publish: ['facebook', 'instagram'], captions: { facebook: 'x', instagram: 'x' } }),
    cancelled: () => true,
  });
  assert.equal(calls, 0);
});

test('publish stage: AI disclosure follows the manifest, and reel eligibility is passed per platform', async () => {
  const calls: Parameters<PublishFn>[0][] = [];
  const publish: PublishFn = async (args) => {
    calls.push(args);
    return { postId: 'p1' };
  };
  const opts = {
    publish,
    publishTargets: { facebook: 'EN' },
    renderedVideoUrls: { facebook: 'https://cdn/fb.mp4' },
  };
  await createPublishStage({ ...opts, reelVideos: { facebook: true } }).run({
    job: job(),
    cancelled: () => false,
  });
  await createPublishStage(opts).run({ job: job({ disclosure: false }), cancelled: () => false });
  assert.equal(calls[0].aiDisclosure, true);
  assert.equal(calls[0].reel, true);
  assert.equal(calls[1].aiDisclosure, false);
  assert.equal(calls[1].reel, false);
});

test("publish stage: with no end card, the project's disclosure closes the caption; an end card's wins", async () => {
  const captions: string[] = [];
  const publish: PublishFn = async (args) => {
    captions.push(args.caption);
    return { postId: 'p1' };
  };
  const stage = () =>
    createPublishStage({
      publish,
      publishTargets: { facebook: 'FR' },
      renderedVideoUrls: { facebook: 'https://cdn/fb.mp4' },
      disclosureText: 'Images générées par IA',
    });

  await stage().run({ job: job({ end_card: undefined }), cancelled: () => false });
  await stage().run({ job: job(), cancelled: () => false });
  await stage().run({
    job: job({ end_card: undefined, disclosure: false }),
    cancelled: () => false,
  });

  assert.match(captions[0]!, /#ocean\n\nImages générées par IA$/);
  assert.match(captions[1]!, /\n\nAI-narrated\.$/);
  assert.match(captions[2]!, /#ocean$/);
});

test('publish stage: a caption that already has the disclosure line does not get it twice', async () => {
  const captions: string[] = [];
  const publish: PublishFn = async (args) => {
    captions.push(args.caption);
    return { postId: 'p1' };
  };
  await createPublishStage({
    publish,
    publishTargets: { facebook: 'VI' },
    renderedVideoUrls: { facebook: 'https://cdn/fb.mp4' },
    disclosureText: 'Immagini generate con IA.',
  }).run({
    job: job({
      end_card: undefined,
      captions: {
        facebook: 'TITOLO\n\nLa storia.\n\nImmagini generate con IA.',
        hashtags_facebook: ['VivereInItalia'],
      },
    }),
    cancelled: () => false,
  });

  assert.equal(captions[0], 'TITOLO\n\nLa storia.\n\nImmagini generate con IA.\n\n#VivereInItalia');
});
