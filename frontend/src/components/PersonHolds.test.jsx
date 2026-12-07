// One Person (Neil, 12/05/2026): the ONE list of what a person holds, drawn
// on the person record and in Offboard's review.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';

const { holds, leave } = vi.hoisted(() => ({ holds: vi.fn(), leave: vi.fn() }));
vi.mock('../api', () => ({ api: { getPersonHolds: holds, leavePersonGroups: leave, resolveRecords: vi.fn() } }));

import PersonHolds from './PersonHolds';

const ROWS = {
  name: 'Jordan Avery', left: false, errors: [], canLeaveGroups: true,
  rows: [
    { key: 'reports', label: 'Direct Reports', count: 1, words: '1 person reports to them', items: [{ title: 'Priya Shah', detail: 'Site Lead', ref: 'person:e2', email: 'priya@x.com' }], link: { view: 'hr', sub: 'hr-people' }, note: 'Offboard asks who they report to from then on.' },
    { key: 'tickets', label: 'Tickets', count: 4, words: '4 open tickets assigned to them', items: [], link: { view: 'tickets', sub: '' }, note: 'Reassign these in Tickets.' },
    { key: 'jobs', label: 'Construction Jobs', count: 2, words: '2 live jobs they are on', items: [{ title: 'Temecula Roof', detail: 'Manager', ref: 'job:pa' }], link: { view: 'ops', sub: '' }, note: '' },
    { key: 'groups', label: 'Access Groups', count: 2, words: '2 access groups and job roles', items: [{ title: 'Site Keys', detail: 'Access Group' }, { title: 'Site Lead', detail: 'Job Role' }], link: { view: 'admin-console', sub: 'access' }, note: 'Nothing is removed by itself.' },
  ],
};

beforeEach(() => { holds.mockReset().mockResolvedValue(ROWS); leave.mockReset(); });

describe('PersonHolds', () => {
  it('draws one line per module: the words, the names the reader may open, a way in', async () => {
    const { container } = render(<PersonHolds employeeId="e1" title="What They Hold" />);
    expect(await screen.findByText('What They Hold')).toBeTruthy();
    expect(holds).toHaveBeenCalledWith('e1');
    expect(screen.getByText(/4 open tickets assigned to them/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open Tickets' }).getAttribute('href')).toBe('/tickets');
    expect(screen.getByRole('link', { name: 'Open Construction Jobs' }).getAttribute('href')).toBe('/construction');
    expect(screen.getByRole('button', { name: 'Temecula Roof' })).toBeTruthy();   // a job the reader may open
    expect(screen.getByText('Site Keys')).toBeTruthy();
    // On the record it is a read: no notes about Offboard, nothing to press and hold.
    expect(screen.queryByText('Reassign these in Tickets.')).toBeNull();
    expect(screen.queryByRole('button', { name: /Remove From Access Groups/ })).toBeNull();
    // The house look: rows, never a pill, a tile or an uppercase eyebrow.
    expect(container.querySelector('[style*="uppercase"]')).toBeNull();
    expect(container.querySelector('[style*="border-radius: 999"]')).toBeNull();
  });

  it('draws nothing at all for a person who holds nothing', async () => {
    holds.mockResolvedValue({ name: 'New Person', rows: [], errors: [], canLeaveGroups: false });
    const { container } = render(<PersonHolds employeeId="e9" title="What They Hold" />);
    await waitFor(() => expect(holds).toHaveBeenCalled());
    await waitFor(() => expect(container.textContent).toBe(''));
  });

  it('says which module did not load instead of reading as nothing', async () => {
    holds.mockResolvedValue({ name: 'Jordan Avery', rows: [], errors: [{ source: 'tickets', label: 'Tickets' }], canLeaveGroups: false });
    render(<PersonHolds employeeId="e1" title="What They Hold" />);
    expect(await screen.findByText("Couldn't load Tickets.")).toBeTruthy();
  });

  it('in Offboard says what happens to each row, opens ways in a new tab and leaves the reports to the form', async () => {
    render(<PersonHolds employeeId="e1" offboard skip={['reports']} title="What They Hold" />);
    expect(await screen.findByText('Reassign these in Tickets.')).toBeTruthy();
    expect(screen.queryByText(/reports to them/)).toBeNull();
    const way = screen.getByRole('link', { name: 'Open Tickets' });
    expect(way.getAttribute('target')).toBe('_blank');
    expect(screen.getByRole('link', { name: 'Temecula Roof' }).getAttribute('href')).toBe('/construction/project:pa');
    expect(screen.getByRole('button', { name: /Remove From Access Groups/ })).toBeTruthy();
  });

  it('a plain click removes nothing - it asks first', async () => {
    leave.mockResolvedValue({ removed: ['Site Keys'], kept: [{ name: 'Site Lead', why: 'A job role - use Change Role.' }] });
    render(<PersonHolds employeeId="e1" offboard title="What They Hold" />);
    const btn = await screen.findByRole('button', { name: /Remove From Access Groups/ });
    expect(leave).not.toHaveBeenCalled();
    fireEvent.click(btn);                         // a click with no press behind it asks first (assistive tech)
    const yes = await screen.findAllByRole('button', { name: /Remove From Access Groups|Confirm|Yes|OK/ });
    expect(yes.length).toBeGreaterThan(0);
    expect(leave).not.toHaveBeenCalled();
  });

  it('a manager who may not change groups gets no button', async () => {
    holds.mockResolvedValue({ ...ROWS, canLeaveGroups: false });
    render(<PersonHolds employeeId="e1" offboard title="What They Hold" />);
    await screen.findByText('Nothing is removed by itself.');
    expect(screen.queryByRole('button', { name: /Remove From Access Groups/ })).toBeNull();
  });

  it('a list that could not be read is said in Offboard, never passed over', async () => {
    holds.mockRejectedValue(new Error('down'));
    render(<PersonHolds employeeId="e1" offboard title="What They Hold" />);
    expect(await screen.findByText(/Couldn't load what they hold/)).toBeTruthy();
  });
});
