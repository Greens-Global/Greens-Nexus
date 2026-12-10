// Accounting -> Reports -> Flow (Neil, 12/10/2026: "a sankey report option for
// the reports that would best benefit from this"). A report that is money
// moving from somewhere to somewhere can be READ as a picture of that
// movement: the Income Statement (revenue through cost of sales and expenses
// down to net income), the Statement of Cash Flows (where cash came from and
// where it went, beginning to ending cash) and Spend by Vendor (what each
// vendor was paid for). Every other report is a list of balances and stays a
// table.
//
// The picture is drawn from the report's OWN rows - the figures already on
// screen, one column of them at a time - never a second read of the ledger
// and never a second calculation of a statement. Every node and band carries
// the row it stands for, so a click opens the same lines the table's figure
// opens (the house rule: every amount drills down). Pure functions here; the
// SVG is FlowView.jsx.

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const sum = (list, f = (x) => x) => round2(list.reduce((s, x) => s + f(x), 0));
const tiny = (v) => Math.abs(v) < 0.005;

/** The reports that offer the Flow view, with the words the switch uses. */
export const FLOW_REPORTS = {
  pnl: 'How revenue becomes net income',
  'cash-flow': 'Where cash came from and where it went',
  'vendor-spend': 'What each vendor was paid for',
};
export const flowOffered = (report) => Object.prototype.hasOwnProperty.call(FLOW_REPORTS, report);

/** The columns a Flow can be drawn from: the report's amount columns. */
export function flowColumns(result) {
  return (result?.columns || []).map((c, at) => ({ at, key: c.key, label: c.label, type: c.type, blank: c.blank, emphasis: c.emphasis }))
    .filter((c) => c.type === 'amount' && !c.blank);
}
/** The column a Flow opens on: the Total (the emphasized column), else the first. */
export function flowDefaultKey(result) {
  const list = flowColumns(result);
  return (list.find((c) => c.emphasis) || list[0])?.key || '';
}

// What a figure in the table opens, read the way StatementRow reads it.
const DRILL_KINDS = new Set(['account', 'section', 'subtotal', 'grand']);
function drillOf(result, row, at) {
  if (!row || row.noDrill || !DRILL_KINDS.has(row.kind)) return null;
  return row.drills?.[at] || result.columns?.[at]?.drill || null;
}

// A graph under construction. Nodes keep the order they are added in - the
// order they stand top to bottom in their column - and a node no band
// touches is dropped when the graph is done.
function graph(result, at) {
  const nodes = new Map();
  const links = [];
  const node = (id, props) => {
    if (!nodes.has(id)) {
      const { row, drill, last, ...rest } = props;
      // An Offsets node stands at the foot of its column, under the nodes it sits beside.
      nodes.set(id, { id, order: nodes.size + (last ? 1e6 : 0), row: row || null, drill: drill !== undefined ? drill : drillOf(result, row, at), ...rest });
    }
    return id;
  };
  const link = (source, target, value, tone, row = null, drill) => {
    const v = round2(value);
    if (v < 0.005) return;
    links.push({ source, target, value: v, tone, row, drill: drill !== undefined ? drill : drillOf(result, row, at) });
  };
  const done = (extra = {}) => {
    const used = new Set(links.flatMap((l) => [l.source, l.target]));
    const list = [...nodes.values()].filter((n) => used.has(n.id));
    if (!list.length) return { empty: extra.emptyText || 'Nothing to draw: there are no amounts in this column.' };
    return { nodes: list, links, notes: extra.notes || [], base: extra.base ?? null, baseWord: extra.baseWord || '' };
  };
  return { node, link, done };
}

const moreLabel = (count, noun) => `${count} More ${count === 1 ? noun : `${noun}s`}`;

/**
 * One statement section in one column: its net, the accounts on its usual
 * side (largest first, the first `limit` named and the rest as one "More"
 * node) and the accounts on the other side summed as `offsets` (a refund in
 * revenue, a credit in an expense) - a band can only carry an amount one way.
 */
