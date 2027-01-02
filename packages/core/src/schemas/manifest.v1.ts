import { z } from 'zod';

import { Scorebug, TacticalPitchPayload } from './tactical.v1.ts';

/**
 * The engine's job manifest — the generalized, template-agnostic version of
 * what the AssembleX pilot bridge's Pack schema (projects/assemblex-factory/
 * pilot/src/manifest.ts) proved out for one template. Field list per
 * refactor-plan.md §10 P1.1; where the plan lists a field without pinning
 * its exact shape (e.g. `script{shots[]} / shots[]`, `visual{mode}`,
 * `gates[]`, `publish[]`), the shape below is this file's own decision,
 * flagged here rather than guessed at silently:
 *   - shots live at the top level (`shots[]`), not nested under `script` —
 *     the "/" in the plan reads as noting two possible spots, not both existing;
 *     top-level matches the pilot's proven Pack shape.
 *   - `gates[]` is a list of gate names (strings) a job must pass before
 *     `awaiting_review:<gate>` clears — the actual gate *logic* lives in
 *     packages/providers, this only names which ones apply.
 *   - `publish[]` is a list of platform target strings (e.g. 'facebook',
 *     'instagram'), resolved against `project.v1.ts`'s `publishTargets[]`
 *     for credentials — this only says *which* targets, not how.
 */

export const FactConfidence = z.enum(['high', 'medium', 'low']);

export const ShotAudio = z.object({
  strip_native_audio: z.boolean().default(false),
  keep_native_sfx: z.boolean().default(true),
});

// P3.7 addition — `case-file`'s own free-form fraction-box overlay
// geometry (`packages/core/src/schemas/timeline.v1.ts`'s `HighlightBox`/
// `ZoomRegion`, duplicated here rather than imported: `manifest.v1` is the
// job's *input* shape, `timeline.v1` is the *compiled* IR, and this repo
// keeps those two schema files independent on purpose — nothing else in
// `manifest.v1.ts` imports from `timeline.v1.ts`).
export const ShotHighlight = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  width: z.number().min(0).max(1),
  height: z.number().min(0).max(1),
  fromSec: z.number().optional(),
  toSec: z.number().optional(),
  fromFraction: z.number().min(0).max(1).optional(),
  toFraction: z.number().min(0).max(1).optional(),
  opacity: z.number().min(0).max(1).optional(),
});

export const ShotZoomRegion = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  width: z.number().min(0).max(1),
  height: z.number().min(0).max(1),
});

// Track P (ADR-003) — where the worker fetches a shot's visual from, instead
// of the caller uploading it. `{ url }` alone is a plain image/video link;
// with `page` it's a PDF document: the worker renders that page and, for
// each `highlight` quote, finds it in the page's text and places a box
// (hand-entered `highlight`/`highlights` on the shot still win). The worker
// stores the result under the same R2 key an upload would use, so every
// template reads it as `image`/`clip`. `stock`/`generate`/`inbox` come later.
export const DocumentHighlightSpec = z.union([
  z.string().min(1),
  z
    .object({
      text: z.string().min(1),
      // Nearby text that picks one match when the quote appears more than once.
      context: z.string().min(1).optional(),
      occurrence: z.number().int().positive().optional(),
      fromSec: z.number().optional(),
      toSec: z.number().optional(),
      fromFraction: z.number().min(0).max(1).optional(),
      toFraction: z.number().min(0).max(1).optional(),
      opacity: z.number().min(0).max(1).optional(),
    })
    .strict(),
]);

