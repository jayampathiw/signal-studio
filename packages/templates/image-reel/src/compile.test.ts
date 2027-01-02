import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Manifest } from '@signal-studio/core/schemas';

import { breakLines, compile, ImageReelCompileError, layoutText } from './compile.ts';

function params(texts: Array<string | undefined>, music: Record<string, unknown> = {}) {
  const manifest = Manifest.parse({
    version: '1',
    projectRef: 'FA_test',
    template: 'image-reel',
    visual: { mode: 'image-reel' },
    outputs: ['fb'],
    audio: { music: { file: 'solidarity-heroes-soft-epic-02', ...music } },
    shots: texts.map((overlay_text, i) => ({ id: `s${i + 1}`, image: `${i}.jpg`, overlay_text })),
  });
  return {
    contentId: 'job_fb',
    outputId: 'fb',
    manifest,
    imagePaths: Object.fromEntries(manifest.shots.map((s) => [s.id, `/stills/${s.id}.jpg`])),
  };
}

test('compile: 6 images make the 34 s reel and 4 images the 19 s one, at 30 fps', () => {
  const frames = (n: number) => {
    const timeline = compile(params(Array(n).fill('Texte')));
    assert.equal(timeline.fps, 30);
    return timeline.scenes.map((s) => Math.round(s.durationSecs * 30));
  };
  assert.deepEqual(frames(6), [165, 165, 171, 171, 168, 180]);
  assert.deepEqual(frames(4), [135, 135, 150, 150]);
});

test('compile: carries the image, the music fades and the page label', () => {
  const timeline = compile({
    ...params(['Un', undefined, 'Trois', 'Quatre']),
    music: { path: '/m.mp3', gainDb: -3 },
    watermarkPath: '/logo.png',
    watermarkText: 'Visualisation IA',
  });
  assert.equal(timeline.scenes[0]!.reel?.imagePath, '/stills/s1.jpg');
  assert.equal(timeline.scenes[1]!.reel?.text, undefined);
  assert.deepEqual(timeline.music, {
    path: '/m.mp3',
    gainDb: -3,
    fadeInSecs: 0.4,
    fadeOutSecs: 1.7,
    duckUnderVoice: false,
  });
  assert.equal(timeline.watermark?.text, 'Visualisation IA');
});

test('compile: a shot without its image is an error, not a blank scene', () => {
  const p = params(['Un', 'Deux', 'Trois', 'Quatre']);
  delete (p.imagePaths as Record<string, string>).s3;
  assert.throws(() => compile(p), ImageReelCompileError);
});

test('breakLines: breaks where the sentence does', () => {
  const cases: Array<[string, string[]]> = [
    ['Quattro ore nel gelo', ['Quattro ore nel gelo']],
    ['La charpente était déjà en feu', ['La charpente', 'était déjà en feu']],
    ['Dimanche à Roussas, dans la Drôme', ['Dimanche à Roussas,', 'dans la Drôme']],
    ['Alexandre, 30 ans, est arrivé', ['Alexandre, 30 ans,', 'est arrivé']],
    ['Il a sorti le couple et leur fils', ['Il a sorti le couple', 'et leur fils']],
    ['Bloccati | da neve', ['Bloccati', 'da neve']],
  ];
  for (const [text, lines] of cases) assert.deepEqual(breakLines(text), lines);
});

test('layoutText: starts below the AI label, shrinks long text, refuses unreadable text', () => {
  const normal = layoutText('La charpente était déjà en feu');
  const long = layoutText("L'elicottero dell'Aeronautica: 100% in salvo");
  assert.ok(normal.y > 120);
  assert.equal(normal.fontSize, 92);
  assert.ok(long.fontSize < 92 && long.fontSize >= 56);
  assert.throws(() => layoutText('Anticonstitutionnellement '.repeat(4)), ImageReelCompileError);
});
