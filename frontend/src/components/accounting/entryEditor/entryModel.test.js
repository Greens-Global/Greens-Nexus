import { describe, expect, it } from 'vitest';
import { COLUMNS, allocate, sharesByPercent, pairsOf, sourceOf, applyPaste, bestFirst, changedKeys, entityOf, liveChecks, matchChoice, money, needed, newLine, outOf, parseAmount, pasteColumns, periodOf, readTable, removeLines, shares, signed, splitLine, summary, total, withAmount, firstOfNextMonth, nextDue, withDescription } from './entryModel';

// The journal entry editor's arithmetic (Neil, 12/23/2026: "absolute accuracy 100%").
const line = (o = {}) => ({ id: `r${o.record || '1'}`, record: '1', account: '62410', side: 1, cents: 10000, memo: '', department: '4100', location: '15000', project: '', customer: '', vendor: 'V1', employee: '', item: '', removed: false, ok: false, ...o });
const base = () => ({ header: { date: '2026-12-15', reference: 'R1', description: 'D' }, lines: [line({ record: '1' }), line({ record: '2', id: 'r2', account: '13100', side: -1 })] });
const PARENTS = { 15001: '15000', 30001: '30000' };
it('previews the pairs Intacct adds from the source entity, the picked one first', () => {
  const parents = { 57001: '57000', 12001: '12000', 30001: '30000' };
  const line = (id, location, side, cents) => ({ id, record: '', account: '1', side, cents, location, removed: false });
  const blankBase = { header: { journal: 'GJCA' }, lines: [] };
  // Entry 97445 as Intacct wrote it (12/24/2026): source 12000, the other line a 2.00 credit at 57001.
  const two = { header: {}, lines: [line('a', '12001', 1, 200), line('b', '57001', -1, 200)] };
  expect(sourceOf({ base: blankBase, draft: two, parents })).toEqual({ source: '12000', choices: ['12000', '57000'] });
  expect(pairsOf(two, '12000', parents).map((p) => [p.location, p.side, p.cents, p.memo])).toEqual([['57001', 1, 200, 'Inter-entity due from: 12000'], ['12000', -1, 200, 'Inter-entity due to: 57000']]);
  const three = { header: { source: '30000' }, lines: [line('a', '12001', 1, 100), line('b', '57001', 1, 300), line('c', '30001', -1, 400)] };
  expect(sourceOf({ base: blankBase, draft: three, parents }).source).toBe('30000');
  expect(pairsOf(three, '30000', parents)).toHaveLength(4);
  expect(sourceOf({ base: blankBase, draft: { header: {}, lines: [line('a', '12001', 1, 5), line('b', '12000', -1, 5)] }, parents })).toEqual({ source: '', choices: [] });
});

const check = (draft, more = {}) => Object.fromEntries(liveChecks({ base: base(), draft, parents: PARENTS, locks: {}, closedThrough: '', ...more }).map((c) => [c.key, c]));

describe('amounts', () => {
  it('reads what people type, to the cent', () => {
    for (const [typed, cents] of [['', 0], ['750', 75000], ['1,234.50', 123450], ['$1,234.5', 123450], ['(500.00)', -50000], ['-500', -50000], ['.07', 7], ['=750/3', 25000], ['1200*2+50', 245000], ['=(100+50)/2', 7500], ['=0.1+0.2', 30], ['1.005', 101], ['=100/3', 3333], ['=200/3', 6667], ['\u2212 5', -500]]) expect([typed, parseAmount(typed)]).toEqual([typed, cents]);
  });
  it('takes nothing that is not an amount', () => { for (const t of ['abc', '12x', '=1/0', '=', '1..2', '(1', '1e9', '=2**3', '--', '9'.repeat(30)]) expect([t, parseAmount(t)]).toEqual([t, null]); });
  it('writes them back the same', () => { for (const c of [0, 7, 100, 123456789, 5]) expect(parseAmount(money(c))).toBe(c); });
  it('puts an amount on one side only, and a negative one on the other', () => {
    expect(withAmount(line(), 'credit', 500)).toMatchObject({ side: -1, cents: 500 });
    expect(withAmount(line(), 'debit', -500)).toMatchObject({ side: -1, cents: 500 });
    expect(withAmount(line(), 'credit', 0)).toMatchObject({ side: 1, cents: 10000 });     // leaving an empty Credit changes nothing
    expect(withAmount(line(), 'debit', 0).cents).toBe(0);
  });
  it('shares always add up, whatever the split', () => {
    for (let cents = 1; cents < 4000; cents += 37) for (const p of [[3333, 3333, 3334], [1, 9999], [2500, 2500, 2500, 2500], [6667, 3333]]) {
      const s = shares(cents, p);
      expect(s.reduce((a, b) => a + b, 0)).toBe(cents);
      expect(s.every((c) => c >= 0)).toBe(true);
    }
  });
});

