import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// Settings > Companies > Property Connections (Neil, 12/05/2026): every Cubby
// facility, work site and deal with the property it is; a suggestion is one
// Confirm away and nothing connects by itself; a pick sends the property the
// screen showed (`expect`) so a stale list is refused; deals save through
// Investor Relations; a reader sees the list and cannot change it.

const api = { getPlaceConnections: vi.fn(), pickPlaceFacility: vi.fn(), pickPlaceWorkSite: vi.fn(), updateIrFund: vi.fn() };
vi.mock('../../api', () => ({ api: new Proxy({}, { get: (_, k) => (...a) => api[k](...a) }) }));

const { default: PropertyConnections } = await import('./PropertyConnections');

const BASE = {
  mayEdit: true, mayEditDeals: true,
  properties: [{ id: 'p-tem', name: 'Temecula Self Storage', leadId: '' }, { id: 'p-ffe', name: 'Fairfield (East)', leadId: '' }, { id: 'p-ffw', name: 'Fairfield (West)', leadId: '' }],
  facilities: [
    { id: 'f-tem', name: 'Greens Storage Temecula', enabled: true, property: null, uses: { id: 'p-tem', name: 'Temecula Self Storage' }, fits: [{ id: 'p-tem', name: 'Temecula Self Storage', why: 'same name' }] },
    { id: 'f-ff', name: 'Greens Storage Fairfield', enabled: true, property: null, uses: null,
      fits: [{ id: 'p-ffe', name: 'Fairfield (East)', why: '"Fairfield" is in its name' }, { id: 'p-ffw', name: 'Fairfield (West)', why: '"Fairfield" is in its name' }] },
  ],
  workSites: [{ id: 's-1', name: 'Temecula Office', address: '41605 Elm St, Temecula, CA', property: { id: 'p-tem', name: 'Temecula Self Storage' }, fits: [] }],
  deals: [{ id: 'd-1', name: 'Greens Fairfield', typed: 'Fairfield', property: null, fits: [] }],
  gaps: { properties: 3, noCompany: 2, noEntity: 3 },
};

beforeEach(() => { Object.values(api).forEach((f) => f.mockReset()); });

