import { describe, it, expect, vi, beforeEach } from 'vitest';

// The ONE list of record kinds (One Record Reference, 12/05/2026): what a ref
// is, where each kind opens, and the search that never throws.
vi.mock('../api', () => ({ api: { searchRecords: vi.fn() } }));

import { api } from '../api';
import { KIND, KIND_KEYS, FOUND_KINDS, RECORD_META, safeRef, splitRef, refOf, recordHref, openRecord, findRecords } from './recordKinds';
import { takePendingOpen, __clearPendingOpen } from './pendingOpen';

beforeEach(() => { vi.clearAllMocks(); __clearPendingOpen(); });

describe('record kinds', () => {
  it('lists the kinds in the server\'s order, each with a name, an icon and a way to open', () => {
    expect(KIND_KEYS).toEqual(['note', 'task', 'job', 'kb', 'ticket', 'property', 'facility', 'person', 'document', 'vendor', 'entry', 'expense', 'deal', 'investment']);
    for (const k of KIND_KEYS) {
      expect(KIND[k].label, k).toBeTruthy();
      expect(KIND[k].plural, k).toBeTruthy();
      expect(RECORD_META[k].icon, k).toBeTruthy();
      expect(typeof KIND[k].open, k).toBe('function');
    }
    expect(FOUND_KINDS).toEqual(['property', 'facility', 'person', 'document', 'vendor', 'deal', 'investment']);
  });

  it('takes a ref of a known kind and nothing else', () => {
    expect(safeRef('property:prop-1')).toBe('property:prop-1');
    expect(safeRef('vendor:V-10.2')).toBe('vendor:V-10.2');
    expect(safeRef('invoice:1')).toBe('');
    expect(safeRef('task:')).toBe('');
    expect(safeRef('task:a b')).toBe('');
    expect(safeRef('javascript:alert(1)')).toBe('');
    expect(splitRef('facility:f-9')).toEqual({ kind: 'facility', id: 'f-9' });
    expect(refOf('person', 'e1')).toBe('person:e1');
  });

  it('gives each kind an address', () => {
    expect(recordHref('property:p 1')).toBe('');
    expect(recordHref('property:p1')).toBe('/property-asset/a:p1:property');
    expect(recordHref('kb:d1')).toBe('/sop/page:d1');
    expect(recordHref('nope:1')).toBe('');
  });

  it('opens a property in Asset Management and a vendor in Accounting, leaving a note for a screen still loading', () => {
    const seen = [];
    const on = (e) => seen.push(e.detail);
    window.addEventListener('nexus:navigate', on);
    openRecord('property:p1');
    openRecord('vendor:V00012');
    window.removeEventListener('nexus:navigate', on);
    expect(seen[0]).toMatchObject({ view: 'property-asset', sub: 'a:p1:property' });
    expect(seen[1]).toMatchObject({ view: 'accounting', sub: 'partners' });
    expect(takePendingOpen('accounting-vendor')).toBe('V00012');
  });

  it('opens nothing for a ref it does not know', () => {
    const on = vi.fn();
    window.addEventListener('nexus:navigate', on);
    openRecord('nope:1');
    openRecord('');
    window.removeEventListener('nexus:navigate', on);
    expect(on).not.toHaveBeenCalled();
  });

  it('finds records as flat rows keyed by their ref', async () => {
    api.searchRecords.mockResolvedValue({ groups: [
      { kind: 'property', label: 'Properties', rows: [{ kind: 'property', id: 'p1', title: 'Elk Grove', detail: 'Elk Grove, CA' }] },
      { kind: 'vendor', label: 'Vendors', rows: [{ kind: 'vendor', id: 'V1', title: 'Acme Plumbing', detail: 'V1' }] },
    ] });
    const rows = await findRecords('elk');
    expect(rows.map((r) => r.key)).toEqual(['property:p1', 'vendor:V1']);
    expect(api.searchRecords).toHaveBeenCalledWith('elk', FOUND_KINDS, 5);
  });

  it('answers nothing, never an error, when the search fails or the words are too short', async () => {
    api.searchRecords.mockRejectedValue(new Error('down'));
    expect(await findRecords('elk')).toEqual([]);
    expect(await findRecords('e')).toEqual([]);
  });
});
