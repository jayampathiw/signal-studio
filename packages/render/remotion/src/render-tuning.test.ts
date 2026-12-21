import assert from 'node:assert/strict';
import { test } from 'node:test';

import { renderTuning } from './render.ts';

test("renderTuning: nothing set leaves Remotion's defaults untouched", () => {
  assert.deepEqual(renderTuning({}), {});
});

test('renderTuning: concurrency, media caches, encoding and GL from env', () => {
  assert.deepEqual(
    renderTuning({
      REMOTION_CONCURRENCY: '2',
      REMOTION_MEDIA_CACHE_BYTES: '536870912',
      REMOTION_DISALLOW_PARALLEL_ENCODING: 'true',
      REMOTION_GL: 'swangle',
    }),
    {
      concurrency: 2,
      offthreadVideoCacheSizeInBytes: 536870912,
      mediaCacheSizeInBytes: 536870912,
      disallowParallelEncoding: true,
      chromiumOptions: { gl: 'swangle' },
    },
  );
  assert.deepEqual(renderTuning({ REMOTION_CONCURRENCY: '50%' }), { concurrency: '50%' });
});
