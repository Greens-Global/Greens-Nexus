import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';

vi.mock('../../../api.js', () => ({ api: { getPeopleDirectory: vi.fn(() => Promise.resolve([])) }, default: {} }));

import { AssetDetailForm } from './AssetDetailForm.jsx';
import { editGuard } from '../../lib/editGuard.js';

// 12/27/2026: the row's own numbers used to win over the words on file. A tax of 0 (nobody typed
// one) hid the 38,601 that was, and a building size saved with its digits run together was put
// in the edit box - one Save from replacing the words.
const ASSET = {
  id: 'p1', name: '3GV', kind: 'property', devStage: 'Stabilized', nrsf: 14500030689, taxAnnual: 0,
  snapshot: [
    { group: 'Existing Improvements', fields: [{ label: 'Existing Building SF', value: '145,000 SF, plus 30,689 SF of parking' }] },
    { group: 'Property Tax', fields: [{ label: 'Annual Tax', value: '38601' }] },
  ],
};
afterEach(() => { act(() => { editGuard.cancel?.(); }); cleanup(); });

describe('AssetDetailForm - the words on file', () => {
  it('reads and edits them, not the number kept beside them', () => {
    const onSaveDetail = vi.fn();
    render(<AssetDetailForm p={ASSET} onSaveDetail={onSaveDetail} />);
    expect(document.querySelector('[data-fl="existing building sf"]').textContent).toContain('145,000 SF, plus 30,689 SF of parking');
    expect(document.querySelector('[data-fl="annual tax"]').textContent).toContain('$38,601');
    act(() => { editGuard.startEdit(); });
    expect(screen.getByLabelText('Existing Building SF').value).toBe('145,000 SF, plus 30,689 SF of parking');
    act(() => { editGuard.save(); });
    expect(onSaveDetail.mock.calls[0][0]).toMatchObject({ 'Existing Building SF': '145,000 SF, plus 30,689 SF of parking', 'Annual Tax': '38601' });
  });
});
