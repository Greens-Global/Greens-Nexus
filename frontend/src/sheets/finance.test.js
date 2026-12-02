// Sheets: the real estate math (Neil, 12/01/2026). Every expected answer is
// the one Microsoft publishes for the same arguments in Excel's own function
// reference, so a model built in Excel reads the same here.
import { describe, it, expect } from 'vitest';
import { createEngine, isErr } from './formula/eval.js';
import { seedSheetDoc, buildCtx, writeCells, newTabSnapshot, setExtra, extraOf } from './model.js';
import { colIndex } from './formula/parse.js';
import { parseInput, formulaFormat, formatValue, serialFromYMD } from './format.js';
import { SIGS } from './formula/functions.js';
import { importSheetFile } from './io.js';
import './features.js';

function book(cells) {
  const snap = { type: 'nexus-sheet', v: 1, tabs: [newTabSnapshot('S', 60, 12)] };
  const doc = seedSheetDoc(snap);
  const tab = snap.tabs[0].id;
  writeCells(doc, tab, Object.entries(cells).map(([ref, val]) => {
    const r = Number(ref.match(/\d+/)[0]) - 1, c = colIndex(ref.match(/[A-Z]+/)[0]);
    const p = typeof val === 'number' ? { v: val } : parseInput(val);
    return { r, c, v: p.v ?? null, f: p.f || null };
  }));
  return { doc, tab };
}
const read = (doc, tab, ref) => {
  const r = Number(ref.match(/\d+/)[0]) - 1, c = colIndex(ref.match(/[A-Z]+/)[0]);
  const v = createEngine(buildCtx(doc)).value(tab, r, c);
  return isErr(v) ? v.code : v;
};
const ev = (formula, cells = {}) => { const { doc, tab } = book({ ...cells, L60: formula }); return read(doc, tab, 'L60'); };
const col = (letter, list) => Object.fromEntries(list.map((v, i) => [`${letter}${i + 1}`, v]));

describe('returns', () => {
  it('NPV as Excel publishes it', () => {
    expect(ev('=NPV(10%, -10000, 3000, 4200, 6800)')).toBeCloseTo(1188.44, 2);
    expect(ev('=NPV(8%, A2:A6)+A1', col('A', [-40000, 8000, 9200, 10000, 12000, 14500]))).toBeCloseTo(1922.06, 2);
    expect(ev('=NPV(8%, A2:A6, -9000)+A1', col('A', [-40000, 8000, 9200, 10000, 12000, 14500]))).toBeCloseTo(-3749.47, 2);
    expect(ev('=NPV(-100%, 5)')).toBe('#DIV/0!');
  });
  it('IRR as Excel publishes it', () => {
    const flows = col('A', [-70000, 12000, 15000, 18000, 21000, 26000]);
    expect(ev('=IRR(A1:A6)', flows)).toBeCloseTo(0.0866309, 6);
    expect(ev('=IRR(A1:A5)', flows)).toBeCloseTo(-0.0212448, 6);
    expect(ev('=IRR(A1:A3, -10%)', flows)).toBeCloseTo(-0.4435069, 6);
    expect(ev('=IRR(A1:A3)', col('A', [100, 200, 300]))).toBe('#NUM!');
  });
  it('IRR skips blanks and words in the range, like Excel', () => {
    expect(ev('=IRR(A1:A8)', { A1: -70000, A2: 'Year 1', A3: 12000, A5: 15000, A6: 18000, A7: 21000, A8: 26000 })).toBeCloseTo(0.0866309, 6);
  });
  it('XNPV and XIRR by date', () => {
    const d = (y, m, day) => serialFromYMD(y, m, day);
    const cells = { ...col('A', [-10000, 2750, 4250, 3250, 2750]), ...col('B', [d(2008, 1, 1), d(2008, 3, 1), d(2008, 10, 30), d(2009, 2, 15), d(2009, 4, 1)]) };
    expect(ev('=XNPV(9%, A1:A5, B1:B5)', cells)).toBeCloseTo(2086.6476, 3);
    expect(ev('=XIRR(A1:A5, B1:B5, 0.1)', cells)).toBeCloseTo(0.373362535, 6);
    expect(ev('=XIRR(A1:A5, B1:B4)', cells)).toBe('#NUM!');
    expect(ev('=XNPV(9%, A1:A5, B1:B5)', { ...cells, B3: d(2007, 6, 1) })).toBe('#NUM!');
  });
  it('MIRR as Excel publishes it', () => {
    const flows = col('A', [-120000, 39000, 30000, 21000, 37000, 46000]);
    expect(ev('=MIRR(A1:A6, 10%, 12%)', flows)).toBeCloseTo(0.126094, 6);
    expect(ev('=MIRR(A1:A4, 10%, 12%)', flows)).toBeCloseTo(-0.048044655, 6);
    expect(ev('=MIRR(A1:A6, 10%, 14%)', flows)).toBeCloseTo(0.134759, 6);
  });
});

