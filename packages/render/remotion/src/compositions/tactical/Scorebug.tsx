import type { ScorebugT } from '@signal-studio/core/schemas';
import { interpolate, spring, useCurrentFrame, useVideoConfig } from 'remotion';

import { BROADCAST_FONT } from './fonts';
import { usePalette } from '../case-file/palette-context';

// A broadcast-style score pill, e.g. "PAR 0–0 FRA · 70'". Pinned to the
// frame's top-left corner, never inside a zooming layer, so a Ken Burns
// move can't push it off screen.
export const Scorebug: React.FC<{ scorebug: ScorebugT }> = ({ scorebug }) => {
  const palette = usePalette();
  const frame = useCurrentFrame();
  const { fps, width, height } = useVideoConfig();
  const u = Math.min(width, height) / 1080;
  const enter = spring({ frame, fps, config: { damping: 200 }, durationInFrames: 12 });
  const [home, away] = scorebug.score.split(/\s*[-–]\s*/);
  const bar = (colour: string | undefined) => (
    <div style={{ width: 8 * u, alignSelf: 'stretch', background: colour ?? palette.turf }} />
  );
  const cell = { padding: `${10 * u}px ${16 * u}px` };
  return (
    <div
      style={{
        position: 'absolute',
        top: 40 * u,
        left: 48 * u,
        display: 'flex',
        alignItems: 'center',
        borderRadius: 10 * u,
        overflow: 'hidden',
        background: 'rgba(13,17,23,0.88)',
        boxShadow: `0 ${4 * u}px ${16 * u}px rgba(0,0,0,0.45)`,
        fontFamily: BROADCAST_FONT,
        fontWeight: 700,
        fontSize: 34 * u,
        letterSpacing: 1,
        color: palette.paper,
        opacity: enter,
        transform: `translateY(${interpolate(enter, [0, 1], [-20 * u, 0])}px)`,
      }}
    >
      {bar(scorebug.homeColor)}
      <span style={cell}>{scorebug.home}</span>
      <span style={{ ...cell, background: palette.paper, color: palette.background }}>
        {home}–{away}
      </span>
      <span style={cell}>{scorebug.away}</span>
      {bar(scorebug.awayColor)}
      {scorebug.minute && (
        <span style={{ ...cell, color: palette.highlight, fontWeight: 600 }}>
          {scorebug.minute}
        </span>
      )}
    </div>
  );
};
