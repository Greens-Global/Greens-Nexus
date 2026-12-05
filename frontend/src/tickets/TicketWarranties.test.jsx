// Live warranties on a ticket (12/04/2026): listed when in force, the mark
// offered to the desk once the ticket is resolved. Rules: test_ticket_warranties.py.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

vi.mock('../api', () => ({ api: { getTicketWarranties: vi.fn(), markTicketWarrantyWork: vi.fn() } }));
const { api } = await import('../api');
const { default: TicketWarranties } = await import('./TicketWarranties');

const list = [
  { source: 'asset', id: 'w1', scope: 'Gate operator', party: 'LiftMaster', expiration: '2098-12-31' },
  { source: 'job', id: 'cr1', scope: 'Gate motor', party: 'Builder Co', expiration: '2099-06-30', jobId: 'pa', jobName: 'Gate Repair' },
];
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('TicketWarranties', () => {
  it('nothing without a property or with nothing in force', async () => {
    api.getTicketWarranties.mockResolvedValue({ warranties: [], warrantyWork: {}, canMark: true });
    const { container } = render(<TicketWarranties ticket={{ id: 't1', propertyAssetId: 'p1', status: 'open' }} />);
    await waitFor(() => expect(api.getTicketWarranties).toHaveBeenCalled());
    expect(container.textContent).toBe('');
    cleanup();
    render(<TicketWarranties ticket={{ id: 't2', status: 'open' }} />);
    expect(api.getTicketWarranties).toHaveBeenCalledTimes(1);
  });

  it('lists them; an open ticket only says when to mark; a resolved one marks and clears', async () => {
    api.getTicketWarranties.mockResolvedValue({ warranties: list, warrantyWork: {}, canMark: true });
    const { container, rerender } = render(<TicketWarranties ticket={{ id: 't1', propertyAssetId: 'p1', status: 'open' }} />);
    await waitFor(() => expect(container.querySelector('[data-warranty="w1"]')).toBeTruthy());
    expect(container.querySelector('[data-warranty="w1"]').textContent).toContain('Gate operator · LiftMaster, until 12/31/2098');
    expect(container.querySelector('[data-warranty="cr1"]').textContent).toContain('From the job Gate Repair');
    expect(screen.queryByRole('button', { name: 'Mark as Warranty Work' })).toBeNull();
    expect(container.textContent).toContain('Mark it as warranty work when you resolve');
    rerender(<TicketWarranties ticket={{ id: 't1', propertyAssetId: 'p1', status: 'resolved' }} />);
    api.markTicketWarrantyWork.mockResolvedValue({ warrantyWork: { id: 'w1', scope: 'Gate operator', party: 'LiftMaster' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Mark as Warranty Work' })[0]);
    await waitFor(() => expect(container.querySelector('[data-warranty-work="w1"]')).toBeTruthy());
    expect(api.markTicketWarrantyWork).toHaveBeenCalledWith('t1', { source: 'asset', id: 'w1' });
    expect(container.querySelector('[data-warranty-work="w1"]').textContent).toContain('Warranty work under Gate operator (LiftMaster)');
    api.markTicketWarrantyWork.mockResolvedValue({ warrantyWork: {} });
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(container.querySelector('[data-warranty-work]')).toBeNull());
    expect(api.markTicketWarrantyWork).toHaveBeenLastCalledWith('t1', { id: '' });
  });

  it('someone off the desk sees the list and no mark', async () => {
    api.getTicketWarranties.mockResolvedValue({ warranties: list, warrantyWork: {}, canMark: false });
    const { container } = render(<TicketWarranties ticket={{ id: 't1', propertyAssetId: 'p1', status: 'resolved' }} />);
    await waitFor(() => expect(container.querySelector('[data-warranty="w1"]')).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Mark as Warranty Work' })).toBeNull();
  });
});