export const ShotSource = z
  .object({
    url: z
      .string()
      .url()
      .refine((u) => /^https?:\/\//i.test(u), 'source.url must be http(s)'),
    page: z.number().int().positive().optional(),
    highlight: z.array(DocumentHighlightSpec).min(1).optional(),
  })
  .strict()
  .refine((s) => !s.highlight || s.page !== undefined, {
    message: 'source.highlight needs source.page (it applies to a PDF page)',
    path: ['highlight'],
  });

// Track F (football documentaries, case-file only) — per-shot extras.
// `narration` replaces Kokoro for the shot: the name of an uploaded audio
// file (presign_upload / `ss upload`, like `image`/`clip`) or `{ url }` (an
// http(s), Google Drive or Dropbox link), e.g. a Google AI Studio read.
export const ShotNarration = z.union([
  z
    .string()
    .min(1)
    .refine((v) => !/^https?:\/\//i.test(v), 'a link goes in narration: { url }'),
  z
    .object({
      url: z
        .string()
        .url()
        .refine((u) => /^https?:\/\//i.test(u), 'narration.url must be http(s)'),
    })
    .strict(),
]);

// A one-shot sound from the audio kit, `atSec` seconds into the shot.
export const ShotSfx = z
  .object({
    key: z.string().min(1),
    atSec: z.number().min(0).default(0),
    gainDb: z.number().max(6).optional(),
  })
  .strict();

export const LowerThird = z
  .object({
    title: z.string().min(1).max(60),
    subtitle: z.string().max(80).optional(),
    fromSec: z.number().min(0).optional(),
    toSec: z.number().positive().optional(),
  })
  .strict();

// Ken Burns presets for a still, kept inside the longform playbook's limits.
export const SHOT_MOTIONS = ['push', 'pull', 'micro_push', 'smash', 'none'] as const;

export const Shot = z.object({
  id: z.string().min(1),
  // Exactly one visual source per shot: a video clip, a still image, or a
  // pure text/narration-only shot (no source) — generalizes the pilot's
  // clip-only `clip_file` so non-video templates (stills-kenburns, etc.)
  // can reuse the same shot shape.
  text: z.string().optional(),
  image: z.string().optional(),
  clip: z.string().optional(),
  source: ShotSource.optional(),
  trim_in_s: z.number().min(0).default(0),
  speed: z.number().min(0.25).max(4).default(1.0),
  // clips-overlay: the shot's on-screen fact (with overlay_in_s/out_s).
  // case-file: the first shot's title — a navy band in the top third for the
  // first 3 s; 7 words max, refused on any later shot (overlay_in_s/out_s
  // are ignored there).
  // image-reel: the scene's text, up for the whole scene on one or two lines;
  // `|` sets the line break, otherwise it breaks where the lines balance.
  overlay_text: z.string().min(1).max(120).optional(),
  overlay_in_s: z.number().min(0).default(0.4),
  overlay_out_s: z.number().min(0).optional(),
  voiceover_text: z.string().min(1).optional(),
  ig_optional: z.boolean().default(false),
  audio: ShotAudio.default({ strip_native_audio: false, keep_native_sfx: true }),
  fact_confidence: FactConfidence.optional(),
  verify: z.string().optional(),
  // P3.7 additions — `case-file`-only fields (real job wiring, generalizing
  // `run-job.ts` beyond `clips-overlay`). Optional/unused by every other
  // template, same "additive per template" convention `end_card`/
  // `compilationTargetS` already established.
  highlight: ShotHighlight.optional(),
  highlights: z.array(ShotHighlight).optional(),
  zoomFrom: ShotZoomRegion.optional(),
  zoomTo: ShotZoomRegion.optional(),
  holdExtraSecs: z.number().optional(),
  waveformOverlay: z.boolean().optional(),
  // P3 T-P additions — the last two `case.json` scene fields real Policy
  // File cases use: `durationSecs` is only read for a scene with no
  // narration (narrated scenes are timed from the measured VO), and
  // `visual` is CaseFile.tsx's own data-viz card config (`pointerCard`,
  // `counter`, ...), passed through to the timeline untouched.
  // clips-overlay also reads `durationSecs` as the shot's exact screen
  // length (never longer than its clip); image-reel as the scene's length.
  durationSecs: z.number().positive().optional(),
  // clips-overlay: a narrated shot ends just after its voiceover (`vo`, the
  // default when it has one) or plays its whole clip (`clip`).
  fit: z.enum(['vo', 'clip']).optional(),
  visual: z.record(z.string(), z.unknown()).optional(),
  // P3.7 addition — `compilation`-only field. A compilation job's shots
  // are still every episode's own flat `clips-overlay`-shaped shots (each
  // needs a `clip`, `overlay_text`, etc., same as any other clips-overlay
  // job), just all pooled into one manifest's `shots[]` instead of N
  // separate manifests — `episodeRef` (matching one of `manifest.
  // compilation.episodes[].ref`) is the only thing that says which episode
  // a given shot belongs to.
  episodeRef: z.string().optional(),
  // Track F additions (case-file only; refused on other templates).
  narration: ShotNarration.optional(),
  // A corner badge on this shot only: true shows "AI Illustration".
  ai_label: z.union([z.boolean(), z.string().min(1).max(40)]).optional(),
  sfx: z.array(ShotSfx).optional(),
  scorebug: Scorebug.optional(),
  lower_third: LowerThird.optional(),
  motion: z.enum(SHOT_MOTIONS).optional(),
});

export const ManifestAudio = z.object({
  // No defaults on purpose: an unset voice/speed falls back to the project's
  // `defaults` in `resolveJob`. A schema default here used to win over the
  // project, so a job sent without `audio` got bm_george at 1.0 (P.8 bug).
  voice: z.string().min(1).optional(),
  speed: z.number().min(0.5).max(2).optional(),
  music: z
    .object({
      // Track A (ADR-002). `auto`: pick from the music library by mood +
      // platform; with no `mood` (and no `file`) the video gets no music,
      // on purpose — an unset mood is not a licence to play anything. `none`: no music. `in-app`: no music in the render — a
      // person adds a licensed trending sound in the FB/IG app when posting.
      // `file` (a library track id or an http(s) URL) overrides `auto`.
      mode: z.enum(['auto', 'none', 'in-app']).default('auto'),
      file: z.string().optional(),
      mood: z.string().optional(),
      gain_db: z.number().default(-18),
      // Library tracks are loudness-matched instead of using `gain_db`: the
      // worker measures the part of the track the video actually plays and
      // sets the gain so the bed sits at this level (before ducking under
      // the voice). `gain_db` stays the fallback for URLs and failed
      // measurements.
      bed_lufs: z.number().max(-6).default(-24),
      duck: z.boolean().default(true),
      // Track F (case-file): chapter music, one bed per run of shots, with
      // 2 s crossfades between them. Each picks by `mood` (music library),
      // `kit` (an audio-kit bed key) or `file` (library id or URL).
      segments: z
        .array(
          z
            .object({
              fromShotId: z.string().min(1),
              toShotId: z.string().min(1),
              mood: z.string().optional(),
              kit: z.string().optional(),
              file: z.string().optional(),
              gain_db: z.number().optional(),
            })
            .strict()
            .refine((s) => [s.mood, s.kit, s.file].filter(Boolean).length === 1, {
              message: 'a music segment takes exactly one of mood, kit or file',
            }),
        )
        .min(1)
        .optional(),
    })
    .default({ mode: 'auto', gain_db: -18, bed_lufs: -24, duck: true }),
  // Track F (case-file): a looped bed under the whole episode, e.g. the
  // audio kit's `stadium_hum`. Off unless set.
  ambience: z
    .object({ key: z.string().min(1), gain_db: z.number().max(0).default(-36) })
    .strict()
    .optional(),
  // Track F: keep the scene lengths of the first render (the picture lock
  // dubs are cut to), even if narration is replaced later.
  lock_scene_durations: z.boolean().optional(),
  // Track F: trim dead air at the start and end of supplied narration files.
  trim_silence: z.boolean().optional(),
});

export const EndCard = z.object({
  subject: z.string().min(1),
  disclosure: z.string().min(1),
});

export const Watermark = z.object({
  text: z.string().default('AI visualisation'),
  // clips-overlay draws the project's logo (`brand.watermark`) unless this is
  // false, e.g. a finished reel that already carries it.
  logo: z.boolean().optional(),
});

export const Captions = z
  .object({
    facebook: z.string().optional(),
    facebook_question: z.string().optional(),
    instagram: z.string().optional(),
    youtube_shorts_title: z.string().optional(),
    // P3.5 addition — the plan's own `publish-youtube` bullet needs a real
    // description body, and manifest.v1 only ever had a title field for
    // YouTube; `youtube_shorts_title` alone left the `publish` stage no
    // honest way to build a description without guessing between the
    // Facebook/Instagram caption bodies (which are written for different
    // platforms' tone/length).
    youtube_description: z.string().optional(),
    // The real YouTube Data API `snippet.tags` field — plain keyword
    // strings (no `#`), distinct from `hashtags_facebook`/`hashtags_instagram`
    // above (those get rendered as `#tag` text inside the caption body;
    // YouTube's tags are a separate metadata array, never shown in the
    // description).
    youtube_tags: z.array(z.string()).default([]),
    hashtags_facebook: z.array(z.string()).default([]),
    hashtags_instagram: z.array(z.string()).default([]),
  })
  .default({});

export const InputJob = z.object({
  kind: z.string(),
  ref: z.string(),
});

// One per packages/templates/*. An enum so create_job refuses a typo
// (job f4903aba's "stills") instead of the worker failing it later.
export const VISUAL_MODES = [
  'clips-overlay',
  'case-file',
  'stills-kenburns',
  'shorts-916',
  'compilation',
  'carousel',
  'image-reel',
] as const;

// image-reel: seconds per scene for the two reel lengths the news pages use
// (34 s and 19 s). Any other number of shots sets durationSecs on each.
export const IMAGE_REEL_TIMINGS: Record<number, number[]> = {
  4: [4.5, 4.5, 5, 5],
  6: [5.5, 5.5, 5.7, 5.7, 5.6, 6],
};

export function imageReelDurations(shots: Array<{ durationSecs?: number }>): number[] {
  const preset = IMAGE_REEL_TIMINGS[shots.length];
  return shots.map((s, i) => s.durationSecs ?? preset?.[i] ?? NaN);
}

export const Visual = z.object({
  // Which template renders the job; `template` must name the same one.
  mode: z.enum(VISUAL_MODES),
});

// The platform each output id is rendered for. A job that publishes to a
// platform needs that platform's output (the France Aujourd'hui test jobs
// asked for output "shorts-916", so nothing was rendered for Facebook).
export const OUTPUT_PLATFORMS: Record<string, string> = {
  fb: 'facebook',
  ig: 'instagram',
  yt: 'youtube',
};

// P3.7 addition — `case-file`'s own top-level config (real job wiring),
// distinct from `end_card` (a `clips-overlay`/`shorts-916` concept this
// template doesn't use at all). `aspectRatio` here, not per-outputId: the
// two real Policy File cases this template was verified against
// (`mamboleo-pacific-life-settlement` 16:9, `...-reel` 9:16) are two
// *separate* jobs/projects, not two outputs of the same job the way
// `clips-overlay`'s `fb`/`ig` are — so this job's whole render (every
// `outputs[]` entry) shares one aspect ratio, set once here.
export const CaseFileConfig = z.object({
  caseId: z.string().min(1),
  aspectRatio: z.enum(['16:9', '9:16']).default('16:9'),
  sourceCitation: z.string().optional(),
  hideSourceOnScreen: z.boolean().default(false),
  specimen: z.boolean().default(false),
  showOutro: z.boolean().default(true),
  // P.13: push the camera in to each highlight on document scenes without a
  // hand-set zoom, so the page is readable in 9:16. `false` shows pages whole.
  autoZoom: z.boolean().default(true),
  // Track F: the look. `football-archive` is the documentary skin (palette,
  // end screen); unset keeps the default case-file look.
  skin: z.enum(['default', 'football-archive']).optional(),
  // Track F: the last N seconds keep clean zones for YouTube's end-screen
  // elements (football-archive skin only).
  endScreenSecs: z.number().min(15).max(20).optional(),
  // Track F: a clip shorter than its narrated scene holds its last frame
  // (`freeze`) or fails the job (`error`).
  clipEndBehavior: z.enum(['freeze', 'error']).optional(),
});

// Track F: YouTube upload settings. `containsSyntheticMedia` falls back to
// `disclosure`; paid placement is always sent (false unless set).
export const YoutubeSettings = z
  .object({
    containsSyntheticMedia: z.boolean().optional(),
    hasPaidProductPlacement: z.boolean().optional(),
    uploadCaptionsSrt: z.boolean().optional(),
    categoryId: z.string().regex(/^\d+$/).optional(),
  })
  .strict();

// P3.7 addition — `stills-kenburns`'s own top-level config. Its real input
// format is a whole `shotlist-v2.md` text blob (scene/cut/motion/overlay
// language none of `manifest.v1`'s `shots[]` fields represent), not a flat
// shot list — so unlike `case-file`, this template doesn't reuse `shots[]`
// at all. `stillImages` maps each cut's own shot id (this file's own
// convention: `S{scene_n zero-padded}-{cut letter}`, e.g. "S01-A") to the
// filename it was uploaded under (`ss upload --shot S01-A --file <path>`)
// — needed because, unlike `clips-overlay`'s `shot.clip`/`case-file`'s
// `shot.image`, nothing in a parsed shotlist names an actual uploaded
// filename for run-job.ts to look for.
export const StillsKenburnsConfig = z.object({
  shotlistText: z.string().min(1),
  stillImages: z.record(z.string(), z.string()),
  aspectRatio: z.enum(['16:9', '9:16']).default('16:9'),
});

// P3.7 addition — `shorts-916`'s own top-level config, mirroring
// `packages/templates/shorts-916/src/compile.ts`'s own `ShortsConfig`/
// `ShortsSceneConfig`/`ShortsSoundDesignConfig` types exactly (this schema
// is the manifest-input mirror of that compile-time type, same relationship
// `CaseFileConfig`/`StillsKenburnsConfig` already have to their templates).
// Like `stills-kenburns`, this template doesn't reuse `shots[]` at all —
// its scenes carry their own bespoke shape (hook text, sound-design layer
// config, end-card-v2 fields) `shots[]` has no room for. `images` maps each
// scene's own image/image2 *key* (this file's convention: `S{scene number
// zero-padded}-{A|B}`, e.g. "S01-A") to the filename it was uploaded under —
// same convention `StillsKenburnsConfig.stillImages` already established,
// reused here rather than invented fresh. A scene's `image`/`image2` string
// in `scenes[]` below is expected to BE one of these keys, not a real path —
// `run-job.ts`'s handler resolves it; `compile()` never touches storage.
const SCENE_1_BASED = { message: 'scenes are numbered from 1 (scene 1 = scenes[0])' };

export const Shorts916SoundDesignConfig = z.object({
  hum: z.object({ key: z.string().min(1), gain_db: z.number().optional() }).optional(),
  bed: z
    .object({
      key: z.string().min(1),
      gain_db: z.number().optional(),
      start_scene: z.number().int().positive(SCENE_1_BASED),
      end_scene: z.number().int().positive(SCENE_1_BASED).nullable().optional(),
      fade_in_sec: z.number().optional(),
      resume_gain_db: z.number().optional(),
      resume_fade_in_sec: z.number().optional(),
    })
    .optional(),
  heartbeat: z
    .object({
      key: z.string().min(1),
      gain_db: z.number().optional(),
      start_scene: z.number().int().positive(SCENE_1_BASED),
      start_offset_sec: z.number().optional(),
      end_scene: z.number().int().positive(SCENE_1_BASED),
      fade_in_sec: z.number().optional(),
    })
    .optional(),
  hit: z.object({ key: z.string().min(1), gain_db: z.number().optional() }).optional(),
});

export const Shorts916SceneConfig = z.object({
  image: z.string().optional(),
  image2: z.string().optional(),
  motion: z.string().optional(),
  motion2: z.string().optional(),
  regrade: z.enum(['warm_amber', 'cold_blue']).nullable().optional(),
  regrade2: z.enum(['warm_amber', 'cold_blue']).nullable().optional(),
  crop_x: z.number().min(0).max(1).optional(),
  crop_x2: z.number().min(0).max(1).optional(),
  vo: z.string().optional(),
  vo_parts: z.array(z.string()).optional(),
  pause_sec: z.number().positive().optional(),
  target_duration_sec: z.number().positive(),
  hook: z.object({ amber_word: z.string().optional() }).optional(),
  end_card_v2: z.boolean().optional(),
  title: z.string().optional(),
  subtitle: z.string().optional(),
  hit_on_start: z.boolean().optional(),
});

// `sound_design`'s start_scene/end_scene are 1-based (scene 1 =
// `scenes[0]`). The legacy assemble-short-rewrite.mjs read them 0-based, so
// legacy configs need +1 (signal-studio-workspace's to-manifest.mjs does
// that); out-of-range numbers are rejected here rather than at compile time.
export const Shorts916Config = z
  .object({
    output: z.string().min(1),
    voice: z.string().optional(),
    images: z.record(z.string(), z.string()).default({}),
    scenes: z.array(Shorts916SceneConfig).min(1),
    sound_design: Shorts916SoundDesignConfig.optional(),
  })
  .superRefine((config, ctx) => {
    const count = config.scenes.length;
    for (const layer of ['bed', 'heartbeat'] as const) {
      const l = config.sound_design?.[layer];
      if (!l) continue;
      for (const field of ['start_scene', 'end_scene'] as const) {
        const n = l[field];
        if (n != null && n > count) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['sound_design', layer, field],
            message: `scene ${n} doesn't exist: scenes are numbered 1..${count} (1-based)`,
          });
        }
      }
      if (l.end_scene != null && l.end_scene < l.start_scene) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['sound_design', layer, 'end_scene'],
          message: `end_scene (${l.end_scene}) is before start_scene (${l.start_scene})`,
        });
      }
    }
  });

