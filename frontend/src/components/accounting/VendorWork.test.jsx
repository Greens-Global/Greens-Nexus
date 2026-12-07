import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

// Where a vendor has worked (One Vendor, 12/05/2026): tickets, jobs and
// properties, each a row that opens its record; a section the server left
// out (null) is not drawn.
vi.mock('../../api', () => ({ api: { getVendorWork: vi.fn() } }));
const openRecord = vi.fn();
vi.mock('../../lib/recordKinds', () => ({ openRecord: (...a) => openRecord(...a) }));

import { api } from '../../api';
import VendorWork from './VendorWork';

beforeEach(() => { vi.clearAllMocks(); });

describe('VendorWork', () => {
  it('lists the tickets, jobs and properties and opens each one', async () => {
    api.getVendorWork.mockResolvedValue({
      tickets: [{ id: 't1', code: '000412', subject: 'Leak under sink', status: 'resolved', cost: '300.00', createdAt: '2026-11-20T18:00:00Z' }],
      jobs: [{ id: 'pa', name: 'Temecula Reroof', trade: 'Plumbing', onNow: true }],
      properties: [{ id: 'gst', name: 'Greens Storage Temecula', why: ['On File', 'Tickets'] }],
    });
    render(<VendorWork vendorId="V-100" />);
    const ticket = await screen.findByRole('button', { name: /Leak under sink/ });
    expect(ticket.textContent).toContain('#000412 - Resolved - 11/20/2026 - $300.00');
    expect(screen.getByRole('button', { name: /Temecula Reroof/ }).textContent).toContain('Plumbing - On the job now');
    expect(screen.getByRole('button', { name: /Greens Storage Temecula/ }).textContent).toContain('On File - Tickets');
    fireEvent.click(ticket);
    fireEvent.click(screen.getByRole('button', { name: /Temecula Reroof/ }));
    fireEvent.click(screen.getByRole('button', { name: /Greens Storage Temecula/ }));
    expect(openRecord.mock.calls.map((c) => c[0])).toEqual(['ticket:t1', 'job:pa', 'property:gst']);
    expect(api.getVendorWork).toHaveBeenCalledWith('V-100');
  });

  it('does not draw Properties for someone without Asset Management, and says so plainly when a list is empty', async () => {
    api.getVendorWork.mockResolvedValue({ tickets: [], jobs: [], properties: null });
    render(<VendorWork vendorId="V-100" />);
    expect(await screen.findByText('No ticket you can open names this vendor.')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Properties' })).toBeNull();
    expect(screen.queryByText('Properties')).toBeNull();
  });

  it('says the load failed instead of looking empty', async () => {
    api.getVendorWork.mockRejectedValue(new Error('Accounting is not answering.'));
    render(<VendorWork vendorId="V-100" />);
    expect((await screen.findByRole('alert')).textContent).toBe('Accounting is not answering.');
  });
});
