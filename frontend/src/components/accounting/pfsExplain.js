// How each figure on a Personal Financial Statement is made (Neil,
// 12/10/2026: "It's critical we can drill down everything and see how these
// numbers are calculated"). Pure builders over the statement the server
// computed (routers/pfs.py compute): every figure on PfsTab opens one of these
// explanations on the right (PfsExplain.jsx), each part's amount opening the
// next step down - another explanation, or an account's ledger lines through
// Accounting's own routes and checks. Nothing here works out a figure of its
// own: the rows are the statement's, and every explanation adds up to the
// figure it explains (pfsExplain.test.js holds that).
//
// An explanation: { key, title, caption, lead, sections: [{ key, title, rows:
// [{ key, label, sub, amount | text, open }], total: { label, amount } }],
// result: { label, amount }, notes }. `open` is { kind: 'explain', build } or
// { kind: 'lines', title, entity, account, from, to, figure } (the figure the
// lines add up to: debits less credits, so a liability's balance is turned
// around).

import { formatDate } from '../../lib/datetime';
import { formatAmount } from './Amount';

const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const pct = (n) => `${(Number(n) || 0).toLocaleString('en-US', { maximumFractionDigits: 2 })}%`;
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const explain = (build) => ({ kind: 'explain', build });
const TABS = { asset: 'Assets', liability: 'Liabilities', real_estate: 'Real Estate' };

/** id -> { row, tab, group } for every row of a statement (the first page and Investments name rows by id). */
export function indexRows(statement) {
  const m = new Map();
  const add = (groups, section) => (groups || []).forEach((g) => (g.rows || []).forEach((row) => m.set(row.id, { row, section, tab: TABS[section], group: g.label })));
  add(statement?.assets, 'asset');
  add(statement?.liabilities, 'liability');
  add(statement?.realEstate, 'real_estate');
  (statement?.condition?.contingent || []).forEach((row) => {
    if (row.id) m.set(row.id, { row: { ...row, adjusted: row.amount }, section: 'liability', tab: 'Liabilities', group: 'Contingent Liabilities (Retired)' });
  });
  return m;
}

// Where a row's share comes from, in words (the hover on the Owned column says the same).
function shareWords(row) {
  const a = row?.affiliatedShare;
  if (row?.shareFrom === 'affiliated' && a) return `From Affiliated Entities${a.inherited || a.via ? ` (through ${a.affiliateName || a.via})` : ''}`;
  return 'Typed on the line';
}

/** The accounts a ledger figure adds up, each opening its lines through the statement date. */
function accountRows(parts, entity, asOf) {
  return (parts || []).map((p) => ({
    key: `acct-${p.code}`,
    label: `${p.code}${p.title ? ` ${p.title}` : ''}`,
    // 12/17/2026: an account another line already counts adds nothing here (routers/pfs.py ledger_claims).
    sub: p.countedWith ? `Counted once, as ${p.countedWith.words} - adds nothing here.`
      : p.found === false ? `No balance in entity ${entity} on ${formatDate(asOf)} - adds nothing.` : null,
    amount: r2(p.amount),
    open: p.found === false ? null : {
      kind: 'lines', title: `${p.code}${p.title ? ` ${p.title}` : ''}`, entity, account: p.code, from: '', to: asOf,
      // The balance sheet reads a liability as what is owed (credits less debits); its lines add up debits less credits.
      figure: p.section === 'liability' || p.section === 'equity' ? r2(-p.amount) : r2(p.amount),
    },
  }));
}

/**
 * One side of a figure: a balance, read from the ledger or kept by hand, at the
 * share owned. `side` = { label, source, entity, parts, balance, adjusted,
 * asOf (the figure's own date), updatedAt }.
 */