describe('a loan payment, split', () => {
  it('IPMT and PPMT as Excel publishes them', () => {
    expect(ev('=IPMT(10%/12, 1, 3*12, 8000)')).toBeCloseTo(-66.67, 2);
    expect(ev('=IPMT(10%, 3, 3, 8000)')).toBeCloseTo(-292.45, 2);
    expect(ev('=PPMT(10%/12, 1, 2*12, 2000)')).toBeCloseTo(-75.62, 2);
    expect(ev('=PPMT(8%, 10, 10, 200000)')).toBeCloseTo(-27598.05, 2);
    expect(ev('=IPMT(10%, 4, 3, 8000)')).toBe('#NUM!');
  });
  it('interest and principal add up to the payment in every period', () => {
    for (const per of [1, 2, 150, 300]) {
      const pay = ev('=PMT(6.25%/12, 300, -2400000)'), i = ev(`=IPMT(6.25%/12, ${per}, 300, -2400000)`), p = ev(`=PPMT(6.25%/12, ${per}, 300, -2400000)`);
      expect(i + p).toBeCloseTo(pay, 6);
    }
    // payments at the start of the period: no interest in the first one
    expect(ev('=IPMT(1%, 1, 12, 1000, 0, 1)')).toBe(0);
    expect(ev('=IPMT(1%, 2, 12, 1000, 0, 1)') + ev('=PPMT(1%, 2, 12, 1000, 0, 1)')).toBeCloseTo(ev('=PMT(1%, 12, 1000, 0, 1)'), 8);
  });
  it('CUMIPMT and CUMPRINC as Excel publishes them', () => {
    expect(ev('=CUMIPMT(9%/12, 30*12, 125000, 13, 24, 0)')).toBeCloseTo(-11135.23213, 4);
    expect(ev('=CUMIPMT(9%/12, 30*12, 125000, 1, 1, 0)')).toBeCloseTo(-937.5, 6);
    expect(ev('=CUMPRINC(9%/12, 30*12, 125000, 13, 24, 0)')).toBeCloseTo(-934.1071234, 4);
    expect(ev('=CUMPRINC(9%/12, 30*12, 125000, 1, 1, 0)')).toBeCloseTo(-68.27827118, 6);
    expect(ev('=CUMIPMT(9%/12, 360, 125000, 24, 13, 0)')).toBe('#NUM!');
    expect(ev('=CUMIPMT(9%/12, 360, -125000, 1, 12, 0)')).toBe('#NUM!');
  });
  it('a whole loan: the interest and principal of every payment are the payments made', () => {
    const total = ev('=CUMIPMT(6.25%/12, 300, 2400000, 1, 300, 0) + CUMPRINC(6.25%/12, 300, 2400000, 1, 300, 0)');
    expect(total).toBeCloseTo(ev('=PMT(6.25%/12, 300, 2400000)') * 300, 4);
    expect(ev('=CUMPRINC(6.25%/12, 300, 2400000, 1, 300, 0)')).toBeCloseTo(-2400000, 4);
  });
  it('SLN, EFFECT and NOMINAL as Excel publishes them', () => {
    expect(ev('=SLN(30000, 7500, 10)')).toBe(2250);
    expect(ev('=SLN(30000, 7500, 0)')).toBe('#DIV/0!');
    expect(ev('=EFFECT(5.25%, 4)')).toBeCloseTo(0.0535427, 7);
    expect(ev('=NOMINAL(5.3543%, 4)')).toBeCloseTo(0.05250032, 7);
    expect(ev('=EFFECT(0, 4)')).toBe('#NUM!');
  });
});

describe('SUBTOTAL', () => {
  const list = { A1: 'Unit', B1: 'Rent', A2: '5x10', B2: 120, A3: '10x10', B3: 10, A4: '5x10', B4: 150, A5: '10x20', B5: 23 };
  it('totals a range as Excel publishes it', () => {
    expect(ev('=SUBTOTAL(9, B2:B5)', list)).toBe(303);
    expect(ev('=SUBTOTAL(1, B2:B5)', list)).toBe(75.75);
    expect(ev('=SUBTOTAL(2, B1:B5)', list)).toBe(4);
    expect(ev('=SUBTOTAL(3, B1:B5)', list)).toBe(5);
    expect(ev('=SUBTOTAL(4, B2:B5)', list)).toBe(150);
    expect(ev('=SUBTOTAL(105, B2:B5)', list)).toBe(10);
    expect(ev('=SUBTOTAL(12, B2:B5)', list)).toBe('#VALUE!');
  });
  it('never counts another SUBTOTAL in its range twice', () => {
    expect(ev('=SUBTOTAL(9, B2:B7)', { ...list, B6: '=SUBTOTAL(9, B2:B5)', B7: 7 })).toBe(310);
    expect(ev('=SUM(B2:B7)', { ...list, B6: '=SUBTOTAL(9, B2:B5)', B7: 7 })).toBe(613);
  });
  it('leaves out the rows a filter hides, and the total row under the list does not read itself', () => {
    const { doc, tab } = book({ ...list, A6: 'Total', B6: '=SUBTOTAL(9, B2:B5)', C6: '=SUBTOTAL(109, B2:B5)', D6: '=SUM(B2:B5)' });
    const t = buildCtx(doc).tabById(tab);
    setExtra(doc, 'filter', tab, 'f', { r: t.rows[0], c1: t.cols[0], c2: t.cols[1], crit: { [t.cols[0]]: { hide: ['5x10'] } } });
    expect(read(doc, tab, 'B6')).toBe(33);
    expect(read(doc, tab, 'C6')).toBe(33);
    expect(read(doc, tab, 'D6')).toBe(303);
  });
  it('1-11 keep a row hidden by hand, 101-111 leave it out', () => {
    const { doc, tab } = book({ ...list, B8: '=SUBTOTAL(9, B2:B5)', C8: '=SUBTOTAL(109, B2:B5)' });
    const t = buildCtx(doc).tabById(tab);
    extraOf(doc, 'hidden', tab).set(t.rows[2], true);
    expect(read(doc, tab, 'B8')).toBe(303);
    expect(read(doc, tab, 'C8')).toBe(293);
  });
});

