// How each Monthly Recurring Income (Leasing) figure is worked out (Neil,
// 12/10/2026: "It's critical we can drill down everything and see how these
// numbers are calculated"). Explanations for ExplainPanel.jsx:
//   Received  is POSTED - what reached the lease's income accounts for its
//             customer (the ledger lines open from it); a ledger income
//             account row is everything posted to the account less what the
//             sources here already count, so nothing counts twice.
//   Expected  is WORKED OUT from the lease terms (the rent schedule, less a
//             month's adjustment) - the terms are typed on the lease.
//   Balance   is expected less received over the months that count; money
//             posted outside the lease dates is received but never counted
//             against the balance.
//   Owed / Late Fees (Outstanding) are the months behind (Late, Short,
//             Unpaid): what each still owes after any payment that covered
//             it, and the late fee the lease names for each.
// Every explanation adds up to the figure it stands behind.

import { formatDate } from '../../lib/datetime';
import { lineQuery } from './reportModel';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const fmt = (n) => { const v = r2(n); const a = Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); return v < 0 ? `(${a})` : a; };
const monthName = (key) => `${MONTHS[Number(key.slice(5, 7)) - 1]} ${key.slice(0, 4)}`;
const STATUS_WORD = { paid: 'Paid', short: 'Short', unpaid: 'Unpaid', late: 'Late', due: 'Due', covered: 'Covered', upcoming: 'Upcoming', outside: 'Outside the Lease Dates', income: 'Received', none: '' };

/** A month that counts: in force, past or present, and read (LeasingTab's rule). */
export const countsMonth = (c) => !!c && !!c.inForce && c.status !== 'upcoming' && c.status !== 'unknown';
export const BEHIND = ['late', 'short', 'unpaid'];

/** One row's figures over the months shown: received (the Total column), expected and the balance. */
export function leaseRowFigures(row, [from, to]) {
  const cells = (row.months || []).slice(from, to + 1);
  const sum = (f) => r2(cells.reduce((s, c) => s + (countsMonth(c) ? f(c) : 0), 0));
  return { received: sum((c) => c.received), expected: sum((c) => c.expected), balance: sum((c) => c.balance) };
}

const monthDates = (key) => {
  const [y, m] = key.split('-').map(Number);
  return { from: `${key}-01`, to: `${key}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}` };
};
/** The first and last day of the months shown. */
export function spanDates(year, [from, to]) {
  const last = new Date(year, to + 1, 0).getDate();
  return { from: `${year}-${String(from + 1).padStart(2, '0')}-01`, to: `${year}-${String(to + 1).padStart(2, '0')}-${String(last).padStart(2, '0')}` };
}
export const spanTitle = (year, [from, to]) => (from === 0 && to === 11 ? String(year) : `${MONTHS[from]}${to !== from ? ` - ${MONTHS[to]}` : ''} ${year}`);

/** Where the lines are read: the row's own entity, else the entities picked (several = all of them, never none). */
const placeOf = (entityCode, entities = []) => (entityCode ? { entity: entityCode } : entities.length === 1 ? { entity: entities[0] } : entities.length ? { entities } : {});
const placeQuery = (p) => (p.entity ? { location: p.entity } : p.entities ? { locations: p.entities.join(',') } : {});

const rowLabel = (r) => (r.kind === 'account' ? `${r.account.code} ${r.account.title}` : r.lease.propertyName);
const payerOf = (r) => (r.kind === 'account' ? 'From the ledger' : r.customer?.name || r.lease.tenantName || r.lease.customerId || '');

/** The ledger lines a lease received between two dates: its income accounts, for its customer. */
export function leaseLinesOpen(row, from, to, title, entities = [], figure = null) {
  const l = row.lease;
  const accounts = l.incomeAccounts || [];
  const place = placeOf(l.entityCode, entities);
  return {
    kind: 'lines',
    title: `${l.propertyName} - ${title}`,
    caption: `Posted to ${accounts.join(', ') || 'its income accounts'} for customer ${l.customerId || '(none set)'}, ${formatDate(from)} - ${formatDate(to)}`,
    queries: l.customerId ? accounts.map((account) => ({ account, party_kind: 'customer', party: l.customerId, ...placeQuery(place), from, to })) : [],
    report: l.customerId ? { ...(accounts.length === 1 ? { account: accounts[0], accountName: '' } : {}), from, to, party: { kind: 'customer', code: l.customerId, name: payerOf(row) }, ...place } : null,
    figure,
  };
}

