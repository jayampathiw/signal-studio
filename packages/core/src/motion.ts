/**
 * Ken Burns presets for stills, held to the longform documentary playbook
 * (.claude/skills/longform-doc-playbook): a push never passes 1.15, a pull
 * starts there, a micro-push stops at 1.06, a smash reaches 1.30 in about
 * 1.5 s and holds, and every move is eased (cubic in-out) rather than
 * linear. Shared by case-file stills (Remotion) and the ffmpeg
 * stills-kenburns motions, so both read the same on screen.
 */

export type MotionKind = 'push' | 'pull' | 'micro_push' | 'smash' | 'none';

export type MotionPreset = { fromScale: number; toScale: number; overSec?: number };

export const MOTION_PRESETS: Record<MotionKind, MotionPreset> = {
  push: { fromScale: 1, toScale: 1.12 },
  pull: { fromScale: 1.15, toScale: 1 },
  micro_push: { fromScale: 1, toScale: 1.06 },
  smash: { fromScale: 1, toScale: 1.3, overSec: 1.5 },
  none: { fromScale: 1, toScale: 1 },
};

export const MAX_PUSH_SCALE = 1.15;

export function easeInOutCubic(p: number): number {
  const t = Math.min(1, Math.max(0, p));
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

// The zoom at `tSec` into a still shown for `durationSec`.
export function motionScale(kind: MotionKind, tSec: number, durationSec: number): number {
  const p = MOTION_PRESETS[kind];
  const over = Math.min(p.overSec ?? durationSec, durationSec);
  const e = easeInOutCubic(over > 0 ? tSec / over : 1);
  return p.fromScale + (p.toScale - p.fromScale) * e;
}

// The same curve as an ffmpeg expression in `t` (commas escaped for a
// filtergraph), for zoompan/scale-based motion.
export function motionZoomExpr(kind: MotionKind, durationSec: number): string {
  const p = MOTION_PRESETS[kind];
  const over = Math.min(p.overSec ?? durationSec, durationSec).toFixed(6);
  const P = `min(t\\,${over})/${over}`;
  const eased = `if(lt(${P}\\,0.5)\\,4*pow(${P}\\,3)\\,1-pow(-2*${P}+2\\,3)/2)`;
  const delta = (p.toScale - p.fromScale).toFixed(4);
  return `${p.fromScale}+${delta}*${eased}`;
}
