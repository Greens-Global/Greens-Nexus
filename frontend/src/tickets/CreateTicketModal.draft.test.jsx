import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';

// A form stashed by the Batch Create tab or a screen recording comes back in
// the plain form it belongs to - never in one opened about a property - and
// work no field shows (a picture, a recording) is asked about before it goes.

vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ instance: {}, accounts: [] }) }));
vi.mock('../contexts/RoleContext', async (o) => ({ ...(await o()),
  useRole: () => ({ isExternal: false, can: () => false, myLevel: 1, canAccessModule: () => false, myGrantedModules: new Set(), myEmail: 'me@example.com' }) }));
const DEPTS = [{ id: 'd-fac', name: 'Facilities' }];
const named = { getMyTicketDepartments: () => Promise.resolve(DEPTS), getTicketDepartments: () => Promise.resolve(DEPTS) };
vi.mock('../api', () => ({ api: new Proxy({}, { get: (_, k) => named[k] || (() => Promise.resolve([])) }) }));
const createTicket = vi.fn(() => Promise.resolve({ id: 'n1', code: '000009' }));
vi.mock('../tasks/TasksContext', () => ({ useTasks: () => ({ createTicket, projects: [], myEmail: 'me@example.com' }) }));

const { CreateTicketModal } = await import('./TicketsView');
const { default: PropertyWalkthrough } = await import('./PropertyWalkthrough');
const { stashDraft, peekDraft, takeDraft, finishRecording } = await import('./recordingDraft');
const { HELP_TOPICS } = await import('./ticketMeta');
HELP_TOPICS.push({ label: 'Facilities', departments: ['facilities'], topics: [{ name: 'Painting', area: 'facilities' }] });

afterEach(() => { cleanup(); takeDraft(); createTicket.mockClear(); localStorage.clear(); });
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); await new Promise((r) => setTimeout(r, 0)); });
const GST = { id: 'gst', name: 'Greens Storage Temecula' };

describe('a stashed ticket form', () => {
  it('never takes the property off a ticket raised from one', async () => {
    const view = render(<CreateTicketModal onClose={() => {}} onBatch={() => {}} />);
    await settle();
    fireEvent.click(screen.getByRole('tab', { name: 'Batch Create' }));
    view.unmount();
    expect(peekDraft()).toBeTruthy();
    render(<CreateTicketModal onClose={() => {}} forProperty={GST} />);
    await settle();
    fireEvent.change(screen.getByPlaceholderText(/What is the issue\?/), { target: { value: 'Broken rail' } });
    fireEvent.click(screen.getByText('Select one'));
    fireEvent.click((await screen.findAllByText('Painting')).at(-1));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Create Ticket' })); });
    expect(createTicket.mock.calls[0][0]).toMatchObject({ propertyAssetId: 'gst', propertyLocked: true });
  });

  it('a recording of a property\'s form comes back about that property', async () => {
    stashDraft({ form: { subject: 'Gate', description: '', type: 'incident', priority: 'medium', status: 'open', application: '', hrDepartmentId: '', watcherIds: [], propertyAssetId: 'gst' }, tf: {}, attachments: [], forProperty: GST });
    render(<CreateTicketModal onClose={() => {}} />);
    await settle();
    expect(screen.getByDisplayValue('Gate')).toBeTruthy();
    expect(screen.getByText(/Shows on Greens Storage Temecula's Maintenance/)).toBeTruthy();
  });

  it('goes when Batch Create is closed, and stays when it is switched back', async () => {
    stashDraft({ form: {}, tf: {}, attachments: [] });
    render(<PropertyWalkthrough onClose={() => {}} onSingle={() => {}} />);
    await settle();
    fireEvent.click(screen.getByRole('tab', { name: 'Create a Ticket' }));
    expect(peekDraft()).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await settle();
    expect(peekDraft()).toBeNull();
  });

  it('a recording that ends elsewhere goes back to Support for someone without the Tickets desk', async () => {
    const view = render(<CreateTicketModal onClose={() => {}} />);
    await settle();
    view.unmount();
    const went = [];
    const on = (e) => went.push(e.detail.view);
    window.addEventListener('nexus:navigate', on);
    stashDraft({ form: {}, tf: {}, attachments: [] });
    finishRecording();
    window.removeEventListener('nexus:navigate', on);
    expect(went).toEqual(['support']);
    expect(peekDraft().resume).toBe(true);
  });
});

describe('closing the form', () => {
  it('asks when it holds only a picture', async () => {
    const onClose = vi.fn();
    render(<CreateTicketModal onClose={onClose} initial={{ files: [new File(['x'], 'gate.png', { type: 'image/png' })] }} />);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.getByText('Discard Unsaved Changes?')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });
});