export function sideExplain({ key, title, caption, side, row, where, asOf, what = 'Balance' }) {
  const sections = [];
  let lead;
  const notes = [];
  if (side.source === 'ledger') {
    const parts = side.parts || null;
    if (parts && parts.length) {
      lead = `Read from the ledger: ${plural(parts.length, 'account', 'accounts')} of entity ${side.entity}, each balance through ${formatDate(asOf)}. Each balance opens its ledger lines.`;
      sections.push({ key: 'accounts', title: `Accounts in Entity ${side.entity}`, rows: accountRows(parts, side.entity, asOf), total: { label: what, amount: r2(side.balance) } });
    } else {
      lead = `Read from the ledger as of ${formatDate(asOf)}. This statement was kept before Nexus kept the accounts behind each line, so they cannot be listed here.`;
    }
    if (parts && parts.some((p) => (p.section === 'liability' || p.section === 'equity'))) {
      notes.push('A liability account reads as what is owed (credits less debits); its ledger lines are listed as posted, debits less credits, so they add up to the negative of the balance.');
    }
  } else {
    const taken = side.asOf ? ` The figure was taken on ${formatDate(side.asOf)}.` : ' No date was given for the figure.';
    const changed = side.updatedAt ? ` The line was last changed on ${formatDate(side.updatedAt)}.` : '';
    lead = `Entered by hand${where ? ` on the ${where.tab} tab, under ${where.group}` : ''}, not read from the ledger.${taken}${changed} Change it there with the pencil on its row.`;
  }
  sections.push({
    key: 'share', title: 'At the Share Owned',
    rows: [
      { key: 'balance', label: what, amount: r2(side.balance) },
      { key: 'owned', label: 'Owned', sub: shareWords(row), text: pct(row?.ownershipPct ?? 100) },
    ],
  });
  notes.push(`${formatAmount(side.balance)} x ${pct(row?.ownershipPct ?? 100)} = ${formatAmount(side.adjusted)}, rounded to the cent.`);
  return { key, title, caption, lead, sections, result: { label: `${what} at the Share Owned`, amount: r2(side.adjusted) }, notes };
}

const captionOf = (where, asOf) => [where?.tab, where?.group, asOf ? `As of ${formatDate(asOf)}` : ''].filter(Boolean).join(' - ');

/** An asset or liability line (or a contingent one): its balance at the share owned. */
export function lineExplain(row, where, asOf) {
  return sideExplain({
    key: `line-${row.id}`, title: row.label, caption: captionOf(where, asOf), row, where, asOf,
    side: { source: row.source, entity: row.entity, parts: row.parts, balance: row.balance, adjusted: row.adjusted, asOf: row.asOf, updatedAt: row.updatedAt },
  });
}

/** A property's market value, or its loan, at the share owned. */
export function propertySideExplain(row, which, where, asOf) {
  const loan = which === 'loan';
  return sideExplain({
    key: `${loan ? 'loan' : 'value'}-${row.id}`, title: `${row.label} - ${loan ? 'Loan Balance' : 'Market Value'}`, caption: captionOf(where, asOf), row, where, asOf,
    what: loan ? 'Loan Balance' : 'Market Value',
    side: loan
      ? { source: row.loanSource, entity: row.loanEntity, parts: row.loanParts, balance: row.loan, adjusted: row.loanAdjusted, asOf: '', updatedAt: row.updatedAt }
      : { source: row.source, entity: row.entity, parts: row.parts, balance: row.value, adjusted: row.valueAdjusted, asOf: row.asOf, updatedAt: row.updatedAt },
  });
}

/** A property's equity: market value less the loan, both at the share owned. */
export function propertyExplain(row, where, asOf) {
  return {
    key: `equity-${row.id}`, title: row.label, caption: captionOf(where, asOf),
    lead: 'Equity is the market value less the loan, both at the share owned. Each opens how it is read.',
    sections: [{
      key: 'equity', title: 'Equity',
      rows: [
        { key: 'value', label: 'Market Value at the Share Owned', amount: r2(row.valueAdjusted), open: explain(() => propertySideExplain(row, 'value', where, asOf)) },
        { key: 'loan', label: 'Less the Loan at the Share Owned', amount: r2(-row.loanAdjusted), open: explain(() => propertySideExplain(row, 'loan', where, asOf)) },
      ],
    }],
    result: { label: 'Equity', amount: r2(row.equity) },
    notes: [],
  };
}

