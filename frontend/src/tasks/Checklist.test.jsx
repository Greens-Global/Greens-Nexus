import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';

// The checklist inside a task (Oct 2026): loads its lines, adds one or a
// pasted list, ticks, and hands the returned task back to the store so the
// list rows' counters move.

const calls = { read: vi.fn(), add: vi.fn(), update: vi.fn(), del: vi.fn(), order: vi.fn() };
let serverItems = [];
vi.mock('../api', () => ({
  api: {
    getTaskChecklist: (...args) => calls.read(...args) ?? Promise.resolve(serverItems),
    addTaskChecklistItems: (...a) => calls.add(...a),
    updateTaskChecklistItem: (...a) => calls.update(...a),
    deleteTaskChecklistItem: (...a) => calls.del(...a),
    reorderTaskChecklist: (...a) => calls.order(...a),
    getPeopleDirectory: () => Promise.resolve([]),
    getPersonPhotos: () => Promise.resolve({}),
  },
}));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ can: () => false, myGrantedModules: new Set() }) }));
const applyServerTask = vi.fn();
const convertChecklistItem = vi.fn();
const offerUndo = vi.fn();
vi.mock('./TasksContext', () => ({
  useTasks: () => ({
    applyServerTask, convertChecklistItem, offerUndo,
    myEmail: 'reader@greensglobal.com',
    nameOf: (e) => ({ 'reader@greensglobal.com': 'Rita Reader' }[e] || e),
  }),
}));

const Checklist = (await import('./Checklist')).default;
const { itemsFromPaste } = await import('./lib');

const task = { id: 't1', checklistTotal: 0, checklistDone: 0 };

