// Accounting > Tax Returns: what the screens read. Every figure comes through
// the accounting proxy like any other statement (routers/accounting.py, with
// the caller's entity access); what is kept beside the books comes in one
// answer (GET /accounting/tax-returns). Nothing here writes to Intacct.
import { fetchStatement, pnlByEntity } from '../reportModel';
import { BOOK_WORDS, FORMS, buildReturn, savedMaps } from './engine';
import { closedMonths, monthsOf, projectReturn, yearRange } from './project';

/** Entities whose return is a company's own: a main code, not a person, not one that files nothing here. */
export const mainEntities = (entities) => (entities || []).filter((e) => !e.parent_code && e.code && !/^H/i.test(e.code) && e.is_active !== false);
export const isCompany = (profile) => !['person', 'none'].includes(profile?.form || '');
export const ready = (profile) => !!FORMS[profile?.form] && !!BOOK_WORDS[profile?.book];
export const cleanName = (name) => String(name || '').replace(/\.$/, '').replace(/,?\s*(LLC|Inc|LP)\.?$/i, (m, s) => (/^llc$/i.test(s) ? ', LLC' : /^inc$/i.test(s) ? ', Inc.' : ', LP')).trim();

/** The tax years on offer: the one still running and the three before it. */
export const yearsOf = (today) => { const y = Number(today.slice(0, 4)); return [y - 3, y - 2, y - 1, y]; };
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

/** One finished year of one company: { pl, ret } with Schedule L on the last day. */
export async function readReturnYear(api, profile, year, maps) {
  const { from, to } = yearRange(year, profile.yearEnd);
  const c = conf(profile.entity, profile.book);
  const bsWanted = profile.form !== 'ca_568';
  const [pl, bs] = await Promise.all([
    fetchStatement(api, c, { from, to }, profile.book),
    bsWanted ? fetchStatement(api, { ...c, report: 'balance-sheet' }, { asof: to }, profile.book).catch(() => null) : null,
  ]);
  const sections = pl?.sections || [];
  return { pl: sections, ret: buildReturn(profile, sections, { bs: bs?.sections || null, maps }), from, to };
}
/** A year still running: its closed months, and what is expected of the rest. */
export async function readProjection(api, profile, year, maps, typed, today) {
  const months = monthsOf(year, profile.yearEnd);
  const { to } = yearRange(year, profile.yearEnd);
  const from = `${Number(months[0].slice(0, 4)) - 1}${months[0].slice(4)}-01`;
  const data = await api.getAccountingBuckets({ from, to, by: 'month', book: profile.book, location: profile.entity });
  const closed = closedMonths(months, today);
  const rows = data?.rows || [];
  return { rows, months, closed, from: `${months[0]}-01`, to, ...projectReturn(profile, rows, { months, closed, maps, typed }) };
}
export const mapsFor = (lines, profile) => savedMaps((lines || []).filter((l) => l.form === profile.form), profile.entity);