describe('money and rates format themselves', () => {
  it('a formula that opens with a money or rate function says its format', () => {
    expect(formulaFormat('=PMT(6.25%/12, 300, -2400000)')).toEqual({ nf: 'currency', d: 2 });
    expect(formulaFormat('= -ipmt(A1, 1, 12, B1)')).toEqual({ nf: 'currency', d: 2 });
    expect(formulaFormat('=NPV(8%, B3:B7)+B2')).toEqual({ nf: 'currency', d: 2 });
    expect(formulaFormat('=IRR(B2:B7)')).toEqual({ nf: 'percent', d: 2 });
    expect(formulaFormat('=SUM(B2:B7)')).toBeNull();
    expect(formulaFormat('=B2*PMT(1%, 12, 100)')).toBeNull();
    expect(formulaFormat('=PMTX(1)')).toBeNull();
    expect(parseInput('=IRR(B2:B7)')).toEqual({ f: '=IRR(B2:B7)', nf: 'percent', d: 2 });
    expect(parseInput('=SUM(B2:B7)')).toEqual({ f: '=SUM(B2:B7)' });
  });
  it('reads the way a person expects', () => {
    expect(formatValue(15832.06508, { nf: 'currency', d: 2 })).toBe('$15,832.07');
    expect(formatValue(-148834.4822724, { nf: 'currency', d: 2 })).toBe('-$148,834.48');
    expect(formatValue(0.1197096, { nf: 'percent', d: 2 })).toBe('11.97%');
  });
  it('every new function has a hint for the formula bar', () => {
    for (const name of ['NPV', 'IRR', 'XNPV', 'XIRR', 'MIRR', 'IPMT', 'PPMT', 'CUMIPMT', 'CUMPRINC', 'SLN', 'EFFECT', 'NOMINAL', 'SUBTOTAL']) expect(SIGS[name]).toContain(`${name}(`);
  });
});

describe("the acquisition model from the plan's before picture", () => {
  it('answers what read #NAME?', () => {
    const cells = { ...col('B', ['Cash Flow', -1250000, 96000, 104000, 112500, 118000, 1630000]), E2: 2400000, E3: 0.0625, E4: 25 };
    expect(ev('=IRR(B2:B7)', cells)).toBeCloseTo(0.1197096, 6);
    expect(ev('=NPV(8%,B3:B7)+B2', cells)).toBeCloseTo(213442.39, 2);
    expect(ev('=PMT(E3/12,E4*12,-E2)', cells)).toBeCloseTo(15832.07, 2);
    expect(ev('=IPMT(E3/12,1,E4*12,-E2)', cells)).toBeCloseTo(12500, 6);
    expect(ev('=PPMT(E3/12,1,E4*12,-E2)', cells)).toBeCloseTo(3332.07, 2);
    expect(ev('=CUMIPMT(E3/12,E4*12,E2,1,12,0)', cells)).toBeCloseTo(-148834.48, 2);
  });
});

describe('a model built in Excel', () => {
  it('opens with its returns and loan split worked out, not #NAME?', async () => {
    const XLSX = await import('xlsx');
    const ws = XLSX.utils.aoa_to_sheet([[-70000], [12000], [15000], [18000], [21000], [26000]]);
    ws.B1 = { t: 'n', v: 0, f: 'IRR(A1:A6)' };
    ws.B2 = { t: 'n', v: 0, f: 'NPV(10%,A2:A6)+A1' };
    ws.B3 = { t: 'n', v: 0, f: 'IPMT(10%/12,1,36,8000)' };
    ws['!ref'] = 'A1:B6';
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Deal');
    const bytes = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
    const snap = await importSheetFile({ name: 'deal.xlsx', type: '', arrayBuffer: async () => bytes });
    const doc = seedSheetDoc(snap);
    const tab = snap.tabs[0].id;
    expect(read(doc, tab, 'B1')).toBeCloseTo(0.0866309, 6);
    expect(read(doc, tab, 'B2')).toBeCloseTo(-2683.31, 2);
    expect(read(doc, tab, 'B3')).toBeCloseTo(-66.67, 2);
  });
});