describe('the draft', () => {
  it('a new line takes the balancing amount and the coding of the line above', () => {
    const d = base(); d.lines[0].cents = 7500;
    expect(needed(d, null)).toBe(2500);
    expect(newLine(d.lines[1], d, null)).toMatchObject({ record: '', side: 1, cents: 2500, department: '4100', location: '15000', vendor: 'V1', account: '' });
  });
  it('a split keeps the line itself and adds the rest, still in balance', () => {
    const d = splitLine(base(), 'r1', [{ location: '15000', percent: 3333 }, { location: '15001', percent: 6667 }]);
    expect(d.lines.map((l) => [l.record, l.location, signed(l)])).toEqual([['1', '15000', 3333], ['', '15001', 6667], ['2', '15000', -10000]]);
    expect(total(d)).toBe(0);
  });
  it('shares by exact percents, to the cent, never below nothing', () => {
    expect(sharesByPercent(10000, ['33.3333', '33.3333', '33.3334'])).toEqual([3333, 3333, 3334]);
    expect(sharesByPercent(2, ['25', '25', '25', '25'])).toEqual([1, 1, 0, 0]);
    for (const c of [1, 7, 99999, 123456789, 999999999999]) for (const p of [['50', '50'], ['14.285714', '85.714286'], ['60', '30', '10'], ['0.5', '99.5']]) {
      const got = sharesByPercent(c, p);
      expect(got.reduce((t, x) => t + x, 0)).toBe(c);
      expect(got.every((x) => x >= 0)).toBe(true);
    }
  });
  it('an allocation splits a line into its shares, in its place, and sets only what it names', () => {
    const d = base();
    const got = allocate(d, 'r1', { id: 'INS', kind: 'percent', why: '', parts: [{ by: 'percent', value: '60', location: '15001', department: '' }, { by: 'percent', value: '40', location: '30001', department: '8000' }] });
    expect(got.count).toBe(2);
    expect(got.draft.lines.map((l) => [l.record, l.location, l.department, l.vendor, signed(l), l.allocation])).toEqual([['1', '15001', '4100', 'V1', 6000, 'INS'], ['', '30001', '8000', 'V1', 4000, 'INS'], ['2', '15000', '4100', 'V1', -10000, undefined]]);
    expect(total(got.draft)).toBe(0);
    expect(withAmount(got.draft.lines[1], 'debit', 100).allocation).toBe('');       // another amount is no longer that share
  });
  it('fixed amounts come first, then percents of the rest; one that is not the amount is refused', () => {
    const parts = [{ by: 'amount', value: '30' }, { by: 'percent', value: '50', location: '15001' }, { by: 'percent', value: '50', location: '30001' }];
    expect(allocate(base(), 'r1', { id: 'MIX', kind: 'mixed', why: '', parts }).draft.lines.slice(0, 3).map((l) => l.cents)).toEqual([3000, 3500, 3500]);
    expect(allocate(base(), 'r1', { id: 'FIX', kind: 'amount', why: '', parts: [{ by: 'amount', value: '60' }, { by: 'amount', value: '30' }] }).why).toBe('FIX is for 90.00, and this line is 100.00.');
    expect(allocate(base(), 'r1', { id: 'X', kind: 'percent', why: 'It also sets Contract', parts: [] }).why).toContain('It also sets Contract');
    const none = base(); none.lines[0].cents = 0;
    expect(allocate(none, 'r1', { id: 'X', kind: 'percent', why: '', parts: [] }).why).toContain('Type the amount first');
  });
  it('the columns stand in the order Neil gave, and a paste follows the order on screen', () => {
    expect(COLUMNS.map((c) => c.label)).toEqual(['Account', 'Debit', 'Credit', 'Location', 'Department', 'Memo', 'Vendor', 'Customer', 'Project-Job', 'Item', 'Employee', 'Allocation']);
    expect(pasteColumns([['a', 'b', 'c']], 'credit').columns).toEqual(['credit', 'location', 'department']);
    expect(pasteColumns([['a', 'b']], 'credit', ['account', 'credit', 'vendor']).columns).toEqual(['credit', 'vendor']);
  });
  it('a line in Intacct is crossed out when removed, a new one just goes', () => {
    const d = splitLine(base(), 'r1', [{ location: '15000', percent: 5000 }, { location: '15001', percent: 5000 }]);
    const gone = removeLines(d, new Set(['r1', d.lines[1].id]));
    expect(gone.lines.map((l) => [l.record, l.removed])).toEqual([['1', true], ['2', false]]);
  });
  it('says what changed in words', () => {
    const d = base(); d.lines[0] = { ...d.lines[0], account: '62420', cents: 5000 }; d.lines.push(line({ id: 'n1', record: '' }));
    expect(summary(base(), d)).toEqual({ any: true, words: '2 fields changed, 1 line added' });
    expect(summary(base(), base())).toEqual({ any: false, words: '' });
    expect([...changedKeys(line({ side: -1 }), line())]).toEqual(['debit', 'credit']);
  });
});

