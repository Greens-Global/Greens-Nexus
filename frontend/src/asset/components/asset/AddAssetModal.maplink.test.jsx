import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';

// Google Maps is the main way an asset comes in (Neil, 12/02/2026): the link is
// the first field, read through the asset route; the FULL link is what is kept
// (a short share link resolved), the address and a missing name come from it,
// and a property needs a link or a typed address. The spreadsheet import reads
// every row's link before anything is created.

vi.mock('../../../api.js', () => ({ api: { resolveAssetLink: vi.fn() } }));
const { api } = await import('../../../api.js');
const { AddAssetModal } = await import('./AddAssetModal.jsx');

afterEach(() => { cleanup(); vi.clearAllMocks(); });

const SHORT = 'https://maps.app.goo.gl/AbC123';
const FULL = 'https://www.google.com/maps/place/Greens+Storage/@33.17,-117.1,17z/data=!3d33.1712345!4d-117.0912345';
const READ = { lat: 33.1712345, lng: -117.0912345, precision: 'place', label: 'Greens Storage',
  address: '25260 N Centre City Pkwy, Escondido, CA 92026', placeName: 'Greens Storage', url: FULL };
const COMPANIES = [{ id: 'c1', name: 'Greens Storage', assignable: true }];

describe('AddAssetModal - Google Maps link first', () => {
  it('fills the name and address from the pasted link and keeps the full link', async () => {
    api.resolveAssetLink.mockResolvedValue(READ);
    const onSave = vi.fn();
    render(<AddAssetModal properties={[]} onSave={onSave} onClose={() => {}} companies={COMPANIES} />);
    const box = screen.getByLabelText('Google Maps link or coordinates');
    // the link comes before the address on the screen
    expect(box.compareDocumentPosition(screen.getByPlaceholderText(/Filled in from the Google Maps link/)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.paste(box, { clipboardData: { getData: () => SHORT } });
    await waitFor(() => expect(screen.getByTestId('link-result').textContent).toContain('Exact Place'));
    expect(api.resolveAssetLink).toHaveBeenCalledWith(SHORT);
    expect(screen.getByPlaceholderText(/Filled in from the Google Maps link/).value).toBe('25260 N Centre City Pkwy, Escondido, CA 92026');

    fireEvent.click(screen.getByRole('button', { name: 'Create Asset' }));
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0][0]).toMatchObject({ name: 'Greens Storage', mapUrl: FULL, address: '25260 N Centre City Pkwy',
      city: 'Escondido', state: 'CA', zip: '92026', companyId: 'c1' });
  });

  it('offers the link address over a typed one instead of replacing it', async () => {
    api.resolveAssetLink.mockResolvedValue(READ);
    render(<AddAssetModal properties={[]} onSave={vi.fn()} onClose={() => {}} companies={COMPANIES} />);
    const address = screen.getByPlaceholderText(/Filled in from the Google Maps link/);
    fireEvent.change(address, { target: { value: '1 Other St, Escondido, CA' } });
    expect(screen.getByRole('link', { name: /Find It in Google Maps/ }).getAttribute('href')).toContain('1%20Other%20St');
    fireEvent.paste(screen.getByLabelText('Google Maps link or coordinates'), { clipboardData: { getData: () => SHORT } });
    await screen.findByRole('button', { name: 'Use This Address' });
    expect(address.value).toBe('1 Other St, Escondido, CA');
    fireEvent.click(screen.getByRole('button', { name: 'Use This Address' }));
    expect(address.value).toBe('25260 N Centre City Pkwy, Escondido, CA 92026');
  });

  it('a property needs a link or a typed address; a typed address alone is enough', () => {
    const onSave = vi.fn();
    render(<AddAssetModal properties={[]} onSave={onSave} onClose={() => {}} companies={COMPANIES} />);
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Lot A' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Asset' }));
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('Paste the Google Maps link above, or type the address.');
    fireEvent.change(screen.getByPlaceholderText(/Filled in from the Google Maps link/), { target: { value: '1 Main St, Austin, TX 78701' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Asset' }));
    expect(onSave.mock.calls[0][0]).toMatchObject({ name: 'Lot A', mapUrl: '', address: '1 Main St', city: 'Austin', state: 'TX' });
  });

  it('gives a vehicle the link first and a typed home base as the other way in', async () => {
    api.resolveAssetLink.mockResolvedValue({ ...READ, placeName: '', url: '' });
    const onSave = vi.fn();
    render(<AddAssetModal properties={[]} onSave={onSave} onClose={() => {}} companies={COMPANIES} />);
    fireEvent.click(screen.getByRole('button', { name: 'Vehicle' }));
    fireEvent.change(screen.getByLabelText(/^Asset Name/), { target: { value: 'Truck 4' } });
    fireEvent.paste(screen.getByLabelText('Google Maps link or coordinates'), { clipboardData: { getData: () => '33.17, -117.09' } });
    await screen.findByTestId('link-result');
    fireEvent.click(screen.getByRole('button', { name: 'Create Asset' }));
    // coordinates pasted are kept as typed - the server reads them the same way
    expect(onSave.mock.calls[0][0]).toMatchObject({ name: 'Truck 4', kind: 'vehicle', mapUrl: '33.17, -117.09',
      address: '25260 N Centre City Pkwy, Escondido, CA 92026' });
  });
});

describe('AddAssetModal - import Google Maps Link column', () => {
  it('reads each link first: a bad one is the row problem, a good one fills the blank address', async () => {
    api.resolveAssetLink.mockImplementation((link) => (link.includes('goo.gl')
      ? Promise.resolve(READ) : Promise.reject(new Error('This link does not say where the place is.'))));
    const onSave = vi.fn();
    render(<AddAssetModal mode="import" properties={[]} onSave={onSave} onClose={() => {}} companies={COMPANIES} />);
    const csv = `Property / Parcel Name,Google Maps Link,Street Address\nLot A,${SHORT},\nLot B,https://www.google.com/maps/search/storage,\nLot C,,9 Elm St\n`;
    fireEvent.change(screen.getByTestId('asset-import-file'), { target: { files: [new File([csv], 'a.csv', { type: 'text/csv' })] } });
    const table = await screen.findByTestId('asset-import-preview');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Import 2 Assets' }).disabled).toBe(false));
    expect(table.querySelector('tr[data-line="3"]').textContent).toMatch(/Google Maps Link.*does not say where/);
    fireEvent.click(screen.getByRole('button', { name: 'Import 2 Assets' }));
    const rows = onSave.mock.calls.map((c) => c[0]);
    expect(rows.map((r) => r.name)).toEqual(['Lot A', 'Lot C']);
    expect(rows[0]).toMatchObject({ mapUrl: FULL, address: '25260 N Centre City Pkwy', city: 'Escondido', state: 'CA' });
    expect(rows[1]).toMatchObject({ mapUrl: '', address: '9 Elm St' });
  });
});