/** Rows of the statement adding up to a figure: `field` picks each row's amount. */
export function rowsExplain({ key, title, caption = '', lead = '', rows, field = 'adjusted', idx, asOf, total, totalLabel }) {
  const list = (rows || []).map((row) => {
    const where = idx?.get(row.id) || null;
    const full = where?.row || row;
    const amount = field === 'equity' ? full.equity : field === 'value' ? full.valueAdjusted : field === 'loan' ? full.loanAdjusted : full.adjusted;
    const build = field === 'equity' ? () => propertyExplain(full, where, asOf)
      : field === 'value' ? () => propertySideExplain(full, 'value', where, asOf)
        : field === 'loan' ? () => propertySideExplain(full, 'loan', where, asOf)
          : () => lineExplain(full, where, asOf);
    return { key: row.id, label: full.label, sub: where && where.group !== title ? `${where.tab} - ${where.group}` : null, amount: r2(amount), open: explain(build) };
  });
  return {
    key, title, caption, lead,
    sections: [{ key: 'rows', title: '', rows: list }],
    result: { label: totalLabel || title, amount: r2(total ?? list.reduce((s, x) => s + x.amount, 0)) },
    notes: list.length ? [] : ['Nothing is listed under this line.'],
  };
}

const RE_FIELD = { real_estate: 'value', mortgages: 'loan' };

/** A line of the first page (Statement of Financial Condition): the statement rows under it. */
export function conditionLineExplain(line, idx, asOf) {
  const rows = (line.lineIds || []).map((id) => idx.get(id)?.row).filter(Boolean);
  const field = RE_FIELD[line.key] || 'adjusted';
  return rowsExplain({
    key: `cond-${line.key}`, title: line.label, caption: `Statement of Financial Condition - As of ${formatDate(asOf)}`,
    lead: field === 'value' ? 'Each property at its market value at the share owned; its loan is under Mortgages on Real Estate.'
      : field === 'loan' ? 'Each property\'s loan at the share owned; the property is under Real Estate.'
        : 'Every line kept under it, each at the share owned.',
    rows, field, idx, asOf, total: line.amount,
  });
}

/** Total Assets or Total Liabilities on the first page: its lines. */
export function conditionTotalExplain(cond, side, idx, asOf) {
  const lines = cond[side] || [];
  const label = side === 'assets' ? 'Total Assets' : 'Total Liabilities';
  return {
    key: `cond-total-${side}`, title: label, caption: `Statement of Financial Condition - As of ${formatDate(asOf)}`,
    lead: 'The lines of the first page, each at the share owned.',
    sections: [{
      key: 'lines', title: '',
      rows: lines.map((l) => ({ key: l.key, label: l.label, amount: r2(l.amount), muted: !l.count, open: l.count ? explain(() => conditionLineExplain(l, idx, asOf)) : null })),
    }],
    result: { label, amount: r2(cond.totals[side]) },
    notes: [],
  };
}

/** Net Worth on the first page: Total Assets less Total Liabilities. */
export function netWorthExplain(statement, cond, idx) {
  const asOf = statement.asOf;
  return {
    key: 'net-worth', title: 'Net Worth', caption: `Statement of Financial Condition - As of ${formatDate(asOf)}`,
    lead: 'Total assets less total liabilities, every figure at the share owned. Guarantees (contingent liabilities) are listed, never subtracted.',
    sections: [{
      key: 'worth', title: '',
      rows: [
        { key: 'assets', label: 'Total Assets', amount: r2(cond.totals.assets), open: explain(() => conditionTotalExplain(cond, 'assets', idx, asOf)) },
        { key: 'liabilities', label: 'Less Total Liabilities', amount: r2(-cond.totals.liabilities), open: explain(() => conditionTotalExplain(cond, 'liabilities', idx, asOf)) },
      ],
    }],
    result: { label: 'Net Worth', amount: r2(statement.totals.netWorth) },
    notes: [],
  };
}