/** Every line posted to one income account between two dates, in the entities picked (all of them when several are). */
export function accountLinesOpen(code, title, from, to, entities = []) {
  const place = placeOf('', entities);
  return {
    kind: 'lines',
    title: `${code} ${title}`,
    caption: `Every posting to ${code}, ${formatDate(from)} - ${formatDate(to)}`,
    queries: [lineQuery({ account: code, drill: { from, to }, entities })],
    report: { account: code, accountName: title, from, to, ...place },
  };
}

/** The Total of a ledger income account row: everything posted to it, less what the sources here already count. */
export function accountRowExplain(row, sourceRows, year, span, entities = []) {
  const code = row.account.code;
  const [a, b] = span;
  const counted = (sourceRows || []).map((s) => ({
    s, v: r2((s.months || []).slice(a, b + 1).reduce((t, c) => t + (Number(c?.byAccount?.[code]) || 0), 0)),
  })).filter(({ v }) => Math.abs(v) > 0.005);
  const received = leaseRowFigures(row, span).received;
  const already = r2(counted.reduce((t, { v }) => t + v, 0));
  const posted = r2(received + already);
  const { from, to } = spanDates(year, span);
  return {
    title: `${code} ${row.account.title} - Received`,
    caption: spanTitle(year, span),
    lead: 'Posted: everything that reached this income account (credits less debits), less what the sources kept here already count from it - so nothing is counted twice. There is no schedule, so nothing is expected.',
    sections: [
      { key: 'posted', rows: [{ key: 'posted', label: `Posted to ${code}`, sub: 'Credits less debits', amount: posted, open: accountLinesOpen(code, row.account.title, from, to, entities) }] },
      { key: 'less', title: 'Less What the Sources Here Already Count', rows: counted.map(({ s, v }) => ({ key: s.lease.id, label: s.lease.propertyName, sub: payerOf(s), amount: -v, open: leaseLinesOpen(s, from, to, spanTitle(year, span), entities) })),
        total: { label: 'Already counted', amount: -already } },
    ],
    result: { label: 'Received', amount: received },
  };
}

const rateRows = (l) => (l.rates || []).map((x, i) => ({
  key: x.id || `rate${i}`, label: `From ${formatDate(x.startDate)}`,
  sub: [`Rent ${fmt(x.rent)}`, x.cam ? `CAM ${fmt(x.cam)}` : '', x.other ? `Other ${fmt(x.other)}` : ''].filter(Boolean).join(' + '),
  text: fmt((Number(x.rent) || 0) + (Number(x.cam) || 0) + (Number(x.other) || 0)),
}));

/** A source's Expected over the months shown: the lease terms, month by month. */
export function leaseExpectedExplain(row, year, span) {
  const l = row.lease;
  const rows = (row.months || []).slice(span[0], span[1] + 1).filter((c) => countsMonth(c) && Math.abs(Number(c.expected) || 0) > 0.005)
    .map((c) => ({ key: c.month, label: monthName(c.month), sub: c.adjustment ? `Less an adjustment of ${fmt(c.adjustment)}${c.note ? ` - ${c.note}` : ''}` : STATUS_WORD[c.status] || '', amount: r2(c.expected) }));
  return {
    title: `${l.propertyName} - Expected`,
    caption: `${payerOf(row)} · ${spanTitle(year, span)}`,
    lead: 'Worked out from the lease terms typed on the lease: the rate in force each month (rent, CAM and other), less any adjustment written on the month. Upcoming months are not counted yet.',
    sections: [
      { key: 'terms', title: 'The Lease Terms', rows: rateRows(l) },
      { key: 'months', title: 'Expected by Month', rows, total: { label: 'Expected', amount: leaseRowFigures(row, span).expected } },
    ],
  };
}

/** A source's Received over the months shown, month by month (each opening its ledger lines). */
export function leaseReceivedExplain(row, year, span, entities = []) {
  const l = row.lease;
  const rows = (row.months || []).slice(span[0], span[1] + 1).filter((c) => countsMonth(c) && Math.abs(Number(c.received) || 0) > 0.005).map((c) => {
    const { from, to } = monthDates(c.month);
    return { key: c.month, label: monthName(c.month), sub: STATUS_WORD[c.status] || '', amount: r2(c.received), open: leaseLinesOpen(row, from, to, monthName(c.month), entities) };
  });
  return {
    title: `${l.propertyName} - Received`,
    caption: `${payerOf(row)} · ${spanTitle(year, span)}`,
    lead: `Posted: what reached ${(l.incomeAccounts || []).join(', ') || 'the income accounts'} for customer ${l.customerId || '(none set)'} each month. Each month opens its ledger lines.`,
    sections: [{ key: 'months', rows, total: { label: 'Received', amount: leaseRowFigures(row, span).received } }],
  };
}

