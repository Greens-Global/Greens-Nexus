// Packages received (Neil, 12/09/2026): the rules that read a spreadsheet and
// a PDF with a text layer, and what the deal does with a reading. No AI in
// any of it - a figure is taken only when the file labels it, and every one
// says where it came from.
import { describe, expect, it } from 'vitest';
import { analyze } from '../engine/analyze';
import { buildStarter } from '../engine/starters';
import { normalizeMarket, mergeCompetitors } from '../engine/market';
import {
  READERS, applyReading, combineReadings, competitorsOf, dealPatchOf, defaultPicks, isEmptyReading, keptOf, keptWords, normalizeReading, ourReaderOf, readerOf, readingWords,
  reviewOf, startOf, unitsComponent,
} from '../engine/reading';
import { cellNumber, colName, readSheets, sizeOf } from './sheetReader';
import { readPages } from './pdfReader';

const fact = (part, key) => part.facts.find((f) => f.key === key);

describe('reading a cell', () => {
  it('reads money, percents and negatives, and never a date, a size or words', () => {
    expect(cellNumber(1250)).toBe(1250);
    expect(cellNumber('$1,250.50')).toBe(1250.5);
    expect(cellNumber('(84,000)')).toBe(-84000);
    expect(cellNumber('-12')).toBe(-12);
    expect(cellNumber('92.5%')).toBe(92.5);
    for (const v of ['10x10', '1/15/2026', 'Vacant', '', null, '2026-01', 'N/A']) expect(cellNumber(v)).toBeNull();
    expect(colName(0)).toBe('A');
    expect(colName(27)).toBe('AB');
    expect(sizeOf("5' x 10'")).toEqual({ w: 5, l: 10 });
    expect(sizeOf('10 X 20 Climate')).toEqual({ w: 10, l: 20 });
    expect(sizeOf('Parking')).toBeNull();
  });
});

describe('a rent roll', () => {
  const rows = [
    ['Maple Street Storage - Rent Roll as of 11/30/2026'],
    [],
    ['Unit', 'Size', 'Type', 'Tenant', 'Rent', 'Standard Rate', 'Status'],
    ['101', '10x10', 'Climate', 'A. Rivera', '$165.00', 175, 'Occupied'],
    ['102', '10x10', 'Climate', 'B. Chen', 155, 175, 'Occupied'],
    ['103', '10x10', 'Climate', '', '', 175, 'Vacant'],
    ['104', '10 x 20', 'Drive-Up', 'C. Okafor', 210, 229, 'Rented'],
    ['105', '10 x 20', 'Drive-Up', 'D. Singh', 220, 229, 'Rented'],
    ['106', '5x10', 'Climate', '', 0, 89, 'Available'],
    ['Total', '', '', '', 750, '', ''],
  ];
  const [part] = readSheets('Rent Roll.xlsx', [{ name: 'Units', rows }]);

  it('adds the units up into a unit mix, by size and type', () => {
    expect(part.units.map((u) => [u.label, u.count, u.sf, u.occupied, u.rate, u.streetRate])).toEqual([
      ['5x10 Climate', 1, 50, 0, null, 89],
      ['10x10 Climate', 3, 100, 2, 160, 175],
      ['10x20 Drive-Up', 2, 200, 2, 215, 229],
    ]);
    expect(part.unitRank).toBe(2);
  });
  it('works out occupancy and square feet, and says where each came from', () => {
    expect(fact(part, 'unitCount').value).toBe(6);
    expect(fact(part, 'nrsf').value).toBe(750);
    expect(fact(part, 'physicalOccPct').value).toBe(66.7);
    expect(fact(part, 'physicalOccPct').quote).toBe('4 of 6 units rented');
    expect(part.units[0].source).toBe('Rent Roll.xlsx > Units rows 4-9');
  });
  it('reads a roll with width and length columns and no status: a tenant means rented', () => {
    const [p] = readSheets('rr.csv', [{ name: 'rr', rows: [
      ['Space #', 'Width', 'Length', 'Customer', 'Monthly Rent'],
      ['A1', 12, 30, 'One', 140], ['A2', 12, 30, '', ''], ['A3', 12, 30, 'Three', 150], ['A4', 12, 40, 'Four', 190], ['A5', 12, 40, 'Five', 190],
    ] }]);
    expect(p.units.map((u) => [u.label, u.count, u.occupied, u.rate])).toEqual([['12x30', 3, 2, 145], ['12x40', 2, 2, 190]]);
  });
  it('is not found in a sheet that only looks a little like one', () => {
    expect(readSheets('x.xlsx', [{ name: 'Notes', rows: [['Unit', 'Comment'], ['101', 'Door sticks']] }])).toBeNull();
    expect(readSheets('x.xlsx', [{ name: 'Tiny', rows: [['Unit', 'Size', 'Rent'], ['1', '10x10', 100]] }])).toBeNull();   // under five units
  });
});