/** "Total Liabilities and Net Worth": the two, which match Total Assets. */
export function liabilitiesAndWorthExplain(statement, cond, idx) {
  const asOf = statement.asOf;
  return {
    key: 'liab-worth', title: 'Total Liabilities and Net Worth', caption: `Statement of Financial Condition - As of ${formatDate(asOf)}`,
    lead: 'What is owed plus net worth; it equals total assets.',
    sections: [{
      key: 'sum', title: '',
      rows: [
        { key: 'liabilities', label: 'Total Liabilities', amount: r2(cond.totals.liabilities), open: explain(() => conditionTotalExplain(cond, 'liabilities', idx, asOf)) },
        { key: 'worth', label: 'Net Worth', amount: r2(statement.totals.netWorth), open: explain(() => netWorthExplain(statement, cond, idx)) },
      ],
    }],
    result: { label: 'Total Liabilities and Net Worth', amount: r2(cond.totals.liabilities + statement.totals.netWorth) },
    notes: [],
  };
}

// ── A statement as it was kept (History) ────────────────────────────────────
// A kept statement always carries its groups and totals; the first page and
// the accounts behind each line only from when Nexus began keeping them, so
// these read the groups.

function groupExplain(g, section, asOf, idx) {
  const real = section === 'real_estate';
  return rowsExplain({
    key: `group-${section}-${g.key}`, title: g.label, caption: `${TABS[section]} - As of ${formatDate(asOf)}`,
    rows: g.rows, field: real ? 'value' : 'adjusted', idx, asOf, total: real ? g.value : g.total,
  });
}

function realEstateSideExplain(groups, which, asOf, idx) {
  const rows = (groups || []).flatMap((g) => g.rows);
  const loan = which === 'loan';
  return rowsExplain({
    key: `re-${which}`, title: loan ? 'Real Estate Loans' : 'Real Estate (Fair Market Value)', caption: `Real Estate - As of ${formatDate(asOf)}`,
    rows, field: loan ? 'loan' : 'value', idx, asOf, total: (groups || []).reduce((s, g) => s + (loan ? g.loan : g.value), 0),
  });
}

/** Total Assets or Total Liabilities of any statement, from its groups. */
export function groupsTotalExplain(statement, side, idx) {
  const asOf = statement.asOf;
  const assets = side === 'assets';
  const groups = assets ? statement.assets || [] : statement.liabilities || [];
  const section = assets ? 'asset' : 'liability';
  const rows = groups.map((g) => ({ key: g.key, label: g.label, amount: r2(g.total), open: explain(() => groupExplain(g, section, asOf, idx)) }));
  if ((statement.realEstate || []).length) {
    const re = { key: 're', label: assets ? 'Real Estate (Fair Market Value)' : 'Real Estate Loans',
      amount: r2(statement.realEstate.reduce((s, g) => s + (assets ? g.value : g.loan), 0)),
      open: explain(() => realEstateSideExplain(statement.realEstate, assets ? 'value' : 'loan', asOf, idx)) };
    if (assets) rows.push(re); else rows.unshift(re);
  }
  const label = assets ? 'Total Assets' : 'Total Liabilities';
  return { key: `total-${side}`, title: label, caption: `As of ${formatDate(asOf)}`, lead: 'Each group at the share owned.',
    sections: [{ key: 'groups', title: '', rows }], result: { label, amount: r2(statement.totals?.[side]) }, notes: [] };
}

/** A kept statement's net worth: how it was made on the day it was produced. */
export function keptNetWorthExplain(kept) {
  const idx = indexRows(kept);
  const t = kept.totals || { assets: 0, liabilities: 0, netWorth: 0 };
  return {
    key: `kept-${kept.id || kept.asOf}`, title: `Net Worth - As of ${formatDate(kept.asOf)}`,
    caption: `The statement as it was kept${kept.generatedAt ? ` on ${formatDate(kept.generatedAt)}` : ''}`,
    lead: 'The figures exactly as they were when this statement was produced - not read again. A line from the ledger opens its accounts and lines as of the statement date when the statement kept them.',
    sections: [{
      key: 'worth', title: '',
      rows: [
        { key: 'assets', label: 'Total Assets', amount: r2(t.assets), open: explain(() => groupsTotalExplain(kept, 'assets', idx)) },
        { key: 'liabilities', label: 'Less Total Liabilities', amount: r2(-t.liabilities), open: explain(() => groupsTotalExplain(kept, 'liabilities', idx)) },
      ],
    }],
    result: { label: 'Net Worth', amount: r2(t.netWorth) },
    notes: [],
  };
}