describe('the checks as you type', () => {
  it('one cent out is out', () => { const d = base(); d.lines[0].cents += 1; expect(check(d).balance).toMatchObject({ ok: false, text: 'Out of balance by 0.01' }); });
  it('finds the entity a location is in', () => { expect([entityOf('15000', PARENTS), entityOf('15001', PARENTS), entityOf('99999', PARENTS), entityOf('', PARENTS), entityOf('15001-1', PARENTS)]).toEqual(['15000', '15000', '', '', '15000']); });
  it('each entity balances by itself', () => {
    const b = { ...base(), lines: [...base().lines, line({ record: '3', id: 'r3', location: '30000' }), line({ record: '4', id: 'r4', location: '30001', side: -1 })] };
    const d = { ...b, lines: b.lines.map((l) => (l.id === 'r1' ? { ...l, location: '30000' } : l)) };
    expect(check(d, { base: b }).entity).toMatchObject({ ok: false, text: 'Entity 15000 is 100.00 out, Entity 30000 is 100.00 out. Change the lines, or pick the Source Entity' });
    expect(check(b, { base: b }).entity.ok).toBe(true);
  });
  it('a card charge adds up to the bank\u2019s', () => {
    const b = { header: base().header, lines: [line()] };
    const d = { ...b, lines: [line({ cents: 9000 })] };
    expect(check(d, { base: b, card: { total: 10000 } }).balance).toMatchObject({ ok: false, text: "10.00 under the bank's charge of 100.00" });
    expect(needed(d, { total: 10000 })).toBe(1000);
  });
  it('an unusual line you changed waits for you; one you did not is only pointed out', () => {
    expect(check(base(), { unusual: { r1: {} } }).unusual).toMatchObject({ ok: true, warn: true });
    const d = base(); d.lines[0].account = '62910';
    expect(check(d, { unusual: { r1: {} } }).unusual.ok).toBe(false);
    d.lines[0].ok = true;
    expect(check(d, { unusual: { r1: {} } }).unusual).toBeUndefined();
  });
  it('says at once what cannot be posted yet, and nothing when it can', () => {
    const d = base(); d.lines[0].account = '62420'; d.lines[0].memo = 'x';
    expect(check(d, { booksOn: false }).off).toBeUndefined();
    for (const change of [{ cents: 5 }, { vendor: '' }, { removed: true }]) { const c = base(); Object.assign(c.lines[0], change); expect(check(c, { booksOn: false }).off.ok).toBe(false); }
  });
  it('the rest of a reduced line is the same vendor and memo', () => {
    const d = base(); expect(outOf(base(), d)).toBe(null);
    d.lines[0].cents = 7500; expect(outOf(base(), d).record).toBe('1');
    d.lines[1].cents = 5000; expect(outOf(base(), d)).toBe(null);          // two moved: it is not for us to say which
  });
  it('a closed period and an unfinished new line are said', () => {
    const d = base(); d.lines.push(line({ id: 'n1', record: '', account: '', cents: 0 }));
    expect(check(d, { closedThrough: '2026-12-31' })).toMatchObject({ period: { ok: false }, complete: { ok: false, text: 'Line 3 needs an account and an amount' } });
  });
});

