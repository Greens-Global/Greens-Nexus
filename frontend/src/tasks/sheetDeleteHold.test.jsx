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

const { useCommentHandlers } = await import('./TaskDetailDrawer');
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
