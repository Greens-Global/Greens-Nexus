import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act, waitFor, within } from '@testing-library/react';

// The ticket screen on a computer (Neil, 12/05/2026) - render smoke and the
// rules that are easy to break:
//   - the conversation comes first, the details sit beside it, no tabs, no Done
//   - ONE reply box with three modes (Reply / Internal Note / Resolve)
//   - Send keeps the ticket open; Send and Wait posts the reply and THEN sets
//     Waiting for User, in that order, and says so in one quiet line
//   - a field saves the moment it changes
//   - "New since you last looked" comes from `seenAt`, and only when it is known
//   - the ticket is marked seen on open and on a new comment, never under Act As
//   - `initialMode`, `nextTicket` / `onOpenNext`, the R / N / E keys, Use This Fix

vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ instance: {}, accounts: [] }) }));
let role = {};
vi.mock('../contexts/RoleContext', async (importOriginal) => ({
  ...(await importOriginal()),
  useRole: () => ({ isExternal: false, can: () => true, myLevel: 3, canAccessModule: () => true,
    myGrantedModules: new Set(), myEmail: 'agent@example.com', ...role }),
}));
const COMMENTS = [
  { id: 'c1', authorId: 'agent@example.com', body: '<p>Looking into it</p>', createdAt: '2026-12-03T15:00:00Z', internal: false },
  { id: 'c2', authorId: 'elena@example.com', body: '<p>Still jams on tray 2</p>', createdAt: '2026-12-04T15:00:00Z', internal: false },
];
const apiMock = {
  getTicketComments: vi.fn(() => Promise.resolve(COMMENTS)),
  getTicketActivity: vi.fn(() => Promise.resolve([
    { id: 'a1', type: 'assigned', actorId: 'agent@example.com', detail: 'assigned to agent@example.com', at: '2026-12-03T14:55:00Z' },
    { id: 'a2', type: 'attachment_added', actorId: 'agent@example.com', detail: 'added a file', at: '2026-12-03T14:56:00Z' },
  ])),
  markTicketSeen: vi.fn(() => Promise.resolve({ seenAt: '2026-12-05T12:00:00Z' })),
  getTicketContext: vi.fn(() => Promise.resolve({ otherOpen: [], yearCount: 0, solvedBefore: null })),
  getPeopleDirectory: vi.fn(() => Promise.resolve([{ email: 'elena@example.com', name: 'Elena Park', title: 'Property Manager' }])),
};
vi.mock('../api', () => ({
  api: new Proxy({}, { get: (_, k) => apiMock[k] || (() => Promise.resolve([])) }),
}));
vi.mock('./ticketAccess', () => ({ useTicketAccess: () => ({ canDelete: true, privileged: true, canWorkQueue: true, canReadInternal: true, onDesk: true }) }));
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
  id: 't1', code: '000003', subject: 'Printer jam on floor 2', description: '<p>It jams every morning</p>',
  status: 'in_progress', priority: 'medium', type: 'incident',
  requesterId: 'elena@example.com', assigneeId: 'agent@example.com', approvalStatus: 'none', typeFields: {},
  createdAt: '2026-12-03T14:50:00Z', modifiedAt: '2026-12-04T15:00:00Z', lastCommentAt: '2026-12-04T15:00:00Z',
  seenAt: '2026-12-04T09:00:00Z', followUpAt: '', handoffNote: '',
};
const NAMES = { 'elena@example.com': 'Elena Park', 'agent@example.com': 'Ava Agent' };
const store = { tickets: [BASE], ticketsLoaded: true };
// The store's own behavior: the saved row replaces the one on screen. A move
// into Waiting for User comes back with the day the server picked.
const updateTicket = vi.fn((id, p) => {
  const { comment, ...fields } = p;
  delete fields.comment_internal;
  const row = { ...store.tickets[0], ...fields,
    ...(comment ? { lastCommentAt: '2026-12-05T12:01:00Z' } : {}),
    ...(p.status === 'waiting_user' ? { followUpAt: '2026-12-08T17:00:00Z' } : {}) };
  store.tickets = [row];
  return Promise.resolve(row);
});
vi.mock('../tasks/TasksContext', () => ({
  useTasks: () => ({ ...store, tasks: [], projects: [], myEmail: 'agent@example.com',
    nameOf: (e) => NAMES[e] || e, updateTicket, deleteTicket: vi.fn(() => Promise.resolve()),
    escalateTicket: vi.fn(() => Promise.resolve()), refresh: vi.fn(), reloadTickets: vi.fn(() => Promise.resolve()) }),
}));

const { TicketDrawer } = await import('./TicketsView');
const { dialog } = await import('../ui/dialog');

