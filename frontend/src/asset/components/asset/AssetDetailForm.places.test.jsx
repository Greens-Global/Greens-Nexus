import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';

// One Place on an asset's Details (Neil, 12/05/2026): the Cubby facility and
// the work sites are picks, named in read mode; the save hands ids; a facility
// another property holds is not offered; an empty connection is never listed
// as "Not filled" - land has no Cubby facility.

vi.mock('./PhotoGallery.jsx', () => ({ PhotoGallery: () => null }));
vi.mock('./SiteModelSection.jsx', () => ({ SiteModelSection: () => null }));
vi.mock('./PropertyMapLink.jsx', () => ({ PropertyMapLink: () => null }));

const { AssetDetailForm } = await import('./AssetDetailForm.jsx');
const { editGuard } = await import('../../lib/editGuard.js');

const PLACES = {
  facilities: [
    { id: 'f1', name: 'Greens Storage Valley Center', holder: null },
    { id: 'f2', name: 'Greens Storage Fairfield', holder: { id: 'other', name: 'Fairfield (East)' } },
  ],
  workSites: [
    { id: 's1', name: 'Valley Center Office', address: '28407 Lizard Rocks Road', holder: null },
    { id: 's2', name: 'Valley Center Yard', address: '', holder: null },
    { id: 's3', name: 'Head Office', address: '', holder: { id: 'other', name: 'HQ' } },
  ],
};
const STORE = { id: 'a1', kind: 'property', assetType: 'Self-Storage', name: 'Valley Center', address: '28407 Lizard Rocks Road', city: 'Valley Center', state: 'CA' };

afterEach(cleanup);

const rowOf = (label) => document.querySelector(`[data-fl="${label.toLowerCase()}"]`);

describe('AssetDetailForm - Cubby Facility and Work Sites', () => {
  it('names them in read mode, with no review flag on a pick', () => {
    render(<AssetDetailForm p={{ ...STORE, cubbyFacilityId: 'f1', workSiteIds: ['s1', 's2'] }} places={PLACES} onFlag={() => {}} />);
    expect(rowOf('Cubby Facility').textContent).toContain('Greens Storage Valley Center');
    expect(rowOf('Work Sites').textContent).toContain('Valley Center Office, Valley Center Yard');
    expect(rowOf('Cubby Facility').querySelector('.gt-flag')).toBeNull();
  });

  it('does not list an empty connection as not filled', () => {
    render(<AssetDetailForm p={STORE} places={PLACES} />);
    expect(rowOf('Cubby Facility')).toBeNull();
    expect(document.body.textContent).not.toMatch(/Not filled:[^.]*Work Sites/);
    expect(document.body.textContent).not.toMatch(/Not filled:[^.]*Cubby Facility/);
  });

  it('offers only a facility no other property holds and saves the id', () => {
    const onSaveDetail = vi.fn();
    render(<AssetDetailForm p={STORE} places={PLACES} onSaveDetail={onSaveDetail} />);
    act(() => { editGuard.startEdit(); });
    const picker = screen.getByRole('combobox', { name: 'Cubby Facility' });
    expect([...picker.querySelectorAll('option')].map((o) => o.textContent)).toEqual(['Not Connected', 'Greens Storage Valley Center']);
    fireEvent.change(picker, { target: { value: 'f1' } });
    act(() => { editGuard.save(); });
    expect(onSaveDetail.mock.calls[0][0]['Cubby Facility']).toBe('f1');
  });

  it('adds and removes work sites and saves the list', () => {
    const onSaveDetail = vi.fn();
    render(<AssetDetailForm p={{ ...STORE, workSiteIds: ['s1'] }} places={PLACES} onSaveDetail={onSaveDetail} />);
    act(() => { editGuard.startEdit(); });
    const add = screen.getByRole('combobox', { name: 'Add a Work Site' });
    // The one on another property is not offered; the one already chosen is listed above.
    expect([...add.querySelectorAll('option')].map((o) => o.textContent)).toEqual(['Add Another Work Site', 'Valley Center Yard']);
    fireEvent.change(add, { target: { value: 's2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Remove Valley Center Office' }));
    act(() => { editGuard.save(); });
    expect(onSaveDetail.mock.calls[0][0]['Work Sites']).toBe('s2');
  });

  it('a property that is not storage shows a facility only once it has one', () => {
    const land = { ...STORE, assetType: 'Land' };
    render(<AssetDetailForm p={{ ...land, cubbyFacilityId: 'f1' }} places={PLACES} />);
    expect(rowOf('Cubby Facility').textContent).toContain('Greens Storage Valley Center');
  });
});
