import { createContext, useContext } from 'react';

import { PALETTE, type Palette } from './palette';

// The skin's palette for everything inside a CaseFile; components outside a
// provider (and every default-skin job) get the original PALETTE.
export const PaletteContext = createContext<Palette>(PALETTE);

export const usePalette = (): Palette => useContext(PaletteContext);