// ── Investments ─────────────────────────────────────────────────────────────

export function investGroupExplain(g, idx, asOf) {
  const equity = g.key === 'real_estate_equity';
  return rowsExplain({
    key: `inv-${g.key}`, title: equity ? 'Real Estate (Equity)' : g.label, caption: `Investments - As of ${formatDate(asOf)}`,
    lead: equity ? 'Each property at equity: market value less the loan, both at the share owned.' : '',
    rows: g.rows, field: equity ? 'equity' : 'adjusted', idx, asOf, total: g.total,
  });
}

export function investTotalExplain(inv, idx, asOf) {
  return {
    key: 'inv-total', title: 'Total Investments', caption: `Investments - As of ${formatDate(asOf)}`,
    lead: inv.note || '',
    sections: [{ key: 'groups', title: '', rows: (inv.groups || []).map((g) => ({ key: g.key, label: g.key === 'real_estate_equity' ? 'Real Estate (Equity)' : g.label, amount: r2(g.total), open: explain(() => investGroupExplain(g, idx, asOf)) })) }],
    result: { label: 'Total Investments', amount: r2(inv.total) },
    notes: ['A way of showing the assets, not more of them: Total Investments is never added to Total Assets.'],
  };
}

// ── Annual income (Schedule E and C) ────────────────────────────────────────

const yearWindow = (year) => ({ from: `${year}-01-01`, to: `${year}-12-31` });

function plRows(accounts, entity, year, sign) {
  const w = yearWindow(year);
  return (accounts || []).map((a) => ({
    key: `pl-${a.code}`, label: `${a.code}${a.title ? ` ${a.title}` : ''}`, amount: r2(a.amount),
    open: { kind: 'lines', title: `${a.code}${a.title ? ` ${a.title}` : ''}`, entity, account: a.code, ...w, figure: r2(sign * a.amount) },
  }));
}

function irsLineExplain(line, block, sched) {
  return {
    key: `irs-${block.lineId}-${line.key}`, title: line.label, caption: `${block.label} - Schedule ${sched.toUpperCase()} ${block.year}`,
    lead: `The expense accounts of entity ${block.entity} whose titles land on this line, for ${block.year}. Each opens its ledger lines.`,
    sections: [{ key: 'accounts', title: '', rows: plRows(line.accounts, block.entity, block.year, 1) }],
    result: { label: line.label, amount: r2(line.amount) }, notes: [],
  };
}

