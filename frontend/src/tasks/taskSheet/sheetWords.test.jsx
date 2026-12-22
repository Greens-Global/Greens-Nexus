import { useState } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';

// The words a person types in an open task belong to that task and are never
// lost (12/22/2026). Each test here failed before its fix.

vi.mock('../../components/PersonHoverCard', () => ({ default: ({ children }) => children }));
const served = vi.hoisted(() => ({}));
vi.mock('../../api', () => ({ api: new Proxy({}, { get: (_, k) => served[k] || (() => Promise.resolve([])) }) }));
vi.mock('../../contexts/RoleContext', () => ({ useRole: () => ({ can: () => false, myGrantedModules: new Set(), canAccessModule: () => false }) }));
const upload = vi.hoisted(() => ({ fn: null }));
vi.mock('../lib', async (orig) => ({ ...(await orig()), uploadTaskAttachment: (...a) => upload.fn(...a) }));
const asked = vi.hoisted(() => ({ alert: null }));
vi.mock('../../ui/dialog', async (orig) => {
  const m = await orig();
  return { ...m, dialog: { ...m.dialog, alert: (...a) => asked.alert(...a), confirm: () => Promise.resolve(true) } };
});
let state;
vi.mock('../TasksContext', () => ({ useTasks: () => state }));

const { default: TaskDetailDrawer } = await import('../TaskDetailDrawer');
const { draftKey, getDraft, setDraft, draftsFor, resetTaskDrafts } = await import('../taskDrafts');

const ME = 'me@x.com';
const make = (id, o = {}) => ({
  id, title: `Task ${id}`, status: 'not_started', priority: 'medium', projectId: 'p1', parentTaskId: '', assigneeIds: [ME],
  subtaskIds: [], commentIds: [], attachmentIds: [], followerIds: [], tags: [], customFieldValues: {}, completed: false, description: '', ...o,
});
let redraw;
function put(...tasks) {
  state = { ...state, tasks, taskById: Object.fromEntries(tasks.map((t) => [t.id, t])) };
  redraw?.();
}
function Sheet(props) {
  const [, tick] = useState(0);
  redraw = () => tick((n) => n + 1);
  return <TaskDetailDrawer onClose={() => {}} {...props} />;
}
const screenSize = (phone) => {
  globalThis.matchMedia = (q) => ({ matches: phone && /max-width/.test(q), media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false; } });
  window.matchMedia = globalThis.matchMedia;
};
const settle = (ms = 30) => act(async () => { await new Promise((r) => { setTimeout(r, ms); }); });

let n = 0;
let A; let B;   // B is A's subtask; new ids each test
beforeEach(() => {
  resetTaskDrafts();
  n += 1;
  Object.keys(served).forEach((k) => delete served[k]);
  asked.alert = vi.fn();
  upload.fn = vi.fn(() => Promise.resolve({ url: 'https://x/f', name: 'f' }));
  redraw = null;
  A = make(`a${n}`, { subtaskIds: [`b${n}`], description: '<p>Alpha text</p>' });
  B = make(`b${n}`, { parentTaskId: A.id, description: '<p>Bravo text</p>' });
  state = {
    teams: [], customFields: [], projects: [{ id: 'p1', name: 'P', ownerId: ME, accessLevel: 'restricted', memberIds: [ME], memberRoles: { [ME]: 'owner' } }],
    statusMeta: { not_started: { label: 'Not Started' } }, statusOrder: ['not_started'], statusOrderFor: () => ['not_started'], loading: false,
    projectName: () => 'P', teamName: () => '', nameOf: (e) => e, myEmail: ME,
    updateTask: vi.fn(() => Promise.resolve({})), deleteTask: vi.fn(() => Promise.resolve()), createTask: vi.fn(() => Promise.resolve({ id: 'new' })),
    getComments: vi.fn(() => Promise.resolve([])), addComment: vi.fn(() => Promise.resolve({ id: 'c9' })),
    offerUndo: vi.fn(), toggleComplete: vi.fn(() => Promise.resolve()), refresh: vi.fn(), applyServerTask: vi.fn(),
  };
  put(A, B);
  screenSize(false);
});

