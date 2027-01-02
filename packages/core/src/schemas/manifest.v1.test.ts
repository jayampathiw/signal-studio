import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Manifest } from './manifest.v1.ts';

function validManifest(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    version: '1',
    projectRef: 'wildlife/intimacy/EN',
    template: 'clips-overlay',
    visual: { mode: 'clips-overlay' },
    shots: [
      {
        id: 's1',
        clip: 's1.mp4',
        overlay_out_s: 4.5,
        voiceover_text: 'A fact about the octopus.',
      },
    ],
    end_card: { subject: 'Mimic octopus', disclosure: 'AI visualisation' },
    outputs: ['fb'],
    ...overrides,
  };
}

test('valid manifest passes', () => {
  const result = Manifest.safeParse(validManifest());
  assert.equal(result.success, true);
});

test('defaults apply (audio, watermark, gates, publish, inputs)', () => {
  const result = Manifest.parse(validManifest());
  assert.equal(result.audio.voice, undefined); // left to the project's defaults
  assert.equal(result.audio.speed, undefined);
  assert.equal(result.watermark.text, 'AI visualisation');
  assert.deepEqual(result.gates, []);
  assert.deepEqual(result.publish, []);
  assert.deepEqual(result.inputs.jobs, []);
});

test('wrong version literal fails', () => {
  const result = Manifest.safeParse(validManifest({ version: '2' }));
  assert.equal(result.success, false);
});

test('empty outputs fails (min 1)', () => {
  const result = Manifest.safeParse(validManifest({ outputs: [] }));
  assert.equal(result.success, false);
});

test('7 shots fails (max 6)', () => {
  const shot = validManifest().shots[0];
  const result = Manifest.safeParse(validManifest({ shots: Array(7).fill(shot) }));
  assert.equal(result.success, false);
});

test('missing visual.mode fails', () => {
  const result = Manifest.safeParse(validManifest({ visual: {} }));
  assert.equal(result.success, false);
});

test('clips-overlay mode requires a clip on every shot', () => {
  const result = Manifest.safeParse(
    validManifest({ shots: [{ id: 's1', overlay_out_s: 4.5, voiceover_text: 'no clip' }] }),
  );
  assert.equal(result.success, false);
});

test('P2.2 addition: compilationTargetS is optional, accepted when set', () => {
  assert.equal(Manifest.safeParse(validManifest()).success, true);
  const result = Manifest.parse(validManifest({ compilationTargetS: 90 }));
  assert.equal(result.compilationTargetS, 90);
});

test('non-clips-overlay mode allows a shot with no clip/image', () => {
  const result = Manifest.safeParse(
    validManifest({
      template: 'stills-kenburns',
      visual: { mode: 'stills-kenburns' },
      shots: [{ id: 's1', image: 'still.jpg', overlay_out_s: 4.5, voiceover_text: 'stills mode' }],
    }),
  );
  assert.equal(result.success, true);
});

test('case-file shot accepts durationSecs + visual, rejects a non-positive durationSecs', () => {
  const caseFile = {
    template: 'case-file',
    visual: { mode: 'case-file' },
    end_card: undefined,
    case_file: { caseId: 'c1' },
  };
  const ok = Manifest.parse(
    validManifest({
      ...caseFile,
      shots: [
        { id: 's1', durationSecs: 4, visual: { kind: 'pointerCard', text: 'Ask in writing.' } },
      ],
    }),
  );
  assert.equal(ok.shots[0]!.durationSecs, 4);
  assert.deepEqual(ok.shots[0]!.visual, { kind: 'pointerCard', text: 'Ask in writing.' });

  const bad = Manifest.safeParse(
    validManifest({ ...caseFile, shots: [{ id: 's1', durationSecs: 0 }] }),
  );
  assert.equal(bad.success, false);
});