export function sectionParts(rows, key, at, limit) {
  const head = rows.find((r) => r.kind === 'section' && r.section === key) || null;
  const lines = rows.filter((r) => r.kind === 'account' && r.section === key)
    .map((row) => ({ row, value: round2(num(row.values?.[at])) }))
    .filter((l) => !tiny(l.value));
  const net = head ? round2(num(head.values?.[at])) : sum(lines, (l) => l.value);
  const pos = lines.filter((l) => l.value > 0).sort((a, b) => b.value - a.value);
  let offsets = round2(-sum(lines.filter((l) => l.value < 0), (l) => l.value));
  const shown = pos.slice(0, limit);
  const rest = pos.slice(limit);
  let moreValue = sum(rest, (l) => l.value);
  // The section's own total is the figure on the statement: whatever its lines
  // do not explain (lines folded away as zero, a picked account) is kept in
  // the More node or the offsets, so the bands always add up to it.
  const gap = round2(net - (sum(pos, (l) => l.value) - offsets));
  if (gap > 0.005) moreValue = round2(moreValue + gap);
  else if (gap < -0.005) offsets = round2(offsets - gap);
  const more = !tiny(moreValue) ? { count: rest.length, value: moreValue } : null;
  return { head, net, shown, more, offsets };
}

// ── Income Statement ─────────────────────────────────────────────────────────
const PNL_LIMIT = { revenue: 8, other_income: 4, cogs: 5, expense: 8, other_expense: 4 };
const OFFSETS_NOTE = 'Returns, refunds and credits on the other side of an account are shown as Offsets, so every band reads one way.';

function pnlFlow(result, at) {
  const rows = result.rows || [];
  const p = Object.fromEntries(Object.entries(PNL_LIMIT).map(([k, limit]) => [k, sectionParts(rows, k, at, limit)]));
  const byLabel = (label) => rows.find((r) => r.label === label && (r.kind === 'subtotal' || r.kind === 'grand')) || null;
  const gpRow = byLabel('Gross Profit');
  const opRow = byLabel('Operating Income');
  const niRow = byLabel('Net Income');
  const R = p.revenue.net;
  const C = p.cogs.net;
  const E = p.expense.net;
  const OI = p.other_income.net;
  const OX = p.other_expense.net;
  const G = gpRow ? round2(num(gpRow.values?.[at])) : round2(R - C);
  const O = opRow ? round2(num(opRow.values?.[at])) : round2(G - E);
  const N = niRow ? round2(num(niRow.values?.[at])) : round2(O + OI - OX);
  const offsetsUsed = Object.values(p).some((x) => x.offsets > 0.005);
  const notes = offsetsUsed ? [OFFSETS_NOTE] : [];
  const cascade = R > 0.005 && C >= 0 && E >= 0 && OI >= 0 && OX >= 0 && G >= 0 && O >= 0;
  return cascade ? pnlCascade(result, at, { p, G, O, N, gpRow, opRow, niRow, notes })
    : pnlBalanced(result, at, { p, N, niRow, notes });
}

// An income section: its accounts flow into it; its offsets flow out of it.
function incomeSection(g, part, { id, label, col, accCol, offCol, tone = 'in' }) {
  const sid = g.node(id, { label, col, tone, row: part.head, kind: 'section' });
  part.shown.forEach((l) => g.link(g.node(`${id}:${l.row.code || l.row.title}`, acctNode(l.row, { col: accCol, tone, row: l.row })), sid, l.value, tone, l.row));
  if (part.more) g.link(g.node(`${id}:more`, { label: moreLabel(part.more.count, 'Account'), col: accCol, tone, kind: 'more', drill: null }), sid, part.more.value, tone);
  if (part.offsets > 0.005) g.link(sid, g.node(`${id}:offsets`, { label: `${label} Offsets`, col: offCol, tone: 'cost', drill: null, kind: 'more', last: true }), part.offsets, 'cost');
  return sid;
}
// A cost section: it flows out into its accounts; its credits flow into it.
function costSection(g, part, { id, label, col, accCol, creditCol, tone = 'cost' }) {
  const sid = g.node(id, { label, col, tone, row: part.head, kind: 'section' });
  if (part.offsets > 0.005) g.link(g.node(`${id}:offsets`, { label: `${label} Offsets`, col: creditCol, tone: 'in', drill: null, kind: 'more', last: true }), sid, part.offsets, 'in');
  part.shown.forEach((l) => g.link(sid, g.node(`${id}:${l.row.code || l.row.title}`, acctNode(l.row, { col: accCol, tone, row: l.row })), l.value, tone, l.row));
  if (part.more) g.link(sid, g.node(`${id}:more`, { label: moreLabel(part.more.count, 'Account'), col: accCol, tone, kind: 'more', drill: null }), part.more.value, tone);
  return sid;
}
// On the picture an account is its name; its number is kept beside it for
// the hover card (Neil, 12/10/2026: "account numbers and details only on hover").
const acctLabel = (row) => row.title || row.label || row.code || '';
const acctNode = (row, props) => ({ label: acctLabel(row), code: row.code || '', ...props });

