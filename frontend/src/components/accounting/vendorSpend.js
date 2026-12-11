import { formatDate } from '../../lib/datetime';
import { bucketLabel, fetchBuckets, iso, monthKeys, parse, sortKeys } from './reportModel';

// Accounting -> Reports -> Spend by Vendor (Charmi, 10/27 triage item 17:
// "There should be an ability to pull a report be vendor name"). One heading
// per vendor - its number and name - with what it was paid for underneath:
// every cost of sales and expense account the vendor's lines posted to, by
// period, and a Total. Every account amount opens the lines behind it (that
// vendor, that account, that period); the Vendors button and Filters narrow
// the vendors by name or number. Read only, from the ledger synced into
// Nexus Accounting - nothing here writes anywhere.
//
// The accounting app sums by ONE dimension per read, so a run of periods is
// one vendor read per period (at most SPEND_MAX_COLUMNS of them, a few at a
// time). Loaded on first use (reportModel runReport).

/** The income statement sections that count as spend: cost of sales and expenses. */
export const SPEND_SECTIONS = ['cogs', 'expense', 'other_expense'];
/** Most period columns one run reads (one ledger read each). */
export const SPEND_MAX_COLUMNS = 24;
const AT_ONCE = 4;
// What the lines opened from a vendor's total or an account under No Vendor
// hold beside the figure (LedgerSearch shows it over the lines).
export const VENDOR_CAPTION = 'Every line with this vendor in the period, on every account. Its spend is the lines on cost of sales and expense accounts - the bills\' other side (Accounts Payable) and the payments are listed here too.';
export const NO_VENDOR_CAPTION = 'Every line on this account in the period. No Vendor counts the ones with the Vendor column empty.';
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const endOfMonth = (y, m) => new Date(y, m + 1, 0);

/**
 * The period columns of [from, to] for a layout, latest first like every
 * period column on Reports: [{ key, from, to, label }]. `total` is one column.
 * Each window is cut to [from, to] (a Year-to-Date's year ends today).
 */
export function spendPeriods(from, to, mode) {
  if (mode !== 'month' && mode !== 'quarter' && mode !== 'year') return [{ key: 'cur', from, to, label: `${formatDate(from)} - ${formatDate(to)}` }];
  const span = mode === 'month' ? 1 : mode === 'quarter' ? 3 : 12;
  const starts = [...new Set(monthKeys(from, to).map((k) => {
    const d = parse(k);
    const m = mode === 'month' ? d.getMonth() : mode === 'quarter' ? Math.floor(d.getMonth() / 3) * 3 : 0;
    return iso(new Date(d.getFullYear(), m, 1));
  }))];
  return sortKeys(mode, starts).map((key) => {
    const d = parse(key);
    const end = iso(endOfMonth(d.getFullYear(), d.getMonth() + span - 1));
    return { key, from: key < from ? from : key, to: end > to ? to : end, label: bucketLabel(mode, key) };
  });
}

/**
 * The report from one vendor read per period (`reads[i]` = the buckets
 * answer for `periods[i]`: { rows: [{ account_no, title, section, bucket,
 * debit, credit }], labels: { code: name } }). `picked`: vendor codes the
 * filter holds (a stray bucket outside them never adds in).
 * Returns { columns, rows, summary, notes, labelHead, startFolded }.
 */
