import { describe, it, expect } from 'vitest';
import { buildLedger } from '../../../accounting/dashboard/model/ledger';
import { fluxRows } from '../../../accounting/dashboard/model/flux';
import { intercompanyRows } from '../../../accounting/dashboard/model/capital';
import { fluxPctExplain, icExplain, reconBookExplain, reconBookOpen, reconDiffExplain, reconStmtExplain } from './closeExplanations';

// The Close tab (Neil, 12/10/2026: "It's critical we can drill down everything
// and see how these numbers are calculated"): each explanation adds up to the
// figure on the list.

const sum = (rows) => rows.reduce((t, r) => t + (Number(r.amount) || 0), 0);
const close = (a, b) => expect(Math.abs(a - b)).toBeLessThan(0.005);
const ctx = { period: '2026-09', scopeEntities: ['12000'], m: (v) => `$${v}` };

const intacct = { key: 'gl:a@34000', type: 'Bank', name: 'F&M 5446', entityCode: '34000', gl: '11336', thru: '2026-09-30', book: 9082.4, stmt: 8500, diff: 582.4, status: 'Reconciled', source: 'intacct', intacctRef: 'INK FM 5446' };
const loan = { key: 'loan:L1', type: 'Mortgage', name: 'F&M Mortgage', entityCode: '34000', gl: '25100', thru: '2026-09-30', book: -412345.67, stmt: -412000, diff: 12.5, status: 'Difference', source: 'nexus', liability: true, nexus: { reconciledBy: 'Charmi' } };

describe('Reconciliations', () => {
  it('a ledger account\'s Current Balance is every line through the month end, in its entity', () => {
    expect(reconBookOpen(ctx, intacct)).toEqual({ kind: 'lines', title: '11336 F&M 5446', gls: ['11336'], from: '', to: '2026-09-30', entities: ['34000'], figure: 9082.4 });
    const ex = reconBookExplain(ctx, intacct);
    expect(ex.result.amount).toBe(intacct.book);
    close(sum(ex.sections[0].rows), intacct.book);
  });

  it('a loan\'s Current Balance is the balance kept on it, not the GL account', () => {
    const ex = reconBookExplain(ctx, loan);
    expect(ex.sections[0].rows[0].open).toMatchObject({ kind: 'go', sub: 'loans' });
    expect(ex.result.amount).toBe(loan.book);
  });

  it('the reconciled balance says where it came from', () => {
    const ex = reconStmtExplain(ctx, intacct);
    expect(ex.sections[0].rows[0].label).toMatch(/Intacct's last reconciliation \(INK FM 5446\)/);
    expect(ex.result.amount).toBe(intacct.stmt);
    expect(reconStmtExplain(ctx, loan).sections[0].rows[0].label).toMatch(/reconciled in Nexus by Charmi/);
  });

  it('the difference is the current balance less the reconciled balance', () => {
    const ex = reconDiffExplain(ctx, intacct);
    close(sum(ex.sections[0].rows), intacct.diff);
    expect(ex.result.amount).toBe(intacct.diff);
    expect(ex.notes[0]).toMatch(/outstanding items/);
  });

  it('a difference recorded on the statement date is said as that, and still adds up', () => {
    const ex = reconDiffExplain(ctx, loan);
    close(sum(ex.sections[0].rows), loan.diff);
    expect(ex.sections[1].title).toBe('For Reference, at the Month End');
    expect(ex.result.amount).toBe(loan.diff);
  });
});

describe('Intercompany', () => {
  it('the two sides make the difference', () => {
    const [r] = intercompanyRows([{ id: 1, from_code: 'A', to_code: 'B', due_from: 5000, due_to: 4200, difference: 800, from_lines: [{ account_no: '13001', title: 'Beta (AR)', balance: 5000 }], to_lines: [] }], { rootOf: (c) => c }, 'ALL');
    const ex = icExplain(ctx, r, (c) => ({ A: 'Alpha', B: 'Beta' })[c]);
    close(sum(ex.sections[0].rows), r.difference);
    expect(ex.result.amount).toBe(800);
    expect(ex.sections[0].rows[0].label).toBe('Due from Beta, on Alpha\'s books');
    expect(ex.sections[0].rows[0].open).toMatchObject({ kind: 'lines', gls: ['13001'], from: '', entities: ['A'], figure: 5000 });
    expect(ex.sections[0].rows[1].open).toBeNull();
  });
});

describe('Flux', () => {
  const L = buildLedger({
    accounts: [{ id: 'a', gl: '1200', name: 'Accounts Receivable', section: 'asset' }, { id: 'l', gl: '2000', name: 'Accounts Payable', section: 'liability' }],
    rows: [{ a: 'a', m: '2026-08', d: 100000, c: 0 }, { a: 'a', m: '2026-09', d: 60000, c: 0 }, { a: 'l', m: '2026-08', d: 0, c: 50000 }, { a: 'l', m: '2026-09', d: 0, c: 40000 }],
    open: [], from: '2026-08-01', to: '2026-09-30',
  });
  const { rows } = fluxRows(L, '2026-09');

  it('the change adds up, the month\'s lines are the change, and the percent is the change over the prior', () => {
    for (const r of rows) {
      const ex = fluxPctExplain(ctx, r);
      close(sum(ex.sections[0].rows), r.change);
      close(ex.sections[1].rows[0].amount, r.change);
      expect(ex.result.text).toBe(`${Math.round(r.changePct * 100)}%`);
    }
  });

  it('opens the lines in the ledger\'s sign (a liability is a credit)', () => {
    const ap = rows.find((r) => r.gl === '2000');
    const ex = fluxPctExplain(ctx, ap);
    expect(ex.sections[0].rows[0].open).toMatchObject({ kind: 'lines', gls: ['2000'], from: '', to: '2026-09-30', figure: -90000, entities: ['12000'] });
    expect(ex.sections[1].rows[0].open).toMatchObject({ from: '2026-09-01', to: '2026-09-30', figure: -40000 });
  });
});
