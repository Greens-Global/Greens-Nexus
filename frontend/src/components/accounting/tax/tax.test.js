// Accounting > Tax Returns (Neil, 12/22/2026). Every figure here is made up.
import { describe, expect, it } from 'vitest';
import { GREENS_MAP } from './accountMap';
import { FORMS, accountsFor, buildReturn, compareReturn, companyTax, explain, headline, lineChoices, linesOf, llcFee, placeAccount, sameTotal, savedMaps } from './engine';
import { questions, notPlaced, sumsOff } from './checks';
import { closedMonths, monthsOf, projectReturn, yearRange } from './project';
import { aboutReturn, formOf, readReturn } from './readReturn';
import { ready, running, yearsOf } from './data';

const rental = { entity: '90000', form: 'form_1065', activity: 'rental', book: 'cash', state: 'CA' };
const acct = (account_no, title, amount) => ({ account_no, title, amount });
const PL = [
  { key: 'revenue', accounts: [acct('40101', 'Storage Income', 100000)] },
  { key: 'expense', accounts: [acct('62201', 'Property Taxes', 12000), acct('62601', 'Loan Interest', 20000), acct('62504', 'Insurance', 5000), acct('62801', 'Business Meeting', 1000), acct('62902', 'Electric (Utilities)', 3000), acct('62906', 'Trash (Utilities)', 700), acct('69102', 'Depreciation', 8000), acct('63501', 'Ask My Accountant', 0)] },
  { key: 'other_income', accounts: [acct('81104', 'Interest Income', 400)] },
];
const line = (id) => linesOf(FORMS.form_1065).get(id);

describe('one return from the books', () => {
  const ret = buildReturn(rental, PL);
  it('puts each account on its line, half of a meal, and adds the form up', () => {
    expect(ret.value('r2a')).toBe(100000);
    expect(ret.value('r8')).toBe(20000);
    expect(ret.value('r10')).toBe(12000);
    expect(ret.value('r14')).toBe(8000);
    expect(ret.accounts('r17').find((a) => a.code === '62801')).toMatchObject({ amount: 1000, value: 500, meals: true });
    expect(ret.value('r23')).toBeCloseTo(ret.value('r20a') - ret.value('r20b'), 2);
    expect(ret.value('k5')).toBe(400);
    expect(ret.net).toBe(50700);
    // Schedule M-1 ends on what the lines come to: nothing is lost on the way.
    expect(ret.value('m9')).toBeCloseTo(ret.value('r23') + ret.value('p23') + ret.value('k5'), 2);
    expect(headline(ret)).toMatchObject({ id: 'r23' });
  });
  it('the same accounts go on Form 1120-S and Form 1120 with nothing left over', () => {
    [['form_1120s', 'm8'], ['form_1120', 'm10'], ['ca_568', 'e21']].forEach(([form, last]) => {
      const r = buildReturn({ form, book: 'accrual', state: 'CA' }, PL);
      expect(r.unplaced).toEqual([]);
      if (form !== 'ca_568') expect(r.value(last)).toBeCloseTo(r.net + 500, 2);
    });
  });
  it('a person\'s own line wins: this company\'s, then every company\'s, then the Greens map', () => {
    const rows = [{ accountNo: '62906', line: 'r5', entity: '' }, { accountNo: '62906', line: 'r11', entity: '90000' }, { accountNo: '62902', line: 'r5', entity: '' }, { accountNo: '62201', line: 'nope', entity: '' }];
    const maps = savedMaps(rows, '90000');
    expect(placeAccount(rental, '62906', maps)).toEqual({ line: 'r11', source: 'entity' });
    expect(placeAccount(rental, '62902', maps)).toEqual({ line: 'r5', source: 'all' });
    expect(placeAccount(rental, '62201', maps)).toEqual({ line: 'r10', source: 'greens' });
    expect(placeAccount(rental, '99999', maps).line).toBeFalsy();
  });
  it('an account on no line is said, never dropped', () => {
    const r = buildReturn(rental, [...PL, { key: 'other_expense', accounts: [acct('99998', 'Something New', 250)] }]);
    expect(r.unplaced.map((a) => a.code)).toEqual(['99998']);
    expect(notPlaced(r)).toBe('Something New is on no line yet.');
    expect(notPlaced(buildReturn(rental, [{ key: 'expense', accounts: [acct('63501', 'Ask My Accountant', 90)] }]))).toMatch(/\$90 is still in Ask My Accountant/);
  });
  it('every line of the Greens map is a line the form has', () => {
    const at = { r: 'form_1065', b: 'form_1065', s: 'form_1120s', c: 'form_1120', e: 'ca_568' };
    GREENS_MAP.forEach((to, code) => Object.entries(at).forEach(([k, form]) => { if (to[k] && to[k] !== 'skip') expect(linesOf(FORMS[form]).get(to[k])?.sign, `${code} ${k} ${to[k]}`).toBeTruthy(); }));
    expect(lineChoices(FORMS.form_1065).flatMap((g) => g.lines).map((l) => l.id)).toContain('r9');
  });
  it('California: the LLC fee tiers, the $800, and an LP pays no fee', () => {
    expect([249999, 250000, 499999, 500000, 1000000, 5000000].map(llcFee)).toEqual([0, 900, 900, 2500, 6000, 11790]);
    const big = buildReturn(rental, [{ key: 'revenue', accounts: [acct('40101', 'Storage Income', 600000)] }]);
    expect(companyTax(big, 'Oak Storage, LLC').map((t) => t.amount)).toEqual([800, 2500]);
    expect(companyTax(big, 'Oak Family, LP').map((t) => t.amount)).toEqual([800]);
    expect(companyTax(buildReturn({ ...rental, state: 'TX' }, PL), 'Oak Storage, LLC')).toEqual([]);
    expect(companyTax(buildReturn({ form: 'form_1120s', book: 'accrual', state: 'CA' }, PL)).map((t) => t.amount)[0]).toBeGreaterThanOrEqual(800);
  });
});