export function spendLayout(reads, periods, { book = 'accrual', picked = [] } = {}) {
  const n = periods.length;
  const keep = picked.length ? new Set(picked) : null;
  const labels = {};
  const vendors = new Map();   // code ('' = no vendor) -> { code, accounts: Map }
  reads.forEach((d, i) => {
    Object.assign(labels, d?.labels || {});
    (d?.rows || []).forEach((r) => {
      if (!SPEND_SECTIONS.includes(r.section)) return;
      const code = r.bucket || '';
      if (keep && code && !keep.has(code)) return;
      const amount = round2((Number(r.debit) || 0) - (Number(r.credit) || 0));
      if (!amount) return;
      const v = vendors.get(code) || { code, accounts: new Map() };
      const key = r.account_no || `~${r.title}`;
      const a = v.accounts.get(key) || { code: r.account_no || '', title: r.title || '', values: new Array(n).fill(0) };
      a.values[i] = round2(a.values[i] + amount);
      v.accounts.set(key, a);
      vendors.set(code, v);
    });
  });
  const many = n > 1;
  const sum = (list) => list.reduce((s, x) => s + x, 0);
  const across = (v) => (many ? [...v, round2(sum(v))] : v);
  const columns = periods.map((p) => ({ key: p.key, label: p.label, type: 'amount' }));
  if (many) columns.push({ key: 'total', label: 'Total', type: 'amount', emphasis: true });
  const windows = [...periods, ...(many ? [{ from: periods[periods.length - 1].from, to: periods[0].to }] : [])];
  const nameOf = (code) => (labels[code] && labels[code] !== code ? labels[code] : '');
  const vendorLabel = (code) => (code ? [code, nameOf(code)].filter(Boolean).join(' ') : 'No Vendor');

  const list = [...vendors.values()].map((v) => {
    const accounts = [...v.accounts.values()].sort((x, y) => x.code.localeCompare(y.code, 'en-US', { numeric: true }));
    const totals = new Array(n).fill(0).map((_z, i) => round2(sum(accounts.map((a) => a.values[i]))));
    return { ...v, accounts, totals, total: round2(sum(totals)) };
  });
  // The largest spend first; lines with no vendor last.
  list.sort((a, b) => (!a.code ? 1 : !b.code ? -1 : b.total - a.total || vendorLabel(a.code).localeCompare(vendorLabel(b.code), 'en-US', { numeric: true })));

  const rows = [];
  // 12/10/2026 (Neil: "drill down everything and see how these numbers are
  // calculated"). A vendor's total opens every line with that vendor in the
  // window; the line search cannot keep to the spend accounts, so the lines
  // say so (`caption`). The lines with no vendor cannot be narrowed to: an
  // account under No Vendor opens the account's lines, saying which of them
  // it counts, and a total that adds several up shows how (`hows`).
  const partyOf = (code) => ({ kind: 'vendor', code, name: nameOf(code) || code });
  const vendorDrill = (w, code) => ({ from: w.from, to: w.to, book, party: partyOf(code), accountName: '', caption: VENDOR_CAPTION });
  const allAt = (fn) => Object.fromEntries(windows.map((w, i) => [i, fn(w, i)]).filter(([, h]) => h));
  const valueAt = (values, i) => (many ? across(values)[i] : values[i]);
  list.forEach((v) => {
    const group = `v:${v.code || '~none'}`;
    const label = vendorLabel(v.code);
    const party = v.code ? partyOf(v.code) : null;
    // A named vendor's heading and total open its lines; No Vendor's show their accounts.
    const opens = party
      ? { drills: windows.map((w) => vendorDrill(w, v.code)) }
      : { noDrill: true, hows: allAt((w, i) => {
        const value = valueAt(v.totals, i);
        if (Math.abs(value) < 0.005) return null;
        return {
          title: `No Vendor - ${columns[i].label}`,
          text: 'The lines with no vendor (payroll, journal entries) on each spend account, added together. Each account opens its lines, which list every vendor - No Vendor is the part with the Vendor column empty.',
          parts: v.accounts.map((a) => ({ label: [a.code, a.title].filter(Boolean).join(' '), value: valueAt(a.values, i), ...(a.code ? { drill: { from: w.from, to: w.to, book, account: a.code, accountName: a.title, caption: NO_VENDOR_CAPTION } } : {}) }))
            .filter((p) => Math.abs(p.value) >= 0.005),
          result: { label: 'No Vendor', value },
        };
      }) };
    rows.push({ kind: 'group', group, label, count: v.accounts.length, values: columns.map(() => ''), totals: across(v.totals), ...opens });
    v.accounts.forEach((a) => rows.push({
      kind: 'account', group, code: a.code, title: a.title, match: label, values: across(a.values),
      // That vendor's lines on that account in that column's window. Lines
      // with no vendor open the account's lines and say which of them count.
      ...(party ? { drills: windows.map((w) => ({ from: w.from, to: w.to, book, party })) }
        : a.code ? { drills: windows.map((w) => ({ from: w.from, to: w.to, book, caption: NO_VENDOR_CAPTION })) } : { noDrill: true }),
    }));
    rows.push({ kind: 'subtotal', group, label: `Total ${label}`, values: across(v.totals), ...opens });
  });
  const grand = new Array(n).fill(0).map((_z, i) => round2(sum(list.map((v) => v.totals[i]))));
  // Total Spend: every vendor's total, each opening that vendor's lines.
  const totalHows = allAt((w, i) => ({
    title: `Total Spend - ${columns[i].label}`,
    text: 'Every vendor\'s total, No Vendor included, added together. Each vendor opens its own lines.',
    parts: list.map((v) => ({ label: vendorLabel(v.code), value: valueAt(v.totals, i), ...(v.code ? { drill: vendorDrill(w, v.code) } : {}) })).filter((p) => Math.abs(p.value) >= 0.005),
    result: { label: 'Total Spend', value: valueAt(grand, i) },
  }));
  if (list.length) rows.push({ kind: 'grand', label: 'Total Spend', values: across(grand), noDrill: true, hows: totalHows });
  const named = list.filter((v) => v.code);
  const none = list.find((v) => !v.code);
  const last = windows.length - 1;
  const noneRow = none ? rows.find((r) => r.kind === 'subtotal' && r.group === 'v:~none') : null;
  const summary = [
    { label: 'Vendors', value: named.length.toLocaleString('en-US') },
    { label: 'Total Spend', amount: round2(sum(grand)), ...(totalHows[last] ? { how: totalHows[last] } : {}) },
    ...(named[0] ? [{ label: 'Largest', value: vendorLabel(named[0].code) }] : []),
    ...(none ? [{ label: 'No Vendor', amount: none.total, ...(noneRow?.hows?.[last] ? { how: noneRow.hows[last] } : {}) }] : []),
  ];
  return {
    columns, rows, summary, labelHead: 'Vendor / Account', startFolded: true,
    notes: [{
      text: 'Spend is what posted to cost of sales and expense accounts, by the vendor on each line.',
      why: 'Lines with no vendor (payroll, journal entries) are under No Vendor. Click a vendor to see its accounts, and any amount for the lines behind it.',
    }],
  };
}

/** Read and lay out Spend by Vendor for one config (see runReport). */
export async function vendorSpend(api, config, book) {
  const mode = ['month', 'quarter', 'year'].includes(config.cols) ? config.cols : 'total';
  const periods = spendPeriods(config.from, config.to, mode);
  if (periods.length > SPEND_MAX_COLUMNS) {
    throw new Error(`That is ${periods.length} columns - pick By Quarter or By Year, or a shorter period (up to ${SPEND_MAX_COLUMNS}).`);
  }
  const reads = new Array(periods.length);
  for (let i = 0; i < periods.length; i += AT_ONCE) {
    const batch = periods.slice(i, i + AT_ONCE);
    const got = await Promise.all(batch.map((p) => fetchBuckets(api, config, { from: p.from, to: p.to }, 'vendor', book)));
    got.forEach((d, j) => { reads[i + j] = d; });
  }
  const org = reads.find((d) => d?.org)?.org || '';
  const generatedAt = reads.find((d) => d?.generated_at)?.generated_at || '';
  return { org, generatedAt, mode: periods.length > 1 ? 'buckets' : 'single', pickable: [], ...spendLayout(reads, periods, { book, picked: config.dims?.vendor || [] }) };
}
