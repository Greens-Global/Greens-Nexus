import { describe, it, expect, vi } from 'vitest';
import {
  MAX_DIM_COLUMNS, cellHow, defaultConfig, resolveConfig, runReport, withAdjustments,
} from './reportModel';
import { spendLayout, VENDOR_CAPTION, NO_VENDOR_CAPTION } from './vendorSpend';
import { runBuilder } from './builderModel';

// 12/10/2026 (Neil: "It's critical we can drill down everything and see how
// these numbers are calculated"). Every figure on Reports opens its ledger
// lines; a figure that is worked out carries its How, whose parts open theirs.
// Nothing here changes a figure - only what it opens.

const NOW = new Date(2026, 9, 6);   // 10/06/2026

function fakeApi(answers = {}) {
  return {
    getAccountingPnl: vi.fn(async (from, to) => (answers.pnl ? answers.pnl({ from, to }) : { sections: [] })),
    getAccountingBalanceSheet: vi.fn(async (asof) => (answers.bs ? answers.bs({ asof }) : { sections: [] })),
    getAccountingTrialBalance: vi.fn(async () => (answers.tb ? answers.tb() : { rows: [], totals: { opening: 0, debit: 0, credit: 0, closing: 0 } })),
    getAccountingCashPosition: vi.fn(async (asof) => (answers.cash ? answers.cash({ asof }) : { accounts: [], total: 0 })),
    getAccountingBuckets: vi.fn(async (q) => (answers.buckets ? answers.buckets(q) : { rows: [], labels: {} })),
    searchAccountingLedger: vi.fn(async () => ({ rows: [], total: 0 })),
  };
}
const sum = (parts) => Math.round(parts.reduce((t, p) => t + (p.less ? -p.value : p.value), 0) * 100) / 100;

describe('Statement of Cash Flows: the cash figures open, the worked-out lines say how', () => {
  const pnl = { sections: [
    { key: 'revenue', accounts: [{ account_no: '41000', title: 'Rental Income', amount: 10000 }] },
    { key: 'expense', accounts: [{ account_no: '61000', title: 'Repairs', amount: 2000 }, { account_no: '68000', title: 'Depreciation Expense', amount: 1000 }] },
  ] };
  const bs = (cash, acc) => ({ sections: [
    { key: 'asset', accounts: [{ account_no: '10100', title: 'Chase Operating', amount: cash }, { account_no: '15900', title: 'Accumulated Depreciation', amount: acc }] },
    { key: 'equity', accounts: [{ account_no: '30000', title: 'Members Capital', amount: 0 }] },
  ] });
  const config = () => resolveConfig({ ...defaultConfig(NOW), report: 'cash-flow', preset: 'custom', from: '2026-01-01', to: '2026-09-30', entities: ['12000'] }, NOW);

  it('one cash account: Beginning and End Cash open its lines through their dates; Net Change and Net Income show how', async () => {
    const api = fakeApi({
      pnl: () => pnl,
      bs: ({ asof }) => (asof < '2026-01-01' ? bs(5000, -10000) : bs(8000, -11500)),
      cash: ({ asof }) => ({ accounts: [{ gl_code: '10100', account_name: 'Chase Operating', balance: asof < '2026-01-01' ? 5000 : 8000 }], total: asof < '2026-01-01' ? 5000 : 8000 }),
    });
    const r = await runReport(api, config());
    const row = (re) => r.rows.find((x) => re.test(x.label || x.title || ''));
    const begin = row(/^Cash at Beginning/);
    const end = row(/^Cash at End/);
    expect(begin.noDrill).toBeUndefined();
    expect(begin.drills[0]).toEqual({ from: '', to: '2025-12-31', book: 'accrual', account: '10100', accountName: 'Chase Operating' });
    expect(end.drills[0]).toEqual({ from: '', to: '2026-09-30', book: 'accrual', account: '10100', accountName: 'Chase Operating' });
    // Net Change: End less Beginning, each opening the account's lines.
    const change = row(/^Net Change in Cash/);
    expect(change.noDrill).toBe(true);
    const how = change.hows[0];
    expect(how.parts.map((p) => [p.value, !!p.less])).toEqual([[8000, false], [5000, true]]);
    expect(how.parts[0].drill).toMatchObject({ account: '10100', to: '2026-09-30', from: '' });
    expect(sum(how.parts)).toBe(how.result.value);
    // Net Income: the income statement's sections, and the Income Statement on the same window.
    const ni = r.rows.find((x) => x.kind === 'account' && x.title === 'Net Income');
    expect(ni.noDrill).toBe(true);
    expect(sum(ni.hows[0].parts)).toBe(7000);
    expect(ni.hows[0].statement).toEqual({ entities: ['12000'], from: '2026-01-01', to: '2026-09-30', book: 'accrual', report: 'pnl' });
    // The accumulated depreciation that moved by more than the expense: its account opens, the expense is taken off.
    const other = r.rows.find((x) => x.title === 'Other Changes in Accumulated Depreciation');
    expect(other.values[0]).toBe(500);
    expect(other.hows[0].parts[0].drill).toMatchObject({ account: '15900', from: '2026-01-01', to: '2026-09-30' });
    expect(sum(other.hows[0].parts)).toBe(500);
    // The figures up top open as their lines do.
    expect(r.summary.find((s) => s.label === 'Ending Cash').drill).toEqual(end.drills[0]);
    expect(r.summary.find((s) => s.label === 'Net Income').how).toBe(ni.hows[0]);
  });

  it('several cash accounts: each opens its own lines from the How; Not Explained shows its sum', async () => {
    const two = (a, b) => ({ accounts: [{ gl_code: '10100', account_name: 'Chase Operating', balance: a }, { gl_code: '10200', account_name: 'Chase Savings', balance: b }, { gl_code: '10300', account_name: 'Old', balance: 0 }], total: a + b });
    const api = fakeApi({
      pnl: () => pnl,
      bs: ({ asof }) => (asof < '2026-01-01' ? bs(5000, -10000) : bs(8000, -11500)),
      cash: ({ asof }) => (asof < '2026-01-01' ? two(4000, 1000) : two(6000, 3000)),
    });
    const r = await runReport(api, config());
    const end = r.rows.find((x) => /^Cash at End/.test(x.label));
    expect(end.noDrill).toBe(true);
    const how = end.hows[0];
    expect(how.parts.map((p) => p.drill)).toEqual([
      { from: '', to: '2026-09-30', book: 'accrual', account: '10100', accountName: 'Chase Operating' },
      { from: '', to: '2026-09-30', book: 'accrual', account: '10200', accountName: 'Chase Savings' },
    ]);
    expect(how.text).toMatch(/1 at zero is left out/);
    expect(sum(how.parts)).toBe(9000);
    expect(r.summary.find((s) => s.label === 'Ending Cash').how).toBe(how);
    // Cash moved 4,000; the statement explains 3,000 + (1,500 - 1,000 added back)... the rest is Not Explained.
    const odd = r.rows.find((x) => x.kind === 'warn');
    expect(odd.hows[0].parts[0]).toMatchObject({ label: 'Net Change in Cash', value: 4000 });
    expect(sum(odd.hows[0].parts)).toBe(odd.values[0]);
  });
});

