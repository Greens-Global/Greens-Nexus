import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// Unsent words in a task (Neil, Oct 29 2026): a comment started in the
// drawer survives switching tabs, and closing the drawer asks Keep Editing /
// Discard / Post instead of dropping it.

vi.mock('../components/PersonHoverCard', () => ({ default: ({ children }) => children }));
const editTaskComment = vi.fn(() => Promise.resolve({}));
const addTaskChecklistItems = vi.fn(() => Promise.resolve({ items: [], task: null }));
vi.mock('../api', () => ({
  api: new Proxy({}, {
    get: (_t, k) => (k === 'editTaskComment' ? editTaskComment : k === 'addTaskChecklistItems' ? addTaskChecklistItems : () => Promise.resolve([])),
  }),
}));

const task = { id: 't', title: 'Fix roof', status: 'not_started', priority: 'medium', projectId: '', parentTaskId: '',
  subtaskIds: [], commentIds: [], attachmentIds: [], followerIds: [], tags: [], customFieldValues: {}, completed: false };

let state;
vi.mock('./TasksContext', () => ({ useTasks: () => state }));

const { default: TaskDetailDrawer } = await import('./TaskDetailDrawer');
const drafts = await import('./taskDrafts');
const { draftKey, setDraft, getDraft, hasWords, draftsFor, resetTaskDrafts } = drafts;

beforeEach(() => {
  resetTaskDrafts();
  editTaskComment.mockClear();
  addTaskChecklistItems.mockClear();
  state = {
    tasks: [task], taskById: { t: task }, teams: [], projects: [], customFields: [],
    statusMeta: { not_started: { label: 'Not Started', color: '#888', tint: '#eee' } }, statusOrder: ['not_started'],
    statusOrderFor: () => ['not_started'], loading: false,
    projectName: () => '', teamName: () => '', nameOf: (e) => e, myEmail: 'me@x.com',
    updateTask: vi.fn(() => Promise.resolve({})), deleteTask: vi.fn(), createTask: vi.fn(() => Promise.resolve({})),
    getComments: vi.fn(() => Promise.resolve([])),
    addComment: vi.fn(() => Promise.resolve({ id: 'new' })), offerUndo: vi.fn(), toggleComplete: vi.fn(() => Promise.resolve()),
    refresh: vi.fn(), createTeam: vi.fn(), applyServerTask: vi.fn(),
  };
  globalThis.matchMedia = (q) => ({
    matches: false, media: q, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false; },
  });
});

const startComment = (text) => setDraft(draftKey('t', 'comment'), { taskId: 't', kind: 'comment' }, { text });

describe('the draft store', () => {
  it('counts only boxes with words in them', () => {
    expect(hasWords({ kind: 'comment', text: '<p></p>' })).toBe(false);
    expect(hasWords({ kind: 'comment', text: '<p>Hi</p>' })).toBe(true);
    expect(hasWords({ kind: 'checklist', text: '   ' })).toBe(false);
    expect(hasWords({ kind: 'comment', text: '', files: [{ name: 'a.png' }] })).toBe(true);
    // An edit that still reads as the saved comment is nothing to lose.
    expect(hasWords({ kind: 'edit', text: '<p>Same</p>', original: '<p>Same</p>' })).toBe(false);
    expect(hasWords({ kind: 'edit', text: '<p>Changed</p>', original: '<p>Same</p>' })).toBe(true);
  });

  it('keeps each task its own drafts and survives a reload', () => {
    startComment('<p>On t</p>');
    setDraft(draftKey('u', 'comment'), { taskId: 'u', kind: 'comment' }, { text: '<p>On u</p>' });
    expect(draftsFor(['t']).map((d) => d.text)).toEqual(['<p>On t</p>']);
    expect(JSON.parse(localStorage.getItem('nexus.taskDrafts'))[draftKey('t', 'comment')].text).toBe('<p>On t</p>');
  });
});