// The steps: Revenue splits into Cost of Sales and Gross Profit, Gross Profit
// into Operating Expenses and Operating Income, and Operating Income with
// Other Income pays Other Expenses and leaves Net Income.
//   col 0 revenue accounts | 1 Revenue | 2 Gross Profit, Cost of Sales, other
//   income accounts | 3 Operating Income, Operating Expenses, cost of sales
//   accounts, Other Income | 4 Net Income, Other Expenses, expense accounts |
//   5 other expense accounts
function pnlCascade(result, at, { p, G, O, N, gpRow, opRow, niRow, notes }) {
  const g = graph(result, at);
  // Nodes are added in the order they stand in their columns: Other Income
  // and its accounts sit just under the profit they join, so their bands stay short.
  const rev = incomeSection(g, p.revenue, { id: 'revenue', label: 'Revenue', col: 1, accCol: 0, offCol: 2 });
  const gp = g.node('gross', { label: 'Gross Profit', col: 2, tone: 'in', row: gpRow, kind: 'section' });
  const op = g.node('operating', { label: 'Operating Income', col: 3, tone: 'in', row: opRow, kind: 'section' });
  // Net Income leads its column; a Net Loss stands at the foot of the column
  // before it (beside Operating and Other Income, covering what they could not).
  const ni = N >= 0 ? g.node('net', { label: 'Net Income', col: 4, tone: 'in', row: niRow, kind: 'section' }) : null;
  const oi = p.other_income.net > 0.005 || p.other_income.offsets > 0.005
    ? incomeSection(g, p.other_income, { id: 'other_income', label: 'Other Income', col: 3, accCol: 2, offCol: 4 }) : null;
  const cos = g.node('cogs', { label: 'Cost of Sales', col: 2, tone: 'cost', row: p.cogs.head, kind: 'section' });
  const opex = g.node('expense', { label: 'Operating Expenses', col: 3, tone: 'cost', row: p.expense.head, kind: 'section' });
  const ox = g.node('other_expense', { label: 'Other Expenses', col: 4, tone: 'cost', row: p.other_expense.head, kind: 'section' });
  g.link(rev, gp, G, 'in', gpRow);
  g.link(rev, cos, p.cogs.net, 'cost', p.cogs.head);
  costSection(g, p.cogs, { id: 'cogs', label: 'Cost of Sales', col: 2, accCol: 3, creditCol: 1 });
  g.link(gp, op, O, 'in', opRow);
  g.link(gp, opex, p.expense.net, 'cost', p.expense.head);
  costSection(g, p.expense, { id: 'expense', label: 'Operating Expenses', col: 3, accCol: 4, creditCol: 2 });
  // Other Expenses are paid from Operating Income first, then Other Income;
  // what is left of each is Net Income. A shortfall is the Net Loss.
  const OX = p.other_expense.net;
  const OI = p.other_income.net;
  const fromOp = Math.min(OX, O);
  const fromOi = Math.min(OX - fromOp, OI);
  g.link(op, ox, fromOp, 'cost', p.other_expense.head);
  if (oi) g.link(oi, ox, fromOi, 'cost', p.other_expense.head);
  if (ni) {
    g.link(op, ni, O - fromOp, 'in', niRow);
    if (oi) g.link(oi, ni, OI - fromOi, 'in', niRow);
  } else {
    g.link(g.node('net', { label: 'Net Loss', col: 3, tone: 'loss', row: niRow, kind: 'section' }), ox, -N, 'loss', niRow);
  }
  costSection(g, p.other_expense, { id: 'other_expense', label: 'Other Expenses', col: 4, accCol: 5, creditCol: 3 });
  return g.done({ notes, base: p.revenue.net, baseWord: 'of revenue', emptyText: 'Nothing to draw: no revenue or costs posted in this column.' });
}

