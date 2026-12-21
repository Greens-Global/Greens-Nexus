import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const role = { owner: true, actingAs: null };
vi.mock('../../contexts/RoleContext', () => ({
  useRole: () => ({ can: (r) => (r === 'owner' ? role.owner : true), actingAs: role.actingAs }),
}));
const api = {
  getDevGuard: vi.fn(),
  setDevTesters: vi.fn(),
  getPeopleDirectory: vi.fn(),
};
vi.mock('../../api', () => ({ api }));

const { default: DevTestersPanel } = await import('./DevTestersPanel');

describe('Dev Testers', () => {
  beforeEach(() => {
    role.owner = true; role.actingAs = null;
    api.getDevGuard.mockResolvedValue({
      active: true, testers: ['ana@example.com'], envTesters: ['ops@example.com'], skipped: 1,
      rows: [{ at: '2026-12-21T18:00:00Z', kind: 'email', target: 'graph.microsoft.com/sendMail', people: 'bo@example.com', summary: 'Please sign: Offer' }],
    });
    api.getPeopleDirectory.mockResolvedValue([{ email: 'ana@example.com', name: 'Ana Ruiz' }, { email: 'bo@example.com', name: 'Bo Lee' }]);
    api.setDevTesters.mockImplementation(async (emails) => ({ testers: emails }));
  });

  it('lists the testers, the server ones and what dev held back', async () => {
    render(<DevTestersPanel />);
    expect(await screen.findByText('Ana Ruiz')).toBeTruthy();
    expect(screen.getByText(/Set on the server/)).toBeTruthy();
    expect(screen.getByText(/Email - Please sign: Offer/)).toBeTruthy();
    expect(screen.getByText(/1 send was held back on dev/)).toBeTruthy();
  });

  it('Remove saves at once and says so', async () => {
    const toastOk = vi.fn();
    render(<DevTestersPanel toastOk={toastOk} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Ana Ruiz' }));
    await waitFor(() => expect(api.setDevTesters).toHaveBeenCalledWith([]));
    await waitFor(() => expect(toastOk).toHaveBeenCalledWith("Ana Ruiz no longer gets dev's emails."));
  });

  it('only a Super Administrator, not acting as someone, may change it', async () => {
    role.owner = false;
    const { unmount } = render(<DevTestersPanel />);
    expect(await screen.findByText(/Only a Super Administrator/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Remove/ })).toBeNull();
    unmount();
    role.owner = true; role.actingAs = { targetEmail: 'x@example.com' };
    render(<DevTestersPanel />);
    expect(await screen.findByText(/Only a Super Administrator/)).toBeTruthy();
  });
});
