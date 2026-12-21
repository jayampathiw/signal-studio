import { AbsoluteFill, Freeze, OffthreadVideo, useCurrentFrame, useVideoConfig } from 'remotion';

import { usePalette } from './palette-context';
import { resolveAsset } from '../resolve-asset';

type Props = {
  videoUrl: string;
  // The clip ends before the scene does (seconds into the scene): hold its
  // last frame from there rather than show an empty frame.
  holdFromSec?: number;
  children?: React.ReactNode; // optional overlay (e.g. waveform graphic)
};

// Licensed B-roll (Pexels — free for commercial use, no attribution required) for the
// "Faceless Voiceover over Stock" format. Deliberately no Ken-Burns zoom math here
// (unlike DocumentHighlight) — that math depends on knowing the source's natural
// pixel dimensions, which is straightforward for a static image but not worth the
// complexity for a short muted B-roll clip; a plain cover-fit matches how this
// format is actually used elsewhere (unobtrusive background motion, not evidence to
// study). Muted — narration audio is a separate <Audio> track in the parent scene.
export const StockVideo: React.FC<Props> = ({ videoUrl, holdFromSec, children }) => {
  const palette = usePalette();
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const lastFrame =
    holdFromSec !== undefined ? Math.max(0, Math.floor(holdFromSec * fps) - 1) : undefined;
  const video = videoUrl && (
    <OffthreadVideo
      src={resolveAsset(videoUrl)}
      muted
      style={{ width: '100%', height: '100%', objectFit: 'cover' }}
    />
  );
  return (
    <AbsoluteFill style={{ backgroundColor: palette.background, overflow: 'hidden' }}>
      {lastFrame !== undefined && frame > lastFrame ? (
        <Freeze frame={lastFrame}>{video}</Freeze>
      ) : (
        video
      )}
      {children}
    </AbsoluteFill>
  );
};
