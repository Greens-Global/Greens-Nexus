// The section look Tasks Home and the Tickets desk share (12/12/2026, Neil:
// "the sections are kind of blending in" - then "make it feel planned
// together"). One place, so the two modules never drift apart.
import { FS } from './typeScale';

/** The line under a section's title: a darker hairline than the rows' own,
 *  so where one section ends and the next begins reads at a glance - still a
 *  hairline, never a box, a band or a colored bar. */
export const SECTION_RULE = '1px solid color-mix(in srgb, var(--nx-ink) 28%, transparent)';
/** The section title's size: one step up the scale from the rows under it. */
export const SECTION_TITLE = FS.section;
/** The space between two sections: room, not a box, is what parts them. */
export const SECTION_GAP = 56;