describe('Spend by Vendor: every figure opens', () => {
  const periods = [{ key: '2026-02-01', from: '2026-02-01', to: '2026-02-28', label: 'Feb 2026' }, { key: '2026-01-01', from: '2026-01-01', to: '2026-01-31', label: 'Jan 2026' }];
  const reads = [
    { labels: { V1: 'Acme Power', V2: 'Bolt Supply' }, rows: [
      { account_no: '62100', title: 'Utilities', section: 'expense', bucket: 'V1', debit: 300, credit: 0 },
      { account_no: '62200', title: 'Supplies', section: 'expense', bucket: 'V2', debit: 50, credit: 10 },
      { account_no: '66000', title: 'Payroll', section: 'expense', bucket: '', debit: 900, credit: 0 },
      { account_no: '66100', title: 'Payroll Taxes', section: 'expense', bucket: '', debit: 100, credit: 0 },
    ] },
    { labels: {}, rows: [{ account_no: '62100', title: 'Utilities', section: 'expense', bucket: 'V1', debit: 200, credit: 0 }] },
  ];

  it('a vendor heading and its total open that vendor\'s lines in the column\'s window, saying what they hold', () => {
    const r = spendLayout(reads, periods, { book: 'cash' });
    const head = r.rows.find((x) => x.kind === 'group' && x.label === 'V1 Acme Power');
    const total = r.rows.find((x) => x.label === 'Total V1 Acme Power');
    expect(head.noDrill).toBeUndefined();
    expect(head.drills[1]).toEqual({ from: '2026-01-01', to: '2026-01-31', book: 'cash', party: { kind: 'vendor', code: 'V1', name: 'Acme Power' }, accountName: '', caption: VENDOR_CAPTION });
    expect(total.drills[2]).toMatchObject({ from: '2026-01-01', to: '2026-02-28', party: { code: 'V1' } });
  });

  it('No Vendor: its accounts open their lines with a caption; its total and Total Spend show how', () => {
    const r = spendLayout(reads, periods, { book: 'cash' });
    const payroll = r.rows.find((x) => x.kind === 'account' && x.code === '66000');
    expect(payroll.drills[0]).toEqual({ from: '2026-02-01', to: '2026-02-28', book: 'cash', caption: NO_VENDOR_CAPTION });
    const none = r.rows.find((x) => x.label === 'Total No Vendor');
    expect(none.noDrill).toBe(true);
    expect(none.hows[0].parts.map((p) => [p.label, p.value, p.drill.account])).toEqual([['66000 Payroll', 900, '66000'], ['66100 Payroll Taxes', 100, '66100']]);
    expect(none.hows[1]).toBeUndefined();   // nothing in January
    const grand = r.rows.find((x) => x.kind === 'grand');
    const how = grand.hows[2];
    expect(sum(how.parts)).toBe(grand.values[2]);
    expect(how.parts.find((p) => p.label === 'V1 Acme Power').drill).toMatchObject({ party: { code: 'V1' }, from: '2026-01-01', to: '2026-02-28' });
    expect(how.parts.find((p) => p.label === 'No Vendor').drill).toBeUndefined();
    expect(r.summary.find((s) => s.label === 'Total Spend').how).toBe(how);
    expect(r.summary.find((s) => s.label === 'No Vendor').how).toBe(none.hows[2]);
  });
});

