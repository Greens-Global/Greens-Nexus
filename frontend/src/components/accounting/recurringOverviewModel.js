// Accounting > Trackers > Recurring Overview (12/01/2026, the production
// pass): MRI and MRE on one page. The arithmetic only - every figure is added
// up from the two screens' own answers (GET /leasing/rent-roll and GET
// /accounting/mre/grid), so this page can never disagree with them.

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const monthLabel = (m) => (m ? `${MONTHS[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}` : '');
export const ENDING_SOON_DAYS = 120;

/** The entity a parcel or suite rolls up to: "15001-1" and "12027-3" read under 15001 and 12027. */
export const baseEntity = (code) => String(code || '').split('-')[0];

/** What an income source expected and received in the months already judged
 *  (the rent roll's own rule: in force, inside the lease, not still upcoming). */
export function mriToDate(row) {
  const cells = (row?.months || []).filter((c) => c && c.inForce && !c.outside && !['upcoming', 'unknown'].includes(c.status));
  return { expected: r2(cells.reduce((s, c) => s + (Number(c.expected) || 0), 0)), actual: r2(cells.reduce((s, c) => s + (Number(c.received) || 0), 0)) };
}

/** One row an entity: income and expenses, expected against actual, and the net of the two. */
export function byEntity(mre, mri, names = {}) {
  const at = new Map();
  const row = (code) => {
    const key = baseEntity(code);
    if (!at.has(key)) at.set(key, { code: key, name: names[key] || '', incomeExpected: 0, incomeReceived: 0, expenseExpected: 0, expensePosted: 0 });
    return at.get(key);
  };
  (mri?.rows || []).forEach((r) => {
    const t = mriToDate(r);
    const e = row(r.lease?.entityCode);
    e.incomeExpected = r2(e.incomeExpected + t.expected);
    e.incomeReceived = r2(e.incomeReceived + t.actual);
  });
  (mre?.rows || []).forEach((r) => {
    const e = row(r.line?.entityCode);
    e.name = e.name || (baseEntity(r.line?.entityCode) === r.line?.entityCode ? r.line?.entityName || '' : '');
    e.expenseExpected = r2(e.expenseExpected + (Number(r.expectedToDate) || 0));
    e.expensePosted = r2(e.expensePosted + (Number(r.paidToDate) || 0));
  });
  const rows = [...at.values()]
    .map((e) => ({ ...e, name: e.name || e.code, netExpected: r2(e.incomeExpected - e.expenseExpected), netActual: r2(e.incomeReceived - e.expensePosted) }))
    .filter((e) => e.incomeExpected || e.incomeReceived || e.expenseExpected || e.expensePosted)
    .sort((a, b) => a.name.localeCompare(b.name) || a.code.localeCompare(b.code));
  const sum = (k) => r2(rows.reduce((s, e) => s + e[k], 0));
  const totals = { incomeExpected: sum('incomeExpected'), incomeReceived: sum('incomeReceived'), expenseExpected: sum('expenseExpected'), expensePosted: sum('expensePosted') };
  return { rows, totals: { ...totals, netExpected: r2(totals.incomeExpected - totals.expenseExpected), netActual: r2(totals.incomeReceived - totals.expensePosted) } };
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);

/** What needs a person, both screens in one list, the most money first. Each
 *  item: { kind: 'mre' | 'mri', key, who, where, parts: [{ text, tone }], amount }.
 *  `money(n)` and `day(iso)` are the screen's own formatters. */
export function attention(mre, mri, today, { money = String, day = String } = {}) {
  const out = [];
  (mre?.rows || []).forEach((r) => {
    const l = r.line || {};
    if (l.status !== 'active') return;
    const parts = [];
    if (r.monthsMissed) parts.push({ text: `${plural(r.monthsMissed, 'month')} missed`, tone: 'bad' });
    if (r.drift) parts.push({ text: `posting ${money(r.drift.amount)} since ${monthLabel(r.drift.from)} against ${money(r.drift.expected)} expected`, tone: 'warn' });
    if (l.possiblyEnded) parts.push({ text: 'possibly ended', tone: 'warn' });
    if (!parts.length) return;
    const amount = r.monthsMissed ? Math.max(0, Number(r.balance) || 0) : r.drift ? Math.abs((Number(r.drift.amount) || 0) - (Number(r.drift.expected) || 0)) : 0;
    out.push({ kind: 'mre', key: `mre-${l.id}`, who: l.vendorName || l.vendorId || '', where: l.entityName || l.entityCode || '', parts, amount: r2(amount) });
  });
  (mri?.rows || []).forEach((r) => {
    const l = r.lease || {};
    if (l.status !== 'active') return;
    const parts = [];
    if (r.monthsBehind) parts.push({ text: `${plural(r.monthsBehind, 'month')} behind, ${money(r.owed)} owed`, tone: 'bad' });
    const end = (l.leaseEnd || '').slice(0, 10);
    if (end && end < today) parts.push({ text: `ended ${day(end)} and still active`, tone: 'bad' });
    else if (end && daysBetween(today, end) <= ENDING_SOON_DAYS) parts.push({ text: `ends ${day(end)}`, tone: 'warn' });
    if (l.possiblyEnded) parts.push({ text: 'possibly ended', tone: 'warn' });
    if (!parts.length) return;
    out.push({ kind: 'mri', key: `mri-${l.id}`, who: l.tenantName || l.customerId || '', where: l.propertyName || l.entityCode || '', parts, amount: r2(Math.max(0, Number(r.owed) || 0)) });
  });
  return out.sort((a, b) => b.amount - a.amount || a.who.localeCompare(b.who));
}