// When a step goes negative (costs over revenue, a negative section) the
// steps cannot be drawn: the picture is everything that came in on the left
// - the income sections, and the loss that covered the rest - and everything
// it paid for on the right.
//   col 0 income accounts | 1 income sections, Net Loss | 2 the total |
//   3 cost sections, Net Income | 4 cost accounts
function pnlBalanced(result, at, { p, N, niRow, notes }) {
  const g = graph(result, at);
  const total = g.node('total', { label: N >= 0 ? 'Total Income' : 'Total Costs', col: 2, tone: 'pool', drill: null, kind: 'section' });
  const income = [['revenue', 'Revenue', PNL_LIMIT.revenue], ['other_income', 'Other Income', PNL_LIMIT.other_income]];
  const costs = [['cogs', 'Cost of Sales'], ['expense', 'Operating Expenses'], ['other_expense', 'Other Expenses']];
  income.forEach(([key, label]) => {
    const part = p[key];
    if (part.net >= 0) {
      g.link(incomeSection(g, part, { id: key, label, col: 1, accCol: 0, offCol: 3 }), total, part.net, 'in', part.head);
    }
  });
  if (N < 0) g.link(g.node('net', { label: 'Net Loss', col: 1, tone: 'loss', row: niRow, kind: 'section' }), total, -N, 'loss', niRow);
  // A section on the wrong side of zero (revenue that is negative, a cost
  // that nets to a credit) stands on the other side as one node.
  income.forEach(([key, label]) => {
    const part = p[key];
    if (part.net < 0) g.link(total, g.node(key, { label, col: 3, tone: 'cost', row: part.head, kind: 'section' }), -part.net, 'cost', part.head);
  });
  costs.forEach(([key, label]) => {
    const part = p[key];
    if (part.net >= 0) {
      const sid = g.node(key, { label, col: 3, tone: 'cost', row: part.head, kind: 'section' });
      g.link(total, sid, part.net, 'cost', part.head);
      costSection(g, part, { id: key, label, col: 3, accCol: 4, creditCol: 2 });
    } else {
      g.link(g.node(key, { label, col: 1, tone: 'in', row: part.head, kind: 'section' }), total, -part.net, 'in', part.head);
    }
  });
  if (N > 0) g.link(total, g.node('net', { label: 'Net Income', col: 3, tone: 'in', row: niRow, kind: 'section' }), N, 'in', niRow);
  const why = N < 0
    ? 'Costs are more than income in this column, so the picture shows what came in - revenue, other income and the loss that covered the rest - and what it paid for.'
    : 'A step of the statement is below zero in this column, so the picture shows what came in and what it paid for, without the steps between.';
  const base = p.revenue.net > 0 ? p.revenue.net : null;
  return g.done({ notes: [why, ...notes], base, baseWord: 'of revenue', emptyText: 'Nothing to draw: no revenue or costs posted in this column.' });
}

// ── Statement of Cash Flows ──────────────────────────────────────────────────
const CASH_SECTIONS = [['operating', 'Operating Activities'], ['investing', 'Investing Activities'], ['financing', 'Financing Activities']];
const CASH_LIMIT = 6;

