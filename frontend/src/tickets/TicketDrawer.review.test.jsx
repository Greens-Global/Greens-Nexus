import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act, waitFor } from '@testing-library/react';

// Ticket drawer fixes from the Oct 2026 module review, as they stand on the
// 12/05/2026 screen (a computer saves at once - no Done): a screenshot pasted
// into the description or a reply is stored in ticket evidence before it is
// sent (never base64 in the ticket), deleting a comment asks first and says
// when it failed, saving a title or description over someone else's change
// asks first, and a ticket that is not there says so instead of rendering
// nothing.

vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ instance: {}, accounts: [] }) }));
vi.mock('../contexts/RoleContext', async (importOriginal) => ({
  ...(await importOriginal()),
  useRole: () => ({ isExternal: false, can: () => true, myLevel: 3, canAccessModule: () => true,
    myGrantedModules: new Set(), myEmail: 'agent@example.com' }),
}));
const apiMock = {
  getTicketComments: vi.fn(() => Promise.resolve([
    { id: 'c1', authorId: 'req@example.com', body: '<p>Still broken</p>', createdAt: '2026-10-01T10:00:00', internal: false },
  ])),
  deleteTicketComment: vi.fn(() => Promise.resolve()),
  addTicketAttachment: vi.fn(() => Promise.resolve({})),
};
vi.mock('../api', () => ({
  api: new Proxy({}, { get: (_, k) => apiMock[k] || (() => Promise.resolve([])) }),
}));
vi.mock('./ticketAccess', () => ({ useTicketAccess: () => ({ canDelete: true, privileged: true, canWorkQueue: true, canReadInternal: true, onDesk: true }) }));
vi.mock('./evidenceUpload', () => ({ uploadTicketEvidence: vi.fn(() => Promise.resolve('https://store/ticket-evidence/pasted.png')) }));
// A textarea stands in for the contentEditable editor.
vi.mock('../tasks/RichDescription', async (importOriginal) => ({
  ...(await importOriginal()),
  default: ({ value, onChange, placeholder }) => (
    <textarea aria-label={placeholder} value={value || ''} onChange={(e) => onChange(e.target.value)} />
  ),
}));
vi.mock('./TicketAtoms', async (importOriginal) => ({
  ...(await importOriginal()),
  TicketSelect: ({ value, onChange, options, disabled }) => (
    <select value={value ?? ''} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
      {(options || []).map((o) => (Array.isArray(o) ? { id: o[0], label: o[1] } : o))
        .map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
    </select>
  ),
}));
const BASE = {
  id: 't1', code: '000001', subject: 'Printer jam', description: '<p>It jams</p>', status: 'open', priority: 'medium', type: 'incident',
  requesterId: 'req@example.com', assigneeId: '', approvalStatus: 'none', typeFields: {}, modifiedAt: '2026-10-01T09:00:00',
};
const store = { tickets: [BASE], ticketsLoaded: true };
const updateTicket = vi.fn((id, p) => Promise.resolve({ ...BASE, ...p, modifiedAt: '2026-10-01T09:05:00' }));
const reloadTickets = vi.fn(() => Promise.resolve());
vi.mock('../tasks/TasksContext', () => ({
  useTasks: () => ({ ...store, tasks: [], projects: [], myEmail: 'agent@example.com',
    nameOf: (e) => e, updateTicket, refresh: vi.fn(), reloadTickets }),
}));

const { TicketDrawer, TicketActionDialog } = await import('./TicketsView');
const { uploadTicketEvidence } = await import('./evidenceUpload');
const { dialog } = await import('../ui/dialog');

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

afterEach(() => {
  cleanup(); vi.restoreAllMocks();
  updateTicket.mockClear(); reloadTickets.mockClear();
  apiMock.deleteTicketComment.mockReset(); apiMock.deleteTicketComment.mockImplementation(() => Promise.resolve());
  apiMock.addTicketAttachment.mockClear();
  store.tickets = [BASE]; store.ticketsLoaded = true;
});

// The task sheet's own menu (MenuSelect): open the field, pick the word.
const pick = async (field, word) => {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: field })); });
  const rows = screen.getAllByRole('button', { name: word }).filter((b) => b.classList.contains('nx-menu-row'));
  await act(async () => { fireEvent.click(rows[rows.length - 1]); });
};

