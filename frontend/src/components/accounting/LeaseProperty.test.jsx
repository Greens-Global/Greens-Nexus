import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// A lease's property is picked from Asset Management (Neil, 12/15/2026): the
// words for the label, the county and the suite are the SERVER's rule too
// (backend/place_links.py) - both run backend/lease_place_cases.json - and
// Check It Now saves the Google Maps link on the property, never on the lease.

let mayEdit = true;
vi.mock('../../contexts/RoleContext', () => ({ useRole: () => ({ canAccessModule: (m, tier, level) => (m === 'property-asset' && level === 'editor' ? mayEdit : true) }) }));
vi.mock('../../api', () => ({
  api: {
    resolveAssetLink: vi.fn(async (link) => ({ lat: 33.41, lng: -117.61, precision: 'place', address: '910 S El Camino Real, San Clemente, CA 92672', url: `${link}?full=1` })),
    saveAssetMapLink: vi.fn(async () => ({ ok: true, mapsChecked: true })),
  },
}));

import { useState } from 'react';
import { api } from '../../api';
import LeaseProperty, { addressLine, countyText, leaseLabel, spaceIn } from './LeaseProperty';

const here = dirname(fileURLToPath(import.meta.url));
const cases = JSON.parse(readFileSync(join(here, '../../../../backend/lease_place_cases.json'), 'utf8'));

const sc = { id: 'sc', name: 'San Clemente Office', address: '910 S El Camino Real', city: 'San Clemente', state: 'CA', zip: '92672', county: 'Orange', owner: 'Greens SC, LLC', mapsChecked: false, partOf: '' };
const lot = { id: 'lot', name: 'North Lot', address: '', city: '', state: '', zip: '', county: '', owner: '', mapsChecked: false, partOf: 'San Clemente Office' };

function Form({ start = {}, places, suggest = '', onSet }) {
  const [l, setL] = useState({ propertyAssetId: '', space: '', propertyName: '', region: '', landlord: '', entityCode: '', ...start });
  const set = (p) => { onSet?.(p); setL((x) => ({ ...x, ...p })); };
  return <LeaseProperty l={l} set={set} places={places} typedAs={start.propertyAssetId ? '' : start.propertyName || ''} suggest={suggest} typed={<input aria-label="Property or Space" readOnly value={l.propertyName} />} />;
}
const index = (over = {}) => ({ properties: [sc, lot], forEntity: () => '', reload: vi.fn(), ...over });

beforeEach(() => { vi.clearAllMocks(); mayEdit = true; });

describe('a lease\'s place is said one way (backend/lease_place_cases.json)', () => {
  it('the label', () => {
    for (const c of cases.label) expect(leaseLabel({ name: c.name, ...c.parts }, c.space), JSON.stringify(c)).toBe(c.want);
    expect(leaseLabel(null, 'Ste 1')).toBe('');
  });
  it('the county', () => {
    for (const c of cases.region) expect(countyText({ county: c.county }), JSON.stringify(c)).toBe(c.want);
  });
  it('the suite inside a typed name', () => {
    for (const c of cases.space) expect(spaceIn(c.text), c.text).toBe(c.want);
  });
  it('writes the address the US way', () => {
    expect(addressLine(sc)).toBe('910 S El Camino Real, San Clemente, CA 92672');
    expect(addressLine(lot)).toBe('');
  });
});

describe('LeaseProperty', () => {
  it('fills an empty landlord from the property\'s owner and says so, and never over one typed', () => {
    const onSet = vi.fn();
    const { unmount } = render(<Form places={index()} suggest="sc" start={{ propertyName: '910 SECR - Ste 201A' }} onSet={onSet} />);
    fireEvent.click(screen.getByRole('button', { name: 'Use It' }));
    expect(onSet).toHaveBeenCalledWith({ propertyAssetId: 'sc', space: 'Ste 201A', propertyName: '910 S El Camino Real, Ste 201A, San Clemente', region: 'Orange County', landlord: 'Greens SC, LLC' });
    expect(screen.getByText(/Landlord filled from the property's owner\./)).toBeTruthy();
    unmount();
    onSet.mockClear();
    render(<Form places={index()} suggest="sc" start={{ propertyName: '910 SECR', landlord: 'Sublandlord Inc' }} onSet={onSet} />);
    fireEvent.click(screen.getByRole('button', { name: 'Use It' }));
    expect('landlord' in onSet.mock.calls[0][0]).toBe(false);
    expect(screen.queryByText(/Landlord filled/)).toBeNull();
  });

  it('names a property with no street by its name, and says the address is missing', () => {
    render(<Form places={index()} start={{ propertyAssetId: 'lot', space: 'Space 3' }} />);
    expect(screen.getByText('No address in Asset Management yet')).toBeTruthy();
    expect(screen.getByText('North Lot, Space 3')).toBeTruthy();
    expect(screen.getByText(/a parcel of San Clemente Office/)).toBeTruthy();
  });

  it('Check It Now saves the Google Maps link on the property and reads the index again', async () => {
    const places = index();
    const onSet = vi.fn();
    render(<Form places={places} start={{ propertyAssetId: 'sc' }} onSet={onSet} />);
    expect(screen.getByText(/Not checked on Google Maps yet\./)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Check It Now' }));
    fireEvent.change(screen.getByLabelText('Google Maps link or coordinates'), { target: { value: 'https://maps.app.goo.gl/abc' } });
    fireEvent.click(screen.getByRole('button', { name: /Use Link/ }));
    await waitFor(() => expect(api.saveAssetMapLink).toHaveBeenCalledWith('sc', 'https://maps.app.goo.gl/abc?full=1'));     // the full link the short one opens to
    expect(await screen.findByText('Checked on Google Maps')).toBeTruthy();
    expect(places.reload).toHaveBeenCalledTimes(1);
    expect(onSet).not.toHaveBeenCalled();                      // nothing about the link is kept on the lease
  });

  it('says why when Asset Management does not take the link', async () => {
    api.saveAssetMapLink.mockRejectedValueOnce(new Error('Someone changed this property in Asset Management just now - try again.'));
    render(<Form places={index()} start={{ propertyAssetId: 'sc' }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Check It Now' }));
    fireEvent.change(screen.getByLabelText('Google Maps link or coordinates'), { target: { value: 'https://www.google.com/maps/place/x' } });
    fireEvent.click(screen.getByRole('button', { name: /Use Link/ }));
    expect((await screen.findByRole('alert')).textContent).toBe('Someone changed this property in Asset Management just now - try again.');
    expect(screen.getByText(/Not checked on Google Maps yet\./)).toBeTruthy();
  });

  it('offers the check only to someone who may edit Asset Management', () => {
    mayEdit = false;
    render(<Form places={index()} start={{ propertyAssetId: 'sc' }} />);
    expect(screen.getByText(/Not checked on Google Maps yet\./)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Check It Now' })).toBeNull();
  });

  it('sends someone to Asset Management for a place that is not there yet', () => {
    const seen = [];
    const on = (e) => seen.push(e.detail);
    window.addEventListener('nexus:navigate', on);
    render(<Form places={index()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Add the Property There' }));
    window.removeEventListener('nexus:navigate', on);
    expect(seen).toEqual([{ view: 'property-asset', sub: 'asset-portfolio' }]);
  });
});
