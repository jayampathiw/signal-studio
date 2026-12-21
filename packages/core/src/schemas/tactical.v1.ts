import { z } from 'zod';

/**
 * Football documentary graphics (Track F): the `tacticalPitch` scene visual
 * and the scorebug pinned over any shot. Coordinates are metres on a
 * 105 x 68 pitch (x along the touchline, y across it), so one payload
 * renders both 16:9 and, rotated, 9:16. Times are seconds from the start of
 * the scene. Checked strictly at create_job so a bad diagram fails there,
 * not mid-render.
 */

export const PITCH_LENGTH_M = 105;
export const PITCH_WIDTH_M = 68;

const X = z.number().min(0).max(PITCH_LENGTH_M);
const Y = z.number().min(0).max(PITCH_WIDTH_M);
const Sec = z.number().min(0);
const Colour = z
  .string()
  .regex(
    /^(#[0-9a-fA-F]{3,8}|rgba?\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*(,\s*[\d.]+\s*)?\))$/,
    'colour must be #hex or rgb()/rgba()',
  );

// [sec, x, y] keyframes, strictly later each time.
const Path = z
  .array(z.tuple([Sec, X, Y]))
  .min(1)
  .superRefine((path, ctx) => {
    for (let i = 1; i < path.length; i++) {
      if (path[i][0] <= path[i - 1][0]) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [i, 0],
          message: `path times must go up: ${path[i][0]}s comes after ${path[i - 1][0]}s`,
        });
      }
    }
  });

// Shown from `at` until `to` (or the scene's end).
const Window = <T extends z.ZodRawShape>(shape: T) =>
  z
    .object({ ...shape, at: Sec.default(0), to: Sec.optional() })
    .strict()
    .refine((w) => w.to === undefined || w.to >= (w.at ?? 0), {
      message: '"to" must not be before "at"',
      path: ['to'],
    });

export const Scorebug = z
  .object({
    home: z.string().min(1).max(5),
    away: z.string().min(1).max(5),
    score: z.string().regex(/^\d{1,2}\s*[-–]\s*\d{1,2}$/, 'score like "0-3"'),
    minute: z.string().max(8).optional(),
    homeColor: Colour.optional(),
    awayColor: Colour.optional(),
  })
  .strict();

const Team = z.object({ color: Colour, textColor: Colour.default('#FFFFFF') }).strict();

export const TacticalPitchPayload = z
  .object({
    kind: z.literal('tacticalPitch'),
    orientation: z.enum(['auto', 'horizontal', 'vertical']).default('auto'),
    scorebug: Scorebug.optional(),
    teams: z.object({ home: Team, away: Team }).strict(),
    players: z
      .array(
        z
          .object({
            id: z.string().min(1),
            team: z.enum(['home', 'away']),
            number: z.number().int().min(0).max(99).optional(),
            label: z.string().max(24).optional(),
            path: Path,
          })
          .strict(),
      )
      .max(22)
      .default([]),
    ball: z.object({ path: Path }).strict().optional(),
    // An arrow draws itself from `from` to `to` (pitch points) starting at
    // `at`, over `drawSec`, and stays until the scene ends.
    arrows: z
      .array(
        z
          .object({
            from: z.tuple([X, Y]),
            to: z.tuple([X, Y]),
            at: Sec.default(0),
            drawSec: z.number().positive().max(10).default(0.6),
            style: z.enum(['pass', 'run', 'shot']).default('pass'),
          })
          .strict(),
      )
      .default([]),
    zones: z
      .array(
        Window({
          x: X,
          y: Y,
          w: z.number().positive().max(PITCH_LENGTH_M),
          h: z.number().positive().max(PITCH_WIDTH_M),
          color: Colour.default('rgba(245,158,11,0.25)'),
        }),
      )
      .default([]),
    labels: z.array(Window({ text: z.string().min(1).max(60) })).default([]),
  })
  .strict()
  .superRefine((p, ctx) => {
    p.zones.forEach((zone, i) => {
      if (zone.x + zone.w > PITCH_LENGTH_M || zone.y + zone.h > PITCH_WIDTH_M) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['zones', i],
          message: `zone runs off the ${PITCH_LENGTH_M} x ${PITCH_WIDTH_M} pitch`,
        });
      }
    });
    const ids = new Set<string>();
    p.players.forEach((pl, i) => {
      if (ids.has(pl.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['players', i, 'id'],
          message: `duplicate player id "${pl.id}"`,
        });
      }
      ids.add(pl.id);
    });
  });

export type ScorebugT = z.infer<typeof Scorebug>;
export type TacticalPitchPayloadT = z.infer<typeof TacticalPitchPayload>;
