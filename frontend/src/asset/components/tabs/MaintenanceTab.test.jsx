import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { MAINT, ASSETS } from './fixture.test-data.js';

const api = vi.hoisted(() => ({ getMaintenancePortfolio: vi.fn(), getTaskTablePrefs: vi.fn(() => Promise.resolve({ prefs: {} })), saveTaskTablePrefs: vi.fn(() => Promise.resolve({})) }));
vi.mock('../../../api.js', () => ({ api, default: api }));

import { MaintenanceTab } from './MaintenanceTab.jsx';
import { resetMaintenancePortfolio } from '../../lib/tabSignals.js';

beforeEach(() => { resetMaintenancePortfolio(); api.getMaintenancePortfolio.mockReset(); });
afterEach(cleanup);

describe('MaintenanceTab', () => {
  it('shows each property with its open tickets; the name opens its Maintenance, a ticket opens', async () => {
    const tickets = [{ id: 't1', codeLabel: 'Ticket #46', subject: 'Fence bent', status: 'in_progress', createdAt: '2026-10-21T10:00:00Z', dueOn: '2020-01-01', assigned: true }];
    api.getMaintenancePortfolio.mockResolvedValue({ ...MAINT, properties: MAINT.properties.map((p, i) => (i ? p : { ...p, tickets })) });
    const openAsset = vi.fn();
    const onOpenTicket = vi.fn();
    render(<MaintenanceTab assets={ASSETS} openAsset={openAsset} onOpenTicket={onOpenTicket} />);
    expect(await screen.findByText('7 open tickets at 2 properties')).toBeTruthy();
    expect(screen.getByText('Opened 10/21/2026')).toBeTruthy();
    expect(screen.getByText(/^over \d+ years overdue$/)).toBeTruthy();
    expect(screen.getByRole('region', { name: 'No Open Tickets' })).toBeTruthy();
    fireEvent.click(screen.getByText('Fence bent'));
    expect(onOpenTicket).toHaveBeenCalledWith('mur', 't1');
    fireEvent.click(screen.getByText('Greens Storage, Murrieta'));
    expect(openAsset).toHaveBeenCalledWith('mur', 'maintenance');
    const nav = vi.fn();
    window.addEventListener('nexus:navigate', nav);
    fireEvent.click(screen.getByText('Open These in Tickets'));
    expect(nav.mock.calls[0][0].detail).toEqual({ view: 'tickets' });
    window.removeEventListener('nexus:navigate', nav);
  });

  it('says who sees it on a 403', async () => {
    api.getMaintenancePortfolio.mockRejectedValue(Object.assign(new Error('no'), { status: 403 }));
    render(<MaintenanceTab assets={ASSETS} />);
    expect(await screen.findByText(/for the service desk and the Asset Management team/)).toBeTruthy();
  });

  it('offers Retry when the read fails', async () => {
    api.getMaintenancePortfolio.mockRejectedValue(Object.assign(new Error('boom'), { status: 500 }));
    render(<MaintenanceTab assets={ASSETS} />);
    expect(await screen.findByText(/Couldn't load the tickets/)).toBeTruthy();
  });

  it('no preventive schedules: says so and offers Set Up the First', async () => {
    api.getMaintenancePortfolio.mockResolvedValue({ properties: [MAINT.properties[0]], totals: { open: 6, total: 9, properties: 1, openProperties: 1, preventiveSchedules: 0 } });
    const openAsset = vi.fn();
    render(<MaintenanceTab assets={ASSETS} openAsset={openAsset} />);
    expect(await screen.findByText('no preventive schedules yet')).toBeTruthy();
    fireEvent.click(screen.getByText('Set Up the First'));
    expect(openAsset).toHaveBeenCalledWith('mur', 'maintenance');
  });
});