// P3.7 addition — `compilation`'s own top-level config: just the ordered
// list of episodes this job compiles (`ref` matches shots' own
// `episodeRef`; `title` becomes that episode's title-plate caption, per
// `packages/templates/compilation/src/compile.ts`'s own `CompilationEpisode
// .title`). Everything else `compile()` needs (the one shared end card,
// music, watermark, soft duration target) already has a manifest-level
// field of its own (`end_card`/`audio.music`/`watermark`/
// `compilationTargetS`) — no need to duplicate any of them here.
export const CompilationConfig = z.object({
  episodes: z.array(z.object({ ref: z.string().min(1), title: z.string().min(1) })).min(1),
});

// P3.7 addition — `carousel`'s own top-level config, mirroring the real
// `carousel.json` input shape (`appeal-playbook-7-days/carousel.json`'s own
// `slides[]`/top-level `postCaption`) almost exactly. Like
// `stills-kenburns`/`shorts-916`, doesn't reuse `shots[]` at all — a slide
// has no clip/image-per-shot concept `Shot` was built around, just
// headline/body/showFolder text. `watermarkImage` names the uploaded
// filename key for the brand logo PNG (same `ss upload --shot watermark
// --file <name>` convention `stillsKenburns.stillImages` already
// established) — carousel's own compile() takes a resolved local path, not
// a manifest-level text watermark the way `Watermark.text` is for every
// video template.
export const CarouselSlideConfig = z.object({
  headline: z.string().min(1),
  body: z.string().optional(),
  showFolder: z.boolean().optional(),
});

