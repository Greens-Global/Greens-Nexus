import { describe, it, expect } from 'vitest';
import { toNumber, formatDate, formatFieldValue } from './format.js';
import { buildingSize, lotSize, badSizes } from './sizes.js';
import { mergedPermits, permitOpen, permitDay } from './permits.js';
import { permitColumns, phasedRows } from './timelineFields.js';
import { collectCriticalDates, isSuspectDate } from './criticalItems.js';
import { collectDates, countOnce, relativeDays, missingByKind } from './datesModel.js';

// What was on file on 12/27/2026, and what the screens made of it before.
const sized = (words, nrsf) => ({ nrsf, snapshot: [{ group: 'Existing Improvements', fields: [{ label: 'Existing Building SF', value: words }] }] });

describe('numbers read from words', () => {
  it('takes the first number, never every digit run together', () => {
    expect(toNumber('145,000 SF, plus 30,689 SF of parking')).toBe(145000);
    expect(toNumber('0.22 acres (9,484 sf)')).toBe(0.22);
    expect(toNumber('$1,234.56')).toBe(1234.56);
    expect(toNumber('1,18,76,931')).toBe(11876931);
    expect(toNumber('N/A')).toBe(0);
  });
  it('reads the size from the words over a total saved wrong, and leaves out one that cannot be', () => {
    expect(buildingSize(sized('145,000 SF, plus 30,689 SF of parking', 14500030689)).sf).toBe(145000);
    expect(buildingSize(sized('525023502085800', 525023502085800))).toMatchObject({ sf: 0, suspect: true });
    expect(buildingSize({ nrsf: 5840 }).sf).toBe(5840);
    expect(lotSize({ acreage: 3540 })).toMatchObject({ acres: 0, suspect: true });
    expect(lotSize({ acreage: 275299, acreageUnit: 'SF' }).acres).toBeCloseTo(6.32, 2);
    expect(badSizes({ acreage: 3540, nrsf: 5840 }).map((x) => x.what)).toEqual(['Lot size']);
  });
  it('shows an amount typed with words or another currency as typed', () => {
    expect(formatFieldValue('₹2,247,114', 'money')).toBe('₹2,247,114');
    expect(formatFieldValue('$46,453.16 (2023 tax year)', 'money')).toBe('$46,453.16 (2023 tax year)');
    expect(formatFieldValue('38601', 'money')).toBe('$38,601');
    expect(formatFieldValue('145,000 SF, plus parking', 'num')).toBe('145,000 SF, plus parking');
  });
  it('shows a typed zero and a mistyped year as they are', () => {
    expect(formatFieldValue('0', 'num')).toBe('0');
    expect(formatFieldValue('', 'num')).toBe('');
    expect(formatDate('20004-10-20')).toBe('20004-10-20');
    expect(isSuspectDate('20004-10-20')).toBe(true);
  });
});

describe('a permit entered twice', () => {
  const old = { 'Permit No': 'BPT1900678', 'Permit / Approval Type': 'South Patio', 'Permit Status': 'Issued', 'Permit Expiration Date': '2026-06-22 00:00:00', Notes: 'Applied for extension' };
  const job = { id: 'cx-rec-1', 'Permit No': 'bpt 1900678', 'Permit / Approval Type': 'South Patio', 'Permit Status': 'Issued', 'Permit Expiration Date': '02/02/2027', Notes: '' };
  const other = { 'Permit No': 'BPT1900679', 'Permit Expiration Date': '12/10/2026' };
  it('is one, the job leading, whichever came first; nothing on file changes', () => {
    const rows = [old, other, job];
    const before = JSON.stringify(rows);
    const m = mergedPermits(rows);
    expect(m.map((x) => x.index)).toEqual([2, 1]);
    expect(m[0].entries).toEqual([0, 2]);
    expect(m[0].row).toMatchObject({ 'Permit Expiration Date': '02/02/2027', Notes: 'Applied for extension' });
    expect(mergedPermits([job, old])[0].row['Permit Expiration Date']).toBe('02/02/2027');
    expect(JSON.stringify(rows)).toBe(before);
  });
  it('never joins permits with no number', () => {
    expect(mergedPermits([{ Notes: 'a' }, { Notes: 'b' }, { 'Permit No': 'N/A' }, { 'Permit No': 'N/A' }])).toHaveLength(4);
  });
  it('comes due once, on the date that counts', () => {
    const list = collectCriticalDates({ properties: [{ id: 'p', name: 'P', kind: 'property', permits: [old, job] }] });
    expect(list.map((x) => [x.date, x.recordId])).toEqual([['02/02/2027', '1']]);
  });
  it('reads its columns in the order a person asks', () => {
    expect(permitColumns([{ Notes: 1, Phase: 1, 'Permit No': 1, 'Email Address': 1, 'Permit Status': 1, 'Permit Expiration Date': 1, 'Permit / Approval Type': 1 }]).map(([k]) => k))
      .toEqual(['Permit / Approval Type', 'Permit No', 'Permit Status', 'Phase', 'Email Address', 'Permit Expiration Date', 'Notes']);
    expect(permitDay('2026-04-24 00:00:00')).toBe('2026-04-24');
    expect(permitOpen({ 'Permit Status': 'Completed' })).toBe(false);
  });
});

describe('a timeline and the dates', () => {
  it('a blank phase is the phase above it, never Other', () => {
    expect(phasedRows([{ phase: 'CEQA' }, { phase: '' }, { phase: 'Grading' }, {}]).map((x) => x.phase)).toEqual(['CEQA', 'CEQA', 'Grading', 'Grading']);
  });
  it('parcels sharing a date are one thing to do; a parcel is insured with its lead', () => {
    const lead = { id: 'l', name: 'Lead', kind: 'property', taxDue: '12/10/2020', insExpiration: '01/01/2030' };
    const kids = [1, 2, 3].map((n) => ({ id: `k${n}`, name: `${n}`, kind: 'property', parentId: 'l', taxDue: '12/10/2020' }));
    const items = collectDates({ properties: [lead, ...kids] }).filter((x) => x.kind === 'tax');
    expect(items).toHaveLength(4);
    expect(countOnce(items)).toBe(1);
    expect(missingByKind([lead, ...kids]).find((m) => m.kind === 'insurance')).toBeUndefined();
  });
  it('says a long wait in years', () => {
    expect(relativeDays(-188)).toBe('188 days ago');
    expect(relativeDays(-1298)).toBe('Over 3 years ago');
  });
});
