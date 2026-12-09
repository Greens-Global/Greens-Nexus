// What was received on a deal, worked out once for the preview, the PDF and
// the Excel file: each package and what was done with it, the seller's own
// income and expense lines as printed, and every figure a person kept with
// the place in the files that says so. Values stay numbers here; the words
// and the number formats are the reader's.
import { FACT_DEFS, READERS, keptWords, normalizeReading, ourReaderOf } from '../engine/reading';

/** What was done with a package, in words. */
function doneWords(p) {
  const rs = p.readings || [];
  const kept = rs.find((r) => r.status === 'kept');
  if (kept) return `Kept ${keptWords(kept.kept)}${kept.decidedByName ? ` - ${kept.decidedByName}` : ''}`;
  if (rs.some((r) => r.status === 'draft')) return 'Read, not gone through yet';
  return rs.length ? 'Set aside' : 'Not read';
}

/**
 * `packages` is the deal's packages (newest first, readings with their data).
 *   -> null when there is none, else
 *   { packages: [{ id, name, sender, createdAt, files, ours, oursFrom, oursCame, done }],   (ours: Operations or our own books - never a seller's)
 *     seller: null | { pkgName, income: [{ label, amount, source }], expenses: [...] },
 *     kept: [{ key, label, fmt, value, source, pkgId, pkgName }], onePackage }
 */
export function receivedView(packages) {
  const list = (Array.isArray(packages) ? packages : []).filter((p) => p && !p.removedAt);
  if (!list.length) return null;
  const readings = list.flatMap((p) => (p.readings || []).map((r) => ({ ...r, pkg: p })));

  // The seller's lines: the newest reading of a seller's package that has them and was not set
  // aside. What Operations held about a facility of ours, and twelve months from our own books,
  // are never the seller's.
  const lined = readings.filter((r) => r.status !== 'set_aside' && !READERS[r.source]?.ours)
    .map((r) => ({ r, data: normalizeReading(r.data) })).find((x) => x.data.income.length || x.data.expenses.length);

  // Every figure a person kept (the newest reading wins), in the order the facts are listed.
  const found = new Map();
  for (const r of readings.filter((x) => x.status === 'kept')) {
    const data = normalizeReading(r.data);
    for (const key of (Array.isArray(r.kept?.facts) ? r.kept.facts : [])) {
      const f = data.facts.find((x) => x.key === key);
      if (!f || found.has(key)) continue;
      found.set(key, { f, pkg: r.pkg });
    }
  }
  const kept = FACT_DEFS.filter((d) => found.has(d.key)).map((d) => {
    const { f, pkg } = found.get(d.key);
    return { key: d.key, label: d.label, fmt: d.fmt, value: f.value, source: f.source || '', pkgId: pkg.id, pkgName: pkg.name };
  });

  return {
    packages: list.map((p) => {
      const mine = ourReaderOf(p);
      return {
        id: p.id, name: p.name, sender: p.sender || '', createdAt: p.createdAt, files: (p.files || []).length,
        ours: !!mine, oursFrom: mine?.sender || '', oursCame: mine?.came || '', done: doneWords(p),
      };
    }),
    seller: lined ? { pkgName: lined.r.pkg.name, income: lined.data.income, expenses: lined.data.expenses } : null,
    kept,
    onePackage: kept.length > 0 && kept.every((x) => x.pkgId === kept[0].pkgId),
  };
}
