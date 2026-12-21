import { useVideoConfig } from 'remotion';

import { BROADCAST_FONT } from '../tactical/fonts';

// "AI Illustration" (or the shot's own wording) in the top-right corner of
// one shot only — never on stock footage or diagrams, which aren't AI.
export const AiBadge: React.FC<{ label: string }> = ({ label }) => {
  const { width, height } = useVideoConfig();
  const u = Math.min(width, height) / 1080;
  return (
    <div
      style={{
        position: 'absolute',
        top: 40 * u,
        right: 48 * u,
        padding: `${6 * u}px ${14 * u}px`,
        borderRadius: 6 * u,
        background: 'rgba(13,17,23,0.7)',
        border: `${1.5 * u}px solid rgba(244,246,248,0.35)`,
        color: '#F4F6F8',
        opacity: 0.8,
        fontFamily: BROADCAST_FONT,
        fontWeight: 600,
        fontSize: 24 * u,
        letterSpacing: 0.5,
      }}
    >
      {label}
    </div>
  );
};