afterEach(() => {
  cleanup(); vi.restoreAllMocks();
  updateTicket.mockClear();
  Object.values(apiMock).forEach((f) => f.mockClear());
  apiMock.getTicketContext.mockImplementation(() => Promise.resolve({ otherOpen: [], yearCount: 0, solvedBefore: null }));
  store.tickets = [BASE]; role = {};
});

const composer = () => screen.getByTestId('ticket-composer');
const box = () => within(composer()).getByRole('textbox');
const type = (words) => fireEvent.change(box(), { target: { value: words } });
const modeButton = (name) => within(composer()).getByRole('button', { name });
// The task sheet's own menu (MenuSelect): open the field, pick the word.
const pick = async (field, word) => {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: field })); });
  const rows = screen.getAllByRole('button', { name: word }).filter((b) => b.classList.contains('nx-menu-row'));
  await act(async () => { fireEvent.click(rows[rows.length - 1]); });
};
const shows = (field) => screen.getByRole('button', { name: field }).textContent;
const open = async (props = {}) => {
  const onClose = vi.fn();
  const view = render(<TicketDrawer ticketId="t1" onClose={onClose} {...props} />);
  await screen.findByText('Still jams on tray 2');
  return { onClose, ...view };
};

describe('the ticket screen on a computer', () => {
  it('renders the header, the thread, the reply box and the details - no tabs, no Done', async () => {
    await open();
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByText('Ticket #3')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Printer jam on floor 2' })).toBeTruthy();
    expect(screen.getByTestId('ticket-sentence').textContent).toMatch(/Elena/);
    // The request is the first message; an assignment is one quiet line; a
    // row that is not about the conversation stays in Activity.
    const thread = screen.getByTestId('ticket-thread');
    expect(thread.textContent).toContain('It jams every morning');
    expect(thread.textContent).toContain('You took this');
    expect(thread.textContent).not.toContain('added a file');
    expect(composer()).toBeTruthy();
    const details = screen.getByTestId('ticket-details');
    expect(within(details).getByText('Status')).toBeTruthy();
    expect(within(details).getByText('Priority')).toBeTruthy();
    expect(within(details).getByText('Assignee')).toBeTruthy();
    expect(screen.getByTestId('ticket-requester').textContent).toContain('Elena Park');
    expect(await within(screen.getByTestId('ticket-requester')).findByText('Property Manager')).toBeTruthy();
    for (const tab of ['Overview', 'Conversation', 'Attachments', 'Activity']) {
      expect(screen.queryByRole('button', { name: tab })).toBeNull();
      expect(screen.queryByRole('tab', { name: tab })).toBeNull();
    }
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
    expect(screen.queryByText('Unsaved Changes')).toBeNull();
  });

  it('has one reply box with three modes', async () => {
    await open();
    expect(composer().getAttribute('data-mode')).toBe('reply');
    expect(modeButton('Reply').getAttribute('aria-pressed')).toBe('true');
    expect(composer().textContent).toContain('To Elena Park');
    expect(screen.getByLabelText('Reply to Elena…')).toBeTruthy();
    expect(within(composer()).getByRole('button', { name: 'Send' })).toBeTruthy();
    expect(within(composer()).getByRole('button', { name: 'Send and Wait' })).toBeTruthy();

    fireEvent.click(modeButton('Internal Note'));
    expect(composer().getAttribute('data-mode')).toBe('note');
    expect(composer().textContent).toContain('Only the desk sees this');
    expect(within(composer()).getByRole('button', { name: 'Add Note' })).toBeTruthy();
    expect(within(composer()).queryByRole('button', { name: 'Send' })).toBeNull();
    expect(within(composer()).queryByRole('button', { name: 'Send and Wait' })).toBeNull();

    fireEvent.click(modeButton('Resolve'));
    expect(composer().getAttribute('data-mode')).toBe('resolve');
    expect(composer().textContent).toContain('Elena sees this as the resolution');
    expect(within(composer()).getAllByRole('button', { name: 'Resolve' }).length).toBe(2);   // the mode and its button
    expect(within(composer()).queryByRole('button', { name: 'Send' })).toBeNull();
  });

  it('Send posts the reply and keeps the ticket open', async () => {
    const { onClose } = await open();
    type('<p>Try tray 1 for now</p>');
    await act(async () => { fireEvent.click(within(composer()).getByRole('button', { name: 'Send' })); });
    expect(updateTicket).toHaveBeenCalledTimes(1);
    expect(updateTicket).toHaveBeenCalledWith('t1', { comment: '<p>Try tray 1 for now</p>', comment_internal: false });
    expect(onClose).not.toHaveBeenCalled();
    expect(box().value).toBe('');
    expect(screen.queryByTestId('ticket-sent-line')).toBeNull();
    expect(shows('Status')).toBe('In Progress');   // Send never moves the status
  });

  it('Send does nothing with an empty box', async () => {
    await open();
    const send = within(composer()).getByRole('button', { name: 'Send' });
    expect(send.disabled).toBe(true);
    expect(within(composer()).getByRole('button', { name: 'Send and Wait' }).disabled).toBe(true);
    fireEvent.keyDown(box(), { key: 'Enter', ctrlKey: true });
    expect(updateTicket).not.toHaveBeenCalled();
  });

  it('Send and Wait posts the reply, then sets Waiting for User, and says when it comes back', async () => {
    const onOpenNext = vi.fn();
    const { onClose } = await open({ nextTicket: { id: 't2', subject: 'VPN down' }, onOpenNext });
    type('<p>Can you send a photo of the tray?</p>');
    await act(async () => { fireEvent.click(within(composer()).getByRole('button', { name: 'Send and Wait' })); });
    expect(updateTicket).toHaveBeenCalledTimes(2);
    expect(updateTicket.mock.calls[0]).toEqual(['t1', { comment: '<p>Can you send a photo of the tray?</p>', comment_internal: false }]);
    expect(updateTicket.mock.calls[1]).toEqual(['t1', { status: 'waiting_user' }]);
    expect(onClose).not.toHaveBeenCalled();
    const line = await screen.findByTestId('ticket-sent-line');
    expect(line.textContent).toContain('Sent. Waiting for Elena.');
    expect(line.textContent).toContain('If there is no answer by Tuesday, 12/08/2026, this comes back to Your Move.');
    expect(within(line).getByRole('button', { name: 'Change' })).toBeTruthy();
    // The next ticket in the caller's Your Move, one click (or the ] key) away.
    expect(line.textContent).toContain('Next in Your Move');
    fireEvent.click(within(line).getByRole('button', { name: 'VPN down' }));
    expect(onOpenNext).toHaveBeenCalledWith('t2');
  });

  it('when the reply went out but the status did not move, it says exactly that', async () => {
    const told = vi.spyOn(dialog, 'alert').mockResolvedValue(undefined);
    await open();
    updateTicket.mockImplementationOnce((id, p) => Promise.resolve({ ...BASE, ...p }))
      .mockImplementationOnce(() => Promise.reject(new Error('Not allowed')));
    type('<p>Any luck?</p>');
    await act(async () => { fireEvent.click(within(composer()).getByRole('button', { name: 'Send and Wait' })); });
    expect(updateTicket).toHaveBeenCalledTimes(2);
    expect(told).toHaveBeenCalledWith(expect.stringMatching(/reply was sent.*Waiting for User.*Not allowed/), expect.anything());
    expect(screen.queryByTestId('ticket-sent-line')).toBeNull();
    expect(box().value).toBe('');   // the reply is not left in the box to be sent twice
  });

  it('Ctrl+Enter sends, Ctrl+Shift+Enter sends and waits', async () => {
    await open();
    type('<p>One</p>');
    await act(async () => { fireEvent.keyDown(box(), { key: 'Enter', ctrlKey: true }); });
    expect(updateTicket.mock.calls).toEqual([['t1', { comment: '<p>One</p>', comment_internal: false }]]);
    updateTicket.mockClear();
    type('<p>Two</p>');
    await act(async () => { fireEvent.keyDown(box(), { key: 'Enter', ctrlKey: true, shiftKey: true }); });
    expect(updateTicket.mock.calls).toEqual([
      ['t1', { comment: '<p>Two</p>', comment_internal: false }],
      ['t1', { status: 'waiting_user' }],
    ]);
  });

  it('Add Note posts an internal note', async () => {
    const { onClose } = await open();
    fireEvent.click(modeButton('Internal Note'));
    type('<p>Ordered a new roller</p>');
    await act(async () => { fireEvent.click(within(composer()).getByRole('button', { name: 'Add Note' })); });
    expect(updateTicket.mock.calls).toEqual([['t1', { comment: '<p>Ordered a new roller</p>', comment_internal: true }]]);
    expect(onClose).not.toHaveBeenCalled();
    expect(composer().getAttribute('data-mode')).toBe('note');   // stays where the person was working
  });

  it('Resolve saves the note, the outcome and the status in one go', async () => {
    const { onClose } = await open({ nextTicket: { id: 't2', subject: 'VPN down' }, onOpenNext: vi.fn() });
    fireEvent.click(modeButton('Resolve'));
    const resolve = () => within(composer()).getAllByRole('button', { name: 'Resolve' }).find((b) => !b.hasAttribute('aria-pressed'));
    expect(resolve().disabled).toBe(true);   // the note is required
    type('<p>Replaced the pickup roller.</p>');
    const outcome = within(composer()).getAllByRole('combobox').find((el) => [...el.options].some((o) => o.value === 'fixed'));
    fireEvent.change(outcome, { target: { value: 'duplicate' } });
    await act(async () => { fireEvent.click(resolve()); });
    expect(updateTicket).toHaveBeenCalledTimes(1);
    expect(updateTicket).toHaveBeenCalledWith('t1', { status: 'resolved', resolution: 'duplicate', resolutionNote: 'Replaced the pickup roller.' });
    expect(onClose).not.toHaveBeenCalled();
    // The ticket now ends with its resolution, and offers the next one.
    const res = await screen.findByTestId('ticket-resolution');
    expect(res.textContent).toContain('Replaced the pickup roller.');
    expect(res.textContent).toContain('Next in Your Move');
    expect(screen.queryByRole('dialog', { name: /Resolve/ })).toBeNull();   // no Resolve sheet on this screen
  });

  it('picking Resolved in Status turns the reply box to Resolve - nothing is saved, no popup', async () => {
    await open();
    await pick('Status', 'Resolved');
    expect(updateTicket).not.toHaveBeenCalled();
    expect(composer().getAttribute('data-mode')).toBe('resolve');
    expect(screen.getAllByRole('dialog').length).toBe(1);   // the ticket itself, nothing over it
  });

  it('a field saves the moment it changes, with Undo', async () => {
    const undo = vi.spyOn(dialog, 'undo').mockImplementation(() => {});
    await open();
    await pick('Priority', 'High');
    expect(updateTicket.mock.calls).toEqual([['t1', { priority: 'high' }]]);
    expect(undo).toHaveBeenCalledWith('Priority set to High.', expect.any(Function));
    updateTicket.mockClear();
    await pick('Status', 'On Hold');
    expect(updateTicket.mock.calls).toEqual([['t1', { status: 'on_hold' }]]);
    expect(undo).toHaveBeenLastCalledWith('Status set to On Hold.', expect.any(Function));
    // Undo puts the old value back with one more save.
    updateTicket.mockClear();
    await act(async () => { undo.mock.calls[1][1](); });
    expect(updateTicket.mock.calls).toEqual([['t1', { status: 'in_progress' }]]);
  });
});