describe('the Other column of a run by vendor shows the vendors it gathers', () => {
  it('each figure in Other lists its vendors, each opening its lines on that account', async () => {
    const rows = [];
    const line = (vendor, amount) => ({ account_no: '61000', title: 'Repairs', section: 'expense', bucket: vendor, debit: amount, credit: 0 });
    for (let i = 1; i <= MAX_DIM_COLUMNS + 2; i += 1) rows.push(line(`V${i}`, i * 10));
    rows.push({ account_no: '41000', title: 'Rent', section: 'revenue', bucket: 'V60', debit: 0, credit: 1 });
    const config = resolveConfig({ ...defaultConfig(NOW), cols: 'vendor', preset: 'custom', from: '2026-01-01', to: '2026-09-30' }, NOW);
    const r = await runReport(fakeApi({ buckets: () => ({ labels: { V1: 'Acme' }, rows }) }), config);
    const at = r.columns.findIndex((c) => /^Other/.test(c.label));
    expect(r.columns[at].drill).toBeNull();
    const repairs = r.rows.find((x) => x.code === '61000');
    const how = repairs.hows[at];
    expect(how.parts.map((p) => p.label)).toEqual(['V2', 'V1 Acme']);
    expect(how.parts[1].drill).toEqual({ from: '2026-01-01', to: '2026-09-30', book: 'accrual', party: { kind: 'vendor', code: 'V1', name: 'Acme' }, account: '61000', accountName: 'Repairs' });
    expect(sum(how.parts)).toBe(repairs.values[at]);
    // The section total and Net Income in Other, value by value.
    const expense = r.rows.find((x) => x.kind === 'section' && x.section === 'expense');
    expect(sum(expense.hows[at].parts)).toBe(expense.values[at]);
    expect(expense.hows[at].parts[0].drill.account).toBeUndefined();
    const net = r.rows.find((x) => x.label === 'Net Income');
    expect(sum(net.hows[at].parts)).toBe(net.values[at]);
  });
});