test('shorts-916 sound_design scene numbers are 1-based and range-checked', () => {
  const shorts = (sound_design: Record<string, unknown>) =>
    Manifest.safeParse(
      validManifest({
        template: 'shorts-916',
        visual: { mode: 'shorts-916' },
        end_card: undefined,
        shots: [],
        shorts916: {
          output: 'x.mp4',
          images: { 'S01-A': 'a.jpg', 'S02-A': 'b.jpg', 'S03-A': 'c.jpg' },
          scenes: [
            { image: 'S01-A', vo: 'one', target_duration_sec: 3 },
            { image: 'S02-A', vo: 'two', target_duration_sec: 3 },
            { image: 'S03-A', vo: 'three', target_duration_sec: 3 },
          ],
          sound_design,
        },
      }),
    );
  const messages = (r: ReturnType<typeof shorts>) =>
    r.success ? [] : r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);

  assert.equal(shorts({ bed: { key: 'tension', start_scene: 1, end_scene: 3 } }).success, true);
  assert.equal(shorts({ bed: { key: 'tension', start_scene: 3, end_scene: null } }).success, true);

  assert.match(
    messages(shorts({ bed: { key: 'tension', start_scene: 0 } })).join('\n'),
    /bed\.start_scene: scenes are numbered from 1/,
  );
  assert.match(
    messages(shorts({ heartbeat: { key: 'heartbeat', start_scene: 2, end_scene: 4 } })).join('\n'),
    /heartbeat\.end_scene: scene 4 doesn't exist: scenes are numbered 1\.\.3/,
  );
  assert.match(
    messages(shorts({ bed: { key: 'tension', start_scene: 3, end_scene: 2 } })).join('\n'),
    /bed\.end_scene: end_scene \(2\) is before start_scene \(3\)/,
  );
});

// Track F — football documentary fields (case-file only).
function footballManifest(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    version: '1',
    projectRef: 'UFA_ep01',
    template: 'case-file',
    visual: { mode: 'case-file' },
    case_file: { caseId: 'ep01', aspectRatio: '16:9', skin: 'football-archive', endScreenSecs: 18 },
    shots: [
      {
        id: 's1',
        clip: 'flow-01.mp4',
        voiceover_text: 'Asuncion, nineteen ninety-eight.',
        scorebug: { home: 'PAR', away: 'FRA', score: '0-0', minute: "70'" },
        lower_third: { title: 'Jose Luis Chilavert', subtitle: 'Paraguay, goalkeeper' },
        sfx: [{ key: 'crowd_roar', atSec: 1.5 }],
      },
      {
        id: 's2',
        image: 'still-02.png',
        ai_label: true,
        motion: 'push',
        narration: 'ai-studio-s2.wav',
      },
      {
        id: 's3',
        narration: { url: 'https://drive.google.com/file/d/abc/view' },
        visual: {
          kind: 'tacticalPitch',
          teams: { home: { color: '#D52B1E' }, away: { color: '#002395' } },
          ball: {
            path: [
              [0, 50, 34],
              [2, 90, 30],
            ],
          },
        },
      },
    ],
    audio: {
      voice: 'bm_george',
      music: {
        segments: [
          { fromShotId: 's1', toShotId: 's2', kit: 'tension' },
          { fromShotId: 's3', toShotId: 's3', mood: 'reflective' },
        ],
      },
      ambience: { key: 'stadium_hum' },
    },
    outputs: ['yt'],
    captions_burned: { yt: false },
    captions_export_srt: true,
    youtube: { containsSyntheticMedia: true, hasPaidProductPlacement: false, categoryId: '17' },
    ...overrides,
  };
}

const issueText = (r: ReturnType<typeof Manifest.safeParse>) =>
  r.success ? '' : r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n');

test('Track F: a full football documentary manifest parses with defaults', () => {
  const m = Manifest.parse(footballManifest());
  assert.equal(m.audio.ambience?.gain_db, -36);
  assert.equal(m.shots[0].sfx?.[0].atSec, 1.5);
  assert.equal(m.case_file?.skin, 'football-archive');
});

test('Track F: a bad tacticalPitch visual fails at create_job, with its path', () => {
  const bad = footballManifest();
  (bad.shots as Array<Record<string, unknown>>)[2].visual = {
    kind: 'tacticalPitch',
    teams: { home: { color: '#D52B1E' }, away: { color: '#002395' } },
    ball: { path: [[0, 150, 34]] },
  };
  const r = Manifest.safeParse(bad);
  assert.equal(r.success, false);
  assert.match(issueText(r), /shots\.2\.visual\.ball\.path/);
});

