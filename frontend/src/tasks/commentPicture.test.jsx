// A comment that is a picture or a file and no words (01/01/2027): Comment
// stayed grey, and closing the task lost the picture without asking. A pasted
// picture is a file with the comment now, never image data in its text.
import { useState } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';

vi.mock('../components/PersonHoverCard', () => ({ default: ({ children }) => children }));
const served = vi.hoisted(() => ({}));
vi.mock('../api', () => ({ api: new Proxy({}, { get: (_, k) => served[k] || (() => Promise.resolve([])) }) }));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ can: () => false, myGrantedModules: new Set(), canAccessModule: () => false, myEmail: 'me@x.com' }) }));
let state;
vi.mock('./TasksContext', async (orig) => ({ ...(await orig()), useTasks: () => state }));
const { default: TaskDetailDrawer } = await import('./TaskDetailDrawer');
const { default: RichDescription } = await import('./RichDescription');
const { isBlankDoc, storeInlineImages } = await import('./lib');
const { draftKey, getDraft, setDraft, resetTaskDrafts } = await import('./taskDrafts');

const DATA = 'data:image/png;base64,iVBORw0KGgo=';
const png = (name = 'shot.png') => new File([new Uint8Array([137, 80, 78, 71])], name, { type: 'image/png' });
const task = { id: 't', title: 'Fix the gate', status: 'not_started', priority: 'medium', projectId: null, parentTaskId: null, assigneeIds: ['me@x.com'], accessLevel: 'org',
  subtaskIds: [], commentIds: [], attachmentIds: [], followerIds: [], tags: [], customFieldValues: {}, completed: false, description: '' };
function Sheet(props) { useState(0); return <TaskDetailDrawer taskId="t" onClose={() => {}} {...props} />; }
const settle = (ms = 40) => act(async () => { await new Promise((r) => { setTimeout(r, ms); }); });
const box = () => document.querySelector('[data-nx-noguard] [contenteditable="true"]');
const pasteInto = (el, files) => act(async () => { fireEvent.paste(el, { clipboardData: { files, items: files.map((f) => ({ type: f.type, getAsFile: () => f })), types: ['Files'], getData: () => '' } }); });

beforeEach(() => {
  resetTaskDrafts();
  Object.keys(served).forEach((k) => delete served[k]);
  served.addTaskAttachment = vi.fn((id, d) => Promise.resolve({ id: 'f', ...d }));
  URL.createObjectURL ||= () => 'blob:x'; URL.revokeObjectURL ||= () => {};
  state = { tasks: [task], taskById: { t: task }, teams: [], projects: [], customFields: [], loading: false, statusMeta: { not_started: { label: 'Not Started' } }, statusOrder: ['not_started'], statusOrderFor: () => ['not_started'],
    projectName: () => '', teamName: () => '', nameOf: (e) => e, myEmail: 'me@x.com', getComments: () => Promise.resolve([]), addComment: vi.fn(() => Promise.resolve({ id: 'c1' })), updateTask: vi.fn(), offerUndo: vi.fn(), refetchTasks: vi.fn(), applyServerTask: vi.fn() };
});

describe.each([['a computer', false, 'Comment'], ['a phone', true, 'Send']])('on %s', (_w, phone, label) => {
  beforeEach(() => {
    window.matchMedia = globalThis.matchMedia = (q) => ({ matches: phone && /max-width/.test(q), media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  });
  const send = () => screen.getByRole('button', { name: new RegExp(`^${label}$`) });

  it('a pasted screenshot is staged as a file, once, and posts by itself', async () => {
    render(<Sheet />);
    await waitFor(() => expect(box()).toBeTruthy());
    expect(send()).toBeDisabled();
    await pasteInto(box(), [png()]);
    expect(screen.getAllByText('shot.png')).toHaveLength(1);
    expect(box().querySelector('img[src]')).toBeNull();
    expect(send()).toBeEnabled();
    await act(async () => { fireEvent.click(send()); }); await settle();
    expect(state.addComment).toHaveBeenCalledTimes(1);
    expect(served.addTaskAttachment).toHaveBeenCalledWith('t', expect.objectContaining({ name: 'shot.png', kind: 'image', comment_id: 'c1' }));
    expect(screen.queryByText('shot.png')).toBeNull();
  });

  it('closing with only a file in the box asks first', async () => {
    const onClose = vi.fn();
    render(<Sheet onClose={onClose} />);
    await waitFor(() => expect(box()).toBeTruthy());
    await pasteInto(box(), [png()]);
    await act(async () => { fireEvent.click(phone ? screen.getByTitle('Close') : screen.getByLabelText('Close')); }); await settle(300);
    expect(screen.getByText('Unsent Comment')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('refused, the file comes back with the box', async () => {
    state.addComment = vi.fn(() => Promise.reject(new Error('Offline')));
    render(<Sheet />);
    await waitFor(() => expect(box()).toBeTruthy());
    await pasteInto(box(), [png()]);
    await act(async () => { fireEvent.click(send()); }); await settle();
    expect(screen.getByText('shot.png')).toBeTruthy();
    expect(send()).toBeEnabled();
  });
});

it('a box that stages nothing (a ticket reply, a new task) still takes a pasted picture into the words', async () => {
  const onChange = vi.fn();
  const { container } = render(<RichDescription value="" onChange={onChange} />);
  await pasteInto(container.querySelector('.ProseMirror'), [png()]);
  await waitFor(() => expect(container.querySelector('.ProseMirror img[src^="data:"]')).toBeTruthy());
});

it('a picture is not a blank comment; an empty paragraph is', () => {
  expect(['', null, '<p></p>', '<p> <br></p>', '<img>'].map(isBlankDoc)).toEqual([true, true, true, true, true]);
  expect([`<img src="${DATA}">`, '<p>a</p>'].map(isBlankDoc)).toEqual([false, false]);
});

describe('a picture held inline in a reply', () => {
  it('counts as unsent, and its data is not written to the browser\'s storage', () => {
    const key = draftKey('t', 'reply', 'c');
    setDraft(key, { taskId: 't', kind: 'reply', parentId: 'c' }, { text: `<p>See</p><img src="${DATA}">` });
    expect(getDraft(key).text).toContain(DATA);
    expect(JSON.parse(localStorage.getItem('nexus.taskDrafts'))[key].text).toBe('<p>See</p>');
  });

  it('an edit keeps its pictures there: saved without them, the comment would lose them', () => {
    const key = draftKey('t', 'edit', 'c');
    setDraft(key, { taskId: 't', kind: 'edit', commentId: 'c' }, { text: `<p>See</p><img src="${DATA}">`, original: '' });
    expect(JSON.parse(localStorage.getItem('nexus.taskDrafts'))[key].text).toContain(DATA);
  });

  it('with no storage to put it in (a local copy), it goes as it is', async () => {
    expect(await storeInlineImages(`<img src="${DATA}">`)).toContain(DATA);
    expect(await storeInlineImages('<p>words</p>')).toBe('<p>words</p>');
  });
});