// A note for the desk must never reach the requester because the switch was
// flipped: the note's words and the reply's words are two drafts.
describe('a note and a reply are two drafts', () => {
  const clear = async () => (await import('./ticketDrafts')).clearReplyDraft('t1', 'agent@example.com');
  afterEach(clear);

  it('a note being written does not follow the switch to Reply, and is there on the way back', async () => {
    await open();
    fireEvent.click(modeButton('Internal Note'));
    type('<p>Do not tell them about the recall yet</p>');
    fireEvent.click(modeButton('Reply'));
    expect(box().value).toBe('');
    expect(within(composer()).getByRole('button', { name: 'Send' }).disabled).toBe(true);
    // Ctrl+Enter in Reply sends nothing either.
    await act(async () => { fireEvent.keyDown(box(), { key: 'Enter', ctrlKey: true }); });
    expect(updateTicket).not.toHaveBeenCalled();
    // The mode that holds the words says so.
    expect(modeButton(/^Internal Note.*draft waiting$/)).toBeTruthy();
    fireEvent.click(modeButton(/^Internal Note/));
    expect(box().value).toBe('<p>Do not tell them about the recall yet</p>');
  });

  it('a reply sent while a note waits posts the reply only, and the note is still there', async () => {
    await open();
    fireEvent.click(modeButton('Internal Note'));
    type('<p>Vendor quote is $400</p>');
    fireEvent.click(modeButton('Reply'));
    type('<p>A technician is on the way.</p>');
    await act(async () => { fireEvent.click(within(composer()).getByRole('button', { name: 'Send' })); });
    expect(updateTicket.mock.calls).toEqual([['t1', { comment: '<p>A technician is on the way.</p>', comment_internal: false }]]);
    expect(box().value).toBe('');
    fireEvent.click(modeButton(/^Internal Note/));
    expect(box().value).toBe('<p>Vendor quote is $400</p>');
    await act(async () => { fireEvent.click(within(composer()).getByRole('button', { name: 'Add Note' })); });
    expect(updateTicket.mock.calls[1]).toEqual(['t1', { comment: '<p>Vendor quote is $400</p>', comment_internal: true }]);
  });

  it('Resolve reads the reply\'s words, never the note\'s', async () => {
    await open();
    fireEvent.click(modeButton('Internal Note'));
    type('<p>Internal only</p>');
    fireEvent.click(modeButton('Resolve'));
    expect(box().value).toBe('');
    expect(within(composer()).getAllByRole('button', { name: 'Resolve' }).find((b) => !b.hasAttribute('aria-pressed')).disabled).toBe(true);
  });

  it('both drafts come back with the ticket', async () => {
    const first = await open();
    fireEvent.click(modeButton('Internal Note'));
    type('<p>For the desk</p>');
    fireEvent.click(modeButton('Reply'));
    type('<p>For Elena</p>');
    first.unmount();
    await open();
    expect(composer().getAttribute('data-mode')).toBe('reply');
    expect(box().value).toBe('<p>For Elena</p>');
    fireEvent.click(modeButton(/^Internal Note/));
    expect(box().value).toBe('<p>For the desk</p>');
  });
});