export const CarouselJobConfig = z.object({
  slides: z.array(CarouselSlideConfig).min(1),
  postCaption: z.string().min(1),
  watermarkImage: z.string().optional(),
});

export const Manifest = z
  .object({
    version: z.literal('1'),
    projectRef: z.string().min(1),
    template: z.string().min(1),
    inputs: z
      .object({
        jobs: z.array(InputJob).default([]),
      })
      .default({ jobs: [] }),
    // P3.7 relaxation — was `.max(6)` unconditionally, a `clips-overlay`
    // pilot-content-sized guard with no documented reason to apply to
    // every template. Real content for the other templates has far more
    // scenes (the real `mamboleo-pacific-life-settlement` 16:9 case has 16
    // scenes) — moved the max-6 rule into `superRefine` below, scoped to
    // `clips-overlay` only, so this test's own existing behavior for that
    // template is unchanged. Also relaxed from `.min(1)`: `stills-kenburns`
    // doesn't use `shots[]` at all (its own `StillsKenburnsConfig.
    // shotlistText` carries the scenes instead) — the min-1 rule moved into
    // `superRefine` too, scoped to every *other* template.
    shots: z.array(Shot).default([]),
    visual: Visual,
    audio: ManifestAudio.default({
      music: { mode: 'auto', gain_db: -18, bed_lufs: -24, duck: true },
    }),
    // P3.7 relaxation — was required unconditionally; `case-file` has no
    // end-card concept at all (see `CaseFileConfig`'s own header).
    end_card: EndCard.optional(),
    watermark: Watermark.default({ text: 'AI visualisation' }),
    outputs: z.array(z.string()).min(1),
    captions: Captions,
    disclosure: z.boolean().default(true),
    gates: z.array(z.string()).default([]),
    publish: z.array(z.string()).default([]),
    // P2.2 addition: a soft duration target for the `compilation` template
    // only (the pilot bridge's `Pack.compilation_target_s`, ported up from
    // per-episode-pack to manifest.v1 since a compilation manifest is its
    // own job, not one of the episodes being compiled). Optional and
    // unenforced by this schema — `compile()` warns rather than fails when
    // the compiled scenes exceed it, same as the pilot's own
    // render-compilation.ts did.
    compilationTargetS: z.number().positive().optional(),
    case_file: CaseFileConfig.optional(),
    stillsKenburns: StillsKenburnsConfig.optional(),
    shorts916: Shorts916Config.optional(),
    compilation: CompilationConfig.optional(),
    carousel: CarouselJobConfig.optional(),
    // Track F: burn spoken captions into the video, per output id (default
    // true). A 16:9 documentary sets { yt: false } and ships an .srt instead.
    captions_burned: z.record(z.string(), z.boolean()).optional(),
    // Track F: write a timed .srt of the narration next to each output.
    captions_export_srt: z.boolean().optional(),
    youtube: YoutubeSettings.optional(),
  })
  .superRefine((manifest, ctx) => {
    if (manifest.template !== manifest.visual.mode) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['template'],
        message: `template must match visual.mode ("${manifest.visual.mode}"); visual.mode picks the template`,
      });
    }
    manifest.outputs.forEach((output, i) => {
      if (!OUTPUT_PLATFORMS[output]) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['outputs', i],
          message: `unknown output "${output}" (expected one of ${Object.keys(OUTPUT_PLATFORMS).join(', ')}; "fb" is the Facebook reel)`,
        });
      }
    });
    manifest.publish.forEach((platform, i) => {
      const output = Object.keys(OUTPUT_PLATFORMS).find((o) => OUTPUT_PLATFORMS[o] === platform);
      if (manifest.visual.mode !== 'carousel' && output && !manifest.outputs.includes(output)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['publish', i],
          message: `publishing to ${platform} needs "${output}" in outputs`,
        });
      }
    });
    // `stills-kenburns`/`shorts-916`/`carousel` carry their scenes/slides in
    // their own top-level config block instead of `shots[]` — every other
    // template still needs at least one shot (the `shots[].min(1)` rule
    // moved here, see that field's comment).
    const usesOwnSceneShape =
      manifest.visual.mode === 'stills-kenburns' ||
      manifest.visual.mode === 'shorts-916' ||
      manifest.visual.mode === 'carousel';
    if (!usesOwnSceneShape && manifest.shots.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['shots'],
        message:
          'at least one shot is required (except for visual.mode "stills-kenburns"/"shorts-916")',
      });
    }
    manifest.shots.forEach((shot, i) => {
      if (shot.source && (shot.image || shot.clip)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['shots', i, 'source'],
          message: 'a shot takes either source or an uploaded image/clip, not both',
        });
      }
      // image/clip name a file uploaded with presign_upload. A link there
      // used to fail only at render time (job 4e8b820c), so say where it goes.
      for (const field of ['image', 'clip'] as const) {
        if (/^https?:\/\//i.test(shot[field] ?? '')) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['shots', i, field],
            message: `${field} is the name of an uploaded file, not a link — put a link in source: { url }`,
          });
        }
      }
    });
    // clips-overlay is the only template that requires every shot to carry
    // an actual video clip — other visual modes (stills-kenburns, etc.)
    // legitimately use image/text-only shots. Its shot-count cap (6) is
    // also scoped here, not schema-wide — see the `shots` field's own
    // comment for why.
    if (manifest.visual.mode === 'clips-overlay') {
      if (manifest.shots.length > 6) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['shots'],
          message: 'clips-overlay supports at most 6 shots',
        });
      }
      manifest.shots.forEach((shot, i) => {
        if (!shot.clip && !shot.source) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['shots', i, 'clip'],
            message:
              'clip (or source) is required for every shot when visual.mode is "clips-overlay"',
          });
        }
      });
    }

    // `compilation`'s shots are every episode's own flat clips-overlay-
    // shaped shots pooled into one manifest — same `clip`-required rule as
    // `clips-overlay` (each episode compiles via the same `compile()`), no
    // 6-shot cap (a real compilation spans many episodes' worth of shots),
    // plus `episodeRef` naming which episode each shot belongs to.
    if (manifest.visual.mode === 'compilation') {
      if (!manifest.compilation) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['compilation'],
          message: 'manifest.compilation is required when visual.mode is "compilation"',
        });
      }
      const validRefs = new Set(manifest.compilation?.episodes.map((e) => e.ref) ?? []);
      manifest.shots.forEach((shot, i) => {
        if (!shot.clip && !shot.source) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['shots', i, 'clip'],
            message:
              'clip (or source) is required for every shot when visual.mode is "compilation"',
          });
        }
        if (!shot.episodeRef) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['shots', i, 'episodeRef'],
            message: 'episodeRef is required for every shot when visual.mode is "compilation"',
          });
        } else if (validRefs.size > 0 && !validRefs.has(shot.episodeRef)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['shots', i, 'episodeRef'],
            message: `episodeRef "${shot.episodeRef}" does not match any manifest.compilation.episodes[].ref`,
          });
        }
      });
    }

    if (manifest.visual.mode === 'compilation' && !manifest.end_card) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['end_card'],
        message: 'end_card is required when visual.mode is "compilation"',
      });
    }

    if (manifest.visual.mode === 'carousel' && !manifest.carousel) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['carousel'],
        message: 'manifest.carousel is required when visual.mode is "carousel"',
      });
    }

    if (manifest.visual.mode === 'image-reel') checkImageReel(manifest, ctx);

    checkTrackF(manifest, ctx);

    // A scene's image names a key of shorts916.images (an uploaded file) or a
    // shot whose image comes from source.url (run-job adds it under the
    // shot's id). These used to fail only at render (jobs 18dae6fe, 547f27ef).
    if (manifest.visual.mode === 'shorts-916') {
      const config = manifest.shorts916;
      if (!config) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['shorts916'],
          message: 'manifest.shorts916 is required when visual.mode is "shorts-916"',
        });
        return;
      }
      for (const [key, file] of Object.entries(config.images)) {
        if (/^https?:\/\//i.test(file)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['shorts916', 'images', key],
            message: `images values name uploaded files, not links — add a shot { id: "${key}", source: { url } } instead and use "${key}" as the scene's image`,
          });
        }
      }
      const sourced = new Set(manifest.shots.filter((s) => s.source || s.image).map((s) => s.id));
      config.scenes.forEach((scene, i) => {
        if (!scene.image && !scene.end_card_v2) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['shorts916', 'scenes', i, 'image'],
            message: `scene ${i + 1} needs an image (a key of shorts916.images, or the id of a shot with source.url)`,
          });
        }
        for (const field of ['image', 'image2'] as const) {
          const key = scene[field];
          if (key && !(key in config.images) && !sourced.has(key)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['shorts916', 'scenes', i, field],
              message: `scene ${i + 1} ${field} "${key}" is neither a key of shorts916.images nor the id of a shot with source.url`,
            });
          }
        }
      });
    }
  });