describe('Checklist', () => {
  beforeEach(() => {
    serverItems = [];
    Object.values(calls).forEach((f) => f.mockReset());
    applyServerTask.mockReset();
    convertChecklistItem.mockReset();
    offerUndo.mockReset();
  });

  it('adds a line on Enter and hands the task back to the store', async () => {
    calls.add.mockResolvedValue({ items: [{ id: 'i1', title: 'Call the vendor', done: false }], task: { id: 't1', checklistTotal: 1, checklistDone: 0 } });
    render(<Checklist task={task} />);
    const box = await screen.findByLabelText('Add checklist item');
    fireEvent.change(box, { target: { value: 'Call the vendor' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await screen.findByText('Call the vendor');
    expect(calls.add).toHaveBeenCalledWith('t1', { title: 'Call the vendor' });
    expect(applyServerTask).toHaveBeenCalledWith(expect.objectContaining({ checklistTotal: 1 }));
    expect(box.value).toBe('');
  });

  it('pastes a list as several lines in one request', async () => {
    calls.add.mockResolvedValue({ items: [{ id: 'a', title: 'One', done: false }, { id: 'b', title: 'Two', done: false }], task });
    render(<Checklist task={task} />);
    const box = await screen.findByLabelText('Add checklist item');
    fireEvent.paste(box, { clipboardData: { getData: () => '- One\n- Two\n' } });
    await screen.findByText('Two');
    expect(calls.add).toHaveBeenCalledWith('t1', { title: '', titles: ['One', 'Two'] });
  });

  it('keeps another saved line when an earlier tick is refused', async () => {
    serverItems = [{ id: 'a', title: 'First' }, { id: 'b', title: 'Second' }];
    let rejectFirst;
    calls.update.mockImplementationOnce(() => new Promise((_, reject) => { rejectFirst = reject; }))
      .mockResolvedValueOnce({ item: { ...serverItems[1], done: true } });
    render(<Checklist task={task} />);
    await screen.findByText('First');
    fireEvent.click(screen.getAllByLabelText('Mark done')[0]);
    expect(screen.getByLabelText('Mark not done')).toBeDisabled();
    fireEvent.click(screen.getByLabelText('Mark done'));
    await act(async () => rejectFirst(new Error('First tick refused')));
    expect(screen.getByText('1/2')).toBeInTheDocument();
    expect(screen.getByText('Second').parentElement.querySelector('[aria-label="Mark not done"]')).toBeTruthy();
  });

  it('reconciles an uncertain write even if another row saves during the refresh', async () => {
    serverItems = [{ id: 'a', title: 'First' }, { id: 'b', title: 'Second' }];
    let finishRefresh;
    let saveSecond;
    calls.update.mockRejectedValueOnce(Object.assign(new Error('Connection lost'), { isNetworkError: true }))
      .mockImplementationOnce(() => new Promise(resolve => { saveSecond = resolve; }));
    render(<Checklist task={task} />);
    await screen.findByText('First');
    calls.read.mockImplementationOnce(() => new Promise(resolve => { finishRefresh = resolve; }));
    fireEvent.click(screen.getAllByLabelText('Mark done')[0]);
    await screen.findByText('Connection lost');
    fireEvent.click(screen.getAllByLabelText('Mark done')[1]);
    serverItems = serverItems.map(item => ({ ...item, done: true }));
    await act(async () => saveSecond({ item: serverItems[1] }));
    await act(async () => finishRefresh([{ id: 'a', title: 'Stale response' }]));
    expect(screen.getByText('2/2')).toBeInTheDocument();
    expect(screen.queryByText('Stale response')).toBeNull();
  });

  it('restores confirmed order after a failed move and allows another move', async () => {
    serverItems = [{ id: 'a', title: 'First' }, { id: 'b', title: 'Second' }];
    calls.order.mockRejectedValueOnce(new Error('Move refused')).mockResolvedValueOnce([...serverItems].reverse());
    render(<Checklist task={task} />);
    await screen.findByText('First');
    const move = () => fireEvent.keyDown(screen.getAllByLabelText('Drag to reorder checklist item')[0], { key: 'ArrowDown' });
    const titles = () => screen.getAllByTitle('Click to rename').map(el => el.textContent);
    const grip = screen.getAllByLabelText('Drag to reorder checklist item')[0];
    grip.focus();
    move();
    await screen.findByText('Move refused');
    expect(grip).toHaveFocus();
    expect(titles()).toEqual(['First', 'Second']);
    await act(async () => move());
    expect(titles()).toEqual(['Second', 'First']);
  });

  it('distinguishes read failure, cached rows and an empty replacement task', async () => {
    calls.read.mockRejectedValueOnce(new Error('offline'));
    serverItems = [{ id: 'a', title: 'Confirmed step' }];
    const { rerender } = render(<Checklist task={task} canEdit={false} />);
    fireEvent.click(await screen.findByText('Retry'));
    await screen.findByText('Confirmed step');
    calls.read.mockRejectedValueOnce(new Error('offline'));
    rerender(<Checklist task={{ ...task, checklistTotal: 1 }} canEdit={false} />);
    await screen.findByText('Retry');
    expect(screen.getByText('Confirmed step')).toBeInTheDocument();
    serverItems = [];
    rerender(<Checklist task={{ id: 'another' }} canEdit={false} />);
    expect(screen.queryByText('Confirmed step')).toBeNull();
    await screen.findByText('No checklist on this task.');
  });

  it('ticks a line optimistically and shows progress', async () => {
    serverItems = [{ id: 'i1', title: 'Step', done: false }, { id: 'i2', title: 'Other', done: true }];
    calls.update.mockResolvedValue({ item: { id: 'i1', title: 'Step', done: true, doneBy: 'reader@greensglobal.com' }, task: { id: 't1', checklistTotal: 2, checklistDone: 2 } });
    render(<Checklist task={task} />);
    await screen.findByText('Step');
    expect(screen.getByText('1/2')).toBeInTheDocument();
    fireEvent.click(screen.getAllByLabelText('Mark done')[0]);
    await waitFor(() => expect(calls.update).toHaveBeenCalledWith('i1', { done: true }));
    await screen.findByText('2/2');
    expect(applyServerTask).toHaveBeenCalledWith(expect.objectContaining({ checklistDone: 2 }));
  });

  it('a reader only ticks the line that names them', async () => {
    serverItems = [{ id: 'mine', title: 'Mine', done: false, assigneeId: 'reader@greensglobal.com' }, { id: 'theirs', title: 'Theirs', done: false }];
    render(<Checklist task={task} canEdit={false} />);
    await screen.findByText('Mine');
    const ticks = screen.getAllByLabelText('Mark done');
    expect(ticks[0]).not.toBeDisabled();
    expect(ticks[1]).toBeDisabled();
    expect(screen.queryByLabelText('Add checklist item')).toBeNull();
  });

  it('reverts a tick the server refused', async () => {
    serverItems = [{ id: 'i1', title: 'Step', done: false }];
    calls.update.mockRejectedValue(new Error('403'));
    render(<Checklist task={task} />);
    await screen.findByText('Step');
    fireEvent.click(screen.getByLabelText('Mark done'));
    await screen.findByText('403');
    expect(screen.getByLabelText('Mark done')).toBeInTheDocument();
  });
});

// A list that did not save is not lost (12/16/2026): the box was emptied
// before the server answered, and "Try again" had nothing to try again with.
describe('a checklist add the server did not take', () => {
  beforeEach(() => { serverItems = []; Object.values(calls).forEach((f) => f.mockReset()); });

  it('keeps the pasted lines behind Try Again, and adds them when it works', async () => {
    calls.add.mockRejectedValueOnce(new Error('Failed to fetch'))
      .mockResolvedValueOnce({ items: [{ id: 'a', title: 'One', done: false }, { id: 'b', title: 'Two', done: false }], task });
    render(<Checklist task={task} />);
    const box = await screen.findByLabelText('Add checklist item');
    fireEvent.paste(box, { clipboardData: { getData: () => '- One\n- Two\n' } });
    const again = await screen.findByRole('button', { name: 'Try Again' });
    expect(screen.getByRole('alert').textContent).toContain('2 items were not added');
    expect(screen.getByRole('alert').textContent).toContain('Failed to fetch');
    fireEvent.click(again);
    await screen.findByText('Two');
    expect(calls.add).toHaveBeenLastCalledWith('t1', { title: '', titles: ['One', 'Two'] });
    expect(screen.queryByRole('button', { name: 'Try Again' })).toBeNull();
  });

  it('Try Again leaves alone what was typed in the box since', async () => {
    calls.add.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ items: [{ id: 'a', title: 'First', done: false }], task });
    render(<Checklist task={task} />);
    const box = await screen.findByLabelText('Add checklist item');
    fireEvent.change(box, { target: { value: 'First' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    const again = await screen.findByRole('button', { name: 'Try Again' });
    fireEvent.change(box, { target: { value: 'Second, half typed' } });
    fireEvent.click(again);
    await screen.findByText('First');
    expect(calls.add).toHaveBeenLastCalledWith('t1', { title: 'First' });
    expect(box.value).toBe('Second, half typed');
    fireEvent.change(box, { target: { value: '' } });
  });
});

// Convert to Subtask (Oct 22 2026): an editor's "..." menu on a line turns it
// into a subtask; the line goes, a toast says so with Open.
describe('Convert to Subtask', () => {
  beforeEach(() => {
    serverItems = [];
    convertChecklistItem.mockReset();
    offerUndo.mockReset();
  });

  const openMenu = async (title) => {
    fireEvent.click(await screen.findByLabelText(`Actions for ${title}`));
    return screen.findByRole('menuitem', { name: /Convert to Subtask/ });
  };

  it('is offered only to people who may convert', async () => {
    serverItems = [{ id: 'i1', title: 'Call the vendor', done: false }];
    const { unmount } = render(<Checklist task={task} />);
    await screen.findByText('Call the vendor');
    expect(screen.queryByLabelText('Actions for Call the vendor')).toBeNull();     // canConvert off by default
    unmount();
    render(<Checklist task={task} canEdit={false} canConvert />);
    await screen.findByText('Call the vendor');
    expect(screen.queryByLabelText('Actions for Call the vendor')).toBeNull();     // a reader: never
  });

  it('removes the line and offers Open on the new subtask', async () => {
    serverItems = [{ id: 'i1', title: 'Call the vendor', done: false }, { id: 'i2', title: 'Keep', done: false }];
    convertChecklistItem.mockResolvedValue({ subtask: { id: 's9', title: 'Call the vendor' }, task: { id: 't1', checklistTotal: 1 } });
    const onOpenTask = vi.fn();
    render(<Checklist task={task} canConvert onOpenTask={onOpenTask} />);
    const item = await openMenu('Call the vendor');
    await act(async () => { fireEvent.click(item); });
    expect(convertChecklistItem).toHaveBeenCalledWith('i1');
    expect(screen.queryByText('Call the vendor')).toBeNull();
    expect(screen.getByText('Keep')).toBeInTheDocument();
    expect(offerUndo).toHaveBeenCalledWith('Converted to a subtask', expect.any(Function), 'Open');
    offerUndo.mock.calls[0][1]();
    expect(onOpenTask).toHaveBeenCalledWith('s9');
  });

  it('a line already gone stays gone and says so; any other refusal puts it back', async () => {
    serverItems = [{ id: 'i1', title: 'Call the vendor', done: false }];
    convertChecklistItem.mockRejectedValue(Object.assign(new Error('That checklist item is no longer there.'), { status: 409 }));
    const { unmount } = render(<Checklist task={task} canConvert />);
    const convertItem = await openMenu('Call the vendor');
    await act(async () => { fireEvent.click(convertItem); });
    expect(await screen.findByText('That checklist item is no longer there.')).toBeInTheDocument();
    expect(screen.queryByText('Call the vendor')).toBeNull();
    unmount();

    convertChecklistItem.mockRejectedValue(Object.assign(new Error('This is an HR checklist task.'), { status: 422 }));
    render(<Checklist task={task} canConvert />);
    const again = await openMenu('Call the vendor');
    await act(async () => { fireEvent.click(again); });
    expect(await screen.findByText('This is an HR checklist task.')).toBeInTheDocument();
    expect(screen.getByText('Call the vendor')).toBeInTheDocument();
    expect(offerUndo).not.toHaveBeenCalled();
  });
});

describe('itemsFromPaste', () => {
  it('splits bullets, numbers and boxes; leaves a single line alone', () => {
    expect(itemsFromPaste('1. First\n2) Second\n[ ] Third\n• Fourth\n\n')).toEqual(['First', 'Second', 'Third', 'Fourth']);
    expect(itemsFromPaste('- [ ] Call vendor\n- [x] Send invoice')).toEqual(['Call vendor', 'Send invoice']);
    expect(itemsFromPaste('just one line')).toBeNull();
  });
});