// The ticket's own Assignee field is the list's Assign picker.
describe('handing the ticket over from its Assignee field', () => {
  it('assigns with the optional note in one save, and can take it off its owner', async () => {
    await open();
    const field = screen.getByRole('button', { name: /^Assignee: Ava Agent/ });
    fireEvent.click(field);
    const picker = await screen.findByRole('dialog', { name: 'Assign To' });
    fireEvent.change(within(picker).getByLabelText('A note for the person taking it'), { target: { value: 'Roller is on order, due Tuesday.' } });
    await act(async () => { fireEvent.click(await within(picker).findByRole('option', { name: /Elena Park/ })); });
    expect(updateTicket.mock.calls).toEqual([['t1', { assigneeId: 'elena@example.com', handoffNote: 'Roller is on order, due Tuesday.' }]]);
    expect(screen.queryByRole('dialog', { name: 'Assign To' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Assignee: Elena Park/ }));
    await act(async () => { fireEvent.click(within(await screen.findByRole('dialog', { name: 'Assign To' })).getByRole('button', { name: 'Unassign' })); });
    expect(updateTicket.mock.calls[1]).toEqual(['t1', { assigneeId: '' }]);
    expect(screen.getByRole('button', { name: 'Assign this ticket' })).toBeTruthy();
  });
});

