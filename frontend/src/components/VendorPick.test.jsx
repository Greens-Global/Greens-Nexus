import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useState } from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// One Vendor (12/05/2026): a name box first; for someone who may pick, the
// Intacct vendors under it with their papers in words; a pick keeps the id.
vi.mock('../api', () => ({ api: { vendorBookMe: vi.fn(), findVendors: vi.fn(), getVendorPapers: vi.fn() } }));

import { api } from '../api';
import VendorPick, { papersWords } from './VendorPick';

const ACME = { id: 'V-100', name: 'Acme Plumbing', inactive: false, papers: { state: 'expired', issues: ['Insurance Certificate expired 11/02/2026.'] } };
const BOLT = { id: 'V-200', name: 'Bolt Electric', inactive: true, papers: { state: 'ok', issues: [] } };

function Box({ start = { name: '', vendorId: '' }, seen }) {
  const [v, setV] = useState(start);
  return <VendorPick name={v.name} vendorId={v.vendorId} onChange={(n) => { seen?.(n); setV(n); }} />;
}

beforeEach(() => {
  vi.clearAllMocks();
  api.vendorBookMe.mockResolvedValue({ mayPick: true });
  api.findVendors.mockResolvedValue({ vendors: [ACME, BOLT] });
  api.getVendorPapers.mockResolvedValue({ papers: { 'V-100': ACME.papers } });
});

describe('VendorPick', () => {
  it('offers the vendors on the books with their papers in words, and a pick keeps the id', async () => {
    const seen = vi.fn();
    render(<Box seen={seen} />);
    await waitFor(() => expect(api.vendorBookMe).toHaveBeenCalled());
    const box = screen.getByLabelText('Vendor');
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: 'ac' } });
    expect(seen).toHaveBeenLastCalledWith({ name: 'ac', vendorId: '' });        // typed = a name, no id
    const row = await screen.findByRole('option', { name: /Acme Plumbing/ });
    expect(row.textContent).toContain('Insurance Certificate expired 11/02/2026.');
    expect(screen.getByRole('option', { name: /Bolt Electric/ }).textContent).toContain('Inactive in Intacct');
    fireEvent.click(row);                                                        // expired papers warn, never block
    expect(seen).toHaveBeenLastCalledWith({ name: 'Acme Plumbing', vendorId: 'V-100' });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(await screen.findByText(/On the Intacct vendor list \(V-100\)/)).toBeTruthy();
    expect(screen.getByText('Insurance Certificate expired 11/02/2026.')).toBeTruthy();
  });

  it('retyping the name lets the id go', async () => {
    const seen = vi.fn();
    render(<Box start={{ name: 'Acme Plumbing', vendorId: 'V-100' }} seen={seen} />);
    await screen.findByText(/On the Intacct vendor list/);
    fireEvent.change(screen.getByLabelText('Vendor'), { target: { value: 'Acme Plumbing Co' } });
    expect(seen).toHaveBeenLastCalledWith({ name: 'Acme Plumbing Co', vendorId: '' });
    expect(screen.queryByText(/On the Intacct vendor list/)).toBeNull();
  });

  it('is a plain name box for someone who may not pick - nothing is searched', async () => {
    api.vendorBookMe.mockResolvedValue({ mayPick: false });
    const seen = vi.fn();
    render(<Box seen={seen} />);
    await waitFor(() => expect(api.vendorBookMe).toHaveBeenCalled());
    const box = screen.getByLabelText('Vendor');
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: 'acme' } });
    await new Promise((r) => setTimeout(r, 320));
    expect(api.findVendors).not.toHaveBeenCalled();
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(seen).toHaveBeenLastCalledWith({ name: 'acme', vendorId: '' });
  });

  it('says a name is kept as typed when the books have no such vendor', async () => {
    api.findVendors.mockResolvedValue({ vendors: [] });
    render(<Box />);
    await waitFor(() => expect(api.vendorBookMe).toHaveBeenCalled());
    const box = screen.getByLabelText('Vendor');
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: 'A Plumber We Called' } });
    expect(await screen.findByText('Not on the Intacct vendor list - kept as typed.')).toBeTruthy();
  });

  it('words every state', () => {
    expect(papersWords({ state: 'ok', issues: [] }).text).toBe('Papers current.');
    expect(papersWords(null).text).toBe('No insurance certificate on file.');
    expect(papersWords({ state: 'expiring', issues: ['License expires 12/20/2026 (in 15 days).'] }).text).toBe('License expires 12/20/2026 (in 15 days).');
  });
});