describe('Property Connections', () => {
  it('lists each facility with its state in words and one line of numbers, no tiles', async () => {
    api.getPlaceConnections.mockResolvedValue(BASE);
    render(<PropertyConnections />);
    expect(await screen.findByText('0 of 2 connected - 1 to confirm - 1 needs a pick')).toBeTruthy();
    expect(screen.getByText('Not confirmed yet. Nexus matches it to Temecula Self Storage today - same name.')).toBeTruthy();
    expect(screen.getByText('Fits 2 properties: Fairfield (East), Fairfield (West). Pick the right one.')).toBeTruthy();
    expect(screen.getByText(/Connected to Temecula Self Storage\./)).toBeTruthy();
    expect(screen.getByText('2 of 3 properties have no company - 3 have no ledger entity')).toBeTruthy();
    // Only the single match is one click; two fits must be picked by a person.
    expect(screen.getByRole('button', { name: 'Confirm Temecula Self Storage for Greens Storage Temecula' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /for Greens Storage Fairfield/ })).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Property for Greens Storage Fairfield' }).value).toBe('');
  });

  it('Confirm is one pick, sent with the property the screen showed', async () => {
    api.getPlaceConnections.mockResolvedValue(BASE);
    const next = { ...BASE, facilities: [{ ...BASE.facilities[0], property: { id: 'p-tem', name: 'Temecula Self Storage' }, uses: null, fits: [] }, BASE.facilities[1]] };
    api.pickPlaceFacility.mockResolvedValue(next);
    const ok = vi.fn();
    render(<PropertyConnections toastOk={ok} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm Temecula Self Storage for Greens Storage Temecula' }));
    await waitFor(() => expect(api.pickPlaceFacility).toHaveBeenCalledWith({ id: 'f-tem', propertyId: 'p-tem', expect: '' }));
    expect(ok).toHaveBeenCalledWith('Greens Storage Temecula is connected to Temecula Self Storage');
    expect(await screen.findByText('1 of 2 connected - 1 needs a pick')).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Property for Greens Storage Temecula' }).value).toBe('p-tem');
  });

  it('a select saves on change; moving a work site sends where it was', async () => {
    api.getPlaceConnections.mockResolvedValue(BASE);
    api.pickPlaceFacility.mockResolvedValue(BASE);
    api.pickPlaceWorkSite.mockResolvedValue(BASE);
    render(<PropertyConnections toastOk={() => {}} />);
    fireEvent.change(await screen.findByRole('combobox', { name: 'Property for Greens Storage Fairfield' }), { target: { value: 'p-ffw' } });
    await waitFor(() => expect(api.pickPlaceFacility).toHaveBeenCalledWith({ id: 'f-ff', propertyId: 'p-ffw', expect: '' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Property for Temecula Office' }), { target: { value: '' } });
    await waitFor(() => expect(api.pickPlaceWorkSite).toHaveBeenCalledWith({ id: 's-1', propertyId: '', expect: 'p-tem' }));
  });

  it('a refusal is said and the list is read again', async () => {
    api.getPlaceConnections.mockResolvedValue(BASE);
    api.pickPlaceFacility.mockRejectedValue(new Error('That changed since you opened this list - it has been read again.'));
    const err = vi.fn();
    render(<PropertyConnections toastErr={err} />);
    fireEvent.change(await screen.findByRole('combobox', { name: 'Property for Greens Storage Fairfield' }), { target: { value: 'p-ffe' } });
    await waitFor(() => expect(err).toHaveBeenCalledWith('That changed since you opened this list - it has been read again.'));
    await waitFor(() => expect(api.getPlaceConnections).toHaveBeenCalledTimes(2));
  });

  it('a deal saves through Investor Relations', async () => {
    api.getPlaceConnections.mockResolvedValue(BASE);
    api.updateIrFund.mockResolvedValue({});
    render(<PropertyConnections toastOk={() => {}} />);
    expect(await screen.findByText(/Typed on the deal: Fairfield/)).toBeTruthy();
    fireEvent.change(screen.getByRole('combobox', { name: 'Property for Greens Fairfield' }), { target: { value: 'p-ffe' } });
    await waitFor(() => expect(api.updateIrFund).toHaveBeenCalledWith('d-1', { propertyAssetId: 'p-ffe' }));
  });

  it('a reader sees the list and can change nothing; deals stay out without Investor Relations', async () => {
    api.getPlaceConnections.mockResolvedValue({ ...BASE, mayEdit: false, mayEditDeals: false, deals: null });
    render(<PropertyConnections />);
    expect((await screen.findByRole('combobox', { name: 'Property for Greens Storage Fairfield' })).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: /^Confirm/ })).toBeNull();
    expect(screen.queryByText('Investor Deals')).toBeNull();
    expect(screen.getByText(/a pick takes the Asset Management Editor grant/)).toBeTruthy();
  });

  it('a property the person cannot open is never named and has no picker', async () => {
    api.getPlaceConnections.mockResolvedValue({ ...BASE, facilities: [{ id: 'f-x', name: 'Greens Storage Murrieta', enabled: true, property: { id: '', name: 'A property you cannot open', hidden: true }, uses: null, fits: [] }] });
    render(<PropertyConnections />);
    expect(await screen.findByText('Connected to a property you cannot open.')).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: 'Property for Greens Storage Murrieta' })).toBeNull();
  });

  it('says so when the list cannot be read, with a way to try again', async () => {
    api.getPlaceConnections.mockRejectedValue(new Error('offline'));
    render(<PropertyConnections />);
    expect(await screen.findByText("Couldn't load the property connections.")).toBeTruthy();
  });
});
