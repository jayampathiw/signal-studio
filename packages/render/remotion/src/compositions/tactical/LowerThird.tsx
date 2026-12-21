import { Easing, interpolate, useCurrentFrame, useVideoConfig } from 'remotion';

import { BROADCAST_FONT } from './fonts';
import { usePalette } from '../case-file/palette-context';

const SLIDE_SEC = 0.4;

// A name card (person, club, date) that slides in from the left at `fromSec`
// and out before `toSec` (scene-relative; by default 0.5 s in, for ~4.5 s).
export const LowerThird: React.FC<{
  title: string;
  subtitle?: string;
  fromSec?: number;
  toSec?: number;
}> = ({ title, subtitle, fromSec = 0.5, toSec }) => {
  const palette = usePalette();
  const frame = useCurrentFrame();
  const { fps, width, height, durationInFrames } = useVideoConfig();
  const u = Math.min(width, height) / 1080;
  const t = frame / fps;
  const end = Math.min(toSec ?? fromSec + 4.5, durationInFrames / fps - 0.2);
  const ease = {
    easing: Easing.inOut(Easing.cubic),
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  } as const;
  const shown = Math.min(
    interpolate(t, [fromSec, fromSec + SLIDE_SEC], [0, 1], ease),
    interpolate(t, [end - SLIDE_SEC, end], [1, 0], ease),
  );
  if (shown <= 0) return null;
  return (
    <div
      style={{
        position: 'absolute',
        left: 48 * u,
        bottom: (height > width ? 360 : 120) * u,
        transform: `translateX(${(shown - 1) * 120 * u}px)`,
        opacity: shown,
        display: 'flex',
        fontFamily: BROADCAST_FONT,
      }}
    >
      <div style={{ width: 10 * u, background: palette.turf ?? palette.highlight }} />
      <div
        style={{
          background: 'rgba(13,17,23,0.9)',
          padding: `${14 * u}px ${28 * u}px`,
          color: palette.paper,
        }}
      >
        <div style={{ fontSize: 46 * u, fontWeight: 700, lineHeight: 1.1 }}>{title}</div>
        {subtitle && (
          <div
            style={{
              fontSize: 30 * u,
              fontWeight: 500,
              color: palette.supportingText,
              marginTop: 4 * u,
            }}
          >
            {subtitle}
          </div>
        )}
      </div>
    </div>
  );
};
