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

const counts = { open: 3, waiting: 1, rented: 2, moved_in: 1, moved_out: 1, unqualified: 1, NEW: 1, IN_PROGRESS_HOT: 1, IN_PROGRESS_COLD: 0, ON_HOLD: 0, RESERVATION: 1 };
const row = (o) => ({ id: 'f1:1', property: 'Greens Murrieta', status: 'NEW', statusLabel: 'New', source: 'Website', created: '2026-12-02', ageDays: 1, targetMoveIn: '', name: '', customerId: '', cubbyUrl: '', ...o });
const open = {
  view: 'open', counts, names: true, more: 0, cubby: true, syncedAt: '2026-12-03T10:00:00+00:00', closedDays: 90, staleDays: 7,
  rows: [
    row({ name: 'Ana Ruiz', customerId: 'c1', cubbyUrl: 'https://app.cubby/tenants/c1', targetMoveIn: '2026-12-10' }),
    row({ id: 'f2:6', property: 'Greens Fresno', status: 'IN_PROGRESS_HOT', statusLabel: 'Hot', ageDays: 12 }),
  ],
};
const props = { onNavigate: () => {} };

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

  it('Rented asks for that view and says when the tenant moves in', async () => {
    const rented = { ...open, view: 'rented', today: '2026-12-10', rows: [
      row({ id: 'f1:9', status: 'CONVERTED', statusLabel: 'Rented', source: 'Call', targetMoveIn: '2026-12-11', moveIn: '2026-12-11' }),
      row({ id: 'f1:8', status: 'CONVERTED', statusLabel: 'Rented', targetMoveIn: '2026-12-20' }),
    ] };
    api.getMarketingLeads.mockResolvedValueOnce(open).mockResolvedValue(rented);
    render(<LeadsPage {...props} />);
    await screen.findByText(/3 open leads/);
    fireEvent.click(screen.getByRole('tab', { name: 'Rented' }));
    await waitFor(() => expect(api.getMarketingLeads).toHaveBeenLastCalledWith('rented', '', '', '', ''));
    expect(await screen.findByText('2 leads rented - from the leads made in the last 90 days')).toBeTruthy();
    expect(screen.getByText(/Call - created .* - moves in 12\/11\/2026/)).toBeTruthy();
    expect(screen.getByText(/wants to move in 12\/20\/2026/)).toBeTruthy();
  });

  it('Moved Out says both dates', async () => {
    const out = { ...open, view: 'moved_out', today: '2026-12-10', rows: [
      row({ id: 'f1:11', status: 'CONVERTED', statusLabel: 'Moved Out', moveIn: '2026-10-05', moveOut: '2026-11-30' }),
    ] };
    api.getMarketingLeads.mockResolvedValueOnce(open).mockResolvedValue(out);
    render(<LeadsPage {...props} />);
    await screen.findByText(/3 open leads/);
    for (const name of ['Open', 'Rented', 'Moved In', 'Moved Out', 'Unqualified']) expect(screen.getByRole('tab', { name })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Moved Out' }));
    await waitFor(() => expect(api.getMarketingLeads).toHaveBeenLastCalledWith('moved_out', '', '', '', ''));
    expect(await screen.findByText('1 lead moved out - from the leads made in the last 90 days')).toBeTruthy();
    expect(screen.getByText(/moved in 10\/05\/2026 - moved out 11\/30\/2026/)).toBeTruthy();
  });

  it('Came In splits website leads from those staff entered', async () => {
    const both = { ...open, cameCounts: { website: 1, staff: 2 }, rows: [row({ came: 'website', source: 'Website Checkout' }), row({ id: 'f1:2', came: 'staff', source: 'Website' })] };
    api.getMarketingLeads.mockResolvedValue(both);
    render(<LeadsPage {...props} />);
    const pick = await screen.findByRole('combobox', { name: 'Came In' });
    expect(screen.getByRole('option', { name: 'Entered by Staff (2)' })).toBeTruthy();
    expect(screen.getAllByText(/from the website/)).toHaveLength(1);   // only the lead the site made
    fireEvent.change(pick, { target: { value: 'staff' } });
    await waitFor(() => expect(api.getMarketingLeads).toHaveBeenLastCalledWith('open', '', '', '', 'staff'));
  });

  it('a lead a Google ad led to says so and has its own choice', async () => {
    const ads = { ...open, adsKnown: true, cameCounts: { website: 2, ad: 1, staff: 1 },
      rows: [row({ came: 'website', fromAd: true, source: 'Website Checkout' }), row({ id: 'f1:2', came: 'website', source: 'Contact Form' })] };
    api.getMarketingLeads.mockResolvedValue(ads);
    render(<LeadsPage {...props} />);
    const pick = await screen.findByRole('combobox', { name: 'Came In' });
    expect(screen.getByRole('option', { name: 'From a Google Ad (1)' })).toBeTruthy();
    expect(screen.getAllByText(/from a Google ad/)).toHaveLength(1);
    expect(screen.getAllByText(/from the website/)).toHaveLength(1);
    fireEvent.change(pick, { target: { value: 'ad' } });
    await waitFor(() => expect(api.getMarketingLeads).toHaveBeenLastCalledWith('open', '', '', '', 'ad'));
  });

  it('Source narrows the list to how the leads came', async () => {
    const withSources = { ...open, sources: [{ name: 'Call', count: 2 }, { name: 'Website', count: 1 }] };
    api.getMarketingLeads.mockResolvedValue(withSources);
    render(<LeadsPage {...props} />);
    const pick = await screen.findByRole('combobox', { name: 'Source' });
    expect(screen.getByRole('option', { name: 'Call (2)' })).toBeTruthy();
    fireEvent.change(pick, { target: { value: 'Call' } });
    await waitFor(() => expect(api.getMarketingLeads).toHaveBeenLastCalledWith('open', '', '', 'Call', ''));
  });

  it('a failed load says so with Retry', async () => {
    api.getMarketingLeads.mockRejectedValueOnce(new Error('Server is down')).mockResolvedValue(open);
    render(<LeadsPage {...props} />);
    expect(await screen.findByText(/Server is down/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(await screen.findByText(/3 open leads/)).toBeTruthy();
  });
});