describe('the period (Neil, 12/24/2026: make it very clear)', () => {
  const at = (more) => periodOf({ date: '2026-12-15', lines: [line(), line({ location: '30001' })], parents: PARENTS, ...more });
  it('is open only when every entity on the entry has said so', () => {
    expect(at({ opens: { 15000: '2026-12-01', 30000: '2026-12-01' } }).state).toBe('open');
    expect(at({ opens: { 15000: '2026-12-01' } }).state).toBe('unknown');
    expect(at({}).state).toBe('unknown');
  });
  it('is closed when any one of them is, by Intacct or by the date set in Nexus', () => {
    expect(at({ opens: { 15000: '2026-12-01', 30000: '2027-01-01' } })).toMatchObject({ state: 'closed', text: expect.stringContaining('entity 30000 are closed before') });
    expect(at({ closedThrough: '2026-12-31' }).state).toBe('closed');
  });
  it('the checks never call a period open that Intacct did not answer for', () => {
    expect(check(base()).period).toMatchObject({ ok: true, warn: true, text: 'Intacct did not say whether this period is closed' });
  });
});

describe('a new entry', () => {
  const blank = { header: { date: '2026-12-24', reference: '', description: '', journal: 'GJCA' }, lines: [] };
  const go = (draft) => Object.fromEntries(liveChecks({ base: blank, draft, parents: PARENTS, locks: {}, opens: { 15000: '2026-12-01', 30000: '2026-12-01' } }).map((c) => [c.key, c]));
  it('says what it still needs, and nothing about balance until there is a line', () => {
    expect(Object.keys(go(blank))).toEqual([]);                          // nobody has typed anything: nothing is wrong yet
    const begun = { ...blank, header: { ...blank.header, description: 'x' } };
    expect(Object.keys(go(begun))).toEqual(['head']);
    expect(go(begun).head.text).toBe('Needs at least two lines');
  });
  it('is ready when it is whole, and says when money moves between entities', () => {
    const d = { header: { ...blank.header, description: 'Rent' }, lines: [line({ id: 'n1', record: '' }), line({ id: 'n2', record: '', side: -1, location: '30001' })] };
    expect(Object.values(go(d)).every((c) => c.ok)).toBe(true);
    expect(go(d).entity.text).toContain('Moves money between entities');
    expect(summary(blank, d)).toEqual({ any: true, words: '2 lines' });
    expect(summary(blank, blank).any).toBe(false);
  });
});

describe('a new entry like Intacct makes one (12/30/2026)', () => {
  const blank = { header: { date: '2026-12-31', reference: '', description: '', journal: 'GJCA' }, lines: [] };
  const two = (more = {}, loc = '15000') => ({ header: { ...blank.header, description: 'Rent', ...more }, lines: [line({ id: 'n1', record: '' }), line({ id: 'n2', record: '', side: -1, location: loc })] });
  const go = (draft) => Object.fromEntries(liveChecks({ base: blank, draft, parents: PARENTS, locks: {}, opens: {} }).map((c) => [c.key, c]));
  it('the description fills every memo that is empty or still had the old one', () => {
    const d = { ...two(), lines: [line({ id: 'a', memo: '' }), line({ id: 'b', memo: 'Rent' }), line({ id: 'c', memo: 'Mine' })] };
    expect(withDescription(d, 'December rent').lines.map((l) => l.memo)).toEqual(['December rent', 'December rent', 'Mine']);
    expect(newLine(null, two({ description: 'Rent' }), null).memo).toBe('Rent');
  });
  it('reverses on the first of the next month, after the entry, and never across entities', () => {
    expect([firstOfNextMonth('2026-12-31'), firstOfNextMonth('2026-01-05')]).toEqual(['2027-01-01', '2026-02-01']);
    expect(go(two()).reverse).toBeUndefined();
    expect(go(two({ reverse: '2027-01-01' })).reverse.ok).toBe(true);
    expect(go(two({ reverse: '2026-12-31' })).reverse.ok).toBe(false);
    expect(go(two({ reverse: '2027-01-01' }, '30001')).reverse).toMatchObject({ ok: false, text: expect.stringContaining('crosses entities') });
  });
  it('a template comes back on the same day, the last staying the last (as entry_templates.py)', () => {
    expect(nextDue('2026-12-31', 'month')).toBe('2027-01-31');
    expect(nextDue('2026-12-31', 'month', '2027-02-10')).toBe('2027-02-28');
    expect([nextDue('2026-01-30', 'month'), nextDue('2026-12-15', 'quarter'), nextDue('2024-02-29', 'year'), nextDue('2026-12-31', '')]).toEqual(['2026-02-28', '2027-03-15', '2025-02-28', '']);
  });
  it('names the account Intacct uses for each company on the lines it will add', () => {
    const due = { 15000: { to: { account: '21506', title: 'Escondido (AP)' } }, 30000: { from: { account: '13511', title: 'Kadakia (AR)' } } };
    expect(pairsOf(two({}, '30001'), '15000', PARENTS, due).map((p) => [p.account, p.side])).toEqual([[undefined, 1], [undefined, -1]]);
    const flipped = { ...two({}, '30001') }; flipped.lines = flipped.lines.map((l) => ({ ...l, side: -l.side }));
    expect(pairsOf(flipped, '15000', PARENTS, due).map((p) => [p.account, p.side])).toEqual([['21506', -1], ['13511', 1]]);
  });
});

