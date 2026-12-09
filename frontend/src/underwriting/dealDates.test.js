import { describe, expect, it } from 'vitest';
import { DATE_KINDS, cleanDates, dateLabel, dateWords, datedRows, datesRead, daysUntil, isLate, nextDate, todayIso } from './dealDates';

const TODAY = '2026-12-09';
const rows = [
  { id: 'c', kind: 'closing', on: '2027-02-15' },
  { id: 'a', kind: 'dd_end', on: '2027-01-04' },
  { id: 'h', kind: 'deposit_hard', on: '2026-12-06' },
  { id: 'l', kind: 'loi', on: '2026-11-20', done: true },
  { id: 'o', kind: 'other', label: 'Lender Call', on: '2026-12-10' },
  { id: 'x', kind: 'financing', on: '' },
];

describe('a deal\'s key dates', () => {
  it('counts whole days on the calendar, whatever the hour', () => {
    expect(daysUntil('2026-12-09', TODAY)).toBe(0);
    expect(daysUntil('2026-12-10', TODAY)).toBe(1);
    expect(daysUntil('2027-01-04', TODAY)).toBe(26);
    expect(daysUntil('2026-12-06', TODAY)).toBe(-3);
    expect(daysUntil('2027-03-15', '2027-03-01')).toBe(14);            // across the clock change
    expect(todayIso(new Date(2026, 11, 9, 23, 59))).toBe('2026-12-09');
  });

  it('keeps only what it knows and names a row by its kind', () => {
    const kept = cleanDates([{ kind: 'made_up', label: 'Board Vote', on: '12/09/2026' }, { kind: 'closing', on: '2027-02-15', done: 1 }, 'junk']);
    expect(kept.map((r) => [r.kind, r.on, r.done])).toEqual([['other', '', false], ['closing', '2027-02-15', true], ['other', '', false]]);
    expect(dateLabel(kept[0])).toBe('Board Vote');
    expect(dateLabel({ kind: 'dd_end', label: 'ignored' })).toBe('Due Diligence Ends');
    expect(dateLabel({ kind: 'other' })).toBe('Other');
    expect(DATE_KINDS[DATE_KINDS.length - 1].key).toBe('other');
  });

  it('reads the next date as the earliest one nobody ticked - a late one first', () => {
    expect(datedRows(rows, TODAY).map((r) => r.id)).toEqual(['l', 'h', 'o', 'a', 'c']);
    const next = nextDate(rows, TODAY);
    expect(next.id).toBe('h');
    expect(isLate(next)).toBe(true);
    expect(dateWords(next)).toBe('Deposit Goes Hard was 3 days ago');
    const after = nextDate(rows.map((r) => (r.id === 'h' ? { ...r, done: true } : r)), TODAY);
    expect(dateWords(after)).toBe('Lender Call tomorrow');
    expect(isLate(after)).toBe(false);
    expect(nextDate([{ kind: 'closing', on: '2026-01-01', done: true }], TODAY)).toBeNull();
    expect(nextDate([], TODAY)).toBeNull();
  });

  it('says each distance in plain words', () => {
    const w = (on) => dateWords(datedRows([{ kind: 'closing', on }], TODAY)[0]);
    expect(w('2026-12-09')).toBe('Closing today');
    expect(w('2026-12-10')).toBe('Closing tomorrow');
    expect(w('2026-12-21')).toBe('Closing in 12 days');
    expect(w('2026-12-08')).toBe('Closing was yesterday');
    expect(w('2026-11-09')).toBe('Closing was 30 days ago');
  });

  it('reads the dates in sentences: what is late, what is next, what follows', () => {
    const read = datesRead(rows, TODAY);
    expect(read.map((s) => s.late)).toEqual([true, false, false]);
    expect(read[0].text).toBe('Deposit Goes Hard was 3 days ago (12/06/2026) and is not marked done.');
    expect(read[1].text).toBe('Next: Lender Call tomorrow, on 12/10/2026.');
    expect(read[2].text).toBe('Then Due Diligence Ends on 01/04/2027 and Closing on 02/15/2027.');
    expect(datesRead([{ kind: 'closing', on: '2027-02-15' }], TODAY).map((s) => s.text)).toEqual(['Next up: Closing in 68 days, on 02/15/2027.']);
    expect(datesRead([{ kind: 'closing', on: '2026-02-15', done: true }], TODAY)[0].text).toBe('Every date on file is done - the last was Closing on 02/15/2026.');
    expect(datesRead([{ kind: 'closing', on: '' }], TODAY)).toEqual([]);
    expect(read.every((s) => !/[–—]/.test(s.text))).toBe(true);
  });
});
