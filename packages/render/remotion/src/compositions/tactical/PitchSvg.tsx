import { PITCH_LENGTH_M as L, PITCH_WIDTH_M as W } from '@signal-studio/core/schemas';

import { MARGIN_M, MARKINGS as M, type PitchView } from './geometry';

const LINE = 'rgba(255,255,255,0.85)';
const LINE_W = 0.18;
const STRIPES = 10;

// A full FIFA-proportioned pitch, drawn in metres through `view.project` so
// the same markings serve the lengthways (16:9) and rotated (9:16) views.
export const PitchSvg: React.FC<{ view: PitchView; children?: React.ReactNode }> = ({
  view,
  children,
}) => {
  const p = view.project;
  const pt = (x: number, y: number) => p(x, y).join(',');
  const poly = (pts: Array<[number, number]>, extra: React.SVGProps<SVGPolygonElement> = {}) => (
    <polygon points={pts.map(([x, y]) => pt(x, y)).join(' ')} {...extra} />
  );
  const rect = (x0: number, y0: number, x1: number, y1: number) =>
    poly(
      [
        [x0, y0],
        [x1, y0],
        [x1, y1],
        [x0, y1],
      ],
      { fill: 'none', stroke: LINE, strokeWidth: LINE_W },
    );
  const dot = (x: number, y: number, r: number) => {
    const [cx, cy] = p(x, y);
    return <circle cx={cx} cy={cy} r={r} fill={LINE} />;
  };
  const arc = (x0: number, y0: number, x1: number, y1: number, sweep: 0 | 1) => (
    <path
      d={`M ${pt(x0, y0)} A ${M.centreCircleR} ${M.centreCircleR} 0 0 ${sweep} ${pt(x1, y1)}`}
      fill="none"
      stroke={LINE}
      strokeWidth={LINE_W}
    />
  );
  const boxY0 = (W - M.penaltyWidth) / 2;
  const goalY0 = (W - M.goalAreaWidth) / 2;
  const netY0 = (W - M.goalWidth) / 2;
  // Where the penalty arc meets the box edge.
  const arcDy = Math.sqrt(M.centreCircleR ** 2 - (M.penaltyDepth - M.penaltySpot) ** 2);
  const [cx, cy] = p(L / 2, W / 2);
  const stripeW = L / STRIPES;

  return (
    <svg
      viewBox={view.viewBox}
      preserveAspectRatio="xMidYMid meet"
      style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }}
    >
      {poly(
        [
          [-MARGIN_M, -MARGIN_M],
          [L + MARGIN_M, -MARGIN_M],
          [L + MARGIN_M, W + MARGIN_M],
          [-MARGIN_M, W + MARGIN_M],
        ],
        { fill: '#14402A' },
      )}
      {Array.from({ length: STRIPES }, (_, i) =>
        poly(
          [
            [i * stripeW, 0],
            [(i + 1) * stripeW, 0],
            [(i + 1) * stripeW, W],
            [i * stripeW, W],
          ],
          { key: i, fill: i % 2 === 0 ? '#1E5631' : '#1A4C2B' },
        ),
      )}
      {rect(0, 0, L, W)}
      <line {...lineProps(p, L / 2, 0, L / 2, W)} />
      <circle cx={cx} cy={cy} r={M.centreCircleR} fill="none" stroke={LINE} strokeWidth={LINE_W} />
      {dot(L / 2, W / 2, 0.35)}
      {rect(0, boxY0, M.penaltyDepth, W - boxY0)}
      {rect(L - M.penaltyDepth, boxY0, L, W - boxY0)}
      {rect(0, goalY0, M.goalAreaDepth, W - goalY0)}
      {rect(L - M.goalAreaDepth, goalY0, L, W - goalY0)}
      {dot(M.penaltySpot, W / 2, 0.3)}
      {dot(L - M.penaltySpot, W / 2, 0.3)}
      {arc(M.penaltyDepth, W / 2 - arcDy, M.penaltyDepth, W / 2 + arcDy, 1)}
      {arc(L - M.penaltyDepth, W / 2 - arcDy, L - M.penaltyDepth, W / 2 + arcDy, 0)}
      {rect(-M.goalDepth, netY0, 0, W - netY0)}
      {rect(L, netY0, L + M.goalDepth, W - netY0)}
      {children}
    </svg>
  );
};

export function lineProps(
  p: PitchView['project'],
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): React.SVGProps<SVGLineElement> {
  const [ax, ay] = p(x0, y0);
  const [bx, by] = p(x1, y1);
  return { x1: ax, y1: ay, x2: bx, y2: by, stroke: LINE, strokeWidth: LINE_W };
}
