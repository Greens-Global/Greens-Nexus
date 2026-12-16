import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';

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

const { default: TaskDetailDrawer, AttachmentsTab } = await import('./TaskDetailDrawer');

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
