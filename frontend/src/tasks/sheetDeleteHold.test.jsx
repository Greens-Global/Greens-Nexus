import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, within } from '@testing-library/react';

// Hold to confirm in the open task (12/16/2026; the house rule is Neil's,
// Oct 30 2026): what the server deletes for good - a comment, a file, a
// checklist line - is confirmed by a press and hold, never by a plain click.
// The setup is trashHold.test.jsx's.
const api = vi.hoisted(() => ({
  deleteTaskComment: vi.fn(), deleteTaskAttachment: vi.fn(), deleteTaskAttachmentVersions: vi.fn(),
  getTaskAttachments: vi.fn(), getTaskAttachmentVersions: vi.fn(),
  getTaskChecklist: vi.fn(), deleteTaskChecklistItem: vi.fn(),
}));
vi.mock('../api', () => ({ api: new Proxy({}, { get: (_, k) => api[k] || (() => Promise.resolve([])) }) }));
vi.mock('../components/PersonHoverCard', () => ({ default: ({ children }) => children }));
vi.mock('./TasksContext', () => ({ useTasks: () => ({ myEmail: 'me@x.com', nameOf: (e) => e, applyServerTask: vi.fn(), offerUndo: vi.fn() }) }));

const { useCommentHandlers, AttachmentsTab } = await import('./TaskDetailDrawer');
const { VersionsModal } = await import('./attachmentParts');
const Checklist = (await import('./Checklist')).default;
const { DialogHost } = await import('../ui/dialog');
const { HOLD_RECORD_MS } = await import('../ui/HoldButton');

const press = (el) => fireEvent.pointerDown(el, { button: 0, pointerId: 1 });
const task = { id: 't1', title: 'Fix the pump' };

beforeEach(() => { Object.values(api).forEach((f) => { f.mockReset(); f.mockResolvedValue([]); }); });
afterEach(() => { vi.useRealTimers(); });

describe('Delete Comment', () => {
  function Harness({ reload }) {
    const h = useCommentHandlers(task, vi.fn(), reload);
    return <button type="button" onClick={() => h.onDelete({ id: 'c1' })}>Delete</button>;
  }

  it('is a press and hold: a click on the confirm deletes nothing', async () => {
    const reload = vi.fn();
    render(<><DialogHost /><Harness reload={reload} /></>);
    await act(async () => { fireEvent.click(screen.getByText('Delete')); });
    const dlg = await screen.findByRole('dialog');
    const hold = within(dlg).getByRole('button', { name: 'Delete, press and hold' });
    vi.useFakeTimers();
    press(hold);
    await act(async () => { vi.advanceTimersByTime(200); });
    fireEvent.pointerUp(hold);
    expect(api.deleteTaskComment).not.toHaveBeenCalled();
    press(hold);
    await act(async () => { vi.advanceTimersByTime(HOLD_RECORD_MS); });
    expect(api.deleteTaskComment).toHaveBeenCalledTimes(1);
    expect(api.deleteTaskComment).toHaveBeenCalledWith('c1');
    await act(async () => { vi.advanceTimersByTime(700); });
    expect(reload).toHaveBeenCalled();
  });
});

// A hold in the shared dialog: a short press does nothing, the full hold runs it.
const holdIn = async (dlg, name, spy) => {
  const hold = within(dlg).getByRole('button', { name: `${name}, press and hold` });
  vi.useFakeTimers();
  press(hold);
  await act(async () => { vi.advanceTimersByTime(200); });
  fireEvent.pointerUp(hold);
  await act(async () => { vi.advanceTimersByTime(900); });
  expect(spy).not.toHaveBeenCalled();
  press(hold);
  await act(async () => { vi.advanceTimersByTime(HOLD_RECORD_MS); });
  await act(async () => { vi.advanceTimersByTime(900); });
  vi.useRealTimers();
};

describe('removing a file from a task', () => {
  const row = { id: 'a1', name: 'quote.pdf', url: 'https://x/quote.pdf', size: '2 KB', kind: 'other', addedBy: 'me@x.com' };

  it('Remove is a press and hold', async () => {
    api.getTaskAttachments.mockResolvedValue([row]);
    api.deleteTaskAttachment.mockResolvedValue({});
    render(<><DialogHost /><AttachmentsTab desk task={{ ...task, attachmentIds: ['a1'] }} refresh={() => {}} /></>);
    const remove = await screen.findByLabelText('Remove quote.pdf');
    await act(async () => { fireEvent.click(remove); });
    await holdIn(await screen.findByRole('dialog'), 'Remove', api.deleteTaskAttachment);
    expect(api.deleteTaskAttachment).toHaveBeenCalledTimes(1);
    expect(api.deleteTaskAttachment).toHaveBeenCalledWith('a1');
  });

  it('Delete All Versions is a press and hold', async () => {
    api.getTaskAttachmentVersions.mockResolvedValue([{ ...row, version: 2 }, { ...row, id: 'a0', version: 1 }]);
    api.deleteTaskAttachmentVersions.mockResolvedValue({});
    render(<><DialogHost /><VersionsModal att={row} onClose={() => {}} canRemoveAny myEmail="me@x.com" /></>);
    const all = await screen.findByRole('button', { name: 'Delete All Versions' });
    await act(async () => { fireEvent.click(all); });
    const dlg = (await screen.findAllByRole('dialog')).find((d) => within(d).queryByRole('button', { name: /press and hold/ }));
    expect(dlg).toBeTruthy();
    await holdIn(dlg, 'Delete All Versions', api.deleteTaskAttachmentVersions);
    expect(api.deleteTaskAttachmentVersions).toHaveBeenCalledWith('a1');
  });
});

describe('removing a checklist line', () => {
  it('asks with a press and hold - one stray click on the X removes nothing', async () => {
    api.getTaskChecklist.mockResolvedValue([{ id: 'i1', title: 'Call the vendor', done: false }, { id: 'i2', title: 'Keep', done: false }]);
    api.deleteTaskChecklistItem.mockResolvedValue({ task: { id: 't1', checklistTotal: 1, checklistDone: 0 } });
    render(<><DialogHost /><Checklist task={{ id: 't1', checklistTotal: 2, checklistDone: 0 }} /></>);
    await screen.findByText('Call the vendor');
    await act(async () => { fireEvent.click(screen.getAllByLabelText('Remove item')[0]); });
    expect(api.deleteTaskChecklistItem).not.toHaveBeenCalled();
    expect(screen.getByText('Call the vendor')).toBeTruthy();
    const dlg = await screen.findByRole('dialog');
    expect(dlg.textContent).toContain('Call the vendor');
    await holdIn(dlg, 'Remove', api.deleteTaskChecklistItem);
    expect(api.deleteTaskChecklistItem).toHaveBeenCalledTimes(1);
    expect(api.deleteTaskChecklistItem).toHaveBeenCalledWith('i1');
    expect(screen.queryByText('Call the vendor')).toBeNull();
    expect(screen.getByText('Keep')).toBeTruthy();
  });
});