describe('"New since you last looked"', () => {
  it('stands before the first message from somebody else that is newer than seenAt', async () => {
    await open();
    const thread = screen.getByTestId('ticket-thread');
    const mark = within(thread).getByText(/New since you last looked/);
    expect(mark.getAttribute('role')).toBe('separator');
    // It is before Elena's reply and after the agent's own message.
    const order = thread.textContent;
    expect(order.indexOf('Looking into it')).toBeLessThan(order.indexOf('New since you last looked'));
    expect(order.indexOf('New since you last looked')).toBeLessThan(order.indexOf('Still jams on tray 2'));
  });

  it('is not drawn when everything was seen, or when seenAt is not known', async () => {
    store.tickets = [{ ...BASE, seenAt: '2026-12-04T16:00:00Z' }];
    const first = await open();
    expect(screen.queryByText(/New since you last looked/)).toBeNull();
    first.unmount();
    const older = { ...BASE };
    delete older.seenAt;   // an older server: no field at all
    store.tickets = [older];
    await open();
    expect(screen.queryByText(/New since you last looked/)).toBeNull();
  });

  it('stays where it was while the ticket is open, though opening marks it seen', async () => {
    const view = await open();
    await waitFor(() => expect(apiMock.markTicketSeen).toHaveBeenCalledWith('t1'));
    store.tickets = [{ ...BASE, seenAt: '2026-12-05T12:00:00Z' }];   // the refresh brings the new mark
    view.rerender(<TicketDrawer ticketId="t1" onClose={view.onClose} />);
    expect(screen.getByText(/New since you last looked/)).toBeTruthy();
  });
});

describe('marking the ticket seen', () => {
  it('marks it once on open and again when a new comment arrives', async () => {
    const view = await open();
    await waitFor(() => expect(apiMock.markTicketSeen).toHaveBeenCalledTimes(1));
    expect(apiMock.markTicketSeen).toHaveBeenCalledWith('t1');
    // A re-render with nothing new marks nothing.
    view.rerender(<TicketDrawer ticketId="t1" onClose={view.onClose} />);
    await act(async () => {});
    expect(apiMock.markTicketSeen).toHaveBeenCalledTimes(1);
    store.tickets = [{ ...BASE, lastCommentAt: '2026-12-05T13:00:00Z' }];
    view.rerender(<TicketDrawer ticketId="t1" onClose={view.onClose} />);
    await waitFor(() => expect(apiMock.markTicketSeen).toHaveBeenCalledTimes(2));
  });

  it('never under Act As', async () => {
    role = { realEmail: 'admin@example.com', actingAs: { targetEmail: 'agent@example.com' } };
    await open();
    await act(async () => {});
    expect(apiMock.markTicketSeen).not.toHaveBeenCalled();
  });
});

