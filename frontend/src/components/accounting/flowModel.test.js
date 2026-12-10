import { describe, expect, it } from 'vitest';
import { flowColumns, flowDefaultKey, flowGraph, flowOffered, layoutFlow, sectionParts } from './flowModel';

const drill = { from: '2026-01-01', to: '2026-11-30', book: 'accrual' };
const col = [{ key: 'cur', label: '01/01/2026 - 11/30/2026', type: 'amount', drill }];
const sec = (section, label, v) => ({ kind: 'section', section, label, count: 1, values: [v] });
const acct = (section, code, title, v) => ({ kind: 'account', section, code, title, values: [v] });

function pnl({ revenue = 1000, cogs = 300, expense = 500, otherIncome = 20, otherExpense = 50 } = {}) {
  const gross = revenue - cogs;
  const operating = gross - expense;
  const net = operating + otherIncome - otherExpense;
  return {
    config: { report: 'pnl' },
    columns: col,
    rows: [
      sec('revenue', 'Revenue', revenue), acct('revenue', '4000', 'Rent', revenue * 0.6), acct('revenue', '4010', 'Fees', revenue * 0.4),
      sec('cogs', 'Cost of Sales', cogs), acct('cogs', '5000', 'Merchandise', cogs),
      { kind: 'subtotal', label: 'Gross Profit', values: [gross] },
      sec('expense', 'Operating Expenses', expense), acct('expense', '6000', 'Payroll', expense * 0.7), acct('expense', '6010', 'Utilities', expense * 0.4), acct('expense', '6020', 'Refund', -expense * 0.1),
      { kind: 'subtotal', label: 'Operating Income', values: [operating] },
      sec('other_income', 'Other Income', otherIncome), acct('other_income', '7000', 'Interest', otherIncome),
      sec('other_expense', 'Other Expenses', otherExpense), acct('other_expense', '8000', 'Loan Interest', otherExpense),
      { kind: 'grand', label: 'Net Income', tone: true, values: [net] },
      { kind: 'margin', label: 'Net Profit Margin %', values: [net / revenue] },
    ],
  };
}

// Everything that flows into a node flows out of it, unless it is where a
// flow starts (nothing in) or ends (nothing out).
function balanced(g) {
  const io = new Map(g.nodes.map((n) => [n.id, { in: 0, out: 0 }]));
  g.links.forEach((l) => { io.get(l.source).out += l.value; io.get(l.target).in += l.value; });
  return [...io.entries()].filter(([, v]) => v.in > 0 && v.out > 0 && Math.abs(v.in - v.out) > 0.01).map(([id]) => id);
}
const node = (g, id) => g.nodes.find((n) => n.id === id);
const flowInto = (g, id) => g.links.filter((l) => l.target === id).reduce((s, l) => s + l.value, 0);

