import { describe, it, expect } from 'vitest';
import {
  conditionLineExplain, conditionTotalExplain, incomeTotalExplain, indexRows, investTotalExplain, keptNetWorthExplain,
  liabilitiesAndWorthExplain, lineExplain, linesRefusal, netWorthExplain, propertyExplain, rowsExplain, sumsOf,
} from './pfsExplain';

// Neil, 12/10/2026: "It's critical we can drill down everything and see how
// these numbers are calculated." Every explanation of a PFS figure adds up to
// the figure, at every step down, and every account opens its own lines.

const r2 = (v) => Math.round(v * 100) / 100;
const part = (code, title, amount, section = 'asset') => ({ code, title, amount, section, found: true });
// Rows the way routers/pfs.py compute() sends them (12/10/2026 fields: entity, parts, updatedAt, loanEntity, loanParts).
const bank = { id: 'b1', label: 'Business - ANK Operating', ownershipPct: 7.5, balance: 1250000.5, adjusted: 93750.04, source: 'ledger', asOf: '2026-09-28',
  entity: '60100', parts: [part('10100', 'Operating Chkg 7546', 1000000), part('10120', 'Savings 2017', 250000.5), { code: '19999', title: '', amount: 0, section: '', found: false }], updatedAt: '2026-09-01T10:00:00Z' };
const ira = { id: 'm1', label: 'Roth IRA', ownershipPct: 100, balance: 120000, adjusted: 120000, source: 'manual', asOf: '2026-08-31', entity: '', parts: [], updatedAt: '2026-09-02T10:00:00Z' };
const schwab = { id: 'i1', label: 'Schwab', ownershipPct: 50, balance: 30001, adjusted: 15000.5, source: 'manual', asOf: '', entity: '', parts: [], updatedAt: '' };
const loan = { id: 'n1', label: 'F&M Bank Loan', ownershipPct: 7.5, balance: 400000, adjusted: 30000, source: 'ledger', asOf: '2026-09-28', entity: '60100',
  parts: [part('25000', 'Loan Payable - F&M Bank', 400000, 'liability')], updatedAt: '' };
const prop = { id: 'p1', label: 'Greens Escondido', ownershipPct: 50, balance: 2000000, adjusted: 1000000, value: 2000000, valueAdjusted: 1000000, source: 'manual', asOf: '',
  entity: '', parts: [], loan: 1200000, loanAdjusted: 600000, loanSource: 'ledger', loanEntity: '70000', loanParts: [part('25100', 'Mortgage - Escondido', 1200000, 'liability')],
  equity: 400000, updatedAt: '2026-08-01T00:00:00Z' };
const guarantee = { label: 'Guarantee - Escondido', institution: 'F&M', ownershipPct: 50, amount: 500000, notes: '', id: 'g1', balance: 1000000, source: 'manual', asOf: '', entity: '', parts: [], updatedAt: '' };

const statement = {
  asOf: '2026-09-28',
  assets: [
    { key: 'bank', label: 'Bank Accounts', total: 93750.04, rows: [bank] },
    { key: 'retirement', label: 'Retirement Accounts', total: 120000, rows: [ira] },
    { key: 'investment', label: 'Investment Accounts', total: 15000.5, rows: [schwab] },
  ],
  liabilities: [{ key: 'business_loan', label: 'Commercial Loans', total: 30000, rows: [loan] }],
  realEstate: [{ key: 'domestic_commercial', label: 'Domestic Commercial Real Estate', value: 1000000, loan: 600000, rows: [prop] }],
  totals: { assets: 1228750.54, liabilities: 630000, netWorth: 598750.54 },
  condition: {
    assets: [
      { key: 'cash', label: 'Cash on Hand', count: 0, amount: 0, lineIds: [] },
      { key: 'bank', label: 'Bank Accounts / Cash Equivalents', count: 1, amount: 93750.04, lineIds: ['b1'] },
      { key: 'investments', label: 'Investments', count: 1, amount: 15000.5, lineIds: ['i1'] },
      { key: 'retirement', label: 'Retirement Accounts', count: 1, amount: 120000, lineIds: ['m1'] },
      { key: 'real_estate', label: 'Real Estate', count: 1, amount: 1000000, lineIds: ['p1'] },
    ],
    liabilities: [
      { key: 'notes_banks', label: 'Notes Payable to Banks', count: 1, amount: 30000, lineIds: ['n1'] },
      { key: 'mortgages', label: 'Mortgages on Real Estate', count: 1, amount: 600000, lineIds: ['p1'] },
    ],
    totals: { assets: 1228750.54, liabilities: 630000 },
    contingent: [guarantee],
    income: { year: '2026', lines: [{ key: 'rental', label: 'Net Rental Income (Schedule E)', amount: 8850 }], total: 8850 },
  },
  investments: {
    label: 'Investments', total: 415000.5, note: 'At equity.',
    groups: [
      { key: 'investment', label: 'Investment Accounts', total: 15000.5, rows: [schwab] },
      { key: 'real_estate_equity', label: 'Real Estate', total: 400000, rows: [{ id: 'p1', label: 'Greens Escondido', ownershipPct: 50, valueAdjusted: 1000000, loanAdjusted: 600000, equity: 400000 }] },
    ],
  },
  schedules: {
    year: '2026',
    e: [{ lineId: 'p1', label: 'Greens Escondido', entity: '70000', year: '2026', ownershipPct: 50, income: 120000, cogs: 0, expenses: 102300, net: 17700, netAtShare: 8850,
      incomeAccounts: [{ code: '40000', title: 'Rental Income', amount: 120000 }], cogsAccounts: [],
      lines: [
        { key: 'management', label: 'Management Fees', amount: 9600, accounts: [{ code: '60100', title: 'Property Management Fees', amount: 9600 }] },
        { key: 'mortgage_interest', label: 'Mortgage Interest', amount: 42000, accounts: [{ code: '60400', title: 'Mortgage Interest', amount: 42000 }] },
        { key: 'taxes', label: 'Taxes', amount: 14000, accounts: [{ code: '60300', title: 'Property Taxes', amount: 14000 }] },
        { key: 'other', label: 'Other', amount: 36700, accounts: [{ code: '60600', title: 'Depreciation Expense', amount: 30000 }, { code: '60700', title: 'HOA Dues', amount: 6700 }] },
      ] }],
    c: [],
  },
};

