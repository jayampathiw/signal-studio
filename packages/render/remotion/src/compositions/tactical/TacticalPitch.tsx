import type { TacticalPitchPayloadT } from '@signal-studio/core/schemas';
import { AbsoluteFill, Easing, interpolate, useCurrentFrame, useVideoConfig } from 'remotion';

import { BROADCAST_FONT } from './fonts';
import { pitchView, positionAt, windowOpacity, type Keyframe } from './geometry';
import { PitchSvg } from './PitchSvg';
import { Scorebug } from './Scorebug';

const ARROW = {
  pass: { colour: '#F4F6F8', width: 0.45, dash: undefined },
  run: { colour: '#F59E0B', width: 0.4, dash: '1.2 0.8' },
  shot: { colour: '#E63946', width: 0.6, dash: undefined },
} as const;
const TRAIL = 6;

// A 2D tactical diagram in pure SVG: eased player and ball movement, arrows
// that draw themselves, highlighted zones and callouts, on a 105 x 68 m pitch
// shown lengthways in 16:9 and rotated in 9:16. Times are seconds from the
// start of the scene.
export const TacticalPitch: React.FC<{ payload: TacticalPitchPayloadT }> = ({ payload }) => {
  const frame = useCurrentFrame();
  const { fps, width, height } = useVideoConfig();
  const t = frame / fps;
  const view = pitchView(width, height, payload.orientation);
  const u = Math.min(width, height) / 1080;

  return (
    <AbsoluteFill style={{ backgroundColor: '#0B2A1A' }}>
      <PitchSvg view={view}>
        {(payload.zones ?? []).map((z, i) => {
          const corners = [view.project(z.x, z.y), view.project(z.x + z.w, z.y + z.h)];
          const x = Math.min(corners[0][0], corners[1][0]);
          const y = Math.min(corners[0][1], corners[1][1]);
          return (
            <rect
              key={`z${i}`}
              x={x}
              y={y}
              width={Math.abs(corners[1][0] - corners[0][0])}
              height={Math.abs(corners[1][1] - corners[0][1])}
              fill={z.color ?? 'rgba(245,158,11,0.25)'}
              opacity={windowOpacity(t, z.at ?? 0, z.to)}
            />
          );
        })}
        {(payload.arrows ?? []).map((a, i) => {
          const at = a.at ?? 0;
          const progress = interpolate(t, [at, at + (a.drawSec ?? 0.6)], [0, 1], {
            easing: Easing.inOut(Easing.cubic),
            extrapolateLeft: 'clamp',
            extrapolateRight: 'clamp',
          });
          if (progress <= 0) return null;
          const style = ARROW[a.style ?? 'pass'];
          const [x0, y0] = view.project(...a.from);
          const [x1, y1] = view.project(...a.to);
          const x = x0 + (x1 - x0) * progress;
          const y = y0 + (y1 - y0) * progress;
          const angle = Math.atan2(y - y0, x - x0);
          const head = 1.6;
          const wing = (s: number) =>
            `${x - head * Math.cos(angle + s * 0.45)},${y - head * Math.sin(angle + s * 0.45)}`;
          return (
            <g key={`a${i}`}>
              <line
                x1={x0}
                y1={y0}
                x2={x}
                y2={y}
                stroke={style.colour}
                strokeWidth={style.width}
                strokeDasharray={style.dash}
                strokeLinecap="round"
              />
              <polygon points={`${x},${y} ${wing(1)} ${wing(-1)}`} fill={style.colour} />
            </g>
          );
        })}
        {payload.ball && <Ball path={payload.ball.path} t={t} project={view.project} />}
        {(payload.players ?? []).map((pl) => {
          const team = payload.teams[pl.team];
          const [x, y] = view.project(...positionAt(pl.path as Keyframe[], t));
          return (
            <g key={pl.id}>
              <circle cx={x} cy={y} r={1.7} fill={team.color} stroke="#FFFFFF" strokeWidth={0.25} />
              {pl.number !== undefined && (
                <text
                  x={x}
                  y={y}
                  fill={team.textColor ?? '#FFFFFF'}
                  fontSize={1.75}
                  fontWeight={700}
                  fontFamily={BROADCAST_FONT}
                  textAnchor="middle"
                  dominantBaseline="central"
                >
                  {pl.number}
                </text>
              )}
              {pl.label && (
                <text
                  x={x}
                  y={y + 3.2}
                  fill="#FFFFFF"
                  stroke="rgba(0,0,0,0.75)"
                  strokeWidth={0.35}
                  paintOrder="stroke"
                  fontSize={1.5}
                  fontWeight={600}
                  fontFamily={BROADCAST_FONT}
                  textAnchor="middle"
                >
                  {pl.label}
                </text>
              )}
            </g>
          );
        })}
      </PitchSvg>
      {(payload.labels ?? []).map((l, i) => {
        const opacity = windowOpacity(t, l.at ?? 0, l.to);
        return opacity > 0 ? (
          <div
            key={`l${i}`}
            style={{
              position: 'absolute',
              left: '50%',
              bottom: 56 * u,
              transform: 'translateX(-50%)',
              opacity,
              padding: `${12 * u}px ${28 * u}px`,
              borderRadius: 8 * u,
              background: 'rgba(13,17,23,0.85)',
              color: '#F4F6F8',
              fontFamily: BROADCAST_FONT,
              fontWeight: 600,
              fontSize: 40 * u,
              whiteSpace: 'nowrap',
            }}
          >
            {l.text}
          </div>
        ) : null;
      })}
      {payload.scorebug && <Scorebug scorebug={payload.scorebug} />}
    </AbsoluteFill>
  );
};

// The ball and a fading trail of where it has just been.
const Ball: React.FC<{
  path: TacticalPitchPayloadT['players'][number]['path'];
  t: number;
  project: (x: number, y: number) => [number, number];
}> = ({ path, t, project }) => (
  <g>
    {Array.from({ length: TRAIL }, (_, i) => {
      const [x, y] = project(...positionAt(path as Keyframe[], t - (i + 1) * 0.06));
      return (
        <circle key={i} cx={x} cy={y} r={0.55} fill="#FFFFFF" opacity={0.25 * (1 - i / TRAIL)} />
      );
    })}
    {(() => {
      const [x, y] = project(...positionAt(path as Keyframe[], t));
      return <circle cx={x} cy={y} r={0.8} fill="#FFFFFF" stroke="#111111" strokeWidth={0.2} />;
    })()}
  </g>
);
