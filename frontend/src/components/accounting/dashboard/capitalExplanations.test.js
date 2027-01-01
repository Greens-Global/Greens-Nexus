import { describe, it, expect, vi } from 'vitest';
import { buildLedger, cashAt } from '../../../accounting/dashboard/model/ledger';
import { maturingSoon, maturitySummary, partnerSummary, valuation } from '../../../accounting/dashboard/model/capital';
import { monthsBetween } from '../../../accounting/dashboard/model/months';

vi.mock('../drill', () => ({ requestStatement: vi.fn() }));
const { requestStatement } = await import('../drill');
const {
  classNoiExplain, classValueExplain, ctlCashAtExplain, equityExplain, impliedValueExplain, loanLedgerLines, ltvExplain, maturingSoonExplain,
  ncCashAtExplain, nextQuarterlyExplain, partnerCapitalExplain, postedDistributions, scheduledDistExplain, trendMonthExplain,
  weightedRateExplain, yieldExplain,
} = await import('./capitalExplanations');

// Debt & Capital (Neil, 12/10/2026: "It's critical we can drill down everything
// and see how these numbers are calculated"): every explanation adds up to the
// figure the widget shows, worked out by the dashboard's own model.

const sum = (rows) => rows.reduce((t, r) => t + (Number(r.amount) || 0), 0);
const close = (a, b) => expect(Math.abs(a - b)).toBeLessThan(0.005);
const period = '2026-10';
const ix = { byCode: new Map([['E1', { name: 'Greens One' }], ['E2', { name: 'Partner Two' }]]) };
const base = { period, ix, scopeEntities: [], book: 'both', m: (v) => `$${Math.round(v)}` };

const MONTHS = monthsBetween('2025-01', '2026-10');
const L = buildLedger({
  accounts: [
    { id: '1000', gl: '1000', name: 'Operating Bank', section: 'asset', cash: true },
    { id: '3500', gl: '3500', name: 'Owner Distributions', section: 'equity' },
    { id: '3600', gl: '3600', name: 'Member Draws', section: 'equity' },
    { id: '3900', gl: '3900', name: 'Retained Earnings', section: 'equity' },
  ],
  rows: MONTHS.flatMap((m, i) => [
    { a: '1000', m, d: 1000 + i, c: 0 },
    { a: '3500', m, d: i % 3 === 0 ? 2500 : 0, c: 0 },
    { a: '3600', m, d: m === '2026-04' ? 900 : 0, c: m === '2026-06' ? 100 : 0 },
    { a: '3900', m, d: 0, c: 50 },
  ]),
  open: [{ a: '1000', b: 10000 }], from: '2025-01-01', to: '2026-10-31',
});

const partnerRows = [
  { id: 1, entity_code: 'E1', class_name: 'Class A', capital: 1000000, ownership: 0.6, distribution: 6000, frequency: 'M' },
  { id: 2, entity_code: 'E1', class_name: 'Class B', capital: 400000, ownership: 0.4, distribution: 9000, frequency: 'Q' },
  { id: 3, entity_code: 'E2', class_name: 'Pref', capital: 250000, ownership: 1, distribution: 4000, frequency: 'Q' },
];
const s = partnerSummary(partnerRows, period);

