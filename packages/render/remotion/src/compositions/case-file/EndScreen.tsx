import { AbsoluteFill, interpolate, useCurrentFrame, useVideoConfig } from 'remotion';

import { usePalette } from './palette-context';
import { BROADCAST_FONT } from '../tactical/fonts';

// YouTube end-screen element zones on a 1920 x 1080 frame: two video cards
// (left and right) and a subscribe button between them, low in the frame.
// They stay empty — YouTube Studio places its own elements there — while the
// narration keeps playing over the episode's last 15-20 seconds.
export const END_SCREEN_ZONES = {
  videoLeft: { left: 0.06, top: 0.42, width: 0.36, height: 0.36 },
  videoRight: { left: 0.58, top: 0.42, width: 0.36, height: 0.36 },
  subscribe: { left: 0.44, top: 0.5, width: 0.12, height: 0.2 },
} as const;

export const EndScreen: React.FC<{ wordmark?: string }> = ({ wordmark }) => {
  const palette = usePalette();
  const frame = useCurrentFrame();
  const { fps, width } = useVideoConfig();
  const u = width / 1920;
  const fade = interpolate(frame, [0, fps * 0.6], [0, 1], { extrapolateRight: 'clamp' });
  return (
    <AbsoluteFill style={{ backgroundColor: palette.background, opacity: fade }}>
      {wordmark && (
        <div
          style={{
            position: 'absolute',
            top: 120 * u,
            width: '100%',
            textAlign: 'center',
            color: palette.paper,
            fontFamily: BROADCAST_FONT,
            fontWeight: 700,
            fontSize: 72 * u,
            letterSpacing: 4 * u,
          }}
        >
          {wordmark.toUpperCase()}
        </div>
      )}
      <div
        style={{
          position: 'absolute',
          top: 230 * u,
          left: '50%',
          width: 160 * u,
          height: 6 * u,
          transform: 'translateX(-50%)',
          background: palette.turf ?? palette.highlight,
        }}
      />
    </AbsoluteFill>
  );
};

// The football skin's closing card when there is no end screen (a Short):
// the channel's name on the skin's background, no Policy File folder.
export const SkinOutro: React.FC<{ wordmark?: string }> = ({ wordmark }) => {
  const palette = usePalette();
  const frame = useCurrentFrame();
  const { width, height } = useVideoConfig();
  const u = Math.min(width, height) / 1080;
  const enter = interpolate(frame, [0, 12], [0, 1], { extrapolateRight: 'clamp' });
  return (
    <AbsoluteFill
      style={{
        backgroundColor: palette.background,
        justifyContent: 'center',
        alignItems: 'center',
      }}
    >
      <div
        style={{
          opacity: enter,
          color: palette.paper,
          fontFamily: BROADCAST_FONT,
          fontWeight: 700,
          fontSize: 76 * u,
          letterSpacing: 4 * u,
          textAlign: 'center',
          padding: `0 ${60 * u}px`,
        }}
      >
        {(wordmark ?? '').toUpperCase()}
      </div>
      <div
        style={{
          marginTop: 28 * u,
          width: 160 * u * enter,
          height: 6 * u,
          background: palette.turf ?? palette.highlight,
        }}
      />
    </AbsoluteFill>
  );
};