describe('TicketDrawer - pasted screenshots', () => {
  it('stores a screenshot pasted into the description before Save sends it', async () => {
    render(<TicketDrawer ticketId="t1" onClose={() => {}} startEditing />);
    fireEvent.change(screen.getByLabelText('Describe the issue'), { target: { value: `<p>See this</p><img src="${PNG}">` } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
    expect(updateTicket).toHaveBeenCalledTimes(1);
    const sent = updateTicket.mock.calls[0][1];
    expect(Object.keys(sent)).toEqual(['description']);   // the title was not touched
    expect(sent.description).toContain('src="https://store/ticket-evidence/pasted.png"');
    expect(sent.description).not.toContain('data:image');
    // Filed under Attachments too, like the create form does.
    expect(apiMock.addTicketAttachment).toHaveBeenCalledWith('t1', expect.objectContaining({ kind: 'image', url: 'https://store/ticket-evidence/pasted.png' }));
    // The editor is gone once the save lands.
    expect(screen.queryByLabelText('Describe the issue')).toBeNull();
  });

  it('stores a screenshot pasted into a reply before Send sends it', async () => {
    const onClose = vi.fn();
    render(<TicketDrawer ticketId="t1" onClose={onClose} initialTab="conversation" />);
    const box = await screen.findByLabelText('Write a reply…');
    fireEvent.change(box, { target: { value: `<p>Here</p><img src="${PNG}">` } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Send' })); });
    const sent = updateTicket.mock.calls[0][1];
    expect(sent.comment).toContain('https://store/ticket-evidence/pasted.png');
    expect(sent.comment).not.toContain('data:image');
    expect(sent.comment_internal).toBe(false);
    expect(apiMock.addTicketAttachment).toHaveBeenCalledWith('t1', expect.objectContaining({ kind: 'image' }));
    expect(onClose).not.toHaveBeenCalled();   // Send keeps the ticket open
  });
});

describe('TicketDrawer - a failed save', () => {
  it('does not upload the same pasted image again on the retry', async () => {
    const told = vi.spyOn(dialog, 'alert').mockResolvedValue(undefined);
    uploadTicketEvidence.mockClear();
    updateTicket.mockImplementationOnce(() => Promise.reject(new Error('Network down')));
    render(<TicketDrawer ticketId="t1" onClose={() => {}} startEditing />);
    fireEvent.change(screen.getByLabelText('Describe the issue'), { target: { value: `<p>See</p><img src="${PNG}">` } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
    expect(told).toHaveBeenCalledWith(expect.stringMatching(/Network down/));
    // Nothing was lost: the editor is still open, holding the stored copy.
    expect(screen.getByLabelText('Describe the issue').value).toContain('https://store/ticket-evidence/pasted.png');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
    expect(updateTicket).toHaveBeenCalledTimes(2);
    expect(uploadTicketEvidence).toHaveBeenCalledTimes(1);
    expect(updateTicket.mock.calls[1][1].description).toContain('https://store/ticket-evidence/pasted.png');
    // Filed under Attachments once, by the save that landed.
    expect(apiMock.addTicketAttachment).toHaveBeenCalledTimes(1);
    expect(screen.queryByLabelText('Describe the issue')).toBeNull();
  });
});

describe('TicketActionDialog - nothing saved', () => {
  it('stays open when the save was declined', async () => {
    const onClose = vi.fn();
    const onSubmit = vi.fn(() => Promise.resolve(false));
    render(<TicketActionDialog mode="reopen" ticket={BASE} onSubmit={onSubmit} onClose={onClose} />);
    fireEvent.change(screen.getByPlaceholderText(/light went out again/), { target: { value: 'Still broken' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Reopen' })); });
    expect(onSubmit).toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Reopen' })).not.toBeDisabled();
  });
});

describe('TicketDrawer - someone else changed it', () => {
  // Fields save the moment they change, so the one edit that can be held on a
  // computer is a title or description open in its editor.
  it('asks before saving over a description another person changed', async () => {
    const ask = vi.spyOn(dialog, 'confirm').mockResolvedValue(false);
    const { rerender } = render(<TicketDrawer ticketId="t1" onClose={() => {}} startEditing />);
    fireEvent.change(screen.getByLabelText('Describe the issue'), { target: { value: '<p>It jams on tray 2</p>' } });
    // Meanwhile the background refresh brings in another agent's save.
    store.tickets = [{ ...BASE, description: '<p>It jams every morning</p>', modifiedAt: '2026-10-01T09:03:00' }];
    rerender(<TicketDrawer ticketId="t1" onClose={() => {}} startEditing />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
    expect(ask).toHaveBeenCalledWith(expect.stringMatching(/changed by someone else/), expect.anything());
    expect(updateTicket).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Describe the issue')).toBeTruthy();   // Keep Editing
  });

  it('does not ask when nothing it is sending changed underneath', async () => {
    const ask = vi.spyOn(dialog, 'confirm').mockResolvedValue(true);
    const { rerender } = render(<TicketDrawer ticketId="t1" onClose={() => {}} startEditing />);
    fireEvent.change(screen.getByLabelText('Describe the issue'), { target: { value: '<p>It jams on tray 2</p>' } });
    store.tickets = [{ ...BASE, priority: 'urgent', modifiedAt: '2026-10-01T09:03:00' }];
    rerender(<TicketDrawer ticketId="t1" onClose={() => {}} startEditing />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
    expect(ask).not.toHaveBeenCalled();
    expect(updateTicket).toHaveBeenCalledWith('t1', { description: '<p>It jams on tray 2</p>' });
  });

  it('a field saves at once whatever else moved underneath', async () => {
    const ask = vi.spyOn(dialog, 'confirm').mockResolvedValue(false);
    const { rerender } = render(<TicketDrawer ticketId="t1" onClose={() => {}} />);
    store.tickets = [{ ...BASE, subject: 'Printer jam (2nd floor)', modifiedAt: '2026-10-01T09:03:00' }];
    rerender(<TicketDrawer ticketId="t1" onClose={() => {}} />);
    await pick('Priority', 'High');
    expect(ask).not.toHaveBeenCalled();
    expect(updateTicket).toHaveBeenCalledWith('t1', { priority: 'high' });
  });
});

describe('TicketDrawer - deleting a comment', () => {
  it('asks first, and deletes nothing when declined', async () => {
    const ask = vi.spyOn(dialog, 'confirm').mockResolvedValue(false);
    render(<TicketDrawer ticketId="t1" onClose={() => {}} initialTab="conversation" />);
    const del = await screen.findByRole('button', { name: 'Delete comment' });
    await act(async () => { fireEvent.click(del); });
    expect(ask).toHaveBeenCalled();
    expect(apiMock.deleteTicketComment).not.toHaveBeenCalled();
  });

  it('deletes once confirmed and refreshes only the tickets', async () => {
    vi.spyOn(dialog, 'confirm').mockResolvedValue(true);
    render(<TicketDrawer ticketId="t1" onClose={() => {}} initialTab="conversation" />);
    const del = await screen.findByRole('button', { name: 'Delete comment' });
    await act(async () => { fireEvent.click(del); });
    expect(apiMock.deleteTicketComment).toHaveBeenCalledWith('c1');
    expect(reloadTickets).toHaveBeenCalled();
  });

  it('says so when the delete fails', async () => {
    vi.spyOn(dialog, 'confirm').mockResolvedValue(true);
    const told = vi.spyOn(dialog, 'alert').mockResolvedValue(undefined);
    apiMock.deleteTicketComment.mockImplementation(() => Promise.reject(new Error('Forbidden')));
    render(<TicketDrawer ticketId="t1" onClose={() => {}} initialTab="conversation" />);
    const del = await screen.findByRole('button', { name: 'Delete comment' });
    await act(async () => { fireEvent.click(del); });
    await waitFor(() => expect(told).toHaveBeenCalledWith(expect.stringMatching(/Forbidden/), expect.anything()));
  });
});

describe('TicketDrawer - a ticket that is not there', () => {
  it('pulls the tickets once more, then shows a Ticket Not Found card that closes', async () => {
    const onClose = vi.fn();
    render(<TicketDrawer ticketId="gone" onClose={onClose} />);
    expect(await screen.findByText('Ticket Not Found')).toBeTruthy();
    expect(reloadTickets).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/no longer have access to this ticket/)).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "Close" }).at(-1));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });
});
