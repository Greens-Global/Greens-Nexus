import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react';

// Requester offers external people, with faces; Collaborators stays staff (Neil, 12/31/2026).
vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ instance: {}, accounts: [] }) }));
vi.mock('../contexts/RoleContext', async (importOriginal) => ({
  ...(await importOriginal()),
  useRole: () => ({ isExternal: false, can: () => false, myGrantedModules: new Set(), myEmail: 'me@example.com' }),
}));
const STAFF = [{ email: 'urmi@example.com', name: 'Urmi Patel', photoUrl: 'https://x.example/urmi.jpg' }];
const GUEST = { email: 'riley@partner.example', name: 'Riley Guest', external: true, photoUrl: 'https://x.example/riley.jpg' };
vi.mock('../api', () => ({ api: new Proxy({}, { get: (_, k) => (k === 'getPeopleDirectory'
  ? (ext) => Promise.resolve(ext ? [...STAFF, GUEST] : STAFF) : () => Promise.resolve([])) }) }));
vi.mock('../tasks/TasksContext', () => ({
  useTasks: () => ({ createTicket: vi.fn(), projects: [], myEmail: 'me@example.com' }),
}));
const { CreateTicketModal } = await import('./TicketsView');
afterEach(cleanup);

const photoIn = (row) => row.querySelector('img[data-avatar]')?.getAttribute('src');

describe('New Ticket - an external requester', () => {
  it('is offered and picked under Requester with a photo, and never under Collaborators', async () => {
    render(<CreateTicketModal onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: /^Requester/ }, { timeout: 5000 }));
    const guest = (await screen.findByText('Riley Guest')).closest('.nx-menu-row');
    expect(within(guest).getByText('External')).toBeTruthy();
    expect(photoIn(guest)).toBe(GUEST.photoUrl);
    fireEvent.click(guest);
    const field = await screen.findByRole('button', { name: 'Requester: Riley Guest' });
    expect(photoIn(field)).toBe(GUEST.photoUrl);

    fireEvent.click(screen.getByRole('button', { name: 'Collaborators' }));
    const staff = (await screen.findByText('Urmi Patel')).closest('.nx-menu-row');
    expect(photoIn(staff)).toBe(STAFF[0].photoUrl);
    expect(within(staff.parentElement).queryByText('Riley Guest')).toBeNull();
  });
});