describe('Partner capital and distributions', () => {
  it('partner capital adds up to the tile', () => {
    const ex = partnerCapitalExplain({ ...base, L }, s);
    close(ex.sections.reduce((t, sec) => t + sum(sec.rows), 0), s.capital);
    expect(ex.result.amount).toBe(s.capital);
    expect(ex.sections[0].rows[0].open.kind).toBe('go');
  });

  it('scheduled distributions say how they are worked out, add up, and set what posted beside them', () => {
    const ex = scheduledDistExplain({ ...base, L }, s);
    const scheduled = ex.sections.filter((x) => x.key !== 'posted');
    close(scheduled.reduce((t, sec) => t + sum(sec.rows), 0), s.ytd);
    expect(ex.result.amount).toBe(s.ytd);
    expect(ex.title).toBe('Scheduled Distributions YTD');
    expect(ex.lead).toMatch(/not paid/);
    // October: 10 months for a monthly class, 3 completed quarters for a quarterly one.
    expect(scheduled[0].rows[0].sub).toBe('$6000 a month × 10 months');
    expect(scheduled[0].rows[1].sub).toBe('$9000 a quarter × 3 completed quarters');
    // What posted to the distribution accounts this year, each opening its lines.
    const posted = ex.sections.find((x) => x.key === 'posted');
    const want = ['2026-01', '2026-04', '2026-07', '2026-10'].filter((m) => MONTHS.indexOf(m) % 3 === 0).length * 2500 + 900 - 100;
    close(posted.total.amount, want);
    expect(posted.rows.map((r) => r.key)).toEqual(['3500', '3600']);
    expect(posted.rows[0].open).toMatchObject({ kind: 'lines', gls: ['3500'], from: '2026-01-01', to: '2026-10-31' });
    close(posted.rows[0].open.figure, posted.rows[0].amount);
  });

  it('one class opens its own scheduled figure, and no ledger section', () => {
    const r = s.rows[1];
    const ex = scheduledDistExplain({ ...base, L }, s, r.id);
    expect(ex.result.amount).toBe(r.ytd);
    close(sum(ex.sections[0].rows), r.ytd);
    expect(ex.sections.some((x) => x.key === 'posted')).toBe(false);
  });

  it('says nothing posted when January is not loaded', () => {
    const late = buildLedger({ accounts: [{ id: '3500', gl: '3500', name: 'Owner Distributions', section: 'equity' }], rows: [], open: [], from: '2026-03-01', to: '2026-10-31' });
    expect(postedDistributions({ ...base, L: late })).toBeNull();
  });

  it('the yield is its formula with the figures in it', () => {
    const ex = yieldExplain({ ...base, L }, s);
    expect(ex.result.text).toBe(`${(s.annualizedYield * 100).toFixed(1)}%`);
    // A year of the schedule (12 months or 4 quarters), never what was paid so far made a year (01/01/2027).
    const [year, over] = ex.sections;
    expect(year.rows[0].sub).toBe('$6000 a month × 12');
    expect(year.rows[1].sub).toBe('$9000 a quarter × 4');
    close(sum(year.rows), year.total.amount);
    expect(over.rows[0].amount).toBe(s.capital);
    close(year.total.amount / over.rows[0].amount, s.annualizedYield);
  });

  it('next quarterly is the quarterly classes', () => {
    const ex = nextQuarterlyExplain(base, s);
    expect(ex.sections[0].total.amount).toBe(s.nextQuarterly);
    close(sum(ex.sections[0].rows), s.nextQuarterly);
  });
});

describe('Valuation', () => {
  const entityRows = [
    { code: 'E1', name: 'Greens One', assetType: 'Self Storage', revenue: 900000, expense: 400000, noi: 500000 },
    { code: 'E3', name: 'Greens Three', assetType: 'Self Storage', revenue: 300000, expense: 120000, noi: 180000 },
    { code: 'E4', name: 'Office Four', assetType: 'Office', revenue: 200000, expense: 260000, noi: -60000 },
    { code: 'E5', name: 'RV Five', assetType: 'RV Storage', revenue: 100000, expense: 40000, noi: 60000 },
  ];
  const byType = new Map();
  for (const e of entityRows) byType.set(e.assetType, (byType.get(e.assetType) ?? 0) + e.noi);
  const loans = [{ id: 1, lender: 'First Bank', entity_code: 'E1', balance: 3000000, gl_account: '2600' }];
  const v = valuation(byType, [{ asset_type: 'Self Storage', cap_rate: 0.06 }, { asset_type: 'Office', cap_rate: 0.08 }], 3000000);
  const ctx = { ...base, loans };

  it('implied value adds up by asset class, each class its NOI over its cap rate', () => {
    const ex = impliedValueExplain(ctx, v, entityRows);
    close(sum(ex.sections[0].rows), v.value);
    const storage = v.rows.find((r) => r.assetType === 'Self Storage');
    const cls = classValueExplain(ctx, storage, entityRows);
    close(cls.result.amount, storage.noi / 0.06);
    expect(cls.sections[0].rows[1].text).toBe('6.00%');
    // A class with no cap rate adds nothing and says so.
    const rv = classValueExplain(ctx, v.rows.find((r) => r.assetType === 'RV Storage'), entityRows);
    expect(rv.result.amount).toBe(0);
    expect(rv.notes[0]).toMatch(/No cap rate/);
  });

  it('a class\'s T12 NOI is its entities, each opening its Income Statement for the 12 months', () => {
    const ex = classNoiExplain(ctx, 'Self Storage', entityRows);
    close(ex.sections[0].total.amount, byType.get('Self Storage'));
    const row = ex.sections[0].rows[0];
    expect(row.open.kind).toBe('run');
    row.open.run();
    expect(requestStatement).toHaveBeenCalledWith({ entities: ['E1'], from: '2025-11-01', to: '2026-10-31', book: 'both' });
  });

  it('equity is value less debt, and loan to value the debt over the value', () => {
    const eq = equityExplain(ctx, v, entityRows);
    close(sum(eq.sections[0].rows), v.equity);
    expect(eq.result.amount).toBe(v.value - v.debt);
    const ltv = ltvExplain(ctx, v, entityRows);
    expect(ltv.result.text).toBe(`${Math.round(v.ltv * 100)}%`);
    close(ltv.sections[0].rows[0].amount / ltv.sections[0].rows[1].amount, v.ltv);
  });
});