type ManifestShape = {
  visual: { mode: string };
  shots: Array<z.infer<typeof Shot>>;
  audio: z.infer<typeof ManifestAudio>;
  outputs: string[];
  end_card?: z.infer<typeof EndCard>;
  case_file?: z.infer<typeof CaseFileConfig>;
  captions_burned?: Record<string, boolean>;
};

// image-reel: one still per shot, text and music, no voice. A missing text or
// music source used to render as a silent, wordless reel (the 2026-12-24
// shorts-916 jobs), so what the template can't draw or play is refused here.
function checkImageReel(manifest: ManifestShape, ctx: z.RefinementCtx) {
  const issue = (path: (string | number)[], message: string) =>
    ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });

  const durations = imageReelDurations(manifest.shots);
  manifest.shots.forEach((shot, i) => {
    if (shot.clip || (!shot.image && !shot.source)) {
      issue(['shots', i, 'source'], 'image-reel takes one image per shot (source.url or image)');
    }
    if (shot.voiceover_text) {
      issue(
        ['shots', i, 'voiceover_text'],
        'image-reel has no narration; put on-screen text in overlay_text, or use shorts-916',
      );
    }
    if (Number.isNaN(durations[i])) {
      issue(
        ['shots', i, 'durationSecs'],
        `durationSecs is required (only ${Object.keys(IMAGE_REEL_TIMINGS).join('- and ')}-shot reels have preset timings)`,
      );
    }
    if ((shot.overlay_text?.split('|').length ?? 0) > 2) {
      issue(['shots', i, 'overlay_text'], 'overlay_text takes at most two lines (one "|")');
    }
  });
  if (manifest.end_card) issue(['end_card'], 'image-reel has no end card');
  const { mode, file, mood } = manifest.audio.music;
  if (mode === 'auto' && !file && !mood) {
    issue(
      ['audio', 'music'],
      'image-reel has no other sound: set music.file (a library track) or music.mood, or music.mode "none" for a silent reel',
    );
  }
}

