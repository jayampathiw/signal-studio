import type { TacticalPitchPayloadT } from '@signal-studio/core/schemas';

import { TacticalPitch } from './TacticalPitch';

// A tactical diagram rendered on its own (its own MP4), e.g. to cut into an
// edit by hand; the same component case-file plays as a scene.
export type TacticalPitchClipProps = { payload: TacticalPitchPayloadT; durationSecs?: number };

export const TacticalPitchClip: React.FC<TacticalPitchClipProps> = ({ payload }) => (
  <TacticalPitch payload={payload} />
);