describe('flowModel', () => {
  it('offers the Flow only on the reports that are money moving', () => {
    expect(flowOffered('pnl')).toBe(true);
    expect(flowOffered('cash-flow')).toBe(true);
    expect(flowOffered('vendor-spend')).toBe(true);
    expect(flowOffered('balance-sheet')).toBe(false);
    expect(flowOffered('trial-balance')).toBe(false);
  });

  it('draws from amount columns and opens on the Total', () => {
    const result = { columns: [{ key: 'a', label: 'Jan', type: 'amount' }, { key: 'b', label: 'Feb', type: 'amount' }, { key: 'total', label: 'Total', type: 'amount', emphasis: true }, { key: 'pct', label: '%', type: 'pct' }] };
    expect(flowColumns(result).map((c) => c.key)).toEqual(['a', 'b', 'total']);
    expect(flowDefaultKey(result)).toBe('total');
    expect(flowDefaultKey({ columns: [{ key: 'cur', type: 'amount' }, { key: 'other', type: 'amount' }, { key: 'var', type: 'variance' }] })).toBe('cur');
  });

  it('splits a section into its largest accounts, the rest and its offsets', () => {
    const rows = [sec('expense', 'Operating Expenses', 90), acct('expense', '1', 'A', 50), acct('expense', '2', 'B', 30), acct('expense', '3', 'C', 20), acct('expense', '4', 'D', -10)];
    const p = sectionParts(rows, 'expense', 0, 2);
    expect(p.shown.map((l) => l.row.code)).toEqual(['1', '2']);
    expect(p.more).toEqual({ count: 1, value: 20 });
    expect(p.offsets).toBe(10);
    expect(p.net).toBe(90);
  });

  it('walks an income statement down its steps to net income', () => {
    const g = flowGraph(pnl(), 0);
    expect(g.empty).toBeUndefined();
    expect(balanced(g)).toEqual([]);
    expect(node(g, 'revenue').label).toBe('Revenue');
    expect(flowInto(g, 'gross')).toBeCloseTo(700);
    expect(flowInto(g, 'operating')).toBeCloseTo(200);
    expect(flowInto(g, 'net')).toBeCloseTo(170);
    expect(node(g, 'net').tone).toBe('in');
    // The refund in expenses is an offset flowing in, so the accounts still add up.
    expect(node(g, 'expense:offsets')).toBeTruthy();
    expect(g.base).toBe(1000);
    // Each node opens the lines its row opens in the table.
    expect(node(g, 'revenue:4000').drill).toEqual(drill);
    expect(node(g, 'revenue:4000').row.code).toBe('4000');
    // The picture shows the account's name; its number waits for the hover card.
    expect(node(g, 'revenue:4000').label).not.toMatch(/4000/);
    expect(node(g, 'revenue:4000').code).toBe('4000');
    expect(node(g, 'gross').row.label).toBe('Gross Profit');
  });

  it('shows a net loss as what covered the other expenses', () => {
    const g = flowGraph(pnl({ revenue: 1000, cogs: 300, expense: 600, otherIncome: 0, otherExpense: 300 }), 0);
    expect(balanced(g)).toEqual([]);
    const loss = node(g, 'net');
    expect(loss.label).toBe('Net Loss');
    expect(loss.tone).toBe('loss');
    expect(g.links.find((l) => l.source === 'net').value).toBeCloseTo(200);
  });

  it('falls back to in and out when costs are more than revenue', () => {
    const g = flowGraph(pnl({ revenue: 1000, cogs: 300, expense: 900, otherIncome: 0, otherExpense: 0 }), 0);
    expect(balanced(g)).toEqual([]);
    expect(node(g, 'total').label).toBe('Total Costs');
    expect(node(g, 'net').label).toBe('Net Loss');
    expect(flowInto(g, 'total')).toBeCloseTo(1200);
    expect(g.notes[0]).toMatch(/Costs are more than income/);
  });

  it('says so when there is nothing to draw', () => {
    const empty = flowGraph({ config: { report: 'pnl' }, columns: col, rows: [] }, 0);
    expect(empty.empty).toMatch(/Nothing to draw/);
    expect(flowGraph({ config: { report: 'balance-sheet' }, columns: col, rows: [] }, 0).empty).toBeTruthy();
  });

  it('draws cash from the beginning, through what came in and went out, to the end', () => {
    const result = {
      config: { report: 'cash-flow' },
      columns: col,
      rows: [
        sec('operating', 'Cash Flows From Operating Activities', 120), { kind: 'account', section: 'operating', code: '', title: 'Net Income', values: [150], noDrill: true }, acct('operating', '1200', 'Receivables', -30),
        sec('investing', 'Cash Flows From Investing Activities', -80), acct('investing', '1500', 'Equipment', -80),
        sec('financing', 'Cash Flows From Financing Activities', 10), acct('financing', '2500', 'Loan', 10),
        { kind: 'subtotal', label: 'Net Change in Cash', values: [50], noDrill: true },
        { kind: 'subtotal', label: 'Cash at Beginning of Period (12/31/2025)', values: [500], noDrill: true },
        { kind: 'grand', label: 'Cash at End of Period (11/30/2026)', tone: true, values: [550], noDrill: true },
      ],
    };
    const g = flowGraph(result, 0);
    expect(balanced(g)).toEqual([]);
    expect(flowInto(g, 'cash')).toBeCloseTo(500 + 150 + 10);
    expect(flowInto(g, 'end')).toBeCloseTo(550);
    expect(node(g, 'out:investing').label).toBe('Investing Activities');
    // A computed line opens nothing; an account opens its lines.
    expect(node(g, 'in:operating:Net Income').drill).toBeNull();
    expect(node(g, 'out:investing:1500').drill).toEqual(drill);
  });

  it('draws what each vendor was paid for, one band per account and vendor', () => {
    const party = { kind: 'vendor', code: 'V1', name: 'Acme' };
    const d = (p) => [{ ...drill, ...(p ? { party: p } : {}) }];
    const result = {
      config: { report: 'vendor-spend' },
      columns: [{ key: 'cur', label: 'Total', type: 'amount' }],
      rows: [
        { kind: 'group', group: 'v:V1', label: 'V1 Acme', values: [''], noDrill: true },
        { kind: 'account', group: 'v:V1', code: '6000', title: 'Repairs', values: [300], drills: d(party) },
        { kind: 'account', group: 'v:V1', code: '6010', title: 'Supplies', values: [-20], drills: d(party) },
        { kind: 'group', group: 'v:~none', label: 'No Vendor', values: [''], noDrill: true },
        { kind: 'account', group: 'v:~none', code: '6000', title: 'Repairs', values: [100], noDrill: true },
      ],
    };
    const g = flowGraph(result, 0);
    expect(node(g, 'a:6000').drill).toEqual(drill);
    expect(node(g, 'v:v:V1').drill).toEqual({ ...drill, party });
    expect(node(g, 'v:v:~none').label).toBe('No Vendor');
    expect(node(g, 'v:v:V1')).toMatchObject({ label: 'Acme', code: 'V1', codeWord: 'Vendor' });
    expect(node(g, 'a:6000')).toMatchObject({ label: 'Repairs', code: '6000' });
    const band = g.links.find((l) => l.source === 'a:6000' && l.target === 'v:v:V1');
    expect(band.value).toBe(300);
    expect(band.drill).toEqual({ ...drill, party });
    expect(g.notes.some((n) => /Credits of 20.00/.test(n))).toBe(true);
  });

  it('lays every node inside the picture with its bands attached', () => {
    const laid = layoutFlow(flowGraph(pnl(), 0), { width: 1200 });
    laid.nodes.forEach((n) => {
      expect(n.y).toBeGreaterThanOrEqual(0);
      expect(n.y + n.h).toBeLessThanOrEqual(laid.height + 0.5);
      expect(n.x).toBeGreaterThanOrEqual(0);
      expect(n.x).toBeLessThanOrEqual(laid.width);
    });
    laid.links.forEach((l) => {
      expect(l.path.startsWith('M')).toBe(true);
      expect(Number.isFinite(l.sy) && Number.isFinite(l.ty)).toBe(true);
    });
    // Nodes in one column never overlap.
    const byCol = {};
    laid.nodes.forEach((n) => { (byCol[n.col] ||= []).push(n); });
    Object.values(byCol).forEach((list) => {
      const sorted = [...list].sort((a, b) => a.y - b.y);
      sorted.slice(1).forEach((n, i) => expect(n.y).toBeGreaterThanOrEqual(sorted[i].y + sorted[i].h - 0.01));
    });
  });
});