//   col 0 lines that brought cash in | 1 Cash at Beginning, each activity's
//   inflow | 2 Cash | 3 Cash at End, each activity's outflow | 4 lines that
//   took cash out
function cashFlowFlow(result, at) {
  const rows = result.rows || [];
  const g = graph(result, at);
  const begin = rows.find((r) => r.kind === 'subtotal' && /^Cash at Beginning/.test(r.label || '')) || null;
  const end = rows.find((r) => r.kind === 'grand' && /^Cash at End/.test(r.label || '')) || null;
  const odd = rows.find((r) => r.kind === 'warn') || null;
  const cash = g.node('cash', { label: 'Cash', col: 2, tone: 'pool', drill: null, kind: 'section' });
  const b = round2(num(begin?.values?.[at]));
  const e = round2(num(end?.values?.[at]));
  // Cash at the start comes in and cash at the end goes out - the long band
  // straight through the middle. An overdrawn balance stands on the other side.
  if (b > 0) g.link(g.node('begin', { label: 'Cash at Beginning', col: 1, tone: 'cash', row: begin, kind: 'section' }), cash, b, 'cash', begin);
  if (e > 0) g.link(cash, g.node('end', { label: 'Cash at End', col: 3, tone: 'cash', row: end, kind: 'section' }), e, 'cash', end);
  CASH_SECTIONS.forEach(([key, label]) => {
    const head = rows.find((r) => r.kind === 'section' && r.section === key) || null;
    const lines = rows.filter((r) => r.kind === 'account' && r.section === key).map((row) => ({ row, value: round2(num(row.values?.[at])) })).filter((l) => !tiny(l.value));
    [[1, 'in', lines.filter((l) => l.value > 0)], [-1, 'out', lines.filter((l) => l.value < 0)]].forEach(([sign, side, list]) => {
      if (!list.length) return;
      const ordered = [...list].sort((x, y) => Math.abs(y.value) - Math.abs(x.value));
      const shown = ordered.slice(0, CASH_LIMIT);
      const rest = ordered.slice(CASH_LIMIT);
      const sid = g.node(`${side}:${key}`, { label, col: sign > 0 ? 1 : 3, tone: sign > 0 ? 'in' : 'cost', row: head, kind: 'section', side });
      const total = sum(list, (l) => Math.abs(l.value));
      if (sign > 0) g.link(sid, cash, total, 'in', head); else g.link(cash, sid, total, 'cost', head);
      shown.forEach((l) => {
        const nid = g.node(`${side}:${key}:${l.row.code || l.row.title}`, acctNode(l.row, { col: sign > 0 ? 0 : 4, tone: sign > 0 ? 'in' : 'cost', row: l.row }));
        if (sign > 0) g.link(nid, sid, l.value, 'in', l.row); else g.link(sid, nid, -l.value, 'cost', l.row);
      });
      if (rest.length) {
        const mid = g.node(`${side}:${key}:more`, { label: moreLabel(rest.length, 'Line'), col: sign > 0 ? 0 : 4, tone: sign > 0 ? 'in' : 'cost', kind: 'more', drill: null });
        const v = sum(rest, (l) => Math.abs(l.value));
        if (sign > 0) g.link(mid, sid, v, 'in'); else g.link(sid, mid, v, 'cost');
      }
    });
  });
  // What the balance sheet does not explain stands where it falls, named.
  const u = round2(num(odd?.values?.[at]));
  if (u > 0.005) g.link(g.node('odd', { label: 'Not Explained', col: 1, tone: 'loss', row: odd }), cash, u, 'loss', odd);
  if (u < -0.005) g.link(cash, g.node('odd', { label: 'Not Explained', col: 3, tone: 'loss', row: odd }), -u, 'loss', odd);
  if (b < -0.005) g.link(cash, g.node('begin', { label: 'Overdrawn at Beginning', col: 3, tone: 'loss', row: begin }), -b, 'loss', begin);
  if (e < -0.005) g.link(g.node('end', { label: 'Overdrawn at End', col: 1, tone: 'loss', row: end }), cash, -e, 'loss', end);
  return g.done({ notes: ['Cash at the beginning and everything that brought cash in are on the left; everything that took cash out and the cash at the end are on the right.'], emptyText: 'Nothing to draw: no cash moved in this period.' });
}

// ── Spend by Vendor ──────────────────────────────────────────────────────────
const VENDOR_ACCOUNTS = 10;
const VENDOR_VENDORS = 12;