describe('a variance, a percent and the margin say how they are worked out', () => {
  const pnl = (amount) => ({ sections: [{ key: 'revenue', accounts: [{ account_no: '41000', title: 'Rental Income', amount }] }, { key: 'expense', accounts: [{ account_no: '61000', title: 'Repairs', amount: amount / 4 }] }] });
  it('a comparison: Variance $ is the two columns, each opening its own lines', async () => {
    const config = resolveConfig({ ...defaultConfig(NOW), cols: 'prior_year', preset: 'custom', from: '2026-01-01', to: '2026-09-30' }, NOW);
    const r = await runReport(fakeApi({ pnl: ({ from }) => pnl(from.startsWith('2026') ? 1200 : 1000) }), config);
    const rent = r.rows.find((x) => x.code === '41000');
    const v = cellHow(rent, r.columns, 2);
    expect(v.parts.map((p) => [p.value, !!p.less])).toEqual([[1200, false], [1000, true]]);
    expect(v.parts[0].drill).toMatchObject({ account: '41000', from: '2026-01-01', to: '2026-09-30' });
    expect(v.parts[1].drill).toMatchObject({ account: '41000', from: '2025-01-01', to: '2025-09-30' });
    expect(v.result.value).toBe(200);
    const p = cellHow(rent, r.columns, 3);
    expect(p.result.text).toBe('20.0%');
    // The margin: Net Income over income, the figures already on the statement.
    const margin = r.rows.find((x) => x.kind === 'margin');
    expect(margin.hows[0].parts.map((x) => x.value)).toEqual([900, 1200]);
    expect(margin.hows[0].result.text).toBe('75.0%');
    expect(margin.hows[2]).toBeUndefined();
  });

  it('against a budget: the budget side has no lines, and says so', async () => {
    const config = resolveConfig({ ...defaultConfig(NOW), report: 'budget', preset: 'custom', from: '2026-01-01', to: '2026-09-30' }, NOW);
    const api = { ...fakeApi({ pnl: () => pnl(1200) }), getAccountingReportBudget: vi.fn(async () => ({ budget_id: 'STD', rows: [{ section: 'revenue', account_no: '41000', title: 'Rental Income', amount: 1500 }] })) };
    const r = await runReport(api, config);
    expect(r.columns.map((c) => c.type)).toEqual(['amount', 'amount', 'variance', 'pct']);
    expect(r.columns[1].drill).toBeNull();
    const rent = r.rows.find((x) => x.code === '41000');
    expect(rent.values.slice(0, 3)).toEqual([1200, 1500, -300]);
    const v = cellHow(rent, r.columns, 2);
    expect(v.parts[1].drill).toBeNull();
    expect(v.text).toMatch(/is not posted, so it has no lines/);
  });
});

describe('Adjustments: the Adjusted figure opens the posted lines and says what moved it', () => {
  it('a moved line shows As Reported (its lines) plus the adjustment; an unmoved one opens its lines', async () => {
    const full = () => ({ sections: [
      { key: 'revenue', accounts: [{ account_no: '41000', title: 'Rental Income', amount: 1000 }] },
      { key: 'expense', accounts: [{ account_no: '61000', title: 'Repairs', amount: 300 }] },
    ] });
    const config = resolveConfig({ ...defaultConfig(NOW), preset: 'custom', from: '2026-01-01', to: '2026-09-30' }, NOW);
    const r = await runReport(fakeApi({ pnl: full }), config);
    const adjusted = withAdjustments(r, [{ account: '61000', amount: -100, note: 'Gate - capital' }]);
    const posted = { from: '2026-01-01', to: '2026-09-30', book: 'accrual' };
    expect(adjusted.columns[2].drill).toEqual(posted);
    const repairs = adjusted.rows.find((x) => x.code === '61000');
    const how = repairs.hows[2];
    expect(how.parts).toEqual([
      { label: 'As Reported', value: 300, drill: { account: '61000', accountName: 'Repairs', ...posted } },
      { label: 'Adjustment - Gate - capital', value: -100 },
    ]);
    expect(how.result).toEqual({ label: 'Adjusted', value: 200 });
    const rent = adjusted.rows.find((x) => x.code === '41000');
    expect(rent.hows).toBeUndefined();
    expect(rent.drills[2]).toEqual(posted);
    // A subtotal the adjustment moved: As Reported opens every line of the period.
    const net = adjusted.rows.find((x) => x.label === 'Net Income');
    expect(net.hows[2].parts[0].drill).toEqual({ account: '', accountName: 'Net Income', ...posted });
    expect(sum(net.hows[2].parts)).toBe(net.values[2]);
  });
});