describe('initialMode, nextTicket and onOpenNext', () => {
  it('starts the reply box in the mode asked for, with the cursor in it', async () => {
    await open({ initialMode: 'note' });
    expect(composer().getAttribute('data-mode')).toBe('note');
    await waitFor(() => expect(document.activeElement).toBe(box()));
    expect(updateTicket).not.toHaveBeenCalled();
  });

  it('"resolve" opens on Resolve; "wait" is Reply with the cursor in the box, and sends nothing', async () => {
    const first = await open({ initialMode: 'resolve' });
    expect(composer().getAttribute('data-mode')).toBe('resolve');
    first.unmount();
    await open({ initialMode: 'wait' });
    expect(composer().getAttribute('data-mode')).toBe('reply');
    await waitFor(() => expect(document.activeElement).toBe(box()));
    expect(updateTicket).not.toHaveBeenCalled();
  });

  it('is ignored when the person may not do that', async () => {
    // A finished ticket cannot be resolved again.
    store.tickets = [{ ...BASE, status: 'resolved', resolution: 'fixed', resolutionNote: 'Done.' }];
    await open({ initialMode: 'resolve' });
    expect(composer().getAttribute('data-mode')).toBe('reply');
    expect(within(composer()).queryByRole('button', { name: 'Resolve' })).toBeNull();
  });

  it('picks up a reply written before the ticket was opened (the list\'s nudge)', async () => {
    const { setReplyDraft, clearReplyDraft } = await import('./ticketDrafts');
    setReplyDraft('t1', 'agent@example.com', { body: '<p>Just checking in on this.</p>', internal: false });
    await open({ initialMode: 'reply' });
    expect(box().value).toBe('<p>Just checking in on this.</p>');
    expect(updateTicket).not.toHaveBeenCalled();   // nothing is sent by itself
    clearReplyDraft('t1', 'agent@example.com');
  });

  it('] opens the next ticket in Your Move when the caller gave no onNext', async () => {
    const onOpenNext = vi.fn();
    await open({ nextTicket: { id: 't2', subject: 'VPN down' }, onOpenNext });
    fireEvent.keyDown(document.body, { key: ']' });
    expect(onOpenNext).toHaveBeenCalledWith('t2');
  });
});

describe('the keys', () => {
  it('R, N and E put the cursor in Reply, Internal Note and Resolve - never while typing', async () => {
    await open();
    fireEvent.keyDown(document.body, { key: 'n' });
    expect(composer().getAttribute('data-mode')).toBe('note');
    await waitFor(() => expect(document.activeElement).toBe(box()));
    box().blur();
    fireEvent.keyDown(document.body, { key: 'e' });
    expect(composer().getAttribute('data-mode')).toBe('resolve');
    fireEvent.keyDown(document.body, { key: 'r' });
    expect(composer().getAttribute('data-mode')).toBe('reply');
    // A letter typed in a field is a letter.
    fireEvent.keyDown(box(), { key: 'n' });
    expect(composer().getAttribute('data-mode')).toBe('reply');
    // And Ctrl+R stays the browser's.
    fireEvent.keyDown(document.body, { key: 'e', ctrlKey: true });
    expect(composer().getAttribute('data-mode')).toBe('reply');
  });
});