// Track F rules: the football documentary fields are case-file only, a
// `tacticalPitch` visual is checked strictly here (not mid-render), music
// segments name real shots in order, and case-file needs its config block.
function checkTrackF(manifest: ManifestShape, ctx: z.RefinementCtx) {
  const caseFile = manifest.visual.mode === 'case-file';
  const issue = (path: (string | number)[], message: string) =>
    ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });

  if (caseFile && !manifest.case_file) {
    issue(['case_file'], 'manifest.case_file is required when visual.mode is "case-file"');
  }
  if (!caseFile) {
    if (manifest.audio.music.segments) {
      issue(['audio', 'music', 'segments'], 'music segments are a case-file feature');
    }
    if (manifest.audio.ambience) issue(['audio', 'ambience'], 'ambience is a case-file feature');
    manifest.shots.forEach((shot, i) => {
      for (const field of ['narration', 'sfx', 'scorebug', 'lower_third', 'ai_label'] as const) {
        if (shot[field] !== undefined) {
          issue(['shots', i, field], `${field} is a case-file feature`);
        }
      }
    });
  }
  for (const id of Object.keys(manifest.captions_burned ?? {})) {
    if (!manifest.outputs.includes(id)) {
      issue(
        ['captions_burned', id],
        `captions_burned names output "${id}", which isn't in outputs`,
      );
    }
  }

  const index = new Map(manifest.shots.map((s, i) => [s.id, i]));
  let lastEnd = -1;
  manifest.audio.music.segments?.forEach((seg, i) => {
    const from = index.get(seg.fromShotId);
    const to = index.get(seg.toShotId);
    if (from === undefined)
      issue(['audio', 'music', 'segments', i, 'fromShotId'], `no shot "${seg.fromShotId}"`);
    if (to === undefined)
      issue(['audio', 'music', 'segments', i, 'toShotId'], `no shot "${seg.toShotId}"`);
    if (from === undefined || to === undefined) return;
    if (to < from) {
      issue(
        ['audio', 'music', 'segments', i],
        `"${seg.toShotId}" comes before "${seg.fromShotId}"`,
      );
    } else if (from <= lastEnd) {
      issue(['audio', 'music', 'segments', i], 'music segments overlap or are out of shot order');
    }
    lastEnd = Math.max(lastEnd, to);
  });

  manifest.shots.forEach((shot, i) => {
    if (shot.visual?.kind !== 'tacticalPitch') return;
    const parsed = TacticalPitchPayload.safeParse(shot.visual);
    if (!parsed.success) {
      for (const e of parsed.error.issues) issue(['shots', i, 'visual', ...e.path], e.message);
    }
  });
}

export type ShotT = z.infer<typeof Shot>;
export type ShotHighlightT = z.infer<typeof ShotHighlight>;
export type DocumentHighlightSpecT = z.infer<typeof DocumentHighlightSpec>;
export type ManifestT = z.infer<typeof Manifest>;