describe('General Ledger groups, Trial Balance and Cash Position', () => {
  const NOW_GL = new Date(2026, 9, 6);
  const tb = {
    org: 'Greens Global', generated_at: '2026-10-06', totals: { opening: 0, debit: 300, credit: 300, closing: 0 },
    rows: [
      { account_no: '10100', title: 'Chase Operating', class: 'Bank', class_rank: 1, group: 'Bank', opening: 1000, debit: 0, credit: 300, closing: 700 },
      { account_no: '10200', title: 'Chase Savings', class: 'Bank', class_rank: 1, group: 'Bank', opening: 0, debit: 300, credit: 0, closing: 300 },
    ],
  };
  it('a group\'s total and folded heading list its accounts, each opening its lines', async () => {
    const api = fakeApi({ tb: () => tb });
    const r = await runReport(api, resolveConfig({ ...defaultConfig(NOW_GL), report: 'general-ledger', preset: 'custom', from: '2026-01-01', to: '2026-09-30' }, NOW_GL));
    const total = r.rows.find((x) => x.label === 'Total Bank');
    const head = r.rows.find((x) => x.kind === 'group');
    expect(head.hows).toBe(total.hows);
    expect(total.hows[4].parts).toEqual([{ label: '10100 Chase Operating', value: 300, drill: { from: '2026-01-01', to: '2026-09-30', book: 'accrual', account: '10100', accountName: 'Chase Operating' } }]);
    expect(total.hows[5].parts.map((p) => [p.value, p.drill.from, p.drill.to])).toEqual([[700, '', '2026-09-30'], [300, '', '2026-09-30']]);
    expect(sum(total.hows[5].parts)).toBe(total.values[5]);
  });

  it('a Trial Balance as of a date: Debits and Credits open as the Total row does; the made-up Retained Earnings line lists its accounts', async () => {
    const through = [
      { section: 'asset', account_no: '11341', title: 'Chase Checking', debit: 5000, credit: 1000 },
      { section: 'equity', account_no: '30100', title: 'Owner Capital', debit: 0, credit: 1800 },
      { section: 'revenue', account_no: '41101', title: 'Rental Income', debit: 0, credit: 2500 },
      { section: 'expense', account_no: '61101', title: 'Repairs', debit: 800, credit: 0 },
    ];
    const before = [
      { section: 'revenue', account_no: '41101', title: 'Rental Income', debit: 0, credit: 1000 },
      { section: 'expense', account_no: '61101', title: 'Repairs', debit: 300, credit: 0 },
    ];
    const api = fakeApi({ buckets: ({ to }) => ({ rows: to === '2026-09-30' ? through : before }) });
    const r = await runReport(api, resolveConfig({ ...defaultConfig(NOW), report: 'trial-balance', asof: '2026-09-30', asofToday: false }, NOW));
    expect(r.summary[0].drill).toEqual({ account: '', accountName: 'Trial Balance Total', from: '', to: '2026-09-30', book: 'accrual' });
    expect(r.summary[1].drill).toEqual(r.summary[0].drill);
    const retained = r.rows.find((x) => x.title === 'Retained Earnings (Prior Years)');
    expect(retained.noDrill).toBe(true);
    const how = retained.hows[2];
    expect(how.parts).toEqual([
      { label: '41101 Rental Income', value: -1000, drill: { from: '', to: '2025-12-31', book: 'accrual', account: '41101', accountName: 'Rental Income' } },
      { label: '61101 Repairs', value: 300, drill: { from: '', to: '2025-12-31', book: 'accrual', account: '61101', accountName: 'Repairs' } },
    ]);
    expect(sum(how.parts)).toBe(retained.values[2]);
  });

  it('Cash Position: Cash up top lists the accounts with a balance, each opening its lines', async () => {
    const api = fakeApi({ cash: () => ({ accounts: [{ gl_code: '10100', account_name: 'Operating', balance: 12.5 }, { gl_code: '10200', account_name: 'Old', balance: 0 }], total: 12.5 }) });
    const r = await runReport(api, resolveConfig({ ...defaultConfig(NOW), report: 'cash-position', asof: '2026-09-30', asofToday: false }, NOW));
    const how = r.summary[0].how;
    expect(how.parts).toEqual([{ label: '10100 Operating', value: 12.5, drill: { from: '', to: '2026-09-30', book: 'accrual', account: '10100', accountName: 'Operating' } }]);
    expect(how.result.value).toBe(12.5);
  });
});

describe('Report Builder', () => {
  it('every amount column carries a window, the Total included', async () => {
    const api = fakeApi({ buckets: ({ by }) => ({ rows: [
      { account_no: '41000', title: 'Rent', section: 'revenue', bucket: by === 'month' ? '2026-08-01' : '', debit: 0, credit: 100 },
      { account_no: '41000', title: 'Rent', section: 'revenue', bucket: by === 'month' ? '2026-09-01' : '', debit: 0, credit: 50 },
    ], labels: {} }) });
    const r = await runBuilder(api, { period: 'range', preset: 'custom', from: '2026-08-01', to: '2026-09-30', cols: 'month', groups: [], accounts: [], compare: [], entities: [], dims: {} });
    r.columns.filter((c) => c.type === 'amount').forEach((c) => expect(c.drill).toBeTruthy());
    expect(r.columns.find((c) => c.key === 'total').drill).toEqual({ from: '2026-08-01', to: '2026-09-30', book: 'accrual' });
  });
});