describe('what the requester has going on, and Solved Before', () => {
  it('lists their other open tickets and how many this year, and stays quiet with nothing to say', async () => {
    apiMock.getTicketContext.mockImplementation(() => Promise.resolve({
      otherOpen: [{ id: 't9', code: '000009', subject: 'Badge reader offline', status: 'open' }], yearCount: 7, solvedBefore: null,
    }));
    const opened = vi.fn();
    window.addEventListener('nexus:open-ticket', opened);
    await open();
    const who = screen.getByTestId('ticket-requester');
    expect(await within(who).findByText(/1 other ticket open with Elena/)).toBeTruthy();
    expect(who.textContent).toContain('7 tickets from Elena this year.');
    fireEvent.click(within(who).getByRole('button', { name: 'Badge reader offline' }));
    expect(opened).toHaveBeenCalledTimes(1);
    expect(opened.mock.calls[0][0].detail).toEqual({ ticketId: 't9' });
    window.removeEventListener('nexus:open-ticket', opened);
    expect(screen.queryByTestId('ticket-solved-before')).toBeNull();
  });

  it('the year line opens the requester\'s tickets in place, newest first - never an Ask HR ticket', async () => {
    apiMock.getTicketContext.mockImplementation(() => Promise.resolve({ otherOpen: [], yearCount: 4, solvedBefore: null }));
    const recent = new Date(Date.now() - 20 * 86400000).toISOString();
    const older = new Date(Date.now() - 90 * 86400000).toISOString();
    const longAgo = new Date(Date.now() - 500 * 86400000).toISOString();
    store.tickets = [BASE,
      { ...BASE, id: 'y1', code: '000101', subject: 'Scanner will not pair', status: 'resolved', createdAt: older },
      { ...BASE, id: 'y2', code: '000102', subject: 'Laptop fan is loud', status: 'in_progress', createdAt: recent },
      { ...BASE, id: 'y3', code: '000103', subject: 'Two years back', status: 'closed', createdAt: longAgo },
      { ...BASE, id: 'y4', code: '000104', subject: 'A private matter', status: 'open', createdAt: recent, confidentialDesk: 'hr' },
      { ...BASE, id: 'y5', code: '000105', subject: 'Somebody else', status: 'open', createdAt: recent, requesterId: 'sam@example.com' },
    ];
    const opened = vi.fn();
    window.addEventListener('nexus:open-ticket', opened);
    await open();
    const year = await screen.findByTestId('ticket-requester-year');
    const line = within(year).getByRole('button', { name: '4 tickets from Elena this year' });
    expect(line.getAttribute('aria-expanded')).toBe('false');
    expect(within(year).queryByText('Laptop fan is loud')).toBeNull();
    fireEvent.click(line);
    const rows = within(year).getAllByRole('button').slice(1).map((b) => b.textContent);
    expect(rows).toEqual(['Laptop fan is loud', 'Scanner will not pair']);
    expect(year.textContent).toMatch(/In Progress, \d{2}\/\d{2}\/\d{4}/);
    expect(year.textContent).toMatch(/Resolved, \d{2}\/\d{2}\/\d{4}/);
    fireEvent.click(within(year).getByRole('button', { name: 'Scanner will not pair' }));
    expect(opened.mock.calls[0][0].detail).toEqual({ ticketId: 'y1' });
    window.removeEventListener('nexus:open-ticket', opened);
  });

  it('Use This Fix puts the old fix in the reply box in Resolve mode - it never sends', async () => {
    apiMock.getTicketContext.mockImplementation(() => Promise.resolve({
      otherOpen: [], yearCount: 0,
      solvedBefore: { id: 't412', code: '000412', subject: 'Printer jams on tray 2', resolvedAt: '2026-10-14T18:00:00Z',
        resolvedById: 'jordan@example.com', resolvedByName: 'Jordan Blake', resolutionNote: 'Replaced the pickup roller.' },
    }));
    await open();
    const solved = await screen.findByTestId('ticket-solved-before');
    expect(solved.textContent).toContain('Solved Before');
    expect(solved.textContent).toContain('#412, resolved 10/14/2026 by Jordan Blake');
    await act(async () => { fireEvent.click(within(solved).getByRole('button', { name: 'Use This Fix' })); });
    expect(composer().getAttribute('data-mode')).toBe('resolve');
    expect(box().value).toContain('Replaced the pickup roller.');
    expect(updateTicket).not.toHaveBeenCalled();
  });

  it('draws nothing extra when the server has no context to give (an older API)', async () => {
    apiMock.getTicketContext.mockImplementation(() => Promise.reject(new Error('Not Found')));
    await open();
    await act(async () => {});
    expect(screen.getByTestId('ticket-requester').textContent).not.toMatch(/this year|other ticket/);
    expect(screen.queryByTestId('ticket-solved-before')).toBeNull();
  });
});

describe('the header menu and More Details', () => {
  it('"..." holds Copy Link, Escalate and Delete (a hold) - there is no footer row', async () => {
    const copied = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: copied }, configurable: true });
    await open();
    expect(screen.queryByRole('button', { name: /^Escalate/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'More Actions' }));
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByText('Escalate')).toBeTruthy();
    expect(within(menu).getByRole('button', { name: /Delete/ })).toBeTruthy();
    await act(async () => { fireEvent.click(within(menu).getByText('Copy Link')); });
    expect(copied).toHaveBeenCalledWith(`${window.location.origin}/support?ticket=t1`);
  });

  it('More Details opens what the old Overview held; initialTab="activity" opens it', async () => {
    const first = await open();
    const more = screen.getByRole('button', { name: /More Details/ });
    expect(more.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('ticket-more')).toBeNull();
    fireEvent.click(more);
    const body = screen.getByTestId('ticket-more');
    expect(within(body).getByRole('heading', { name: 'Attachments' })).toBeTruthy();
    expect(within(body).getByRole('heading', { name: 'Activity' })).toBeTruthy();
    first.unmount();
    await open({ initialTab: 'activity' });
    expect(screen.getByRole('button', { name: /More Details/ }).getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('ticket-more')).toBeTruthy();
  });
});