//   col 0 what it was for (accounts) | 1 who was paid (vendors)
function vendorFlow(result, at) {
  const rows = result.rows || [];
  const groups = new Map(rows.filter((r) => r.kind === 'group').map((r) => [r.group, r]));
  const lines = rows.filter((r) => r.kind === 'account' && r.group).map((row) => ({ row, value: round2(num(row.values?.[at])) })).filter((l) => !tiny(l.value));
  const credits = round2(-sum(lines.filter((l) => l.value < 0), (l) => l.value));
  const spend = lines.filter((l) => l.value > 0);
  // That column's window, for the account and vendor nodes (each table row
  // carries its own; any one of them names the window).
  const win = rows.find((r) => r.drills?.[at])?.drills?.[at] || null;
  const windowOnly = win ? Object.fromEntries(Object.entries(win).filter(([k]) => k !== 'party')) : null;

  const byAccount = new Map();
  const byVendor = new Map();
  spend.forEach((l) => {
    const akey = l.row.code || `~${l.row.title}`;
    const a = byAccount.get(akey) || { key: akey, code: l.row.code, title: l.row.title, value: 0 };
    a.value = round2(a.value + l.value);
    byAccount.set(akey, a);
    const v = byVendor.get(l.row.group) || { key: l.row.group, value: 0, party: l.row.drills?.[at]?.party || l.row.drills?.find?.((d) => d?.party)?.party || null };
    v.value = round2(v.value + l.value);
    byVendor.set(l.row.group, v);
  });
  const none = 'v:~none';
  const topAccounts = new Set([...byAccount.values()].sort((x, y) => y.value - x.value).slice(0, VENDOR_ACCOUNTS).map((a) => a.key));
  const named = [...byVendor.values()].filter((v) => v.key !== none).sort((x, y) => y.value - x.value);
  const topVendors = new Set(named.slice(0, VENDOR_VENDORS).map((v) => v.key));
  const moreAccounts = byAccount.size - topAccounts.size;
  const moreVendors = named.length - topVendors.size;

  const g = graph(result, at);
  // Accounts and vendors, largest first; the grouped rest and No Vendor last.
  [...byAccount.values()].filter((a) => topAccounts.has(a.key)).sort((x, y) => y.value - x.value).forEach((a) => {
    g.node(`a:${a.key}`, acctNode(a, { col: 0, tone: 'cost', row: { kind: 'account', code: a.code || '', title: a.title || '' }, drill: a.code && windowOnly ? windowOnly : null }));
  });
  if (moreAccounts) g.node('a:more', { label: moreLabel(moreAccounts, 'Account'), col: 0, tone: 'cost', kind: 'more', drill: null });
  named.filter((v) => topVendors.has(v.key)).forEach((v) => {
    g.node(`v:${v.key}`, { label: v.party?.name || groups.get(v.key)?.label || v.key, code: v.party?.code || '', codeWord: 'Vendor', col: 1, tone: 'in', row: { kind: 'account', code: '', title: '' }, drill: v.party && windowOnly ? { ...windowOnly, party: v.party } : null, kind: 'section' });
  });
  if (moreVendors) g.node('v:more', { label: moreLabel(moreVendors, 'Vendor'), col: 1, tone: 'in', kind: 'more', drill: null });
  if (byVendor.has(none)) g.node(`v:${none}`, { label: 'No Vendor', col: 1, tone: 'pool', drill: null, kind: 'section' });

  // One band per account and vendor; a band that is exactly one table row
  // opens that row's lines.
  const bands = new Map();
  spend.forEach((l) => {
    const akey = l.row.code || `~${l.row.title}`;
    const src = topAccounts.has(akey) ? `a:${akey}` : 'a:more';
    const tgt = l.row.group === none || topVendors.has(l.row.group) ? `v:${l.row.group}` : 'v:more';
    const k = `${src}>${tgt}`;
    const b = bands.get(k) || { src, tgt, value: 0, rows: [] };
    b.value = round2(b.value + l.value);
    b.rows.push(l.row);
    bands.set(k, b);
  });
  [...bands.values()].forEach((b) => {
    const one = b.rows.length === 1 ? b.rows[0] : null;
    g.link(b.src, b.tgt, b.value, b.tgt === `v:${none}` ? 'pool' : 'in', one);
  });
  const total = sum(spend, (l) => l.value);
  const notes = ['What it was for is on the left, who was paid on the right; the wider the band, the more was paid.'];
  if (credits > 0.005) notes.push(`Credits of ${credits.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} (refunds, reversals) are left out of the picture - the table nets them in.`);
  return g.done({ notes, base: total, baseWord: 'of spend', emptyText: 'Nothing to draw: no spend posted in this column.' });
}

const BUILDERS = { pnl: pnlFlow, 'cash-flow': cashFlowFlow, 'vendor-spend': vendorFlow };

/**
 * The picture of one report column: { nodes, links, notes, base, baseWord }
 * or { empty: '...' }. A node: { id, label, col, tone, row, drill, kind? }
 * (tone: in | cost | loss | cash | pool; kind 'section' names a total, 'more'
 * a group). A link: { source, target, value, tone, row, drill }. Amounts are
 * all positive - the side a node stands on says which way the money went.
 */
export function flowGraph(result, at) {
  const build = BUILDERS[result?.config?.report];
  if (!build) return { empty: 'This report has no Flow view.' };
  if (!(result.columns || [])[at]) return { empty: 'Nothing to draw: pick a column.' };
  return build(result, at);
}

