import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// Render-smoke for Marketing > Leads (GET /marketing/leads): Cubby's leads,
// read-only. A named row opens the Operations tenant sheet; an unnamed one
// says where the lead is and nothing more; a failed load says so with Retry.

vi.mock('../../api', () => ({ api: { getMarketingLeads: vi.fn(), getMarketingProperties: vi.fn() } }));
vi.mock('../../contexts/RoleContext', () => ({ useRole: () => ({ can: () => true, canAccessModule: () => true }) }));
vi.mock('../../operations/TenantSheet', () => ({ default: ({ customerId }) => <div>Tenant sheet {customerId}</div> }));

import { api } from '../../api';
import LeadsPage from './LeadsPage';

const counts = { open: 3, waiting: 1, converted: 2, lost: 1, NEW: 1, IN_PROGRESS_HOT: 1, IN_PROGRESS_COLD: 0, ON_HOLD: 0, RESERVATION: 1 };
const row = (o) => ({ id: 'f1:1', property: 'Greens Murrieta', status: 'NEW', statusLabel: 'New', source: 'Website', created: '2026-12-02', ageDays: 1, targetMoveIn: '', name: '', customerId: '', cubbyUrl: '', ...o });
const open = {
  view: 'open', counts, names: true, more: 0, cubby: true, syncedAt: '2026-12-03T10:00:00+00:00', closedDays: 90, staleDays: 7,
  rows: [
    row({ name: 'Ana Ruiz', customerId: 'c1', cubbyUrl: 'https://app.cubby/tenants/c1', targetMoveIn: '2026-12-10' }),
    row({ id: 'f2:6', property: 'Greens Fresno', status: 'IN_PROGRESS_HOT', statusLabel: 'Hot', ageDays: 12 }),
  ],
};
const props = { onNavigate: () => {}, alerts: [], insights: [], onClearAlert: () => {} };

beforeEach(() => {
  vi.clearAllMocks();
  api.getMarketingProperties.mockResolvedValue([]);
});

describe('LeadsPage', () => {
  it('lists the open leads in a sentence and rows', async () => {
    api.getMarketingLeads.mockResolvedValue(open);
    render(<LeadsPage {...props} />);
    expect(await screen.findByText('3 open leads - 1 new, 1 hot, 1 reserved')).toBeTruthy();
    expect(screen.getByText('1 lead open for 7 days or more')).toBeTruthy();
    expect(screen.getByText(/wants to move in 12\/10\/2026/)).toBeTruthy();
    expect(screen.getByText('Lead at Greens Fresno')).toBeTruthy();   // no name where tenant details are not allowed
    expect(screen.getByText('12 days ago')).toBeTruthy();
    expect(screen.getByRole('link', { name: /Open in Cubby/ }).getAttribute('href')).toBe('https://app.cubby/tenants/c1');
    expect(screen.queryByText(/New Lead|Add Lead/)).toBeNull();    // read-only
  });

  it('a named lead opens the tenant sheet', async () => {
    api.getMarketingLeads.mockResolvedValue(open);
    render(<LeadsPage {...props} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Ana Ruiz' }));
    expect(screen.getByText('Tenant sheet c1')).toBeTruthy();
  });

  it('Moved In asks for that view', async () => {
    api.getMarketingLeads.mockResolvedValueOnce(open).mockResolvedValue({ ...open, view: 'converted', rows: [] });
    render(<LeadsPage {...props} />);
    await screen.findByText(/3 open leads/);
    fireEvent.click(screen.getByRole('tab', { name: 'Moved In' }));
    await waitFor(() => expect(api.getMarketingLeads).toHaveBeenLastCalledWith('converted', '', ''));
    expect(await screen.findByText('2 leads moved in over the last 90 days')).toBeTruthy();
  });

  it('a failed load says so with Retry', async () => {
    api.getMarketingLeads.mockRejectedValueOnce(new Error('Server is down')).mockResolvedValue(open);
    render(<LeadsPage {...props} />);
    expect(await screen.findByText(/Server is down/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(await screen.findByText(/3 open leads/)).toBeTruthy();
  });
});
