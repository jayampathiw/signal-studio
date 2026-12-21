import { easeInOutCubic } from '@signal-studio/core/motion';
import { PITCH_LENGTH_M, PITCH_WIDTH_M } from '@signal-studio/core/schemas';

/**
 * Pitch maths for the tactical diagrams, kept apart from the drawing so it
 * can be tested: data is in metres on a 105 x 68 pitch (x along the
 * touchline from the home goal line, y across); a 16:9 frame shows it
 * lengthways, a 9:16 frame rotated a quarter turn so it fills the height
 * (a true rotation, so arcs keep their direction and text stays upright).
 */

export const MARGIN_M = 4;

export type PitchView = {
  vertical: boolean;
  viewBox: string;
  project: (x: number, y: number) => [number, number];
};

export function pitchView(
  width: number,
  height: number,
  orientation: 'auto' | 'horizontal' | 'vertical' = 'auto',
): PitchView {
  const vertical = orientation === 'vertical' || (orientation === 'auto' && height > width);
  const m = MARGIN_M;
  return vertical
    ? {
        vertical,
        viewBox: `${-m} ${-m} ${PITCH_WIDTH_M + 2 * m} ${PITCH_LENGTH_M + 2 * m}`,
        // The home goal at the bottom, attacking up the screen.
        project: (x, y) => [y, PITCH_LENGTH_M - x],
      }
    : {
        vertical,
        viewBox: `${-m} ${-m} ${PITCH_LENGTH_M + 2 * m} ${PITCH_WIDTH_M + 2 * m}`,
        project: (x, y) => [x, y],
      };
}

export type Keyframe = readonly [number, number, number];

// Where a [sec, x, y] path is at `t`: held before the first and after the
// last keyframe, eased (cubic in-out) between each pair.
export function positionAt(path: readonly Keyframe[], t: number): [number, number] {
  if (t <= path[0][0]) return [path[0][1], path[0][2]];
  for (let i = 1; i < path.length; i++) {
    const [t1, x1, y1] = path[i];
    if (t <= t1) {
      const [t0, x0, y0] = path[i - 1];
      const e = easeInOutCubic((t - t0) / (t1 - t0));
      return [x0 + (x1 - x0) * e, y0 + (y1 - y0) * e];
    }
  }
  const last = path[path.length - 1];
  return [last[1], last[2]];
}

// Fades in over `fade` s from `at`, out over `fade` s before `to`.
export function windowOpacity(t: number, at: number, to: number | undefined, fade = 0.3): number {
  if (t < at) return 0;
  const fadeIn = Math.min(1, (t - at) / fade);
  if (to === undefined) return fadeIn;
  if (t > to) return 0;
  return Math.min(fadeIn, Math.min(1, (to - t) / fade));
}

// FIFA pitch markings in metres.
export const MARKINGS = {
  centreCircleR: 9.15,
  penaltyDepth: 16.5,
  penaltyWidth: 40.32,
  goalAreaDepth: 5.5,
  goalAreaWidth: 18.32,
  penaltySpot: 11,
  goalWidth: 7.32,
  goalDepth: 2,
} as const;
