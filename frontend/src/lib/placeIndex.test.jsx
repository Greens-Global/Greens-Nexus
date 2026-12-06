import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// One Place (Neil, 12/05/2026): a place's name is a link wherever it appears.
// The index says which property a facility, a work site, a Marketing site, a
// ledger entity or a lease is - for the properties THIS person may open - and
// a name with no answer stays plain words.

const index = {
  properties: [{ id: 'tem', name: 'Temecula Self Storage' }, { id: 'elk', name: 'Elk Grove Self Storage' }],
  byFacility: { fac_TEM: 'tem', fac_GONE: 'vault' },   // 'vault' is not in `properties`: not this person's to open
  byWorkSite: { 'ws-tem': 'tem' },
  byMarketingSite: { 'Greens Temecula': 'tem' },
  byEntity: { 61000: 'tem' },
};
const role = { canAccessModule: vi.fn(() => true) };
vi.mock('../contexts/RoleContext', () => ({ useRole: () => role }));
vi.mock('../api', () => ({ api: { getPlaceIndex: vi.fn(async () => index) } }));

import { api } from '../api';
import { PlaceIndexProvider, usePlaces, usePlaceIndex, openPlace } from './placeIndex';
import PlaceLink from '../components/PlaceLink';

function Probe({ ask }) {
  const places = usePlaces();
  return <output data-testid="out">{places.loaded ? JSON.stringify(ask(places)) : 'waiting'}</output>;
}
const read = async (ask) => {
  render(<PlaceIndexProvider><Probe ask={ask} /></PlaceIndexProvider>);
  await waitFor(() => expect(screen.getByTestId('out').textContent).not.toBe('waiting'));
  return JSON.parse(screen.getByTestId('out').textContent);
};

beforeEach(() => {
  vi.clearAllMocks();
  role.canAccessModule.mockReturnValue(true);
  api.getPlaceIndex.mockImplementation(async () => index);
});

describe('the place index', () => {
  it('answers the property behind a facility, a work site, a Marketing site and an entity', async () => {
    expect(await read((p) => [p.forFacility('fac_TEM'), p.forWorkSite('ws-tem'), p.forMarketingSite('Greens Temecula'), p.forEntity(' 61000 '), p.nameOf('tem')]))
      .toEqual(['tem', 'tem', 'tem', 'tem', 'Temecula Self Storage']);
  });

  it('answers nothing for a name nobody connected, or a property this person may not open', async () => {
    expect(await read((p) => [p.forFacility('fac_ELS'), p.forFacility('fac_GONE'), p.forWorkSite(''), p.forMarketingSite('Greens Elsinore'), p.forEntity('62000')]))
      .toEqual(['', '', '', '', '']);
  });

  it('opens a lease at the property picked on it, else at the one place that keeps its books', async () => {
    expect(await read((p) => [
      p.forLease({ propertyAssetId: 'elk', entityCode: '61000' }),   // picked wins
      p.forLease({ propertyAssetId: '', entityCode: '61000' }),      // the books
      p.forLease({ propertyAssetId: 'vault', entityCode: '61000' }), // picked, not this person's: never the books instead
      p.forLease({ entityCode: '99999' }),
      p.forLease(null),
    ])).toEqual(['elk', 'tem', '', '', '']);
  });

  it('is not asked for by someone without Asset Management, and every name stays words', async () => {
    role.canAccessModule.mockReturnValue(false);
    expect(await read((p) => [p.forFacility('fac_TEM'), p.properties.length])).toEqual(['', 0]);
    expect(api.getPlaceIndex).not.toHaveBeenCalled();
    expect(role.canAccessModule).toHaveBeenCalledWith('property-asset', 'administrator');
  });

  it('stays empty when the read fails', async () => {
    api.getPlaceIndex.mockImplementation(async () => { throw new Error('403'); });
    expect(await read((p) => [p.forFacility('fac_TEM'), p.properties.length])).toEqual(['', 0]);
  });

  it('answers nothing outside a provider', () => {
    function Bare() { const p = usePlaces(); return <output data-testid="bare">{String(p.loaded)}|{p.forFacility('fac_TEM')}</output>; }
    render(<Bare />);
    expect(screen.getByTestId('bare').textContent).toBe('false|');
  });

  it('is one read for a screen however many rows ask', async () => {
    function Rows() { const p = usePlaces(); return <>{['a', 'b', 'c'].map((k) => <span key={k}>{p.forFacility('fac_TEM')}</span>)}</>; }
    render(<PlaceIndexProvider><Rows /><Rows /></PlaceIndexProvider>);
    await waitFor(() => expect(document.body.textContent).toContain('tem'));
    expect(api.getPlaceIndex).toHaveBeenCalledTimes(1);
  });

  it('is usable as a hook by itself', async () => {
    function Solo() { const p = usePlaceIndex(); return <output data-testid="solo">{p.forWorkSite('ws-tem')}</output>; }
    render(<Solo />);
    await waitFor(() => expect(screen.getByTestId('solo').textContent).toBe('tem'));
  });
});

describe('PlaceLink', () => {
  const heard = () => {
    const seen = [];
    const on = (e) => seen.push(e.detail);
    window.addEventListener('nexus:navigate', on);
    return { seen, off: () => window.removeEventListener('nexus:navigate', on) };
  };

  it('is the plain words when there is no property to open', () => {
    const { container } = render(<p><PlaceLink propertyId="">910 SECR - Ste 100</PlaceLink></p>);
    expect(container.querySelector('button')).toBeNull();
    expect(container.textContent).toBe('910 SECR - Ste 100');
  });

  it('opens the property page, and the click goes no further', () => {
    const h = heard();
    const row = vi.fn();
    const also = vi.fn();
    render(<div onClick={row}><PlaceLink propertyId="t e/m" onOpen={also}>Temecula Self Storage</PlaceLink></div>);
    const link = screen.getByRole('button', { name: 'Temecula Self Storage' });
    expect(link.title).toBe('Open this property in Asset Management');
    fireEvent.click(link);
    expect(h.seen).toEqual([{ view: 'property-asset', sub: 'a:t%20e%2Fm:property' }]);
    expect(row).not.toHaveBeenCalled();
    expect(also).toHaveBeenCalledTimes(1);
    h.off();
  });

  it('openPlace does nothing without an id', () => {
    const h = heard();
    openPlace('');
    expect(h.seen).toEqual([]);
    h.off();
  });
});