const descEl = () => document.querySelector('.nx-rich [contenteditable="true"]');
const desc = () => descEl().editor;
const commentEl = () => document.querySelector('[data-nx-noguard] [contenteditable="true"]');
const box = () => commentEl().editor;
const step = async (t) => { await act(async () => { fireEvent.click(document.querySelector(`[data-subtask-row="${t.id}"]`)); }); };
const back = async () => { await act(async () => { fireEvent.click(screen.getByTitle('Open the main task')); }); };
const type = (editor, html) => act(() => { editor.commands.setContent(html, { emitUpdate: true }); });
const leave = (editor) => act(async () => { editor.emit('blur', { editor, event: {}, transaction: null }); });
const comment = (id, taskId, words) => ({ id, taskId, authorId: ME, body: `<p>${words}</p>`, createdAt: '2026-12-01T10:00:00Z' });

describe.each([['a computer', false], ['a phone', true]])('the description on %s', (_where, phone) => {
  beforeEach(() => screenSize(phone));

  it('never takes a file that was on its way to the task just left', async () => {
    let done;
    upload.fn = vi.fn(() => new Promise((r) => { done = r; }));
    render(<Sheet taskId={A.id} />);
    await waitFor(() => expect(descEl()?.textContent).toContain('Alpha'));
    const picker = [...document.querySelectorAll('.rd-toolbar input[type=file]')][0];
    await act(async () => { fireEvent.change(picker, { target: { files: [new File(['x'], 'plan.pdf', { type: 'application/pdf' })] } }); });
    expect(upload.fn.mock.calls[0][0]).toBe(A.id);
    await step(B);
    await waitFor(() => expect(descEl().textContent).toContain('Bravo'));
    await act(async () => { done({ url: 'https://x/plan.pdf', name: 'plan.pdf' }); });
    await settle();
    expect(desc().getHTML()).toBe('<p>Bravo text</p>');
    await leave(desc());
    expect(state.updateTask).not.toHaveBeenCalled();
  });

  it('Undo never brings back another task\'s words', async () => {
    render(<Sheet taskId={A.id} />);
    await waitFor(() => expect(descEl()?.textContent).toContain('Alpha'));
    await step(B);
    await waitFor(() => expect(descEl().textContent).toContain('Bravo'));
    act(() => { desc().commands.undo(); });
    expect(desc().getHTML()).toBe('<p>Bravo text</p>');
  });

  it('keeps the words when the save is refused, says so, and tries again on leaving', async () => {
    let refuse = true;
    state.updateTask = vi.fn((id, p) => {
      const was = state.taskById[id];
      put({ ...was, ...p }, B);
      return new Promise((resolve, reject) => { setTimeout(() => act(() => { if (refuse) { put(was, B); reject(new Error('offline')); } else resolve({}); }), 10); });
    });
    render(<Sheet taskId={A.id} />);
    await waitFor(() => expect(descEl()?.textContent).toContain('Alpha'));
    type(desc(), '<p>Ten minutes of typing</p>');
    await leave(desc());
    await settle(60);
    expect(descEl().textContent).toBe('Ten minutes of typing');
    expect(screen.getByTestId('description-not-saved')).toHaveTextContent('Your description was not saved.');
    // Stepping away and back still has them.
    await step(B);
    await waitFor(() => expect(descEl().textContent).toContain('Bravo'));
    await back();
    await waitFor(() => expect(descEl().textContent).toBe('Ten minutes of typing'));
    refuse = false;
    await leave(desc());
    await settle(60);
    expect(state.updateTask).toHaveBeenCalledTimes(2);
    expect(state.updateTask).toHaveBeenLastCalledWith(A.id, { description: '<p>Ten minutes of typing</p>' });
    expect(screen.queryByTestId('description-not-saved')).toBeNull();
    expect(descEl().textContent).toBe('Ten minutes of typing');
  });

  it('somebody else\'s save does not replace words being typed, and does when nothing is', async () => {
    render(<Sheet taskId={A.id} />);
    await waitFor(() => expect(descEl()?.textContent).toContain('Alpha'));
    act(() => put({ ...A, description: '<p>From Ana</p>' }, B));
    expect(descEl().textContent).toBe('From Ana');
    type(desc(), '<p>From Ana, and mine</p>');
    act(() => put({ ...A, description: '<p>From Ana again</p>' }, B));
    expect(descEl().textContent).toBe('From Ana, and mine');
    await leave(desc());
    expect(state.updateTask).toHaveBeenCalledWith(A.id, { description: '<p>From Ana, and mine</p>' });
  });
});

