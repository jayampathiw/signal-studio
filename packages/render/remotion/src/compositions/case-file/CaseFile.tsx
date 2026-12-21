import type { CaptionWord, HighlightBox, ZoomRegion } from '@signal-studio/types/timeline';
import { AbsoluteFill, Audio, Img, Sequence, useVideoConfig } from 'remotion';

import { CaptionLayer } from './CaptionLayer';
import { StockVideo } from './StockVideo';
import { TitleOverlay } from './TitleOverlay';
import { resolveAsset } from '../resolve-asset';
import { AnimatedCounter, type CounterVisual } from './charts/AnimatedCounter';
import { BarChart, type BarChartVisual } from './charts/BarChart';
import { MechanismScene, type MechanismVisual } from './charts/MechanismScene';
import { PointerCard, type PointerCardVisual } from './charts/PointerCard';
import { ResolutionScene, type ResolutionVisual } from './charts/ResolutionScene';
import { SpeechBubbles, type SpeechBubblesVisual } from './charts/SpeechBubbles';
import { WaveformOverlay } from './charts/WaveformOverlay';
import { DocumentHighlight } from './DocumentHighlight';
import { EndScreen, SkinOutro } from './EndScreen';
import { IntroOutroCard } from './IntroOutroCard';
import { AiBadge } from './AiBadge';
import { getPalette, PALETTE, type Skin } from './palette';
import { PaletteContext } from './palette-context';
import { LowerThird } from '../tactical/LowerThird';
import { Scorebug } from '../tactical/Scorebug';
import { TacticalPitch } from '../tactical/TacticalPitch';
import type { MotionKind } from '@signal-studio/core/motion';
import type { ScorebugT, TacticalPitchPayloadT } from '@signal-studio/core/schemas';

export const OUTRO_FRAMES = 75; // 2.5s @ 30fps
const FULL_PAGE: ZoomRegion = { x: 0, y: 0, width: 1, height: 1 };
const isVideoAsset = (url: string) => /\.(mp4|mov|webm|m4v)$/i.test(url);

type SceneVisual =
  | TacticalPitchPayloadT
  | CounterVisual
  | BarChartVisual
  | MechanismVisual
  | ResolutionVisual
  | SpeechBubblesVisual
  | PointerCardVisual;

export type CaseFileScene = {
  id: string;
  durationSecs: number;
  imageUrl?: string;
  captionText?: string;
  highlights?: HighlightBox[] | null;
  zoomFrom?: ZoomRegion | null;
  zoomTo?: ZoomRegion | null;
  visual?: SceneVisual | null;
  waveformOverlay?: boolean; // overlay an animated waveform graphic on a stock-video scene
  words?: CaptionWord[] | null; // per-word timing for the Highlighter Sweep caption style
  narrationUrl?: string;
  // Shot 1's title (`overlay_text`), scene-relative seconds.
  overlay?: { text: string; inSec: number; outSec: number } | null;
  // The scene's clip ends this many seconds in; hold its last frame after.
  sourceDurationSec?: number | null;
  // Track F: pinned overlays (outside the zoom layer) and a still's Ken Burns.
  aiLabel?: string | null;
  scorebug?: ScorebugT | null;
  lowerThird?: { title: string; subtitle?: string; fromSec?: number; toSec?: number } | null;
  motion?: MotionKind | null;
};

export type CaseFileProps = {
  caseMeta?: {
    caseId: string;
    sourceCitation?: string;
    specimen?: boolean;
    showOutro?: boolean;
    autoZoom?: boolean;
  } | null;
  watermarkUrl?: string;
  // Track F: false leaves spoken captions out (a 16:9 documentary ships them
  // as an .srt); default true.
  burnCaptions?: boolean;
  // Track F: the look (palette, outro), the outro/end-screen wordmark, and
  // how long the 16:9 end screen holds clean zones for YouTube's elements.
  skin?: Skin | null;
  wordmark?: string | null;
  endScreenSecs?: number | null;
  scenes: CaseFileScene[];
};

// `opening`: the video's first scene, drawn in full from frame 0 (no fade-in).
function renderVisual(visual: SceneVisual, opening: boolean) {
  switch (visual.kind) {
    case 'counter':
      return <AnimatedCounter visual={visual} opening={opening} />;
    case 'barChart':
      return (
        <AbsoluteFill
          style={{
            backgroundColor: PALETTE.background,
            justifyContent: 'center',
            alignItems: 'center',
          }}
        >
          <BarChart visual={visual} />
        </AbsoluteFill>
      );
    case 'mechanism':
      return <MechanismScene visual={visual} opening={opening} />;
    case 'resolution':
      return <ResolutionScene visual={visual} opening={opening} />;
    case 'speechBubbles':
      return <SpeechBubbles visual={visual} opening={opening} />;
    case 'pointerCard':
      return <PointerCard visual={visual} opening={opening} />;
    case 'tacticalPitch':
      return <TacticalPitch payload={visual} />;
  }
}