/** A source's Balance: expected less received, over the months that count. */
export function leaseBalanceExplain(row, year, span, entities = []) {
  const l = row.lease;
  const cells = (row.months || []).slice(span[0], span[1] + 1).filter(countsMonth);
  const onLease = cells.filter((c) => c.status !== 'outside');
  const outside = cells.filter((c) => c.status === 'outside' && Math.abs(Number(c.received) || 0) > 0.005);
  const exp = onLease.filter((c) => Math.abs(Number(c.expected) || 0) > 0.005)
    .map((c) => ({ key: c.month, label: monthName(c.month), sub: c.adjustment ? `After an adjustment of ${fmt(c.adjustment)}` : '', amount: r2(c.expected) }));
  const rec = onLease.filter((c) => Math.abs(Number(c.received) || 0) > 0.005).map((c) => {
    const { from, to } = monthDates(c.month);
    return { key: c.month, label: monthName(c.month), sub: STATUS_WORD[c.status] || '', amount: -r2(c.received), open: leaseLinesOpen(row, from, to, monthName(c.month), entities) };
  });
  const e = r2(onLease.reduce((s, c) => s + (Number(c.expected) || 0), 0));
  const rcv = r2(onLease.reduce((s, c) => s + (Number(c.received) || 0), 0));
  const bal = leaseRowFigures(row, span).balance;
  return {
    title: `${l.propertyName} - Balance`,
    caption: `${payerOf(row)} · ${spanTitle(year, span)}`,
    lead: 'Expected (worked out from the lease terms) less received (posted), over the months that count. A credit (in parentheses) is a prepayment. Each received month opens its ledger lines.',
    sections: [
      { key: 'exp', title: 'Expected', rows: exp, total: { label: 'Expected', amount: e } },
      { key: 'rec', title: 'Less Received', rows: rec, total: { label: 'Received', amount: -rcv } },
    ],
    result: { label: 'Balance', amount: bal },
    notes: outside.length ? [`${outside.map((c) => monthName(c.month)).join(', ')}: ${fmt(outside.reduce((s, c) => s + (Number(c.received) || 0), 0))} posted outside the lease dates is in Received but never counted against the balance - it usually means the Lease Start is wrong.`] : [],
  };
}

/** The strip and the totals line: Expected, Received or Balance, source by source. */
export function rollSummaryExplain(rows, sourceRows, year, span, which, entities = []) {
  const name = which === 'expected' ? 'Expected' : which === 'received' ? 'Received' : 'Balance';
  const pick = (f) => f[which];
  const parts = rows.map((r) => ({ r, v: pick(leaseRowFigures(r, span)) })).filter(({ v }) => Math.abs(v) > 0.005).map(({ r, v }) => ({
    key: r.kind === 'account' ? r.key : r.lease.id, label: rowLabel(r), sub: payerOf(r), amount: v,
    open: r.kind === 'account'
      ? { kind: 'explain', build: () => accountRowExplain(r, sourceRows, year, span, entities) }
      : { kind: 'explain', build: () => (which === 'expected' ? leaseExpectedExplain(r, year, span) : which === 'received' ? leaseReceivedExplain(r, year, span, entities) : leaseBalanceExplain(r, year, span, entities)) },
  }));
  const lead = which === 'expected' ? 'Worked out from each source\'s lease terms over the months that count. Each source opens its months.'
    : which === 'received' ? 'Posted: what each source received in the months shown. Each source opens its months, and each month its ledger lines.'
      : 'Expected less received, source by source. Each source opens its own months.';
  return {
    title: `${name} - ${spanTitle(year, span)}`,
    caption: `${rows.length.toLocaleString('en-US')} ${rows.length === 1 ? 'source' : 'sources'}`,
    lead,
    sections: [{ key: 'rows', rows: parts, total: { label: name, amount: r2(rows.reduce((s, r) => s + pick(leaseRowFigures(r, span)), 0)) } }],
  };
}

/** The totals line under one month: what each source received that month. */
export function rollMonthExplain(rows, sourceRows, year, i, entities = []) {
  const key = `${year}-${String(i + 1).padStart(2, '0')}`;
  const { from, to } = monthDates(key);
  const parts = rows.filter((r) => countsMonth(r.months?.[i]) && Math.abs(Number(r.months[i].received) || 0) > 0.005).map((r) => ({
    key: r.kind === 'account' ? r.key : r.lease.id, label: rowLabel(r), sub: payerOf(r), amount: r2(r.months[i].received),
    open: r.kind === 'account' ? { kind: 'explain', build: () => accountRowExplain(r, sourceRows, year, [i, i], entities) } : leaseLinesOpen(r, from, to, monthName(key), entities),
  }));
  return {
    title: `Received - ${monthName(key)}`,
    lead: 'Posted: what each source received this month. A lease opens its ledger lines; a ledger income account opens how its figure is worked out.',
    sections: [{ key: 'rows', rows: parts, total: { label: 'Received', amount: r2(rows.reduce((s, r) => s + (countsMonth(r.months?.[i]) ? Number(r.months[i].received) || 0 : 0), 0)) } }],
  };
}

