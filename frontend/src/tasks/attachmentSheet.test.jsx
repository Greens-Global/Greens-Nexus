import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, renderHook, screen, fireEvent, act, waitFor } from '@testing-library/react';

// The Attachments section of the open task (12/16/2026). The setup is
// attachmentFailures.test.jsx's.

vi.mock('../components/PersonHoverCard', () => ({ default: ({ children }) => children }));
const api = vi.hoisted(() => ({ getTaskAttachments: vi.fn(() => Promise.resolve([])) }));
vi.mock('../api', () => ({ api: new Proxy({}, { get: (_, k) => api[k] || (() => Promise.resolve([])) }) }));
const upload = vi.hoisted(() => vi.fn());
vi.mock('./lib', async (orig) => ({ ...(await orig()), uploadTaskAttachment: (...a) => upload(...a) }));

const task = {
  id: 't1', title: 'Fix the pump', status: 'not_started', priority: 'medium', projectId: '', parentTaskId: '',
  subtaskIds: [], commentIds: [], attachmentIds: [], followerIds: [], tags: [], customFieldValues: {}, completed: false,
};
let state;
vi.mock('./TasksContext', () => ({ useTasks: () => state }));

const { default: TaskDetailDrawer, AttachmentsTab, useCommentAttachments } = await import('./TaskDetailDrawer');

beforeEach(() => {
  upload.mockReset();
  api.getTaskAttachments.mockImplementation(() => Promise.resolve([]));
  state = {
    tasks: [task], taskById: { t1: task }, teams: [], projects: [], customFields: [],
    statusMeta: { not_started: { label: 'Not Started', color: '#888' } }, statusOrder: ['not_started'],
    statusOrderFor: () => ['not_started'], loading: false, projectName: () => '', teamName: () => '', nameOf: (e) => e, myEmail: 'me@x.com',
    updateTask: vi.fn(() => Promise.resolve({})), deleteTask: vi.fn(), createTask: vi.fn(), getComments: vi.fn(() => Promise.resolve([])),
    addComment: vi.fn(), offerUndo: vi.fn(), toggleComplete: vi.fn(), refresh: vi.fn(),
  };
  globalThis.matchMedia = (q) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
});

// The Attachments section's own input sits just before its line of ways in.
const fileInput = () => screen.getByText('Attach File').closest('.tsk-files-line').previousElementSibling;
const file = (name) => new File(['x'], name, { type: 'text/plain' });

describe('Attach File', () => {
  it('uploads every file that was picked, not only the first', async () => {
    upload.mockResolvedValue({ id: 'a' });
    render(<TaskDetailDrawer taskId="t1" onClose={() => {}} />);
    expect(fileInput().multiple).toBe(true);
    await act(async () => { fireEvent.change(fileInput(), { target: { files: [file('one.txt'), file('two.txt'), file('three.txt')] } }); });
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(3));
    expect(upload.mock.calls.map((c) => c[1].name)).toEqual(['one.txt', 'two.txt', 'three.txt']);
    expect(upload.mock.calls.every((c) => c[0] === 't1')).toBe(true);
  });
});

// The sheet keeps the same Attachments section when it steps between a main
// task and its subtask: what belongs to the task just left must not show.
describe('Attachments after stepping to another task', () => {
  const main = { ...task, id: 'p', title: 'Main task' };
  const sub = { ...task, id: 's', title: 'Subtask', parentTaskId: 'p' };
  const row = (id, name) => ({ id, name, url: `https://x/${name}`, size: '2 KB', kind: 'other', addedBy: 'me@x.com' });
  beforeEach(() => {
    api.getTaskAttachments.mockImplementation((id) => Promise.resolve(id === 'p' ? [row('ap', 'main-plan.pdf')] : [row('as', 'sub-photo.pdf')]));
  });

  it('an upload that ends after the step does not fill the list with the other task\'s files', async () => {
    let land;
    upload.mockImplementation(() => new Promise((r) => { land = r; }));
    const { rerender } = render(<AttachmentsTab desk task={main} refresh={() => {}} />);
    await screen.findByText('main-plan.pdf');
    await act(async () => { fireEvent.change(fileInput(), { target: { files: [file('big.txt')] } }); });
    rerender(<AttachmentsTab desk task={sub} refresh={() => {}} />);
    await screen.findByText('sub-photo.pdf');
    // The upload row is the main task's, not this one's.
    expect(screen.queryByText('big.txt')).toBeNull();
    await act(async () => { land({ id: 'new' }); });
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByText('sub-photo.pdf')).toBeTruthy();
    expect(screen.queryByText('main-plan.pdf')).toBeNull();
  });

  it('a failed upload stays with its own task, and is there again on the way back', async () => {
    upload.mockRejectedValue(new Error('Too large'));
    const { rerender } = render(<AttachmentsTab desk task={main} refresh={() => {}} />);
    await screen.findByText('main-plan.pdf');
    await act(async () => { fireEvent.change(fileInput(), { target: { files: [file('big.txt')] } }); });
    expect((await screen.findByTestId('upload-failed')).textContent).toContain('big.txt');
    rerender(<AttachmentsTab desk task={sub} refresh={() => {}} />);
    await screen.findByText('sub-photo.pdf');
    expect(screen.queryByTestId('upload-failed')).toBeNull();
    rerender(<AttachmentsTab desk task={main} refresh={() => {}} />);
    expect((await screen.findByTestId('upload-failed')).textContent).toContain('big.txt');
  });

  it('never shows the task just left while this task\'s files are on their way', async () => {
    const { rerender } = render(<AttachmentsTab desk task={main} refresh={() => {}} />);
    await screen.findByText('main-plan.pdf');
    api.getTaskAttachments.mockImplementation(() => new Promise(() => {}));
    rerender(<AttachmentsTab desk task={sub} refresh={() => {}} />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByText('main-plan.pdf')).toBeNull();
  });
});

describe('the files under comments after stepping to another task', () => {
  it('are this task\'s, even when the answer for the task just left lands last', async () => {
    const waiting = {};
    api.getTaskAttachments.mockImplementation((id) => new Promise((r) => { waiting[id] = r; }));
    const { result, rerender } = renderHook(({ id }) => useCommentAttachments(id), { initialProps: { id: 'p' } });
    rerender({ id: 's' });
    await act(async () => { waiting.s([{ id: 'as', commentId: 'c-sub', name: 'sub.png' }]); });
    await act(async () => { waiting.p([{ id: 'ap', commentId: 'c-main', name: 'main.png' }]); });
    expect([...result.current[0].keys()]).toEqual(['c-sub']);
  });
});