/** One Schedule E (a property) or C (a business) block: its net at the share owned. */
export function scheduleBlockExplain(block, sched) {
  const has = Array.isArray(block.incomeAccounts);
  const sections = [];
  sections.push(has
    ? { key: 'income', title: 'Income', rows: plRows(block.incomeAccounts, block.entity, block.year, -1), total: { label: 'Total Income', amount: r2(block.income) } }
    : { key: 'income', title: 'Income', rows: [{ key: 'income', label: 'Revenue and Other Income', amount: r2(block.income) }] });
  if (block.cogs) {
    sections.push(has
      ? { key: 'cogs', title: 'Cost of Sales', rows: plRows(block.cogsAccounts, block.entity, block.year, 1), total: { label: 'Total Cost of Sales', amount: r2(block.cogs) } }
      : { key: 'cogs', title: 'Cost of Sales', rows: [{ key: 'cogs', label: 'Cost of Sales', amount: r2(block.cogs) }] });
  }
  sections.push({
    key: 'expenses', title: 'Expenses',
    rows: (block.lines || []).map((l) => ({ key: l.key, label: l.label, sub: plural((l.accounts || []).length, 'account', 'accounts'), amount: r2(l.amount), open: explain(() => irsLineExplain(l, block, sched)) })),
    total: { label: 'Total Expenses', amount: r2(block.expenses) },
  });
  sections.push({
    key: 'net', title: 'Net',
    rows: [
      { key: 'income', label: 'Income', amount: r2(block.income) },
      ...(block.cogs ? [{ key: 'cogs', label: 'Less Cost of Sales', amount: r2(-block.cogs) }] : []),
      { key: 'expenses', label: 'Less Expenses', amount: r2(-block.expenses) },
    ],
    total: { label: 'Net', amount: r2(block.net) },
  });
  sections.push({ key: 'share', title: 'At the Share Owned', rows: [{ key: 'owned', label: 'Owned', text: pct(block.ownershipPct) }] });
  return {
    key: `sched-${sched}-${block.lineId}`, title: block.label, caption: `Schedule ${sched.toUpperCase()} - ${block.year} - Entity ${block.entity}`,
    lead: `Entity ${block.entity}'s income statement for the calendar year ${block.year}, its expense accounts placed on the IRS lines by their titles.${has ? ' Each account opens its ledger lines for the year.' : ''}`,
    sections,
    result: { label: 'Net at the Share Owned', amount: r2(block.netAtShare) },
    notes: [`${formatAmount(block.net)} x ${pct(block.ownershipPct)} = ${formatAmount(block.netAtShare)}, rounded to the cent.`],
  };
}

/** A line of Annual Income: the schedule blocks it adds up. */
export function incomeLineExplain(line, schedules) {
  const sched = line.key === 'rental' ? 'e' : 'c';
  const blocks = schedules?.[sched] || [];
  return {
    key: `income-${line.key}`, title: line.label, caption: `Annual Income ${schedules?.year || ''}`.trim(),
    lead: sched === 'e' ? 'Each property with an entity, its net for the year at the share owned.' : 'Each business interest with an entity, its net for the year at the share owned.',
    sections: [{ key: 'blocks', title: '', rows: blocks.map((b) => ({ key: b.lineId, label: b.label, sub: `Entity ${b.entity}`, amount: r2(b.netAtShare), open: explain(() => scheduleBlockExplain(b, sched)) })) }],
    result: { label: line.label, amount: r2(line.amount) }, notes: [],
  };
}

export function incomeTotalExplain(income, schedules) {
  return {
    key: 'income-total', title: 'Total Annual Income', caption: `Annual Income ${income.year}`,
    lead: 'At the share owned, from each entity\'s ledger for the calendar year.',
    sections: [{ key: 'lines', title: '', rows: income.lines.map((l) => ({ key: l.key, label: l.label, amount: r2(l.amount), open: explain(() => incomeLineExplain(l, schedules)) })) }],
    result: { label: 'Total Annual Income', amount: r2(income.total) }, notes: [],
  };
}

/** Words for a refusal from the Accounting routes: the PFS grant does not open the ledger. */
export function linesRefusal(e, entity) {
  if (e?.status === 403) return `The ledger lines open only with Accounting access to entity ${entity}, through Accounting's own checks. ${e.message || ''}`.trim();
  return e?.message || 'Could not read the ledger lines.';
}

/** The figures an explanation's parts add up to, for the tests: [[parts, figure], ...]. */
export function sumsOf(ex) {
  const out = [];
  const num = (rows) => rows.filter((r) => typeof r.amount === 'number');
  ex.sections.forEach((s) => {
    if (s.total) out.push([r2(num(s.rows).reduce((t, r) => t + r.amount, 0)), r2(s.total.amount)]);
  });
  // A result the sections add up to directly (a list of rows), not one worked
  // out from a share: the last section without its own total sums to it.
  const last = ex.sections[ex.sections.length - 1];
  if (ex.result && last && !last.total && last.key !== 'share') out.push([r2(num(last.rows).reduce((t, r) => t + r.amount, 0)), r2(ex.result.amount)]);
  return out;
}
