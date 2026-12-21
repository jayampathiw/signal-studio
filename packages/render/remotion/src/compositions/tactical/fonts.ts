import { loadFont } from '@remotion/google-fonts/Barlow';

// A sports-broadcast sans for the football graphics; only the weights used.
export const { fontFamily: BROADCAST_FONT } = loadFont('normal', {
  weights: ['500', '600', '700'],
  subsets: ['latin', 'latin-ext'],
});