// Scene sequencer for the locked content structure: hook -> evidence reveal ->
// narration body -> mechanism -> resolution. Scene order/content encodes that
// structure at authoring time (case.json) — this component just lays each scene
// out on the timeline in order, it doesn't enforce the beat structure itself.
//
// A scene renders either a document (imageUrl/highlight/zoom) or a `visual` (a
// data-viz chart/graphic — counter, bar chart, mechanism, resolution). Document
// continuity: a document scene with no imageUrl of its own carries forward the
// previous *document* scene's image (never renders blank; visual scenes don't
// interrupt this), and a scene with no explicit zoomFrom picks up where the
// previous scene's camera move on the same document left off.
export const CaseFile: React.FC<CaseFileProps> = ({
  scenes,
  watermarkUrl,
  caseMeta,
  burnCaptions = true,
  skin,
  wordmark,
  endScreenSecs,
}) => {
  const { fps, width, height } = useVideoConfig();
  const palette = getPalette(skin);
  const football = skin === 'football-archive';
  // Data Visualization format drops the outro brand card — feedback found a static
  // card disrupts pacing on a short-form (55-65s) video; source citation moves to
  // the video description instead (register-case.mjs already reads case.json's
  // sourceCitation independently of what's shown on screen). Documentary/Case-File
  // keeps the outro by default.
  const showOutro = caseMeta?.showOutro ?? true;

  let cursor = 0;
  let lastImageUrl = '';
  let lastZoomTo: ZoomRegion = FULL_PAGE;
  const placedScenes = scenes.map((scene) => {
    const durationInFrames = Math.max(1, Math.round(scene.durationSecs * fps));
    const from = cursor;
    cursor += durationInFrames;

    if (scene.visual) {
      return {
        scene,
        from,
        durationInFrames,
        imageUrl: '',
        zoomFrom: FULL_PAGE,
        zoomTo: FULL_PAGE,
      };
    }

    const imageUrl = scene.imageUrl || lastImageUrl;
    const sameDocument = imageUrl === lastImageUrl && imageUrl !== '';
    const zoomFrom = scene.zoomFrom ?? (sameDocument ? lastZoomTo : FULL_PAGE);
    const zoomTo = scene.zoomTo ?? zoomFrom;
    lastImageUrl = imageUrl;
    lastZoomTo = zoomTo;

    return { scene, imageUrl, zoomFrom, zoomTo, from, durationInFrames };
  });
  const outroFrom = cursor;

  const totalFrames = outroFrom + (showOutro ? OUTRO_FRAMES : 0);
  const endFrames =
    football && width > height ? Math.min(Math.round((endScreenSecs ?? 0) * fps), totalFrames) : 0;

  // The skin's background under everything, so nothing can show the default black.
  return (
    <PaletteContext.Provider value={palette}>
      <AbsoluteFill style={{ backgroundColor: palette.background }}>
        {placedScenes.map(({ scene, imageUrl, zoomFrom, zoomTo, from, durationInFrames }) => (
          <Sequence key={scene.id} from={from} durationInFrames={durationInFrames}>
            {scene.visual ? (
              renderVisual(scene.visual, from === 0)
            ) : isVideoAsset(imageUrl) ? (
              <StockVideo videoUrl={imageUrl} holdFromSec={scene.sourceDurationSec ?? undefined}>
                {scene.waveformOverlay && <WaveformOverlay />}
              </StockVideo>
            ) : (
              <DocumentHighlight
                imageUrl={imageUrl}
                highlights={scene.highlights}
                zoomFrom={zoomFrom}
                zoomTo={zoomTo}
                autoZoom={
                  caseMeta?.autoZoom === true && !scene.zoomFrom && !scene.zoomTo && !scene.motion
                }
                motion={!scene.zoomFrom && !scene.zoomTo ? scene.motion : undefined}
                opening={from === 0}
              />
            )}
            {scene.scorebug &&
              !(scene.visual?.kind === 'tacticalPitch' && scene.visual.scorebug) && (
                <Scorebug scorebug={scene.scorebug} />
              )}
            {scene.lowerThird && <LowerThird {...scene.lowerThird} />}
            {scene.aiLabel && <AiBadge label={scene.aiLabel} />}
            {burnCaptions && (
              <CaptionLayer text={scene.captionText} words={scene.words} plate={!scene.visual} />
            )}
            {scene.overlay && <TitleOverlay {...scene.overlay} />}
            {scene.narrationUrl && <Audio src={resolveAsset(scene.narrationUrl)} />}
          </Sequence>
        ))}

        {showOutro && (
          <Sequence from={outroFrom} durationInFrames={OUTRO_FRAMES}>
            {football ? <SkinOutro wordmark={wordmark ?? undefined} /> : <IntroOutroCard />}
          </Sequence>
        )}

        {endFrames > 0 && (
          <Sequence from={totalFrames - endFrames} durationInFrames={endFrames}>
            <EndScreen wordmark={wordmark ?? undefined} />
          </Sequence>
        )}

        {watermarkUrl && (
          <Img
            src={resolveAsset(watermarkUrl)}
            style={{ position: 'absolute', bottom: 32, right: 32, width: 160, opacity: 0.9 }}
          />
        )}
        {caseMeta?.specimen && (
          <div
            style={{
              position: 'absolute',
              top: 24,
              left: '50%',
              transform: 'translateX(-50%)',
              background: palette.highlight,
              color: palette.background,
              fontWeight: 700,
              fontSize: 20,
              letterSpacing: 1.5,
              padding: '8px 20px',
              borderRadius: 6,
            }}
          >
            SPECIMEN — NOT A REAL CASE
          </div>
        )}
        {caseMeta?.sourceCitation && (
          <div
            style={{
              position: 'absolute',
              bottom: 16,
              left: 32,
              color: 'rgba(244,239,230,0.6)',
              fontSize: 16,
            }}
          >
            {caseMeta.sourceCitation}
          </div>
        )}
      </AbsoluteFill>
    </PaletteContext.Provider>
  );
};

export function totalCaseFileFrames(
  scenes: CaseFileScene[],
  fps: number,
  showOutro = true,
): number {
  const scenesFrames = scenes.reduce(
    (sum, s) => sum + Math.max(1, Math.round(s.durationSecs * fps)),
    0,
  );
  return (showOutro ? OUTRO_FRAMES : 0) + scenesFrames;
}