/** "1.91M", "260K", "48.2K", "940" - the amount beside a node; the card has the exact one. */
export function shortAmount(value) {
  const v = Math.abs(Number(value) || 0);
  const sign = Number(value) < 0 ? '-' : '';
  const cut = (n, unit) => {
    const digits = n >= 100 ? 0 : n >= 10 ? 1 : 2;
    return `${sign}${Number(n.toFixed(digits)).toLocaleString('en-US', { maximumFractionDigits: digits })}${unit}`;
  };
  if (v >= 1e9) return cut(v / 1e9, 'B');
  if (v >= 1e6) return cut(v / 1e6, 'M');
  if (v >= 1e4) return cut(v / 1e3, 'K');
  return `${sign}${Math.round(v).toLocaleString('en-US')}`;
}

// ── Layout ───────────────────────────────────────────────────────────────────
/**
 * Where everything goes, for a box `width` wide: columns evenly apart with
 * room for the first column's labels on the left and the last column's on
 * the right; a node as tall as its amount (its room never shorter than its
 * label: two lines for a total, one for anything else), kept in the order the model gave; each node then eased
 * toward the nodes it joins so the bands run as straight as they can.
 * Returns { width, height, nodes: [{ ...node, value, x, y, h }], links:
 * [{ ...link, sy, ty, w, path }], step }.
 */