test('Track F: other visual kinds still pass through untouched', () => {
  const m = footballManifest();
  (m.shots as Array<Record<string, unknown>>)[2].visual = { kind: 'counter', to: 7 };
  assert.equal(Manifest.safeParse(m).success, true);
});

test('Track F: music segments must name real shots, in order, with one source', () => {
  const missing = footballManifest({
    audio: { music: { segments: [{ fromShotId: 's1', toShotId: 's9', kit: 'tension' }] } },
  });
  assert.match(issueText(Manifest.safeParse(missing)), /no shot "s9"/);
  const overlap = footballManifest({
    audio: {
      music: {
        segments: [
          { fromShotId: 's1', toShotId: 's2', kit: 'tension' },
          { fromShotId: 's2', toShotId: 's3', kit: 'somber' },
        ],
      },
    },
  });
  assert.match(issueText(Manifest.safeParse(overlap)), /overlap or are out of shot order/);
  const two = footballManifest({
    audio: { music: { segments: [{ fromShotId: 's1', toShotId: 's3', kit: 'a', mood: 'b' }] } },
  });
  assert.match(issueText(Manifest.safeParse(two)), /exactly one of mood, kit or file/);
});

test('Track F: football fields are refused on other templates', () => {
  const r = Manifest.safeParse(
    validManifest({
      audio: { ambience: { key: 'stadium_hum' } },
      shots: [{ id: 's1', clip: 's1.mp4', sfx: [{ key: 'ref_whistle' }] }],
    }),
  );
  assert.match(issueText(r), /ambience is a case-file feature/);
  assert.match(issueText(r), /sfx is a case-file feature/);
});

test('Track F: narration links go in { url }; captions_burned names real outputs', () => {
  const m = footballManifest();
  (m.shots as Array<Record<string, unknown>>)[1].narration = 'https://x.test/a.wav';
  assert.match(issueText(Manifest.safeParse(m)), /a link goes in narration: \{ url \}/);
  assert.match(
    issueText(Manifest.safeParse(footballManifest({ captions_burned: { fb: false } }))),
    /captions_burned names output "fb"/,
  );
});

test('Track F: case-file needs its case_file block', () => {
  assert.match(
    issueText(Manifest.safeParse(footballManifest({ case_file: undefined }))),
    /manifest.case_file is required/,
  );
});

function imageReel(shots: Array<Record<string, unknown>>, overrides: Record<string, unknown> = {}) {
  return {
    version: '1',
    projectRef: 'FA_test',
    template: 'image-reel',
    visual: { mode: 'image-reel' },
    outputs: ['fb'],
    audio: { music: { file: 'solidarity-heroes-soft-epic-02' } },
    shots: shots.map((s, i) => ({ id: `s${i + 1}`, image: 'a.jpg', overlay_text: 'Texte', ...s })),
    ...overrides,
  };
}

const issuesOf = (manifest: unknown) =>
  Manifest.safeParse(manifest).error?.issues.map((i) => i.path.join('.')) ?? [];

test('image-reel: 4 and 6 shots need no durations, any other count does', () => {
  assert.deepEqual(issuesOf(imageReel([{}, {}, {}, {}])), []);
  assert.deepEqual(issuesOf(imageReel([{}, {}, {}, {}, {}, {}])), []);
  assert.deepEqual(issuesOf(imageReel([{}, { durationSecs: 5 }])), ['shots.0.durationSecs']);
  assert.deepEqual(issuesOf(imageReel([{ durationSecs: 4 }, { durationSecs: 5 }])), []);
});

test('image-reel: refuses what it would silently leave out', () => {
  const rest = [{}, {}, {}];
  assert.deepEqual(issuesOf(imageReel([{ image: undefined, clip: 'a.mp4' }, ...rest])), [
    'shots.0.source',
  ]);
  assert.deepEqual(issuesOf(imageReel([{ voiceover_text: 'Bonjour.' }, ...rest])), [
    'shots.0.voiceover_text',
  ]);
  assert.deepEqual(issuesOf(imageReel([{ overlay_text: 'a|b|c' }, ...rest])), [
    'shots.0.overlay_text',
  ]);
  assert.deepEqual(issuesOf(imageReel([{}, ...rest], { audio: {} })), ['audio.music']);
  assert.deepEqual(issuesOf(imageReel([{}, ...rest], { audio: { music: { mode: 'none' } } })), []);
});