describe.each([['a computer', false], ['a phone', true]])('the comments on %s', (_where, phone) => {
  beforeEach(() => screenSize(phone));
  const send = () => screen.getByRole('button', { name: phone ? /^Send$/ : /^Comment$/ });

  it('Undo in the box never brings back another task\'s words', async () => {
    setDraft(draftKey(A.id, 'comment'), { taskId: A.id, kind: 'comment' }, { text: '<p>Private to A</p>' });
    render(<Sheet taskId={A.id} />);
    await waitFor(() => expect(commentEl()?.textContent).toContain('Private to A'));
    await step(B);
    await waitFor(() => expect(commentEl().textContent).toBe(''));
    act(() => { box().commands.undo(); });
    expect(commentEl().textContent).toBe('');
    expect(getDraft(draftKey(B.id, 'comment')).text || '').not.toContain('Private');
  });

  it('keeps what is typed while a comment posts', async () => {
    let ok;
    state.addComment = vi.fn(() => new Promise((r) => { ok = r; }));
    render(<Sheet taskId={A.id} />);
    await waitFor(() => expect(commentEl()).toBeTruthy());
    type(box(), '<p>First</p>');
    await act(async () => { fireEvent.click(send()); });
    expect(state.addComment).toHaveBeenCalledWith(A.id, '<p>First</p>', {});
    act(() => { box().commands.insertContent('Next thought'); });
    await act(async () => { ok({ id: 'c9' }); });
    await settle();
    expect(box().getHTML()).toBe('<p>Next thought</p>');
  });

  it('a refused comment comes back in front of what was typed meanwhile', async () => {
    let no;
    state.addComment = vi.fn(() => new Promise((_, r) => { no = r; }));
    render(<Sheet taskId={A.id} />);
    await waitFor(() => expect(commentEl()).toBeTruthy());
    type(box(), '<p>First</p>');
    await act(async () => { fireEvent.click(send()); });
    act(() => { box().commands.insertContent('Second'); });
    await act(async () => { no(new Error('Offline')); });
    await settle();
    expect(box().getHTML()).toBe('<p>First</p><p>Second</p>');
    expect(screen.getByRole('alert')).toHaveTextContent('Your comment did not post. Offline');
  });

  it('never shows the comments of the task just left', async () => {
    let slow;
    state.getComments = vi.fn((id) => (id === A.id ? new Promise((r) => { slow = () => r([comment('ca', A.id, 'FROM TASK A')]); }) : Promise.resolve([comment('cb', B.id, 'FROM TASK B')])));
    render(<Sheet taskId={A.id} />);
    await step(B);
    await screen.findByText('FROM TASK B');
    await act(async () => { slow(); });
    expect(screen.queryByText('FROM TASK A')).toBeNull();
    expect(screen.getByText('FROM TASK B')).toBeTruthy();
  });

  it('a failed read says so and can be tried again, never "No comments yet"', async () => {
    state.getComments = vi.fn(() => Promise.reject(new Error('down')));
    render(<Sheet taskId={A.id} />);
    expect(await screen.findByTestId('comments-not-loaded')).toHaveTextContent('Comments could not be loaded.');
    expect(screen.queryByText(/^No comments/)).toBeNull();
    state.getComments = vi.fn(() => Promise.resolve([comment('c1', A.id, 'Here all along')]));
    act(() => redraw());
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try Again' })); });
    expect(await screen.findByText('Here all along')).toBeTruthy();
    expect(screen.queryByTestId('comments-not-loaded')).toBeNull();
  });

  it('shows a comment somebody else adds, and keeps the list when that read fails', async () => {
    state.getComments = vi.fn(() => Promise.resolve([comment('c1', A.id, 'Mine')]));
    render(<Sheet taskId={A.id} />);
    await screen.findByText('Mine');
    state.getComments = vi.fn(() => Promise.resolve([comment('c1', A.id, 'Mine'), comment('c2', A.id, 'From Bob')]));
    act(() => put({ ...A, commentIds: ['c2'], modifiedAt: '2026-12-22T10:00:00' }, B));
    expect(await screen.findByText('From Bob')).toBeTruthy();
    state.getComments = vi.fn(() => Promise.reject(new Error('down')));
    act(() => put({ ...A, commentIds: ['c2'], modifiedAt: '2026-12-22T10:05:00' }, B));
    expect(await screen.findByTestId('comments-not-loaded')).toHaveTextContent('Showing the last ones read.');
    expect(screen.getByText('From Bob')).toBeTruthy();
  });

  it('says who a comment named that cannot see the task', async () => {
    state.addComment = vi.fn(() => Promise.resolve({ id: 'c9', notReached: [{ email: 'd@x.com', name: 'Dana Smith' }] }));
    render(<Sheet taskId={A.id} />);
    await waitFor(() => expect(commentEl()).toBeTruthy());
    type(box(), '<p>Hello Dana</p>');
    await act(async () => { fireEvent.click(send()); });
    await settle();
    expect(screen.getByTestId('comment-not-reached'))
      .toHaveTextContent("Dana Smith can't see this task, so they were not told. Add them as a collaborator to include them.");
    // The next comment names nobody out of reach: the line goes.
    state.addComment = vi.fn(() => Promise.resolve({ id: 'c10' }));
    act(() => redraw());
    type(box(), '<p>Bye</p>');
    await waitFor(send, { timeout: 4000 });   // the check rolls back to the label first
    await act(async () => { fireEvent.click(send()); });
    await settle();
    expect(screen.queryByTestId('comment-not-reached')).toBeNull();
  });
});

