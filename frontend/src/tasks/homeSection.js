// Tasks Home's section look, shared by homeWidgets, HomeUpdates and HomeView.
import { FS } from '../lib/typeScale';

/** The line under a section's title (12/12/2026, "the sections are kind of
 *  blending in"): a darker hairline than the rows' own, so where one section
 *  ends and the next begins reads at a glance - still a hairline, never a
 *  box, a band or a colored bar. Every Home title uses it: WidgetHeader, the
 *  Tasks and Updates tab strips. */
export const SECTION_RULE = '1px solid color-mix(in srgb, var(--nx-ink) 28%, transparent)';
/** The section title's size: one step up the scale from the rows under it. */
export const SECTION_TITLE = FS.section;