describe('Maturities', () => {
  const loans = [
    { id: 1, lender: 'First Bank', entity_code: 'E1', balance: 800000, rate_pct: 6.5, maturity: '2027-06-30', gl_account: '2600' },
    { id: 2, lender: 'Second Bank', entity_code: 'E1', balance: 200000, rate_pct: 4.25, maturity: '2031-01-31' },
    { id: 3, lender: 'No Rate', entity_code: 'E2', balance: 50000, rate_pct: 0, maturity: '2027-01-31' },
  ];
  const ctx = { ...base, loans };

  it('the weighted rate is a year of interest over the rated balance', () => {
    const rated = loans.filter((l) => l.rate_pct > 0);
    const want = rated.reduce((t, l) => t + l.balance * l.rate_pct, 0) / rated.reduce((t, l) => t + l.balance, 0);
    const ex = weightedRateExplain(ctx);
    expect(ex.result.text).toBe(`${want.toFixed(2)}%`);
    close((ex.sections[0].total.amount / ex.sections[1].total.amount) * 100, want);
    close(sum(ex.sections[1].rows), ex.sections[1].total.amount);
    expect(ex.notes.join(' ')).toMatch(/Rate not set on No Rate/);
    expect(ex.sections[1].rows[0].open).toMatchObject({ kind: 'lines', gls: ['2600'], figure: -800000 });
  });

  it('maturing soon lists the loans the tile adds up', () => {
    const ex = maturingSoonExplain(ctx, 18);
    const soon = loans.filter((l) => maturingSoon(l, period)).reduce((t, l) => t + l.balance, 0);
    close(ex.sections[0].total.amount, soon);
    expect(ex.sections[0].rows.map((r) => r.label)).toEqual(['No Rate', 'First Bank']);
    expect(maturitySummary(loans, period).total).toBe(1050000);
  });
});

describe('Cash Trend months', () => {
  const Lnc = buildLedger({ accounts: [{ id: '1000', gl: '1000', name: 'Operating Bank', section: 'asset', cash: true }], rows: MONTHS.map((m) => ({ a: '1000', m, d: 100, c: 0 })), open: [{ a: '1000', b: 2000 }], from: '2025-01-01', to: '2026-10-31' });
  const ctx = { ...base, L };

  it('controllable cash is every entity\'s cash less the partner entities\'', () => {
    const ex = ctlCashAtExplain(ctx, Lnc, '2026-08', ['E2']);
    close(sum(ex.sections[0].rows), cashAt(L, '2026-08') - cashAt(Lnc, '2026-08'));
    close(ex.result.amount, cashAt(L, '2026-08') - cashAt(Lnc, '2026-08'));
    const nc = ex.sections[0].rows[1].open.build();
    close(nc.sections[0].total.amount, cashAt(Lnc, '2026-08'));
    expect(nc.sections[0].rows[0].open.entities).toEqual(['E2']);
  });

  it('picks the series the chart leads with', () => {
    expect(trendMonthExplain(ctx, '2026-08', { series: 'ctl' }).key).toBe('cash-at:2026-08');
    expect(trendMonthExplain(ctx, '2026-08', { series: 'ctl', Lnc, ncCodes: ['E2'] }).key).toBe('ctl-cash-at:2026-08');
    expect(trendMonthExplain(ctx, '2026-08', { series: 'nc', Lnc, ncCodes: ['E2'] }).key).toBe('nc-cash-at:2026-08');
    expect(ncCashAtExplain(ctx, Lnc, '2026-08', ['E2']).title).toBe('Non-Controllable Cash at 08/31/2026');
  });
});

describe('Loans grid ledger balance', () => {
  it('opens the GL account in its entity through the date read, adding up to the negative owed', () => {
    const d = loanLedgerLines({ gl_account: '27100', entity_code: '15000', lender: 'F&M Bank', ledger_balance: 1252000, ledger_asof: '2026-09-30' });
    expect(d.caption).toBe('Balance through 09/30/2026');
    expect(d.figure).toBe(-1252000);
    expect(d.queries[0]).toMatchObject({ account: '27100', to: '2026-09-30', book: 'accrual', location: '15000' });
    expect(d.queries[0].from).toBeUndefined();
    expect(loanLedgerLines({ gl_account: '', ledger_balance: 5, ledger_asof: '2026-09-30' })).toBeNull();
    expect(loanLedgerLines({ gl_account: '1', ledger_balance: 5, ledger_asof: '2026-09' }).queries[0].to).toBe('2026-09-30');
  });
});
