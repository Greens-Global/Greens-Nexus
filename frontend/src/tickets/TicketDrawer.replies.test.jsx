import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act, within } from '@testing-library/react';

// What the 01/2027 review of an open ticket found (one test per fault):
// who may do what on it, where a note and its files go, and nothing written,
// picked or recorded lost on the way.

vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ instance: {}, accounts: [] }) }));
let level = 1;
let me = 'agent@example.com';
vi.mock('../contexts/RoleContext', async (o) => ({ ...(await o()),
  useRole: () => ({ isExternal: false, can: () => false, myLevel: level, canAccessModule: () => false, myGrantedModules: new Set(), myEmail: me, realEmail: me }) }));
const apiMock = {
  getTicketContext: () => Promise.resolve({ otherOpen: [], yearCount: 0, solvedBefore: { id: 's1', code: '000001', subject: 'Old jam', resolutionNote: 'Replaced the fuser' } }),
  getTicketPropertyUnits: () => Promise.resolve({ units: [], strict: false }),
  addTicketAttachment: vi.fn(() => Promise.resolve({})),
  getTicketComments: () => Promise.resolve([
    { id: 'c1', authorId: 'agent@example.com', body: '<p>Mine</p>', createdAt: '2026-12-03T15:00:00Z' },
    { id: 'c2', authorId: 'elena@example.com', body: '<p>Theirs</p>', createdAt: '2026-12-03T16:00:00Z' }]),
  getMyTicketAccess: () => Promise.resolve({ canAct: true, canManageDesk: true }),
  requestTicketApproval: vi.fn(() => Promise.resolve({})),
};
vi.mock('../api', () => ({ api: new Proxy({}, { get: (_, k) => apiMock[k] || (() => Promise.resolve([])) }) }));
const DESK = { canWorkQueue: true, canReadInternal: true, canDelete: true, loaded: true };
const NONE = { canWorkQueue: false, canReadInternal: false, canDelete: false, loaded: true };
let access = DESK;
vi.mock('./ticketAccess', () => ({ useTicketAccess: () => access }));
const uploads = [];
vi.mock('./evidenceUpload', () => ({ uploadTicketEvidence: vi.fn((f) => new Promise((ok, no) => { uploads.push({ f, ok, no }); })) }));
vi.mock('../tasks/RichDescription', async (o) => ({ ...(await o()),
  default: ({ value, onChange, placeholder }) => <textarea data-testid="words" aria-label={placeholder} value={value || ''} onChange={(e) => onChange(e.target.value)} /> }));

const BASE = { id: 't1', code: '000003', subject: 'Jam', description: '<p>x</p>', status: 'open', priority: 'medium', type: 'incident',
  requesterId: 'elena@example.com', assigneeId: '', approvalStatus: 'none', typeFields: {}, createdAt: '2026-12-03T14:50:00Z', modifiedAt: 'a', lastCommentAt: '', watcherIds: [] };
const store = { tickets: [BASE] };
const updateTicket = vi.fn();
const undoTicketAssign = vi.fn(() => Promise.resolve(BASE));
const save = (id, p) => { const { comment: _c, comment_internal: _i, ...f } = p; const r = { ...store.tickets[0], ...f }; store.tickets = [r]; return Promise.resolve(r); };
vi.mock('../tasks/TasksContext', () => ({ useTasks: () => ({ ...store, ticketsLoaded: true, tasks: [], projects: [], myEmail: me, nameOf: (e) => e,
  updateTicket, undoTicketAssign, reloadTickets: () => Promise.resolve() }) }));

const { TicketDrawer } = await import('./TicketsView');
const { dialog } = await import('../ui/dialog');
const drafts = await import('./ticketDrafts');

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); await new Promise((r) => setTimeout(r, 0)); });
const open = async (t = {}, props = {}) => {
  store.tickets = [{ ...BASE, ...t }];
  const view = render(<TicketDrawer ticketId="t1" onClose={() => {}} {...props} />);
  await settle();
  return view;
};
const comp = () => screen.getByTestId('ticket-composer');
const words = () => within(comp()).getByTestId('words');
const write = (v) => fireEvent.change(words(), { target: { value: v } });
const inBox = (name) => within(comp()).queryByRole('button', { name });
const press = async (b) => { await act(async () => { fireEvent.click(b); }); await settle(); };
const pickFiles = async (...names) => { fireEvent.change(comp().querySelector('input[type=file]'), { target: { files: names.map((n) => new File(['x'], n, { type: 'text/plain' })) } }); await settle(); };
const finish = async (i, url) => { await act(async () => { uploads[i].ok(url); }); await settle(); };
const draft = () => drafts.getReplyDraft('t1', me);

