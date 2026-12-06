import { loadFont } from '@remotion/fonts';
import { AbsoluteFill, continueRender, delayRender, staticFile } from 'remotion';

type Props = {
  text: string;
};

const FONT_FAMILY = 'Bebas Neue';

// Same font as render-ffmpeg's label (shorts-916 and finished reels), copied
// into this package's assets/fonts so render.ts stages it like Inter.
const waitForFont = delayRender('Loading Bebas Neue for the label');
loadFont({ family: FONT_FAMILY, url: staticFile('fonts/BebasNeue-Regular.ttf') })
  .then(() => continueRender(waitForFont))
  .catch((err) => {
    console.error('Watermark: failed to load Bebas Neue', err);
    continueRender(waitForFont);
  });

// Top-left on every frame, styled like render-ffmpeg's drawtext label
// (46 px Bebas, white on a 45% black box), so a reel's label looks the same
// whichever engine rendered it (France Aujourd'hui, 2026-12-06).
export const Watermark: React.FC<Props> = ({ text }) => (
  <AbsoluteFill>
    <div
      style={{
        position: 'absolute',
        top: 46,
        left: 26,
        padding: '6px 14px 2px',
        background: 'rgba(0,0,0,0.45)',
        fontFamily: FONT_FAMILY,
        fontSize: 46,
        lineHeight: 1.1,
        color: 'white',
        whiteSpace: 'nowrap',
      }}
    >
      {text}
    </div>
  </AbsoluteFill>
);
