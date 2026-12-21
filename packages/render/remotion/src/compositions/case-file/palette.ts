// The Policy File — locked brand palette (temp/the-policy-file-brand-assets/policy-file-brand-documentation.md §4).
// Do not add new colors here without updating that doc — the highlight yellow especially
// is reserved for the "evidence found" moment only, never a generic accent.
export const PALETTE = {
  background: '#1E3A5F',
  backgroundShadow: '#16283D',
  highlight: '#E8B923',
  bodyLine: '#2E4A66',
  folderTanTop: '#D4B483',
  folderTanBottom: '#B8935A',
  paper: '#F4EFE6',
  taglineGold: '#C9A66B',
  supportingText: '#8A93A0',
} as const;

export const TAGLINE = 'WHERE THE FINE PRINT GETS READ.';

// Track F — the `football-archive` documentary skin: deep slate and crisp
// off-white with turf, amber and signal-red accents (no muddy sepia). Same
// keys as PALETTE so every case-file component can take either; the folder
// tans only appear on the default outro. The slate is #1A202A rather than
// the brief's #0D1117: that one reads as black to QA's blackdetect (a dark
// chart or the end screen would fail the job as "missing asset").
export const FOOTBALL_ARCHIVE_PALETTE = {
  background: '#1A202A',
  backgroundShadow: '#232A36',
  highlight: '#F59E0B',
  bodyLine: '#3A4350',
  folderTanTop: '#30363D',
  folderTanBottom: '#21262D',
  paper: '#F4F6F8',
  taglineGold: '#1DB954',
  supportingText: '#8B949E',
  turf: '#1DB954',
  signal: '#E63946',
} as const;

export type Palette = { [K in keyof typeof PALETTE]: string } & { turf?: string; signal?: string };

export type Skin = 'default' | 'football-archive';

export function getPalette(skin?: Skin | null): Palette {
  return skin === 'football-archive' ? FOOTBALL_ARCHIVE_PALETTE : PALETTE;
}