describe('a phone\'s All Activity', () => {
  it('never shows the activity of the task just left', async () => {
    screenSize(true);
    let slow;
    const row = (id, detail) => ({ id, type: 'renamed', actorId: ME, at: '2026-12-01T10:00:00Z', detail });
    served.getTaskActivity = (id) => (id === A.id ? new Promise((r) => { slow = () => r([row('1', 'did this on A')]); }) : Promise.resolve([row('2', 'did this on B')]));
    render(<Sheet taskId={A.id} />);
    fireEvent.click(screen.getByRole('button', { name: 'All Activity' }));
    await step(B);
    await screen.findByText('did this on B');
    await act(async () => { slow(); });
    expect(screen.queryByText('did this on A')).toBeNull();
  });
});

describe('a voice note', () => {
  it('stays with the task it was started on when the sheet steps to a subtask', async () => {
    let live = null;
    class Recorder {
      static isTypeSupported() { return true; }
      constructor() { this.mimeType = 'audio/mp4'; this.state = 'inactive'; live = this; }
      start() { this.state = 'recording'; }
      stop() {
        if (this.state === 'inactive') throw new Error('InvalidStateError');
        this.state = 'inactive';
        setTimeout(() => { this.ondataavailable({ data: new Blob(['x']) }); this.onstop(); }, 0);
      }
    }
    window.MediaRecorder = Recorder; globalThis.MediaRecorder = Recorder;
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: () => Promise.resolve({ getTracks: () => [] }) } });
    try {
      for (const phone of [false, true]) {
        resetTaskDrafts();
        screenSize(phone);
        const { unmount } = render(<Sheet taskId={A.id} />);
        await waitFor(() => expect(commentEl()).toBeTruthy());
        if (phone) await act(async () => { fireEvent.mouseDown(screen.getByTitle('Record a Voice Note')); });
        else {
          fireEvent.click(screen.getByTitle('Attach a file or a voice note'));
          await act(async () => { fireEvent.click(await screen.findByText('Record a Voice Note')); });
        }
        await screen.findByText(/Recording a Voice Note/);
        await step(B);
        await settle();
        expect(live.state).toBe('inactive');
        expect(screen.queryByText(/Recording a Voice Note/)).toBeNull();
        expect(getDraft(draftKey(A.id, 'comment')).files?.map((f) => f.type)).toEqual(['audio/mp4']);
        expect(getDraft(draftKey(B.id, 'comment')).files || []).toEqual([]);
        unmount();
      }
    } finally {
      delete window.MediaRecorder; delete globalThis.MediaRecorder; delete navigator.mediaDevices;
    }
  });
});

