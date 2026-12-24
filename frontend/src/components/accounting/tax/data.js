// Accounting > Tax Returns: what the screens read. Every figure comes through
// the accounting proxy like any other statement (routers/accounting.py, with
// the caller's entity access); what is kept beside the books comes in one
// answer (GET /accounting/tax-returns). Nothing here writes to Intacct.
import { fetchStatement, pnlByEntity } from '../reportModel';
import { BOOK_WORDS, FORMS, savedMaps } from './engine';
import { closedMonths, monthsOf, yearRange } from './project';

/** Entities whose return is a company's own: a main code, not a person, not one that files nothing here. */
export const mainEntities = (entities) => (entities || []).filter((e) => !e.parent_code && e.code && !/^H/i.test(e.code) && e.is_active !== false);
export const isCompany = (profile) => !['person', 'none'].includes(profile?.form || '');
export const ready = (profile) => !!FORMS[profile?.form] && !!BOOK_WORDS[profile?.book];
export const cleanName = (name) => String(name || '').replace(/\.$/, '').replace(/,?\s*(LLC|Inc|LP)\.?$/i, (m, s) => (/^llc$/i.test(s) ? ', LLC' : /^inc$/i.test(s) ? ', Inc.' : ', LP')).trim();

/** The tax years on offer: the one still running and the two before it. Not further back: six companies' Intacct books begin in January 2024, and half a year reads like a whole one. */
export const yearsOf = (today) => { const y = Number(today.slice(0, 4)); return [y - 2, y - 1, y]; };
/** A company's year is still running on `today` (its own year end counts). */
export const running = (year, profile, today) => yearRange(year, profile?.yearEnd).to >= today;

const conf = (code, book) => ({ report: 'pnl', entities: code ? [code] : [], dims: {}, accounts: [], book });

/**
 * The list's figures in as few reads as there are books: one by-entity income
 * statement per book for the calendar year; a company with its own year end is
 * read by itself. -> Map code -> sections, and the codes that could not be read.
 */
export async function readYear(api, year, profiles) {
  const out = new Map(); const failed = [];
  const plain = profiles.filter((p) => ready(p) && !p.yearEnd);
  const own = profiles.filter((p) => ready(p) && p.yearEnd);
  const books = [...new Set(plain.map((p) => p.book))];
  await Promise.all([
    ...books.map(async (book) => {
      const mine = plain.filter((p) => p.book === book);
      try {
        const { byEntity } = await pnlByEntity(api, conf('', book), yearRange(year), book);
        mine.forEach((p) => out.set(p.entity, byEntity.get(p.entity) || []));
      } catch { failed.push(...mine.map((p) => p.entity)); }
    }),
    ...own.map(async (p) => {
      try { out.set(p.entity, (await fetchStatement(api, conf(p.entity, p.book), yearRange(year, p.yearEnd), p.book))?.sections || []); } catch { failed.push(p.entity); }
    }),
  ]);
  return { byEntity: out, failed };
}

/** One finished year of one company, as the books have it: { pl, bs, from, to } with the balance sheet on the last day. */
export async function readReturnYear(api, profile, year) {
  const { from, to } = yearRange(year, profile.yearEnd);
  const c = conf(profile.entity, profile.book);
  const [pl, bs] = await Promise.all([
    fetchStatement(api, c, { from, to }, profile.book),
    profile.form !== 'ca_568' ? fetchStatement(api, { ...c, report: 'balance-sheet' }, { asof: to }, profile.book).catch(() => null) : null,
  ]);
  return { pl: pl?.sections || [], bs: bs?.sections || null, from, to };
}
/** A year still running and the one before it, month by month: { rows, months, closed, from, to }, for `projectReturn`. */
export async function readMonths(api, profile, year, today) {
  const months = monthsOf(year, profile.yearEnd);
  const { from, to } = yearRange(year, profile.yearEnd);
  const data = await api.getAccountingBuckets({ from: `${Number(from.slice(0, 4)) - 1}${from.slice(4)}`, to, by: 'month', book: profile.book, location: profile.entity });
  return { rows: data?.rows || [], months, closed: closedMonths(months, today), from, to };
}
/** Every company's running year, a few at a time so the ledger is never asked for thirty at once; `onOne(code, read | null)` as each comes in. */
export async function readRunning(api, year, profiles, today, onOne, alive = () => true) {
  const queue = profiles.filter(ready);
  const next = async () => {
    for (let p = queue.shift(); p && alive(); p = queue.shift()) {
      let read = null;
      try { read = await readMonths(api, p, year, today); } catch { /* the row says it could not be read */ }
      if (alive()) onOne(p.entity, read);
    }
  };
  await Promise.all(Array.from({ length: 4 }, next));
}
export const mapsFor = (lines, profile) => savedMaps((lines || []).filter((l) => l.form === profile.form), profile.entity);