updateTicket.mockImplementation(save);
afterEach(() => {
  cleanup(); vi.restoreAllMocks(); updateTicket.mockReset(); updateTicket.mockImplementation(save);
  apiMock.addTicketAttachment.mockClear(); undoTicketAssign.mockClear(); uploads.length = 0;
  for (const who of ['agent@example.com', 'elena@example.com', 'kim@example.com']) drafts.clearReplyDraft('t1', who);
  access = DESK; level = 1; me = 'agent@example.com'; store.tickets = [BASE];
});

describe('somebody who is only on the ticket', () => {
  it('a collaborator off the desk replies, and is offered nothing the server refuses', async () => {
    access = NONE; me = 'kim@example.com';
    await open({ watcherIds: ['kim@example.com'] });
    for (const name of [/^Send and Wait/, 'Resolve', 'Internal Note']) expect(inBox(name)).toBeNull();
    const details = within(screen.getByTestId('ticket-details'));
    for (const name of ['Priority', 'Status', 'Type']) expect(details.queryByRole('button', { name })).toBeNull();
    expect(details.getByRole('button', { name: 'Assign this ticket' }).disabled).toBe(true);
    write('<p>It is the same one as last week</p>');
    await press(inBox(/^Send/));
    expect(updateTicket.mock.calls).toEqual([['t1', { comment: '<p>It is the same one as last week</p>', comment_internal: false }]]);
  });

  it('a manager with no desk role is no different', async () => {
    access = { ...NONE, privileged: true }; level = 3; me = 'kim@example.com';
    await open({ status: 'resolved', watcherIds: ['kim@example.com'] });
    expect(within(screen.getByTestId('ticket-details')).queryByRole('button', { name: 'Status' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Confirm Resolution/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reopen' })).toBeNull();
  });

  it('its assignee works it, on the desk or not', async () => {
    access = NONE; me = 'kim@example.com';
    await open({ status: 'in_progress', assigneeId: 'kim@example.com' });
    expect(inBox(/^Send and Wait/)).toBeTruthy();
    expect(inBox('Resolve')).toBeTruthy();
  });
});

describe('an internal note', () => {
  it('kept by someone who may no longer write one is shown with the reason, and cannot be sent', async () => {
    access = NONE; me = 'kim@example.com';
    drafts.setReplyDraft('t1', me, { body: '<p>Vendor quote is 4k</p>', internal: true });
    await open({ watcherIds: [me] });
    expect(words().value).toBe('<p>Vendor quote is 4k</p>');
    expect(within(comp()).getByText(/You can no longer add internal notes on this ticket/)).toBeTruthy();
    expect(inBox('Add Note').disabled).toBe(true);
    fireEvent.keyDown(words(), { key: 'Enter', ctrlKey: true });
    await settle();
    expect(updateTicket).not.toHaveBeenCalled();
    // The reply side is its own, and goes out as a reply.
    fireEvent.click(inBox('Reply'));
    expect(words().value).toBe('');
  });

  it('marks its files and its pasted pictures as the desk\'s; a reply\'s are not', async () => {
    await open();
    fireEvent.click(inBox('Internal Note'));
    await pickFiles('quote.txt');
    await finish(0, 'https://x/quote.txt');
    expect(apiMock.addTicketAttachment).toHaveBeenLastCalledWith('t1', expect.objectContaining({ name: 'quote.txt', internal: true }));
    write('<p>See</p><img src="data:image/png;base64,AAAA">');
    fireEvent.click(inBox('Add Note'));
    await settle();
    await finish(1, 'https://x/note.png');
    expect(apiMock.addTicketAttachment).toHaveBeenLastCalledWith('t1', expect.objectContaining({ url: 'https://x/note.png', internal: true }));
    fireEvent.click(inBox('Reply'));
    await pickFiles('steps.txt');
    await finish(2, 'https://x/steps.txt');
    expect(apiMock.addTicketAttachment.mock.lastCall[1]).not.toHaveProperty('internal');
  });

  it('an upload that ends after the switch was flipped goes to the note and leaves the reply on screen', async () => {
    await open();
    fireEvent.click(inBox('Internal Note'));
    await pickFiles('log.txt');
    fireEvent.click(inBox('Reply'));
    write('<p>Dear Elena</p>');
    await finish(0, 'https://x/log.txt');
    expect(comp().dataset.mode).toBe('reply');
    expect(words().value).toBe('<p>Dear Elena</p>');
    expect(draft().other).toContain('log.txt');
  });
});

describe('nothing is lost', () => {
  it('Send waits for the LAST of several files', async () => {
    await open();
    write('<p>See both</p>');
    await pickFiles('a.txt', 'b.txt');
    await finish(0, 'https://x/a.txt');
    expect(inBox('Send').disabled).toBe(true);
    await finish(1, 'https://x/b.txt');
    expect(inBox('Send').disabled).toBe(false);
    expect(words().value).toMatch(/a\.txt.*b\.txt/);
  });

  it('a picture pasted into Resolve is filed before the ticket is resolved', async () => {
    await open({}, { initialMode: 'resolve' });
    write('<p>Fixed</p><img src="data:image/png;base64,AAAA">');
    fireEvent.click(within(comp()).getAllByRole('button', { name: 'Resolve' }).at(-1));
    await settle();
    expect(updateTicket).not.toHaveBeenCalled();
    await finish(0, 'https://x/fixed.png');
    expect(apiMock.addTicketAttachment).toHaveBeenCalledWith('t1', expect.objectContaining({ url: 'https://x/fixed.png' }));
    expect(updateTicket).toHaveBeenCalledWith('t1', expect.objectContaining({ status: 'resolved', resolutionNote: 'Fixed' }));
    expect(apiMock.addTicketAttachment.mock.invocationCallOrder[0]).toBeLessThan(updateTicket.mock.invocationCallOrder[0]);
  });

  it('a picture that could not be stored stops the resolve and stays in the box', async () => {
    const alert = vi.spyOn(dialog, 'alert').mockImplementation(() => {});
    await open({}, { initialMode: 'resolve' });
    write('<p>Fixed</p><img src="data:image/png;base64,AAAA">');
    fireEvent.click(within(comp()).getAllByRole('button', { name: 'Resolve' }).at(-1));
    await settle();
    await act(async () => { uploads[0].no(new Error('offline')); });
    await settle();
    expect(updateTicket).not.toHaveBeenCalled();
    expect(alert.mock.calls[0][0]).toMatch(/picture could not be stored/);
    expect(words().value).toContain('data:image/png');
  });

  it('a resolution over 2,000 characters says so instead of being cut', async () => {
    await open({}, { initialMode: 'resolve' });
    write(`<p>${'a'.repeat(2001)}</p>`);
    expect(within(comp()).getByText(/holds 2,000 characters and this is 2,001/)).toBeTruthy();
    expect(within(comp()).getAllByRole('button', { name: 'Resolve' }).at(-1).disabled).toBe(true);
  });

  it('Use This Fix is added after the words already written', async () => {
    await open();
    write('<p>Long unsent reply</p>');
    await press(screen.getByText('Use This Fix'));
    expect(words().value).toBe('<p>Long unsent reply</p><p>Replaced the fuser</p>');
  });

  it('a voice note still recording is asked about before the ticket goes', async () => {
    const confirm = vi.spyOn(dialog, 'confirm').mockResolvedValue(false);
    drafts.noteHeld('t1', false, false, true);
    const { confirmSwitchTicket } = await import('./drawerGuard');
    await confirmSwitchTicket();
    expect(confirm.mock.calls[0][0]).toMatch(/voice note is still recording/);
    expect(drafts.leaveQuestion({ voice: true }, 'Close').opts.title).toBe('Discard the Voice Note?');
  });
});

describe('a field on a computer', () => {
  const pick = async (word) => {
    await press(screen.getByRole('button', { name: 'Priority' }));
    await press(screen.getAllByRole('button', { name: word }).filter((b) => b.classList.contains('nx-menu-row')).at(-1));
  };

  it('put back while its first save is on its way ends where it was put, in order', async () => {
    let land;
    updateTicket.mockImplementationOnce((id, p) => new Promise((ok) => { land = () => save(id, p).then(ok); }));
    await open();
    await pick('Urgent');
    await pick('Medium');
    expect(updateTicket).toHaveBeenCalledTimes(1);   // one at a time
    await act(async () => { land(); });
    await settle();
    expect(updateTicket.mock.calls.map((c) => c[1])).toEqual([{ priority: 'urgent' }, { priority: 'medium' }]);
    expect(screen.getByRole('button', { name: 'Priority' }).textContent).toContain('Medium');
  });

  it('the unit is one save when the box is left, spaces kept', async () => {
    await open({ propertyAssetId: 'gst', propertyName: 'GST', propertyUnit: '', assigneeId: 'agent@example.com' });
    await press(screen.getByRole('button', { name: /More Details/ }));
    const unit = screen.getByLabelText('Unit');
    for (const v of ['B', 'Bay', 'Bay ', 'Bay 2']) fireEvent.change(unit, { target: { value: v } });
    expect(unit.value).toBe('Bay 2');
    expect(updateTicket).not.toHaveBeenCalled();
    fireEvent.blur(unit);
    await settle();
    expect(updateTicket.mock.calls).toEqual([['t1', { propertyUnit: 'Bay 2' }]]);
  });

  it('undoing Unassign asks the server to put the person and the status back', async () => {
    const undo = vi.spyOn(dialog, 'undo').mockImplementation(() => {});
    await open({ status: 'in_progress', assigneeId: 'agent@example.com' });
    await press(screen.getByRole('button', { name: /^Assignee:/ }));
    await press(screen.getByRole('button', { name: 'Unassign' }));
    expect(undo).toHaveBeenCalled();
    await undo.mock.calls[0][1]();
    expect(undoTicketAssign).toHaveBeenCalledWith('t1');
    expect(updateTicket).toHaveBeenCalledTimes(1);
  });
});

describe('removing a comment', () => {
  it('is offered on your own, and on everybody\'s only to a manager', async () => {
    await open();
    expect(screen.getAllByRole('button', { name: 'Delete comment' })).toHaveLength(1);
    cleanup(); level = 3;
    await open();
    expect(screen.getAllByRole('button', { name: 'Delete comment' })).toHaveLength(2);
  });
});

describe('an approval waiting on somebody', () => {
  const PENDING = { approvalStatus: 'pending', approverId: 'boss@example.com' };
  it('an Administrator may decide it, a desk supervisor may change who does', async () => {
    level = 4;
    await open(PENDING);
    expect(screen.getByRole('button', { name: /^Approve/ })).toBeTruthy();
    await press(screen.getByRole('button', { name: 'Change Approver' }));
    expect(screen.getByText(/instead of boss@example.com/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Send for Approval' })).toBeTruthy();
    await press(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: /^Approve/ })).toBeTruthy();
  });
  it('nobody decides a request they raised, Administrators included', async () => {
    level = 4; me = 'elena@example.com';
    await open(PENDING);
    expect(screen.queryByRole('button', { name: /^Approve/ })).toBeNull();
    expect(screen.getByText(/You raised it, so somebody else has to decide it/)).toBeTruthy();
  });
  it('nothing is left to decide once the ticket is resolved', async () => {
    level = 4;
    await open({ ...PENDING, status: 'resolved' });
    expect(screen.queryByRole('button', { name: /^Approve/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Change Approver' })).toBeNull();
  });
});

describe('rating', () => {
  it('is five radio buttons, for the person who asked only', async () => {
    me = 'elena@example.com'; access = NONE;
    await open({ status: 'closed', assigneeId: 'agent@example.com' });
    const stars = within(screen.getByRole('radiogroup', { name: 'How satisfied are you?' })).getAllByRole('radio');
    expect(stars).toHaveLength(5);
    fireEvent.click(stars[3]);
    await press(screen.getByRole('button', { name: 'Submit Rating' }));
    expect(updateTicket).toHaveBeenCalledWith('t1', { csatRating: 4 });
    cleanup(); me = 'agent@example.com'; access = DESK;
    await open({ status: 'closed', assigneeId: 'agent@example.com' });
    expect(screen.queryByText('How Satisfied Are You?')).toBeNull();
  });
});

describe('a resolved ticket its requester answered', () => {
  it('still has the reply box, and says so under the title', async () => {
    await open({ status: 'resolved', resolvedAt: '2026-12-05T12:00:00Z', assigneeId: 'agent@example.com', needsReply: true,
      latestComment: { authorId: 'elena@example.com', preview: 'Still jams', createdAt: '2026-12-06T12:00:00Z' } });
    expect(screen.getByTestId('ticket-sentence').textContent).toMatch(/replied .*after it was resolved/);
    write('<p>Coming now</p>');
    expect(inBox(/^Send/).disabled).toBe(false);
  });
});