const behindCells = (row) => (row.months || []).filter((c) => c && BEHIND.includes(c.status));

/** Outstanding's Balance Due for one source: what each month behind still owes. */
export function owedExplain(row, entities = []) {
  const l = row.lease;
  const parts = behindCells(row).map((c) => {
    const { from, to } = monthDates(c.month);
    const still = r2((Number(c.balance) || 0) - (Number(c.covered) || 0));
    return {
      key: c.month, label: monthName(c.month),
      sub: `${STATUS_WORD[c.status]}: expected ${fmt(c.expected)}, received ${fmt(c.received)}${c.covered ? `, ${fmt(c.covered)} covered by a later payment` : ''}`,
      amount: still, open: { kind: 'explain', build: () => monthOwedExplain(row, c, entities, from, to) },
    };
  });
  return {
    title: `${l.propertyName} - Balance Due`,
    caption: payerOf(row),
    lead: 'The months behind (Late, Short or Unpaid): what each expected (worked out from the lease terms), less what it received (posted) and any later payment that covered part of it.',
    sections: [{ key: 'months', rows: parts, total: { label: 'Balance Due', amount: r2(row.owed) } }],
  };
}

function monthOwedExplain(row, c, entities, from, to) {
  return {
    title: `${row.lease.propertyName} - ${monthName(c.month)}`,
    caption: STATUS_WORD[c.status],
    sections: [{
      key: 'm',
      rows: [
        { key: 'exp', label: 'Expected', sub: c.adjustment ? `After an adjustment of ${fmt(c.adjustment)}` : 'From the lease terms', amount: r2(c.expected) },
        { key: 'rec', label: 'Less received', sub: 'Posted', amount: -r2(c.received), open: leaseLinesOpen(row, from, to, monthName(c.month), entities) },
        ...(c.covered ? [{ key: 'cov', label: 'Less covered by a later payment', sub: (c.coveredBy || []).map(monthName).join(', '), amount: -r2(c.covered) }] : []),
      ],
      total: { label: 'Still owed', amount: r2((Number(c.balance) || 0) - (Number(c.covered) || 0)) },
    }],
  };
}

/** Outstanding's Late Fees for one source: the lease's late fee, once for each month behind. */
export function lateFeesExplain(row) {
  const l = row.lease;
  const parts = behindCells(row).filter((c) => Math.abs(Number(c.lateFee) || 0) > 0.005)
    .map((c) => ({ key: c.month, label: monthName(c.month), sub: STATUS_WORD[c.status], amount: r2(c.lateFee) }));
  return {
    title: `${l.propertyName} - Late Fees`,
    caption: payerOf(row),
    lead: `Worked out, not posted: the late fee typed on the lease (${fmt(l.lateFee)}), once for each month behind. Nothing here is billed by Nexus.`,
    sections: [{ key: 'months', rows: parts, total: { label: 'Late Fees', amount: r2(row.lateFees) } }],
  };
}

/** Total Outstanding (Balance Due or Late Fees), tenant by tenant. */
export function outstandingTotalExplain(rows, which, entities = []) {
  const name = which === 'owed' ? 'Balance Due' : 'Late Fees';
  const parts = rows.filter((r) => Math.abs(Number(r[which]) || 0) > 0.005).map((r) => ({
    key: r.lease.id, label: r.lease.propertyName, sub: payerOf(r), amount: r2(r[which]),
    open: { kind: 'explain', build: () => (which === 'owed' ? owedExplain(r, entities) : lateFeesExplain(r)) },
  }));
  return {
    title: `Total Outstanding - ${name}`,
    caption: `${rows.length.toLocaleString('en-US')} ${rows.length === 1 ? 'tenant' : 'tenants'}`,
    lead: which === 'owed' ? 'What each tenant behind still owes. Each opens its months.' : 'The late fees each lease names, for its months behind. Each opens its months.',
    sections: [{ key: 'rows', rows: parts, total: { label: name, amount: r2(rows.reduce((s, r) => s + (Number(r[which]) || 0), 0)) } }],
  };
}