const LAYOUT_ONLY = new Set(['inV', 'outV', 'top']);
// How wide a node's label is drawn, in px, when the caller does not say:
// about 7px a letter for the name, and the short amount beside or under it.
const guessLabel = (n) => (n.label || '').length * 6.9 + 48;
export function layoutFlow(g, { width = 1000, nodeW = 10, gap = 12, slot = 34, lineSlot = 20, labelW = 240, minHeight = 360, labelWidth = guessLabel, band = 48 } = {}) {
  const nodes = g.nodes.map((n) => ({ ...n, inV: 0, outV: 0 }));
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const links = g.links.map((l) => ({ ...l, s: byId.get(l.source), t: byId.get(l.target) }));
  links.forEach((l) => { l.s.outV += l.value; l.t.inV += l.value; });
  nodes.forEach((n) => { n.value = round2(Math.max(n.inV, n.outV)); });
  const colCount = Math.max(...nodes.map((n) => n.col)) + 1;
  const columns = Array.from({ length: colCount }, (_x, c) => nodes.filter((n) => n.col === c).sort((a, b) => a.order - b.order));
  // A total carries two lines (its name over its amount), any other node one.
  const least = (n) => (n.kind === 'section' ? slot : lineSlot);
  let height = Math.round(Math.max(minHeight, ...columns.map((col) => col.reduce((s, n) => s + least(n) + gap, -gap))));

  // One scale for every column: the tallest column fills the height.
  let k = Math.min(...columns.filter((c) => c.length).map((col) => (height - gap * (col.length - 1)) / Math.max(sum(col, (n) => n.value), 1)));
  for (let i = 0; i < 30; i += 1) {
    const over = columns.some((col) => col.reduce((s, n) => s + Math.max(n.value * k, least(n)), 0) + gap * (col.length - 1) > height + 0.5);
    if (!over) break;
    k *= 0.95;
  }
  // Still too tall (one huge amount beside many small ones): the picture grows instead.
  height = Math.max(height, Math.ceil(Math.max(...columns.map((col) => col.reduce((s, n) => s + Math.max(n.value * k, least(n)), 0) + gap * (col.length - 1)))));
  nodes.forEach((n) => { n.h = Math.max(n.value * k, 2); n.slot = Math.max(n.h, least(n)); });

  // Columns stand as far apart as their labels need (the first column's
  // labels on its left, every other column's on its right), never wider than
  // `labelW`; whatever room is left is shared out evenly for the bands, at
  // least `band` each. A narrow box shrinks the label room, never the bands.
  const want = columns.map((col) => Math.min(Math.max(0, ...col.map((n) => labelWidth(n))), labelW) + 14);
  const leftW = colCount > 1 ? want[0] : 0;
  const rightW = want[colCount - 1];
  const middle = want.slice(1, -1);
  const spans = Math.max(colCount - 1, 1);
  const free = width - leftW - rightW - nodeW * colCount;
  let roomScale = 1;
  const middleSum = sum(middle);
  if (colCount > 1 && free - middleSum < band * spans) roomScale = Math.max((free - band * spans) / Math.max(middleSum, 1), 0.35);
  const rooms = middle.map((w) => w * roomScale);
  const share = colCount > 1 ? Math.max((free - sum(rooms)) / spans, band) : 0;
  const xs = [leftW];
  for (let c = 1; c < colCount; c += 1) xs.push(xs[c - 1] + nodeW + share + (c > 1 ? rooms[c - 2] : 0));
  nodes.forEach((n) => {
    n.x = xs[n.col];
    // The room a label has: up to the edge of the picture for the first and
    // last columns, up to the next column for the others.
    n.room = n.col === 0 && colCount > 1 ? leftW - 14 : n.col === colCount - 1 ? rightW - 14 : xs[n.col + 1] - xs[n.col] - nodeW - 20;
  });
  const fullWidth = xs[colCount - 1] + nodeW + rightW;
  const step = colCount > 1 ? (xs[colCount - 1] - xs[0]) / (colCount - 1) : 0;

  // Stacked in order and centered, then eased toward their neighbors.
  const settle = (col) => {
    let y = 0;
    col.forEach((n) => { n.top = Math.max(n.top, y); y = n.top + n.slot + gap; });
    let bottom = height;
    for (let i = col.length - 1; i >= 0; i -= 1) {
      const n = col[i];
      n.top = Math.min(n.top, bottom - n.slot);
      bottom = n.top - gap;
    }
    col.forEach((n) => { n.top = Math.max(n.top, 0); });
  };
  columns.forEach((col) => {
    const used = col.reduce((s, n) => s + n.slot, 0) + gap * Math.max(col.length - 1, 0);
    let y = (height - used) / 2;
    col.forEach((n) => { n.top = y; y += n.slot + gap; });
  });
  const center = (n) => n.top + n.slot / 2;
  const ease = (col, pick) => {
    col.forEach((n) => {
      const ends = pick(n);
      const w = sum(ends, (e) => e.value);
      if (w > 0) n.top = ends.reduce((s, e) => s + center(e.other) * e.value, 0) / w - n.slot / 2;
    });
    settle(col);
  };
  for (let pass = 0; pass < 6; pass += 1) {
    for (let c = 1; c < colCount; c += 1) ease(columns[c], (n) => links.filter((l) => l.t === n).map((l) => ({ other: l.s, value: l.value })));
    for (let c = colCount - 2; c >= 0; c -= 1) ease(columns[c], (n) => links.filter((l) => l.s === n).map((l) => ({ other: l.t, value: l.value })));
  }
  nodes.forEach((n) => { n.y = n.top + (n.slot - n.h) / 2; });

  // Bands leave a node in the order of where they go, and arrive in the order of where they came from.
  nodes.forEach((n) => {
    let sy = n.y;
    links.filter((l) => l.s === n).sort((a, b) => center(a.t) - center(b.t) || a.t.order - b.t.order).forEach((l) => { l.sy = sy; sy += l.value * k; });
    let ty = n.y;
    links.filter((l) => l.t === n).sort((a, b) => center(a.s) - center(b.s) || a.s.order - b.s.order).forEach((l) => { l.ty = ty; ty += l.value * k; });
  });
  const out = links.map(({ s, t, ...l }) => {
    const w = Math.max(l.value * k, 1);
    const x0 = s.x + nodeW;
    const x1 = t.x;
    const xm = (x0 + x1) / 2;
    const r = (v) => Math.round(v * 10) / 10;
    const path = `M${r(x0)},${r(l.sy)}C${r(xm)},${r(l.sy)} ${r(xm)},${r(l.ty)} ${r(x1)},${r(l.ty)}L${r(x1)},${r(l.ty + w)}C${r(xm)},${r(l.ty + w)} ${r(xm)},${r(l.sy + w)} ${r(x0)},${r(l.sy + w)}Z`;
    return { ...l, w, path };
  });
  return {
    width: Math.ceil(fullWidth),
    height,
    step,
    nodeW,
    nodes: nodes.map((n) => Object.fromEntries(Object.entries(n).filter(([k]) => !LAYOUT_ONLY.has(k)))),
    links: out,
  };
}