describe('against the CPA\'s return', () => {
  const ret = buildReturn(rental, PL);
  const filed = () => Object.fromEntries(ret.form.sections.filter((s) => s.basis !== 'bs').flatMap((s) => s.lines).filter((l) => l.find).map((l) => [l.id, Math.round(ret.value(l.id))]).filter(([, v]) => v));
  it('agrees line for line, rounding included', () => {
    const c = compareReturn(ret, { ...filed(), r8: 20001 });
    expect(c.on).toBe(true);
    expect(c.same).toBe(c.count);
    expect(sameTotal(ret, c)).toBe(true);
    expect(compareReturn(ret, {}).on).toBe(false);
  });
  it('names the account that sits on another line, and what to change to follow the return', () => {
    const cpa = { ...filed(), r5: 700, r12: 3000 };
    const c = compareReturn(ret, cpa); const why = explain(ret, c);
    expect(c.differs.map((l) => l.id).sort()).toEqual(['r12', 'r5']);
    expect(why.r5.text).toBe('The return has Trash here. Our books have it on Form 8825 line 12.');
    expect(why.r5.moves).toEqual([{ code: '62906', line: 'r5' }]);
    // Following it makes the two agree.
    const moved = buildReturn(rental, PL, { maps: savedMaps([{ accountNo: '62906', line: 'r5', entity: '90000' }], '90000') });
    expect(compareReturn(moved, cpa).differs).toEqual([]);
  });
  it('sees half of a meal deducted in full, and books that changed since', () => {
    const meal = { ...filed(), r17: Math.round(ret.value('r17')) + 500 };
    expect(explain(ret, compareReturn(ret, meal)).r17.text).toMatch(/Half of Business Meeting/);
    const later = { ...filed(), r7: 4800 };
    expect(explain(ret, compareReturn(ret, later), { 62504: 4800 }).r7.text).toBe('Insurance changed in the books after the return was added.');
  });
  it('finds a set of accounts by its sum, never a coincidence of too many', () => {
    const rows = [100, 200, 400, 800, 1600].map((v) => ({ code: String(v), value: v }));
    expect(accountsFor(rows, 1100).map((r) => r.code).sort()).toEqual(['100', '200', '800']);
    expect(accountsFor(rows, 3100)).toEqual([]);
  });
  it('asks about what is out of the ordinary', () => {
    const cpa = { ...filed(), k4c: 34000, r17: 34000 };
    const asked = questions(ret, { cpa });
    expect(asked[0].key).toBe('guaranteed');
    expect(asked[0].text).toMatch(/same figure as Form 8825 line 17/);
    expect(questions(ret, { cpa: { ...filed(), m1: 40000 } }).map((q) => q.key)).toContain('net');
    expect(questions(ret, { cpa: { p1a: 100000, m1: 50700 } }).map((q) => q.key)).toContain('rent-page-1');
    const bad = buildReturn(rental, [{ key: 'expense', accounts: [acct('63502', 'Bad Debt', 9000)] }]);
    expect(questions(bad).map((q) => q.key)).toContain('bad-debt');
    asked.forEach((q) => expect(q.key).toMatch(/^[a-z0-9-]{1,60}$/));   // what the server takes
    asked.forEach((q) => expect(`${q.title}${q.text}`).not.toMatch(/\u2014/));
  });
  it('a return whose own lines do not add up is said', () => {
    expect(sumsOff('form_1065', filed())).toEqual([]);
    expect(sumsOff('form_1065', { ...filed(), r20b: 1 }).map((x) => x.line.id)).toContain('r20b');
  });
});

