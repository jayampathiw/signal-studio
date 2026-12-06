import assert from 'node:assert/strict';
import { test } from 'node:test';

import { checkJobForProject, withDefaultGates } from './project-guards.ts';
import { Manifest, Project } from './schemas/index.ts';

const project = (slug: string, extra: Record<string, unknown>) =>
  Project.parse({
    slug,
    orgId: 'org',
    defaults: { template: 'clips-overlay', voice: 'none', outputs: ['fb'] },
    gates: ['final_review'],
    providers: { tts: 'x', captions: 'x', image: 'x', storage: 'r2', publish: 'facebook' },
    ...extra,
  });

const FA = project('france-aujourdhui', {
  displayName: "France Aujourd'hui",
  language: 'fr',
  refPrefix: 'FA_',
});
const VI = project('vivere-in-italia', {
  displayName: 'Vivere in Italia',
  language: 'it',
  refPrefix: 'VI_',
});

const manifest = (overrides: Record<string, unknown> = {}) =>
  Manifest.parse({
    version: '1',
    projectRef: 'VI_2026-12-08_P1_immacolata',
    template: 'clips-overlay',
    visual: { mode: 'clips-overlay' },
    outputs: ['fb'],
    publish: ['facebook'],
    gates: ['final_review'],
    shots: [{ id: 's1', fit: 'clip', source: { url: 'https://drive.google.com/file/d/x/view' } }],
    captions: {
      facebook:
        "L'IMMACOLATA\n\nOggi l'Italia festeggia l'Immacolata: è il giorno in cui si accende l'albero.\n\nE voi, che cosa preparate?\n\nImmagini generate con IA.",
    },
    ...overrides,
  });

test('checkJobForProject: a normal VI job passes, and so does an FA job on FA', () => {
  assert.deepEqual(checkJobForProject(manifest(), VI, [FA, VI], true), []);
  const fa = manifest({
    projectRef: 'FA_2026-12-06_P1_saint-nicolas',
    captions: {
      facebook:
        "AUJOURD'HUI, C'EST LA SAINT-NICOLAS\n\nEn Lorraine, les enfants attendent des oranges et du pain d'épices.\n\nImages générées par IA",
    },
  });
  assert.deepEqual(checkJobForProject(fa, FA, [FA, VI], true), []);
});

test('checkJobForProject: an FA projectRef on VI, and a VI one on FA, are refused', () => {
  const [onVi] = checkJobForProject(manifest({ projectRef: 'FA_test' }), VI, [FA, VI], true);
  assert.match(onVi!, /France Aujourd'hui reference \(FA_\)/);
  const onFa = checkJobForProject(manifest({ projectRef: 'VI_test' }), FA, [FA, VI], true);
  assert.ok(onFa.some((p) => /Vivere in Italia reference/.test(p)));
  // Desk test refs stay allowed.
  assert.deepEqual(
    checkJobForProject(manifest({ projectRef: 'REVIEW_x' }), VI, [FA, VI], true),
    [],
  );
});

test("checkJobForProject: a French caption on VI is refused, with or without FA's AI label", () => {
  const label = manifest({ captions: { facebook: 'Un titre\n\nImages générées par IA' } });
  assert.match(checkJobForProject(label, VI, [FA, VI], true)[0]!, /images générées par ia/);
  const prose = manifest({
    captions: {
      facebook:
        "Dans la nuit de vendredi à samedi, un incendie s'est déclaré dans une maison. Les pompiers sont arrivés avec des renforts pour les habitants qui dormaient.",
    },
  });
  assert.match(checkJobForProject(prose, VI, [FA, VI], true)[0]!, /reads as "fr"/);
  const italianOnFa = manifest({ projectRef: 'FA_x' });
  assert.match(checkJobForProject(italianOnFa, FA, [FA, VI], true)[0]!, /immagini generate con ia/);
});

test('checkJobForProject: gates: [] is only allowed for a review-only job', () => {
  const [problem] = checkJobForProject(manifest({ gates: [] }), VI, [FA, VI], true);
  assert.match(problem!, /gates: \[\] with publish would post with no review/);
  assert.deepEqual(
    checkJobForProject(manifest({ gates: [], publish: [] }), VI, [FA, VI], true),
    [],
  );
});

test("withDefaultGates: a job that leaves gates out gets the project's", () => {
  const m = withDefaultGates(manifest({ gates: undefined }), VI);
  assert.deepEqual(m.gates, ['final_review']);
  assert.deepEqual(checkJobForProject(m, VI, [FA, VI], false), []);
});