describe('leaving with something unsent', () => {
  const close = () => fireEvent.click(screen.getByRole('button', { name: 'Close' }));

  it('names the files that did not attach', async () => {
    upload.fn = vi.fn(() => Promise.reject(new Error('Too big.')));
    const onClose = vi.fn();
    render(<Sheet taskId={A.id} onClose={onClose} />);
    act(() => setDraft(draftKey(A.id, 'comment'), { taskId: A.id, kind: 'comment' }, { text: '<p>See photo</p>', files: [new File(['x'], 'p.pdf', { type: 'application/pdf' })] }));
    close();
    await act(async () => { fireEvent.click(screen.getByText('Post Comment')); });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(asked.alert.mock.calls[0][0]).toBe('The comment posted, but this file did not attach: "p.pdf". Too big. Open the task and add it again from Attachments.');
  });

  it('Add Subtask keeps the date, people and priority picked in the row', async () => {
    render(<Sheet taskId={A.id} />);
    fireEvent.change(screen.getByPlaceholderText('Add a subtask'), { target: { value: 'Call the roofer' } });
    fireEvent.click(screen.getByTestId('subtask-add').querySelector('[aria-label="Priority"]'));
    fireEvent.click(await screen.findByText('Urgent'));
    act(() => setDraft(draftKey(A.id, 'subtask'), { taskId: A.id, kind: 'subtask' }, { dueOn: '2026-12-30', assigneeIds: ['bo@x.com'] }));
    close();
    await act(async () => { fireEvent.click(screen.getByRole('alertdialog').querySelectorAll('button')[2]); });
    expect(state.createTask).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Call the roofer', parentTaskId: A.id, dueOn: '2026-12-30', assigneeIds: ['bo@x.com'], priority: 'urgent',
    }));
  });

  it('deleting the task closes the sheet at once', async () => {
    const lone = make(`x${n}`);
    put(lone);
    state.deleteTask = vi.fn(() => { put(); return Promise.resolve(); });
    const onClose = vi.fn();
    render(<Sheet taskId={lone.id} onClose={onClose} />);
    act(() => setDraft(draftKey(lone.id, 'comment'), { taskId: lone.id, kind: 'comment' }, { text: '<p>Half typed</p>' }));
    fireEvent.click(screen.getByLabelText('More Actions'));
    await act(async () => { fireEvent.click(await screen.findByText('Delete Task')); });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(draftsFor([lone.id])).toEqual([]);
  });
});

describe('adding subtasks quickly', () => {
  it('keeps the next name typed while the first is being added', async () => {
    let made;
    state.createTask = vi.fn(() => new Promise((r) => { made = r; }));
    render(<Sheet taskId={A.id} />);
    const row = screen.getByPlaceholderText('Add a subtask');
    fireEvent.change(row, { target: { value: 'First' } });
    await act(async () => { fireEvent.keyDown(row, { key: 'Enter' }); });
    fireEvent.change(row, { target: { value: 'First Second' } });
    await act(async () => { made({ id: 'n1' }); });
    expect(row.value).toBe('Second');
  });
});

describe('Undo of a custom field', () => {
  it('sends an explicit blank for a field that was empty', async () => {
    state.customFields = [{ id: 'po', name: 'PO Number', type: 'text', projectIds: [] }];
    render(<Sheet taskId={A.id} />);
    const more = screen.getByRole('button', { name: /More Details/ });
    if (more.getAttribute('aria-expanded') !== 'true') fireEvent.click(more);
    const po = screen.getByTestId('task-fields').querySelector('input[type="text"]');
    fireEvent.change(po, { target: { value: 'PO-1' } });
    await act(async () => { fireEvent.blur(po); });
    await act(async () => { state.offerUndo.mock.calls.at(-1)[1](); });
    expect(state.updateTask).toHaveBeenLastCalledWith(A.id, { customFieldValues: { po: '' } });
  });
});