/** Every explanation reachable from `ex` (each `explain` open, built), and every `lines` open. */
function walk(ex, seen = { ex: [], lines: [] }) {
  seen.ex.push(ex);
  ex.sections.forEach((s) => s.rows.forEach((r) => {
    if (r.open?.kind === 'explain') walk(r.open.build(), seen);
    if (r.open?.kind === 'lines') seen.lines.push({ ...r.open, amount: r.amount });
  }));
  return seen;
}

/** Each explanation adds up, and a share is the balance at the percent owned. */
function expectAddsUp(ex) {
  sumsOf(ex).forEach(([parts, figure]) => expect(parts).toBeCloseTo(figure, 2));
  const share = ex.sections.find((s) => s.key === 'share');
  if (share && share.rows[0].amount != null) {
    const pct = parseFloat(share.rows.find((r) => r.key === 'owned').text);
    expect(r2((share.rows[0].amount * pct) / 100)).toBeCloseTo(ex.result.amount, 2);
  }
}

describe('PFS explanations', () => {
  const cond = statement.condition;
  const idx = indexRows(statement);

  it('Net Worth goes down to every account, and adds up at every step', () => {
    const ex = netWorthExplain(statement, cond, idx);
    expect(ex.result.amount).toBe(statement.totals.netWorth);
    const all = walk(ex);
    all.ex.forEach(expectAddsUp);
    // Every ledger account the statement reads is reached, with its lines through the statement date.
    const accounts = all.lines.map((l) => `${l.entity}:${l.account}`).sort();
    expect([...new Set(accounts)]).toEqual(['60100:10100', '60100:10120', '60100:25000', '70000:25100']);
    all.lines.forEach((l) => { expect(l.from).toBe(''); expect(l.to).toBe('2026-09-28'); });
    // A liability's lines are debits less credits: they add up to the negative of what is owed.
    expect(all.lines.find((l) => l.account === '25000').figure).toBe(-400000);
    expect(all.lines.find((l) => l.account === '10100').figure).toBe(1000000);
  });

  it('a ledger line names its entity and accounts; an account with no balance adds nothing and opens nothing', () => {
    const ex = lineExplain(bank, idx.get('b1'), statement.asOf);
    const accts = ex.sections[0];
    expect(accts.title).toBe('Accounts in Entity 60100');
    expect(accts.rows.map((r) => r.label)).toEqual(['10100 Operating Chkg 7546', '10120 Savings 2017', '19999']);
    expect(accts.rows[2].open).toBeNull();
    expect(accts.rows[2].sub).toMatch(/adds nothing/);
    expect(accts.total.amount).toBe(1250000.5);
    expect(ex.result.amount).toBe(93750.04);
    expectAddsUp(ex);
  });

  it('a figure kept by hand says so, where, and when it was taken and last changed', () => {
    const ex = lineExplain(ira, idx.get('m1'), statement.asOf);
    expect(ex.lead).toMatch(/Entered by hand on the Assets tab, under Retirement Accounts/);
    expect(ex.lead).toMatch(/taken on 08\/31\/2026/);
    expect(ex.lead).toMatch(/last changed on 09\/02\/2026/);
    expect(walk(ex).lines).toEqual([]);
    expectAddsUp(ex);
  });

  it('a property is its value less its loan, each opening how it is read', () => {
    const ex = propertyExplain(prop, idx.get('p1'), statement.asOf);
    expect(ex.result.amount).toBe(400000);
    const all = walk(ex);
    all.ex.forEach(expectAddsUp);
    expect(all.lines.map((l) => [l.entity, l.account, l.figure])).toEqual([['70000', '25100', -1200000]]);
  });

  it('the first page: each line, the totals, and liabilities plus net worth', () => {
    cond.assets.concat(cond.liabilities).filter((l) => l.count).forEach((l) => {
      const ex = conditionLineExplain(l, idx, statement.asOf);
      expect(ex.result.amount).toBe(l.amount);
      walk(ex).ex.forEach(expectAddsUp);
    });
    ['assets', 'liabilities'].forEach((side) => {
      const ex = conditionTotalExplain(cond, side, idx, statement.asOf);
      expect(ex.result.amount).toBe(cond.totals[side]);
      expectAddsUp(ex);
      // A line with nothing under it shows its zero and opens nothing.
      ex.sections[0].rows.filter((r) => r.amount === 0).forEach((r) => expect(r.open).toBeNull());
    });
    const both = liabilitiesAndWorthExplain(statement, cond, idx);
    expect(both.result.amount).toBeCloseTo(cond.totals.assets, 2);
    expectAddsUp(both);
  });

  it('a guarantee opens how it is made, though it is never added in', () => {
    const where = idx.get('g1');
    expect(where.group).toMatch(/Contingent/);
    const ex = lineExplain(where.row, where, statement.asOf);
    expect(ex.result.amount).toBe(500000);
    expectAddsUp(ex);
  });

  it('annual income goes down to the accounts of each schedule line for the year', () => {
    const ex = incomeTotalExplain(cond.income, statement.schedules);
    expect(ex.result.amount).toBe(8850);
    const all = walk(ex);
    all.ex.forEach(expectAddsUp);
    const block = all.ex.find((x) => x.key === 'sched-e-p1');
    expect(block.sections.find((s) => s.key === 'net').total.amount).toBe(17700);
    expect(all.lines.every((l) => l.entity === '70000' && l.from === '2026-01-01' && l.to === '2026-12-31')).toBe(true);
    // Income is a credit: its lines add up to the negative of it.
    expect(all.lines.find((l) => l.account === '40000').figure).toBe(-120000);
    expect(all.lines.find((l) => l.account === '60700').figure).toBe(6700);
  });

  it('Investments: each group, each row and the total', () => {
    const ex = investTotalExplain(statement.investments, idx, statement.asOf);
    expect(ex.result.amount).toBe(415000.5);
    walk(ex).ex.forEach(expectAddsUp);
  });

  it('a list of rows adds up to the total on its tab', () => {
    const ex = rowsExplain({ key: 't', title: 'Total Bank Accounts', rows: [bank], idx, asOf: statement.asOf, total: 93750.04 });
    expectAddsUp(ex);
    expect(ex.sections[0].rows[0].open.kind).toBe('explain');
  });

  it('a kept statement explains its net worth from what was kept, older ones without accounts included', () => {
    const old = JSON.parse(JSON.stringify(statement));
    delete old.condition;
    old.assets.forEach((g) => g.rows.forEach((r) => { delete r.parts; delete r.entity; }));
    old.id = 's1';
    old.generatedAt = '2026-10-01T15:00:00Z';
    const ex = keptNetWorthExplain(old);
    expect(ex.title).toBe('Net Worth - As of 09/28/2026');
    expect(ex.result.amount).toBe(598750.54);
    const all = walk(ex);
    all.ex.forEach(expectAddsUp);
    const bankEx = all.ex.find((x) => x.key === 'line-b1');
    expect(bankEx.lead).toMatch(/kept before Nexus kept the accounts/);
    // The liabilities and the property's loan still carry their accounts.
    expect(all.lines.map((l) => l.account).sort()).toEqual(['25000', '25100']);
  });

  it('a refusal from the Accounting routes is said in words', () => {
    expect(linesRefusal({ status: 403, message: 'Your accounting access does not include entity 60100.' }, '60100'))
      .toBe('The ledger lines open only with Accounting access to entity 60100, through Accounting\'s own checks. Your accounting access does not include entity 60100.');
    expect(linesRefusal({ status: 500, message: 'Down' }, '60100')).toBe('Down');
  });
});