describe('the side pane (inline)', () => {
  it('is the same screen, not a dialog', async () => {
    await open({ inline: true });
    expect(screen.queryByRole('dialog')).toBeNull();
    const pane = screen.getByTestId('ticket-drawer');
    expect(pane.getAttribute('data-layout')).toBe('desk');
    expect(within(pane).getByTestId('ticket-thread')).toBeTruthy();
    expect(within(pane).getByTestId('ticket-composer')).toBeTruthy();
    expect(within(pane).getByTestId('ticket-details')).toBeTruthy();
    expect(within(pane).getByTestId('ticket-sentence')).toBeTruthy();
  });
});

describe('ticket reply and resolution regressions', () => {
  it('keeps a screenshot-only draft after a rejected save and clears it on success', async () => {
    vi.spyOn(dialog, 'alert').mockResolvedValue(undefined);
    await open();
    const body = '<p><img src="/files/view/example.jpg"></p>';
    type(body);
    updateTicket.mockRejectedValueOnce(new Error('Save failed'));
    await act(async () => fireEvent.click(modeButton('Send')));
    expect(box().value).toBe(body);
    await act(async () => fireEvent.click(modeButton('Send')));
    expect(updateTicket).toHaveBeenLastCalledWith('t1', { comment: body, comment_internal: false });
    expect(box().value).toBe('');
  });

  it.each([false, true])('sends only edited vendor details when resolving (pick replacement: %s)', async (replace) => {
    store.tickets = [{ ...BASE, propertyAssetId: 'site', maintenanceVendor: 'Acme', maintenanceVendorId: 'ACME' }];
    apiMock.vendorBookMe = vi.fn().mockResolvedValue({ mayPick: true });
    apiMock.findVendors = vi.fn().mockResolvedValue({ vendors: [{ id: 'NEW', name: 'New Plumbing' }] });
    await open();
    fireEvent.click(modeButton('Resolve'));
    fireEvent.change(composer().querySelector('textarea'), { target: { value: 'Repaired the latch.' } });
    if (replace) {
      fireEvent.change(within(composer()).getByLabelText('Vendor'), { target: { value: 'New' } });
      fireEvent.click(await within(composer()).findByText('New Plumbing'));
    }
    const action = within(composer()).getAllByRole('button', { name: 'Resolve' }).find(b => !b.hasAttribute('aria-pressed'));
    await act(async () => fireEvent.click(action));
    const patch = updateTicket.mock.calls.at(-1)[1];
    if (replace) expect(patch).toMatchObject({ maintenanceVendor: 'New Plumbing', maintenanceVendorId: 'NEW' });
    else {
      expect(patch).not.toHaveProperty('maintenanceVendor');
      expect(patch).not.toHaveProperty('maintenanceVendorId');
    }
  });

  it('ignores a superseded conversation read after a live update', async () => {
    let finishOld;
    apiMock.getTicketComments.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }));
    const props = { ticketId: 't1', onClose: vi.fn() };
    const view = render(<TicketDrawer {...props} />);
    await waitFor(() => expect(finishOld).toBeDefined());
    store.tickets = [{ ...BASE, lastCommentAt: '2026-12-04T15:01:00Z' }];
    view.rerender(<TicketDrawer {...props} />);
    await screen.findByText('Still jams on tray 2');
    await act(async () => finishOld(COMMENTS.slice(0, 1)));
    expect(screen.getByText('Still jams on tray 2')).toBeInTheDocument();
  });

  it('offers attachment retry, preserves known rows, and recognizes a successful empty list', async () => {
    const { TicketAttachments } = await import('./TicketAttachments');
    const file = { id: 'a', name: 'Invoice.pdf', kind: 'file', url: '/files/view/invoice' };
    apiMock.getTicketAttachments = vi.fn().mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce([file]).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([]);
    vi.spyOn(dialog, 'confirm').mockResolvedValue(true);
    render(<TicketAttachments ticketId="t1" ticketType="incident" canDelete={() => true} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    await screen.findByText(file.name);
    fireEvent.mouseEnter(screen.getByTitle('View Invoice.pdf'));
    fireEvent.click(screen.getByRole('button', { name: 'Remove Invoice.pdf' }));
    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(screen.getByText(file.name)).toBeInTheDocument();
    expect(screen.queryByText('No attachments yet.')).toBeNull();
    fireEvent.click(retry);
    await screen.findByText('No attachments yet.');
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
