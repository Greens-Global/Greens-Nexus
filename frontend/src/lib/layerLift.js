import { createContext } from 'react';

// LayerLift: a screen that sits in a high fixed layer of its own (Workday's
// signing screen, z 4000) provides how far to lift, and every Modal and
// AnchoredMenu opened inside it - however deep, through portals too - adds it
// to its own z. One rule for the whole subtree, so a new popup cannot be left
// underneath (12/16/2026: the phone consent sheet opened at z 1450 behind the
// signing screen and nobody could tick I Agree to sign a Time Sheet).
export const LayerLift = createContext(0);