describe('a unit mix table', () => {
  it('takes one row per unit type and leaves the total row out', () => {
    const [part] = readSheets('OM Tables.xlsx', [{ name: 'Mix', rows: [
      ['Unit Mix'],
      ['Unit Type', '# Units', 'Occupied', 'Street Rate'],
      ['5x10', 40, 36, '$79'],
      ['10x10 Climate', 120, 104, '$165'],
      ['RV 12x40', 30, 22, '$210'],
      ['Total', 190, 162, ''],
    ] }]);
    expect(part.units.map((u) => [u.label, u.count, u.sf, u.occupied, u.streetRate])).toEqual([
      ['5x10', 40, 50, 36, 79], ['10x10 Climate', 120, 100, 104, 165], ['RV 12x40', 30, 480, 22, 210]]);
    expect(fact(part, 'unitCount').value).toBe(190);
    expect(fact(part, 'physicalOccPct').value).toBe(85.3);
    expect(part.unitRank).toBe(1);
  });
});

describe('a trailing twelve months', () => {
  const months = (n) => Array.from({ length: 12 }, () => n);
  const rows = [
    ['Maple Street Storage', ...months(null)],
    ['', 'Dec', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Total'],
    ['Income'],
    ['Rental Income', ...months(70000), 840000],
    ['Late Fees', ...months(2500), 30000],
    ['Insurance Commissions', ...months(3000), 36000],
    ['Total Income', ...months(75500), 906000],
    ['Operating Expenses'],
    ['Payroll', ...months(8000), 96000],
    ['Property Taxes', ...months(6000), 72000],
    ['Marketing', ...months(1500), 18000],
    ['Total Operating Expenses', ...months(15500), 186000],
    ['Net Operating Income', ...months(60000), 720000],
    ['Debt Service', ...months(30000), 360000],
  ];
  const parts = readSheets('T12.xlsx', [{ name: 'T-12', rows }]);
  const part = parts[0];

  it('reads the lines by section and stops at NOI', () => {
    expect(part.income.map((x) => [x.label, x.amount])).toEqual([['Rental Income', 840000], ['Late Fees', 30000], ['Insurance Commissions', 36000]]);
    expect(part.expenses.map((x) => x.label)).toEqual(['Payroll', 'Property Taxes', 'Marketing']);
    expect(part.expenses.some((x) => /debt/i.test(x.label))).toBe(false);
  });
  it('takes the totals the sheet prints, from the Total column, with the cell', () => {
    expect(fact(part, 't12Revenue')).toMatchObject({ value: 906000, source: 'T12.xlsx > T-12 N7' });
    expect(fact(part, 't12Expenses').value).toBe(186000);
    expect(fact(part, 'brokerNoi')).toMatchObject({ value: 720000, source: 'T12.xlsx > T-12 N13' });
    expect(fact(part, 'currentTax').value).toBe(72000);
  });
  it('adds twelve months up when there is no Total column', () => {
    const bare = rows.map((r) => (r.length === 14 ? r.slice(0, 13) : r));
    const [p] = readSheets('T12.csv', [{ name: 'T12', rows: bare }]);
    expect(fact(p, 't12Revenue')).toMatchObject({ value: 906000, source: 'T12.csv > T12 row 7' });
    expect(p.income[0].amount).toBe(840000);
  });
});

describe('a PDF with a text layer', () => {
  const pages = [
    ['MAPLE STREET STORAGE', 'Offering Memorandum', 'The occupancy of the market has been improving for years.'],
    ['Asking Price: $7,900,000', 'Net Rentable Square Feet 61,250', 'Year Built: 2004 (renovated 2019)', 'Lot Size 3.1 +/- acres',
      'Physical Occupancy 88.4%', 'Economic Occupancy: 81%', 'Net Operating Income (T-12) $580,400', 'Pro Forma NOI $710,000'],
    ['UNIT MIX', '5x10 40 36 $79.00', '10x10 Climate 120 104 $165.00', '10x20 Drive-Up 60 51 $229.00', 'Total 220 191'],
  ];
  const part = readPages('Maple OM.pdf', pages);

  it('takes a figure only where a line labels it, with its page and the line', () => {
    expect(fact(part, 'price')).toMatchObject({ value: 7_900_000, source: 'Maple OM.pdf p. 2', quote: 'Asking Price: $7,900,000' });
    expect(fact(part, 'nrsf').value).toBe(61250);
    expect(fact(part, 'yearBuilt').value).toBe(2004);
    expect(fact(part, 'acres').value).toBe(3.1);
    expect(fact(part, 'physicalOccPct').value).toBe(88.4);
    expect(fact(part, 'economicOccPct').value).toBe(81);
  });
  it('reads a labeled address into the street, the city and the state, and never a sentence about one', () => {
    const p = readPages('OM.pdf', [['Property Address: 4410 Cedar Ridge Road, Boise, ID 83709', 'The address of the nearest competitor is not known.', 'Address: see the attached survey']]);
    expect(p.facts.map((f) => [f.key, f.value])).toEqual([['address', '4410 Cedar Ridge Road'], ['city', 'Boise'], ['state', 'ID']]);
    expect(p.facts[0]).toMatchObject({ source: 'OM.pdf p. 1', quote: 'Property Address: 4410 Cedar Ridge Road, Boise, ID 83709' });
  });
  it('takes the NOI as presented and never the pro forma', () => {
    expect(fact(part, 'brokerNoi').value).toBe(580400);
  });
  it('reads unit mix rows that carry a size, a count and a dollar rate', () => {
    expect(part.units.map((u) => [u.label, u.count, u.sf, u.occupied, u.streetRate])).toEqual([
      ['5x10', 40, 50, 36, 79], ['10x10 Climate', 120, 100, 104, 165], ['10x20 Drive-Up', 60, 200, 51, 229]]);
  });
  it('finds nothing in prose', () => {
    expect(readPages('Letter.pdf', [['We are pleased to present this property, which is priced to sell and well occupied.']])).toBeNull();
  });
});

describe('several files, one reading', () => {
  it('keeps the first of a figure and one file\'s units - the rent roll over a unit mix table', () => {
    const roll = { unitRank: 2, units: [{ label: '10x10', count: 100, source: 'rr' }], facts: [{ key: 'physicalOccPct', value: 90, source: 'rr' }] };
    const om = { unitRank: 1, units: [{ label: '10x10', count: 98 }, { label: '5x5', count: 10 }], facts: [{ key: 'physicalOccPct', value: 88, source: 'om' }, { key: 'price', value: 5e6, source: 'om' }] };
    const t12 = { facts: [], income: [{ label: 'Rent', amount: 1 }], expenses: [{ label: 'Tax', amount: 1 }] };
    const all = combineReadings([om, roll, t12], ['OM.pdf', 'RR.xlsx', 'T12.xlsx']);
    expect(all.units).toEqual(roll.units);
    expect(all.facts.map((f) => [f.key, f.value])).toEqual([['physicalOccPct', 88], ['price', 5e6]]);
    expect(all.income).toHaveLength(1);
    expect(all.summary).toBe('Read by rules from 3 files: 2 figures, 1 unit type and 2 income and expense lines.');
    expect(isEmptyReading(combineReadings([null], ['x.pdf']))).toBe(true);
  });
});

describe('what the deal does with a reading', () => {
  const reading = {
    summary: 'A package.', files: ['OM.pdf'],
    facts: [
      { key: 'name', value: 'Maple Street Storage', source: 'OM.pdf p. 1' }, { key: 'city', value: 'Reno', source: 'OM.pdf p. 1' },
      { key: 'state', value: 'NV', source: 'OM.pdf p. 1' }, { key: 'broker', value: 'Avery Brokerage', source: 'OM.pdf p. 1' },
      { key: 'price', value: 7_900_000, source: 'OM.pdf p. 2', quote: 'Asking Price: $7,900,000' },
      { key: 'brokerNoi', value: 580_400, source: 'OM.pdf p. 2' }, { key: 't12Revenue', value: 906_000, source: 'T12.xlsx > T-12 N7' },
      { key: 'physicalOccPct', value: 88.4, source: 'OM.pdf p. 2' }, { key: 'yearBuilt', value: 2004, source: 'OM.pdf p. 2' },
      { key: 'currentTax', value: 72_000, source: 'T12.xlsx' }, { key: 'nrsf', value: 61_250, source: 'OM.pdf p. 2' },
      { key: 'madeUp', value: 1 },
    ],
    units: [{ label: '10x10 Climate', count: 120, sf: 100, occupied: 104, rate: 160, streetRate: 175, source: 'RR' }, { label: '5x10', count: 40, sf: 50, occupied: 36, rate: null, streetRate: 79 }],
    income: [{ label: 'Rental Income', amount: 840_000 }], expenses: [{ label: 'Payroll', amount: 96_000 }, { label: 'Taxes', amount: 72_000 }],
    competitors: [{ name: 'Lock Box Storage', distanceMiles: 1.2, special: 'First month free', rates: [{ label: '10x10', sf: 100, rate: 149 }] }, { name: 'New Place' }],
    notes: [{ text: 'Two acres of expansion land.', source: 'OM.pdf p. 9' }],
  };
  const model = buildStarter('storage_expansion', { price: 5_000_000, state: 'WA' });
  const deal = { name: 'Maple', address: '', city: 'Reno', state: '', source: '' };
  const market = mergeCompetitors(normalizeMarket({}), [{ name: 'lock box storage', surveys: [] }]).market;
  const review = reviewOf(reading, { deal, model, market });

  it('sets what was read beside what the deal holds', () => {
    expect(normalizeReading(reading).facts.some((f) => f.key === 'madeUp')).toBe(false);
    expect(review.property.find((f) => f.key === 'price')).toMatchObject({ theirs: 7_900_000, ours: 5_000_000, same: false, placed: true });
    expect(review.property.find((f) => f.key === 'city').same).toBe(true);
    expect(review.presented.find((f) => f.key === 'nrsf').placed).toBe(false);          // there to check against, goes nowhere
    expect(review.units.theirs).toMatchObject({ types: 2, units: 160, sf: 14_000, occupied: 140 });
    expect(review.units.ours.units).toBeGreaterThan(0);
    expect(review.lines).toMatchObject({ incomeTotal: 840_000, expenseTotal: 168_000 });
    expect(review.competitors.map((c) => c.known)).toEqual([true, false]);
    expect(readingWords(reading)).toBe('11 figures, 2 unit types, 3 income and expense lines, 2 competitors and 1 note');
  });

  it('never starts with a name the person already typed ticked to be replaced', () => {
    const picks = defaultPicks(review);
    expect(picks['f:name']).toBe(false);          // the deal has a name
    expect(picks['f:state']).toBe(true);          // the deal has no state yet
    expect(picks['f:city']).toBeUndefined();      // the same already
    expect(picks['f:price']).toBe(false);         // our price is ours: the asking price waits for a tick
    expect(picks['f:t12Revenue']).toBe(true);     // the seller's own figure goes where the model keeps what was presented
    expect(picks['f:nrsf']).toBeUndefined();
    expect(picks.units).toBe(true);
  });

  it('puts only the ticked figures in, where the model keeps what was presented', () => {
    const picks = { ...defaultPicks(review), 'f:price': true, 'f:brokerNoi': false, 'c:1': false };
    const next = applyReading(model, reading, picks);
    expect(next.purchase.price).toBe(7_900_000);
    expect(next.inPlace).toMatchObject({ t12Revenue: 906_000, physicalOccPct: 88.4, yearBuilt: '2004' });
    expect(next.inPlace.brokerNoi).toBe(model.inPlace.brokerNoi);                       // not ticked: as it was
    expect(next.tax.currentTax).toBe(72_000);
    const comp = unitsComponent(next);
    const before = unitsComponent(model);
    expect(comp.units.filter((u) => !u.phaseId).map((u) => [u.label, u.count, u.inPlaceRate, u.streetRate])).toEqual([
      ['10x10 Climate', 120, 160, 175], ['5x10', 40, null, 79]]);
    expect(comp.units.filter((u) => u.phaseId)).toEqual(before.units.filter((u) => u.phaseId));   // what a phase builds stays
    expect(next.checklist.at(-1).text).toBe('From the package: Two acres of expansion land.');
    // The seller's lines never become our expenses.
    expect(next.expenses).toEqual(model.expenses);
    expect(next.otherIncome).toEqual(model.otherIncome);
    // The model handed in is untouched, and the result still works out.
    expect(model.purchase.price).toBe(5_000_000);
    expect(Number.isFinite(analyze(next).metrics.total_cost)).toBe(true);
    expect(dealPatchOf(reading, picks)).toEqual({ state: 'NV', source: 'Avery Brokerage' });
    expect(dealPatchOf(reading, {})).toBeNull();
    expect(keptOf(reading, picks)).toEqual({ facts: ['state', 'broker', 'price', 't12Revenue', 'physicalOccPct', 'yearBuilt', 'currentTax'], units: true, competitors: 1, notes: 1 });
    expect(keptWords(keptOf(reading, picks))).toBe('7 figures, the unit mix, 1 competitor and 1 open question');
  });

  it('hands the ticked competitors to the market study as one survey each', () => {
    const incoming = competitorsOf(reading, { 'c:0': true }, '2026-12-09', 'Maple - Offering');
    expect(incoming).toHaveLength(1);
    expect(incoming[0].surveys[0]).toMatchObject({ date: '2026-12-09', source: 'Package: Maple - Offering', promo: 'First month free' });
    const out = mergeCompetitors(market, incoming);
    expect([out.added, out.updated, out.surveys]).toEqual([0, 1, 1]);                   // the one on file, never a second
  });

  it('words a facility brought in from Operations as ours, never as a package somebody sent', () => {
    expect(READERS.operations).toMatchObject({ ours: true, label: 'Brought In From Operations' });
    for (const k of ['rules', 'assistant', 'nexus_ai']) expect(READERS[k].ours).toBeFalsy();
    const own = { notes: [{ text: '3 units are off the market.', source: 'Operations, as of 12/08/2026' }] };
    const next = applyReading(model, own, { 'n:0': true }, { from: 'Operations' });
    expect(next.checklist.at(-1).text).toBe('From Operations: 3 units are off the market.');
  });

  it('words twelve months from our own books as ours, never as the seller\'s', () => {
    expect(READERS.books).toMatchObject({ ours: true, label: 'Read From the Books' });
    expect(READERS.books.noFile).toBe('No file was uploaded: this is twelve months from our own books as they stood when it was brought in.');
    // Every word the review and the package draw for a books reading: our books, no seller, no broker, no long dash.
    const who = readerOf('books');
    const words = Object.values(who).filter((v) => typeof v === 'string').join(' | ');
    expect(words).toContain('our own books');
    expect(words).not.toMatch(/seller|broker|package|\u2014/i);
    expect([who.column, who.factsTitle, who.linesTitle]).toEqual(['In Our Books', 'The Property as Our Books Show It', 'Income and Expenses From Our Books']);
    // Operations keeps its own words, and a package somebody sent keeps the seller's.
    expect(readerOf('operations')).toMatchObject({ column: 'In Operations', factsTitle: 'The Property as Operations Holds It', from: 'Operations' });
    expect(readerOf('rules')).toMatchObject({ column: 'In the Package', linesTitle: "The Seller's Income and Expense Lines", from: 'the package' });
    expect(readerOf('no such source').label).toBe('Read by Rules');
    // A note kept from the books says where it came from; the figures go where the model keeps the trailing twelve months.
    const books = {
      facts: [{ key: 't12Revenue', value: 912000, source: 'Intacct 67000, 12/01/2025 to 11/30/2026' }, { key: 't12Expenses', value: 318000, source: 'Intacct 67000, 12/01/2025 to 11/30/2026' }],
      income: [{ label: '40000 Rental Income', amount: 912000, source: 'Intacct 67000, 12/01/2025 to 11/30/2026, account 40000' }],
      expenses: [{ label: '60000 Payroll', amount: 318000, source: 'Intacct 67000, 12/01/2025 to 11/30/2026, account 60000' }],
      notes: [{ text: 'No revenue is posted for November 2026.', source: 'Intacct 67000' }],
    };
    const next = applyReading(model, books, { 'f:t12Revenue': true, 'f:t12Expenses': true, 'n:0': true }, { from: who.from });
    expect(next.inPlace).toMatchObject({ t12Revenue: 912000, t12Expenses: 318000 });
    expect(next.checklist.at(-1).text).toBe('From our books: No revenue is posted for November 2026.');
    // The books' lines are never put into our own expenses, ticked or not.
    expect(next.expenses).toEqual(model.expenses);
    // Which of our own sources is behind a package, for the row and the package's list.
    expect(ourReaderOf({ readings: [{ source: 'books' }] })).toBe(READERS.books);
    expect(ourReaderOf({ readings: [{ source: 'rules' }, { source: 'assistant' }] })).toBeNull();
    expect(ourReaderOf(null)).toBeNull();
  });

  it('fills New Deal from a package', () => {
    expect(startOf(reading)).toEqual({ name: 'Maple Street Storage', address: '', city: 'Reno', state: 'NV', source: 'Avery Brokerage', price: 7_900_000 });
  });
});