describe('a year still running', () => {
  const row = (account_no, title, section, bucket, debit, credit = 0) => ({ account_no, title, section, bucket, debit, credit });
  const months = monthsOf(2026);
  const last = monthsOf(2025);
  it('knows its months, its closed ones and a company\'s own year', () => {
    expect([months[0], months[11]]).toEqual(['2026-01', '2026-12']);
    expect(yearRange(2025, '06-30')).toEqual({ from: '2025-07-01', to: '2026-06-30' });
    expect(closedMonths(months, '2026-12-22')).toBe(11);
    expect(closedMonths(months, '2026-01-15')).toBe(0);
    expect(running(2026, rental, '2026-12-22')).toBe(true);
    expect(running(2025, rental, '2026-12-22')).toBe(false);
    expect(running(2025, { yearEnd: '06-30' }, '2026-03-01')).toBe(true);
    expect(yearsOf('2026-12-22')).toEqual([2023, 2024, 2025, 2026]);
    expect(ready({ form: 'form_1065', book: '' })).toBe(false);
  });
  const rows = [
    ...last.map((m) => row('40101', 'Storage Income', 'revenue', m, 0, 1000)), ...months.slice(0, 11).map((m) => row('40101', 'Storage Income', 'revenue', m, 0, 1100)), row('40101', 'Storage Income', 'revenue', '2026-12', 0, 300),
    ...last.map((m) => row('62504', 'Insurance', 'expense', m, m === '2025-12' ? 5000 : 100)), ...months.slice(0, 11).map((m) => row('62507', 'Insurance - New', 'expense', m, 90)),
    row('69102', 'Depreciation', 'expense', '2025-12', 2400),
  ];
  const run = (typed) => projectReturn(rental, rows, { months, closed: 11, typed });
  it('adds the rest of the year from last year, or what is already posted', () => {
    const p = run();
    expect(p.actual.value('r2a')).toBe(12100);
    expect(p.rest.value('r2a')).toBe(1000);        // 300 posted so far in December, 1,000 last December
    expect(p.all.value('r2a')).toBe(13100);
    expect(p.rest.value('r14')).toBe(2400);
  });
  it('an account the books stopped using is not expected again; a new one goes on at its average', () => {
    expect(run().rest.value('r7')).toBe(90);
    expect(run().all.value('r7')).toBe(1080);
  });
  it('a typed estimate replaces the guess and the totals follow', () => {
    const p = run({ r14: 3000 }); const plain = run();
    expect(p.rest.value('r14')).toBe(3000);
    expect(p.all.value('r23')).toBeCloseTo(plain.all.value('r23') - 600, 2);
    expect(plain.months.map((m) => m.actual).filter(Boolean)).toHaveLength(11);
    expect(plain.months[11].net).toBe(1000 - 90);     // depreciation is not in the month picture
  });
  it('says what moved most against last year', () => {
    const now = buildReturn(rental, [{ key: 'expense', accounts: [acct('62201', 'Property Taxes', 90000)] }]);
    const was = buildReturn(rental, [{ key: 'expense', accounts: [acct('62201', 'Property Taxes', 40000)] }]);
    const q = questions(now, { prior: was, projected: true }).find((x) => x.key === 'change-r10');
    expect(q.title).toBe('Real estate taxes are $50,000 more than last year');
    expect(q.text).toMatch(/Property Taxes/);
  });
});

