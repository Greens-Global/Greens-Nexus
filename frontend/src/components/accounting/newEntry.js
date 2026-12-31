import { money } from './entryEditor/entryModel';

/** A draft or a post was made from the top bar: the lists that show entries read again. */
export const ENTRIES_CHANGED = 'nexus:journal-entries-changed';

/** An unfinished entry in one line: how it stands, how much, which day. */
export const draftWords = (d, fmtDate) => `${d.state === 'check' ? 'Check it in Intacct' : d.state === 'posting' ? 'Being posted to Intacct now' : 'Your draft, not posted'}, ${money(d.cents)} on ${fmtDate(d.date)}`;