describe('picking by what is typed', () => {
  const LOC = [{ id: '15001', name: 'Building A' }, { id: '15002', name: 'Building B' }, { id: '15003', name: 'RV Parking' }, { id: '15004', name: 'Building B Annex' }];
  it('the exact name is first, never the first that happens to fit', () => {
    expect(bestFirst(LOC, 'Building B')[0].id).toBe('15002');
    expect(bestFirst(LOC, '15003')[0].id).toBe('15003');
    expect(bestFirst(LOC, 'rv')[0].id).toBe('15003');
  });
  it('a word matches one choice or none', () => {
    expect(matchChoice(LOC, 'building b').id).toBe('15002');
    expect(matchChoice(LOC, '15002 Building B').id).toBe('15002');
    expect(matchChoice(LOC, 'Building')).toBeNull();
    expect(matchChoice([{ id: '1', name: 'Same' }, { id: '2', name: 'Same' }], 'Same')).toBeNull();
    expect(matchChoice([{ id: '? - Ask my Accountant', name: '? - Ask my Accountant' }], '? - Ask my Accountant').id).toBe('? - Ask my Accountant');
  });
});

describe('rows from Excel', () => {
  const ACC = [{ id: '62410', name: 'Property Insurance' }, { id: '62420', name: 'Umbrella Insurance' }];
  const find = (kind, w) => (kind === 'account' ? matchChoice(ACC, w) : null);
  it('reads cells, quotes and all, and leaves one plain value to the box', () => {
    expect(readTable('hello')).toBeNull();
    expect(readTable('a\t"b ""x""\ty"\r\nc\td\r\n')).toEqual([['a', 'b "x"\ty'], ['c', 'd']]);
  });
  it('goes by the headings when there are any, else from the box it landed in', () => {
    expect(pasteColumns([['Credit', 'GL Account'], ['5', '62410']], 'memo')).toMatchObject({ columns: ['credit', 'account'], headed: true });
    expect(pasteColumns([['62410', '5']], 'account').columns).toEqual(['account', 'debit']);
  });
  it('writes over lines, adds new ones, skips held ones and never guesses', () => {
    const r = applyPaste(base(), { rows: [['62420', '60.00'], ['Umbrella Insurance', '(40.00)'], ['Umbrela', 'x']], columns: ['account', 'debit'], rowId: 'r1', locked: { r2: 'Reconciled' }, find });
    expect(r.draft.lines.map((l) => [l.record, l.account, signed(l)])).toEqual([['1', '62420', 6000], ['2', '13100', -10000], ['', '62420', -4000], ['', '', 0]]);
    expect(r.missed).toEqual([{ line: 4, label: 'Account', value: 'Umbrela' }, { line: 4, label: 'Debit', value: 'x' }]);
    expect([r.used, r.skipped]).toEqual([3, 1]);
  });
});
