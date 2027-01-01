import { describe, it, expect } from 'vitest';
import { applyDetail, fixField, flaggedValue, touchedOnly } from './detailSave.js';
import { revertChanges } from './assetPatch.js';
import { locateRow, phasedRows, withoutTimelineRow } from './timelineFields.js';
import { warrantyTermMonths } from './warrantyTerm.js';
import { portfolioCsvText } from './portfolioCsv.js';
import { buildContext } from './portfolioQuery.js';
import { VNORM } from './dataNormalization.js';
import { snapMap } from './format.js';
import { rollPatch, collectDates } from './datesModel.js';

// The rules the 01/01/2027 review of the module settled, one block per finding.
const P = { id: 'p', kind: 'property', name: 'Lot', devStage: 'Entitlement', zoning: 'R1', apn: '100-1', nrsf: 1000,
  snapshot: [{ group: 'Existing Improvements', fields: [{ label: 'Existing Building SF', value: '1,000 SF' }] }, { group: 'Old Sheet', fields: [{ label: 'Gate Code Note', value: 'front' }] }] };

describe('Details saves what was changed, on the asset as it is now', () => {
  it('leaves a field a colleague saved meanwhile', () => {
    const base = { Zoning: 'R1', APN: '100-1', Carrier: 'Old Co' };
    const draft = touchedOnly({ ...base, Zoning: 'C2' }, base);
    expect(draft).toEqual({ Zoning: 'C2' });
    const now = { ...P, apn: '100-9' };                  // saved by someone else while the form was open
    const { row, changes } = applyDetail(now, draft);
    expect([row.zoning, row.apn]).toEqual(['C2', '100-9']);
    expect(changes).toEqual([{ field: 'Zoning', from: 'R1', to: 'C2' }]);
  });
  it('a cleared field is a change, and no base means all of it', () => {
    expect(touchedOnly({ a: '' }, { a: 'x' })).toEqual({ a: '' });
    expect(touchedOnly({ 'Egnyte Folder': '/Shared/X' }, null)).toEqual({ 'Egnyte Folder': '/Shared/X' });
  });
});

describe('Push Fix', () => {
  it('writes a field flagged under another section, the stage, and an older field', () => {
    expect(fixField(P, 'APN', '200-2').row.apn).toBe('200-2');
    const stage = fixField(P, 'Development Stage', 'Construction');
    expect(stage.row.devStage).toBe('Construction');
    const old = fixField(P, 'Gate Code Note', 'side');
    expect(snapMap(old.row)['gate code note']).toBe('side');
    expect(old.changes).toEqual([{ field: 'Gate Code Note', from: 'front', to: 'side' }]);
  });
  it('says so when there is nowhere to write, and reads the value that is there', () => {
    expect(fixField(P, 'No Such Field', 'x')).toBe(null);
    expect(flaggedValue(P, 'APN')).toBe('100-1');
    expect(flaggedValue(P, 'Existing Building SF')).toBe('1,000 SF');
  });
});

describe('Undo', () => {
  it('Private goes back to a real yes or no', () => {
    expect(revertChanges({ ...P, private: true }, [{ field: 'Private', from: 'false', to: 'true' }]).row.private).toBe(false);
    expect(revertChanges({ ...P, private: false }, [{ field: 'Private', from: 'true', to: 'false' }]).row.private).toBe(true);
  });
  it('a building size goes back in the words people read and the number beside them', () => {
    const edited = applyDetail(P, { 'Existing Building SF': '9,999 SF' });
    expect(edited.row.nrsf).toBe(9999);
    const { row } = revertChanges(edited.row, edited.changes);
    expect([snapMap(row)['existing building sf'], row.nrsf]).toEqual(['1,000 SF', 1000]);
  });
  it('Mark Paid can be undone', () => {
    const a = { id: 'a', kind: 'property', name: 'A', taxDue: '12/10/2026' };
    const out = rollPatch(a, collectDates({ properties: [a] }, [a]).filter((x) => x.kind === 'tax'));
    const { row, reversed } = revertChanges({ ...a, ...out.patch }, out.changes);
    expect(reversed).toHaveLength(1);
    expect(row.taxDue).toBe('12/10/2026');
  });
  it('an entry with nothing to put back changes nothing', () => {
    expect(revertChanges(P, [{ field: 'Pictures', from: '1 photo', to: '2 photos' }])).toEqual({ row: P, reversed: [] });
  });
});

describe('a permit or timeline row is found again before it is written', () => {
  const rows = [{ n: 'A' }, { n: 'B' }, { n: 'C' }];
  it('follows a row that moved, by its words or its id', () => {
    expect(locateRow(rows, 2, { n: 'C' })).toBe(2);
    expect(locateRow(rows.slice(1), 2, { n: 'C' })).toBe(1);
    expect(locateRow([{ id: 'cx-2', n: 'new words' }], 4, { id: 'cx-2', n: 'old' })).toBe(0);
  });
  it('refuses one that changed, is gone, or reads like several', () => {
    expect(locateRow([{ n: 'A' }, { n: 'B' }, { n: 'C2' }], 2, { n: 'C' })).toBe(-1);
    expect(locateRow([{ n: 'B' }, { n: 'B' }], 5, { n: 'B' })).toBe(-1);
  });
});

it('deleting the row that names a phase hands the name to the next', () => {
  const rows = [{ phase: 'Entitlement', permit: '1' }, { phase: 'Permitting', permit: '2' }, { phase: '', permit: '3' }, { phase: '', permit: '4' }];
  expect(phasedRows(withoutTimelineRow(rows, 1)).map((x) => x.phase)).toEqual(['Entitlement', 'Permitting', 'Permitting']);
  expect(withoutTimelineRow(rows, 3)).toEqual(rows.slice(0, 3));
  expect(withoutTimelineRow(rows, 0)[0]).toEqual(rows[1]);
});

it('a warranty term reads its days in any time zone', () => {
  const was = process.env.TZ;
  try {
    for (const tz of ['America/Los_Angeles', 'Asia/Kolkata', 'UTC']) {
      process.env.TZ = tz;
      expect([warrantyTermMonths('2026-01-01', '2026-07-01'), warrantyTermMonths('2024-03-01', '2025-03-01'), warrantyTermMonths('01/15/2026', '2026-03-14')]).toEqual(['6', '12', '1']);
    }
  } finally { if (was === undefined) delete process.env.TZ; else process.env.TZ = was; }
  expect([warrantyTermMonths('soon', '2026-07-01'), warrantyTermMonths('2026-07-01', '2026-01-01')]).toEqual(['', '']);
});

it('an exported portfolio never carries a live formula', () => {
  const line = portfolioCsvText([{ ...P, name: '=HYPERLINK("http://x.test","Invoice")' }]).split('\r\n')[1];
  expect(line.replace(/^"/, '')[0]).not.toBe('=');
});

it('a parcel whose lead property is not here is a row of its own', () => {
  const ids = (assets) => buildContext({ assets }).rows.map((a) => a.id);
  expect(ids([{ ...P, parentId: 'hidden' }])).toEqual(['p']);
  expect(ids([{ ...P, parentId: 'lead' }, { ...P, id: 'lead' }])).toEqual(['lead']);
});

it('"Common Area / Whole Property" is no unit, so Common Areas finds it', () => {
  const s = VNORM({ properties: [], maintenance: [{ id: '1', unit: 'Common Area / Whole Property' }, { id: '2', unit: 'Suite 1' }] });
  expect(s.maintenance.map((r) => r.unit)).toEqual(['', 'Suite 1']);
});