describe('a comment started in the drawer', () => {
  // On a computer the task has no tabs since Tasks Round 2: the comment box
  // stands at the foot of the conversation whatever the thread shows.
  it('is still there after switching what the thread shows', async () => {
    startComment('<p>Half a thought</p>');
    render(<TaskDetailDrawer taskId="t" onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Field Changes' }));
    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Comment' })).not.toBeDisabled());
    expect(getDraft(draftKey('t', 'comment')).text).toBe('<p>Half a thought</p>');
  });

  it('stays in view when the sheet opens on the activity', async () => {
    startComment('<p>Half a thought</p>');
    render(<TaskDetailDrawer taskId="t" onClose={() => {}} initialTab="activity" />);
    expect(screen.getByTestId('task-composer')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Comment' })).not.toBeDisabled());
  });

  it('closing asks instead of losing it; Keep Editing stays', () => {
    startComment('<p>Half a thought</p>');
    const onClose = vi.fn();
    render(<TaskDetailDrawer taskId="t" onClose={onClose} initialTab="activity" />);
    fireEvent.click(screen.getByTitle('Close'));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('alertdialog')).toHaveTextContent('Unsent Comment');
    expect(screen.getByRole('alertdialog')).toHaveTextContent('Half a thought');
    fireEvent.click(screen.getByRole('button', { name: 'Keep Editing' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    // Back at the box, at the foot of the conversation.
    expect(screen.getByRole('button', { name: 'Comment' })).toBeInTheDocument();
  });

  it('a click outside the drawer asks too', () => {
    startComment('<p>Half a thought</p>');
    const onClose = vi.fn();
    const { baseElement } = render(<TaskDetailDrawer taskId="t" onClose={onClose} />);
    fireEvent.mouseDown(baseElement.querySelector('.nx-tasks-portal'));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
  });

  it('Discard closes and forgets it', () => {
    startComment('<p>Half a thought</p>');
    const onClose = vi.fn();
    render(<TaskDetailDrawer taskId="t" onClose={onClose} />);
    fireEvent.click(screen.getByTitle('Close'));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(onClose).toHaveBeenCalled();
    expect(draftsFor(['t'])).toEqual([]);
  });

  it('Post Comment posts it, then closes', async () => {
    startComment('<p>Half a thought</p>');
    const onClose = vi.fn();
    render(<TaskDetailDrawer taskId="t" onClose={onClose} />);
    fireEvent.click(screen.getByTitle('Close'));
    fireEvent.click(screen.getByRole('button', { name: 'Post Comment' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(state.addComment).toHaveBeenCalledWith('t', '<p>Half a thought</p>', {});
    expect(draftsFor(['t'])).toEqual([]);
  });

  it('a refused post keeps the prompt and the words', async () => {
    startComment('<p>Half a thought</p>');
    state.addComment = vi.fn(() => Promise.reject(new Error('Offline')));
    const onClose = vi.fn();
    render(<TaskDetailDrawer taskId="t" onClose={onClose} />);
    fireEvent.click(screen.getByTitle('Close'));
    fireEvent.click(screen.getByRole('button', { name: 'Post Comment' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Offline'));
    expect(onClose).not.toHaveBeenCalled();
    expect(draftsFor(['t'])).toHaveLength(1);
  });

  // A comment that did not post (11/17/2026): "Posting..." used to flip back
  // with no word - the Overview box - and the Comments tab said nothing either.
  it('a comment that did not post says so under the box and keeps its words (Overview)', async () => {
    startComment('<p>Half a thought</p>');
    state.addComment = vi.fn(() => Promise.reject(new Error("Can't reach Nexus right now.")));
    render(<TaskDetailDrawer taskId="t" onClose={() => {}} />);
    const post = await screen.findByRole('button', { name: 'Comment' });
    await waitFor(() => expect(post).not.toBeDisabled());
    fireEvent.click(post);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent("Your comment did not post. Can't reach Nexus right now."));
    expect(getDraft(draftKey('t', 'comment')).text).toBe('<p>Half a thought</p>');
    // The button keeps its ring at least 320 ms (ui/LoadingButton.jsx) before
    // its label rolls back, so wait for the label rather than read it at once.
    expect(await screen.findByRole('button', { name: 'Comment' })).not.toBeDisabled();
  });

  it('a comment that did not post says so and comes back into the box (opened on the comments)', async () => {
    startComment('<p>Half a thought</p>');
    state.addComment = vi.fn(() => Promise.reject(new Error("Can't reach Nexus right now.")));
    render(<TaskDetailDrawer taskId="t" onClose={() => {}} initialTab="comments" />);
    const send = await screen.findByRole('button', { name: 'Comment' });
    await waitFor(() => expect(send).not.toBeDisabled());
    fireEvent.click(send);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent("Your comment did not post. Can't reach Nexus right now."));
    expect(getDraft(draftKey('t', 'comment')).text).toBe('<p>Half a thought</p>');
  });

  it('nothing unsent closes straight away', () => {
    const onClose = vi.fn();
    render(<TaskDetailDrawer taskId="t" onClose={onClose} />);
    fireEvent.click(screen.getByTitle('Close'));
    expect(onClose).toHaveBeenCalled();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });
});

describe('the other unsent boxes in a task', () => {
  it('several drafts are sent together: an edit, a checklist line and a subtask', async () => {
    setDraft(draftKey('t', 'edit', 'c1'), { taskId: 't', kind: 'edit', commentId: 'c1' }, { text: '<p>Fixed</p>', original: '<p>Old</p>' });
    setDraft(draftKey('t', 'checklist'), { taskId: 't', kind: 'checklist' }, { text: 'Buy shingles' });
    setDraft(draftKey('t', 'subtask'), { taskId: 't', kind: 'subtask' }, { text: 'Call the roofer' });
    const onClose = vi.fn();
    render(<TaskDetailDrawer taskId="t" onClose={onClose} />);
    fireEvent.click(screen.getByTitle('Close'));
    expect(screen.getByRole('alertdialog')).toHaveTextContent('Unsent Work');
    fireEvent.click(screen.getByRole('button', { name: 'Send All' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(editTaskComment).toHaveBeenCalledWith('c1', { body: '<p>Fixed</p>' });
    expect(addTaskChecklistItems).toHaveBeenCalledWith('t', { title: 'Buy shingles' });
    expect(state.createTask).toHaveBeenCalledWith(expect.objectContaining({ title: 'Call the roofer', parentTaskId: 't' }));
  });

  it('a checklist line being typed stays in the box, its section open', async () => {
    setDraft(draftKey('t', 'checklist'), { taskId: 't', kind: 'checklist' }, { text: 'Buy shingles' });
    render(<TaskDetailDrawer taskId="t" onClose={() => {}} />);
    expect(await screen.findByLabelText('Add checklist item')).toHaveValue('Buy shingles');
  });
});
