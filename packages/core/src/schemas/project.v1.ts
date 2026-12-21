import { z } from 'zod';

/**
 * The engine's project schema — per-brand/channel configuration a manifest
 * resolves against (see resolve.ts's precedence: manifest > project > env).
 * Field list per refactor-plan.md §10 P1.1. `providers{...}` names which
 * provider id to use per role; concrete provider *implementations* are
 * packages/providers' concern (P1.6/P3.4), this just records the choice.
 */

export const Brand = z.object({
  fonts: z.array(z.string()).default([]),
  colours: z.array(z.string()).default([]),
  watermark: z.string().optional(),
  // Small text drawn top-left on every video of an ffmpeg template
  // (shorts-916), e.g. "AI visualisation".
  label: z.string().optional(),
  // The AI-disclosure line for captions when a job has no end card (whose
  // own disclosure wins), in the page's language, e.g. "Images générées par IA".
  disclosure: z.string().optional(),
  musicBeds: z.array(z.string()).default([]),
});

export const ProjectDefaults = z.object({
  template: z.string(),
  voice: z.string(),
  speed: z.number().min(0.5).max(2).default(1.0),
  outputs: z.array(z.string()).min(1),
});

export const PublishTarget = z.object({
  platform: z.string(),
  // Credential lookup key, not the credential itself (e.g. 'FB_PAGE_ID_FR')
  // — actual secrets stay in env/secret stores per CLAUDE.md's "four
  // separate secret stores" gotcha, never inlined into project config.
  credentialRef: z.string(),
});

export const ProjectProviders = z.object({
  tts: z.string(),
  captions: z.string(),
  image: z.string(),
  stock: z.string().optional(),
  storage: z.string(),
  publish: z.string(),
});

// P3.6 addition — the plan's own "qa stage" bullet names checks ("vs
// project target") without pinning field names, so this is that file's own
// decision. `targetLufs`/`maxTruePeakDb` default to -14/-1.0, the exact
// values `packages/render/ffmpeg/src/audio-mix.ts`'s own `loudnorm` calls
// already target — but see `qa.ts`'s own header for why LUFS is checked as
// a wide-tolerance warning, not a tight target: integrated loudness swings
// legitimately with how much silence a video has between narration beats,
// so a fixed close target would false-positive on quieter, slower-paced
// content. `visionCheck` opts into the optional `llm-anthropic` frame
// spot-check — off by default since it costs a real API call per job.
export const ProjectQa = z.object({
  targetLufs: z.number().default(-14),
  maxTruePeakDb: z.number().default(-1.0),
  visionCheck: z.boolean().default(false),
  // Longest stretch without narration before QA warns (dead air, P2.1);
  // the qa stage's own default (4 s) applies when unset.
  maxVoicelessSec: z.number().positive().optional(),
  // Track F: how far integrated loudness may sit from `targetLufs` before QA
  // fails the job. Unset keeps the wide warning-only check (8 LU, see qa.ts);
  // a project mastering to a tight target (a documentary at -14) sets 1.
  lufsTolerance: z.number().positive().optional(),
  // Track F: a softer dead-air warning below `maxVoicelessSec`; with this set
  // a stretch over `maxVoicelessSec` fails the job instead of warning.
  voicelessWarnSec: z.number().positive().optional(),
});

export const Project = z.object({
  slug: z.string().min(1),
  orgId: z.string().min(1),
  displayName: z.string().optional(),
  // ISO 639-1 code of the page's captions, e.g. "fr"; create_job refuses a
  // caption carrying another language's AI label (see project-guards.ts).
  language: z.string().optional(),
  // IANA zone the page's publish slots are given in, e.g. "Europe/Rome".
  timezone: z.string().optional(),
  // projectRef prefix of this project's jobs, e.g. "VI_"; a job whose
  // projectRef starts with another project's prefix is refused.
  refPrefix: z.string().optional(),
  brand: Brand.default({ fonts: [], colours: [], musicBeds: [] }),
  defaults: ProjectDefaults,
  gates: z.array(z.string()).default([]),
  publishTargets: z.array(PublishTarget).default([]),
  promptPack: z.string().optional(),
  providers: ProjectProviders,
  qa: ProjectQa.default({ targetLufs: -14, maxTruePeakDb: -1.0, visionCheck: false }),
});

export type ProjectT = z.infer<typeof Project>;
