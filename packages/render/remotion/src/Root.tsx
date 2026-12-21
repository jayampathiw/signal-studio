import { Composition } from 'remotion';

import { CarouselSlide } from './compositions/carousel/CarouselSlide';
import {
  CaseFile,
  totalCaseFileFrames,
  type CaseFileProps,
} from './compositions/case-file/CaseFile';
import {
  ClipsOverlay,
  totalClipsOverlayFrames,
  type ClipsOverlayProps,
} from './compositions/clips-overlay/ClipsOverlay';
import {
  Compilation,
  totalCompilationFrames,
  type CompilationProps,
} from './compositions/compilation/Compilation';
import { NewsCard } from './compositions/NewsCard';
import {
  TacticalPitchClip,
  type TacticalPitchClipProps,
} from './compositions/tactical/TacticalPitchClip';

// Track F: a standalone tactical clip (16:9 and 9:16), length from its props.
const tacticalMetadata = async ({ props }: { props: Record<string, unknown> }) => ({
  durationInFrames: Math.max(
    1,
    Math.round(((props as TacticalPitchClipProps).durationSecs ?? 5) * 30),
  ),
});
const TACTICAL_SAMPLE: TacticalPitchClipProps = {
  durationSecs: 3,
  payload: {
    kind: 'tacticalPitch',
    orientation: 'auto',
    teams: {
      home: { color: '#C8102E', textColor: '#FFFFFF' },
      away: { color: '#111111', textColor: '#FFFFFF' },
    },
    players: [
      {
        id: 'p8',
        team: 'home',
        number: 8,
        label: 'Gerrard',
        path: [
          [0, 60, 30],
          [2.5, 88, 36],
        ],
      },
    ],
    ball: {
      path: [
        [0, 55, 20],
        [1.2, 80, 34],
        [2.5, 99, 34],
      ],
    },
    arrows: [{ from: [70, 20], to: [88, 34], at: 1, drawSec: 0.6, style: 'pass' }],
    zones: [],
    labels: [],
  },
};

// Register all Remotion compositions here.
// Each composition corresponds to one content format / template.
export const RemotionRoot: React.FC = () => (
  <>
    <Composition
      id="TacticalPitch"
      component={TacticalPitchClip}
      fps={30}
      width={1920}
      height={1080}
      calculateMetadata={tacticalMetadata}
      defaultProps={TACTICAL_SAMPLE}
    />
    <Composition
      id="TacticalPitchVertical"
      component={TacticalPitchClip}
      fps={30}
      width={1080}
      height={1920}
      calculateMetadata={tacticalMetadata}
      defaultProps={TACTICAL_SAMPLE}
    />
    <Composition
      id="NewsCard"
      component={NewsCard}
      durationInFrames={150}
      fps={30}
      width={1080}
      height={1920}
      defaultProps={{
        headline: 'Placeholder headline',
        source: 'Source Name',
        imageUrl: '',
        watermarkUrl: '',
      }}
    />
    <Composition
      id="CaseFile"
      component={CaseFile}
      fps={30}
      width={1920}
      height={1080}
      // Episode length varies per case — derive total frames from the scenes
      // passed in at render time instead of a fixed durationInFrames.
      calculateMetadata={async ({ props }) => ({
        durationInFrames: totalCaseFileFrames(
          (props as CaseFileProps).scenes ?? [],
          30,
          (props as CaseFileProps).caseMeta?.showOutro ?? true,
        ),
      })}
      defaultProps={
        {
          caseMeta: null,
          watermarkUrl: '',
          scenes: [],
        } satisfies CaseFileProps
      }
    />
    <Composition
      id="CaseFileVertical"
      component={CaseFile}
      fps={30}
      width={1080}
      height={1920}
      calculateMetadata={async ({ props }) => ({
        durationInFrames: totalCaseFileFrames(
          (props as CaseFileProps).scenes ?? [],
          30,
          (props as CaseFileProps).caseMeta?.showOutro ?? true,
        ),
      })}
      defaultProps={
        {
          caseMeta: null,
          watermarkUrl: '',
          scenes: [],
        } satisfies CaseFileProps
      }
    />
    <Composition
      id="CarouselSlide"
      component={CarouselSlide}
      durationInFrames={1}
      fps={30}
      width={1080}
      height={1350}
      defaultProps={{
        slideNumber: 1,
        totalSlides: 7,
        headline: 'Placeholder headline',
        body: '',
        watermarkUrl: '',
        showFolder: false,
      }}
    />
    <Composition
      id="ClipsOverlay"
      component={ClipsOverlay}
      fps={30}
      width={1080}
      height={1920}
      // Variable length: total shot screen-time + end-card duration.
      calculateMetadata={async ({ props }) => ({
        durationInFrames: totalClipsOverlayFrames(props as ClipsOverlayProps, 30),
      })}
      defaultProps={
        {
          scenes: [],
          musicGainDb: -18,
          musicDuck: true,
          musicFadeOutSecs: 1.5,
        } satisfies ClipsOverlayProps
      }
    />
    <Composition
      id="Compilation"
      component={Compilation}
      fps={30}
      width={1080}
      height={1920}
      // Variable length: sum of crossfade-adjusted episode spans + end card.
      calculateMetadata={async ({ props }) => ({
        durationInFrames: totalCompilationFrames(props as CompilationProps, 30),
      })}
      defaultProps={
        {
          scenes: [],
          musicGainDb: -18,
          musicDuck: true,
          musicFadeOutSecs: 1.5,
        } satisfies CompilationProps
      }
    />
    {/* Add: DocumentaryScene, ReelTemplate, etc. as built */}
  </>
);