describe('reading the CPA\'s PDF', () => {
  // The two layouts tax programs print, with made-up numbers: the amount after
  // the line's number, or over / under its label.
  const p8825 = (rows) => ['Form 8825 Rental Real Estate Income and Expenses of a', 'Partnership or an S Corporation', ...rows];
  const drake = [
    ['Form 1065 U.S. Return of Partnership Income', 'For calendar year 2025, or tax year beginning', 'H Accounting method: (1) X Cash (2) Accrual (3) Other'],
    p8825(['2a Gross rents . . . . . . . . . . 2a 100,000', '3 Advertising . . . . . . 3', '7 Insurance . . . . . . . 7 5,000', '8 Interest (see instructions) . . . . 8 20,000', '9 Legal and other professional fees . . 9 (1,200)', '10 Taxes (see instructions) . . . . 10 12,000']),
  ];
  it('knows the form, the year and the book', () => {
    expect(formOf(drake)).toBe('form_1065');
    expect(aboutReturn(drake)).toEqual({ year: 2025, book: 'cash' });
  });
  it('reads the amounts, and leaves a blank line blank', () => {
    const { lines } = readReturn(drake);
    expect(lines).toMatchObject({ r2a: 100000, r7: 5000, r8: 20000 });
    expect(lines.r3).toBeUndefined();
  });
  it('never takes a line number for an amount', () => {
    const { lines } = readReturn([drake[0], p8825(['2a Gross rents . . . . . . 2a', '88,500.', '8 8', '8 Interest (see instructions)', '9 Legal and other professional fees . . . 9 750.'])]);
    expect(lines.r2a).toBe(88500);
    expect(lines.r8).toBeUndefined();
    expect(lines.r9).toBe(750);
  });
  it('a paper that is not a return reads as nothing', () => {
    expect(formOf([['Invoice 1042', 'Total due 500.00']])).toBe('');
  });
});
it('line r9 keeps its name (the server stores ids)', () => { expect(line('r9')).toMatchObject({ num: '9' }); });
it('the Excel workpaper holds every line and the accounts under it; the PDF opens', async () => {
  const { returnCells, returnPdf } = await import('./exportReturn');
  const ret = buildReturn(rental, PL); const sections = compareReturn(ret).sections;
  const columns = [{ key: 'ours', label: 'Our Books', value: (l) => l.ours }];
  const { rows } = returnCells({ name: 'Oak Storage, LLC', year: 2025, sub: 'Cash book.', sections, columns });
  const at = rows.findIndex((r) => r[0]?.text === '10' && r[1]?.text === 'Real estate taxes');
  expect(rows[at][2].num).toBe(12000);
  expect(rows[at + 1][1].text.trim()).toBe('62201 Property Taxes');
  expect(rows[at + 1][3].num).toBe(12000);
  const { PDFDocument } = await import('pdf-lib');
  const doc = await PDFDocument.load(await returnPdf({ name: 'Oak Storage, LLC', year: 2025, sub: 'Cash book.', verdict: 'Agrees.', sections, columns, questions: [{ key: 'a', title: 'One thing', text: 'Why it matters.' }] }));
  expect(doc.getPageCount()).toBeGreaterThan(0);
});
