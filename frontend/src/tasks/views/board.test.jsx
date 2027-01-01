import React from 'react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import BoardView from './board';
import { wipStorageKey } from '../lib';
import { dialog } from '../../ui/dialog';

// A manager: Add Column and Delete Column are theirs (01/01/2027).
vi.mock('../../contexts/RoleContext', () => ({ useRole: () => ({ canAccessModule: () => true }) }));

// Render-smoke for the Board view (the crash's sibling - it also caps/renders
// tasks per column). Mounting it with real data shape catches render crashes
// that build + lint miss.

const mockTasks = [
  { id: 't1', title: 'Board task A', status: 'not_started', priority: 'medium', assigneeId: '', teamId: '', projectId: '', dueOn: '', followerIds: [], subtaskIds: [], commentIds: [], attachmentIds: [], tags: [], completed: false, code: 'B-1', customFieldValues: {} },
  { id: 't2', title: 'Board task B', status: 'in_progress', priority: 'high', assigneeId: '', teamId: '', projectId: '', dueOn: '', followerIds: [], subtaskIds: [], commentIds: [], attachmentIds: [], tags: [], completed: false, code: 'B-2', customFieldValues: {} },
];

const store = {
  tasks: mockTasks,
  customFields: [],
  customStatuses: [],
  projects: [],
  statusMeta: {
    not_started: { label: 'Not Started', color: '#888', tint: '#eee' },
    in_progress: { label: 'In Progress', color: '#4488ff', tint: '#e6f0ff' },
    done: { label: 'Done', color: '#44aa44', tint: '#e8f5e8' },
  },
  statusOrder: ['not_started', 'in_progress', 'done'],
  projectName: () => 'Project',
  addComment: () => Promise.resolve(),
  createCustomStatus: () => Promise.resolve(),
  createTask: () => Promise.resolve({}),
  deleteCustomStatus: () => Promise.resolve(),
  setStatus: () => {},
  toggleComplete: () => {},
  updateTask: () => Promise.resolve({}),
};

const ctx = { nameOf: () => '', projectName: () => 'Project', teamName: () => '' };

describe('BoardView render-smoke', () => {
  it('renders task cards without throwing', () => {
    render(<BoardView visible={mockTasks} ctx={ctx} store={store} onOpen={() => {}} lockedProjectId="" defaultAssigneeId="" />);
    expect(screen.getByText('Board task A')).toBeInTheDocument();
  });

  it('renders an empty board without throwing', () => {
    const { container } = render(<BoardView visible={[]} ctx={ctx} store={store} onOpen={() => {}} lockedProjectId="" defaultAssigneeId="" />);
    expect(container).toBeTruthy();
  });
});

describe('board card comment (Oct 21 2026)', () => {
  const openComment = () => {
    const card = screen.getByText('Board task A').closest('[data-task-row]');
    fireEvent.click(card.querySelector('button[aria-label="Add Comment"]'));
  };

  it('keeps the draft and says why when the comment does not post', async () => {
    const failing = { ...store, addComment: () => Promise.reject(new Error('You need at least commenter access')) };
    render(<BoardView visible={mockTasks} ctx={ctx} store={failing} onOpen={() => {}} lockedProjectId="" defaultAssigneeId="" />);
    openComment();
    fireEvent.change(screen.getByPlaceholderText('Add a comment…'), { target: { value: 'Ready for review' } });
    await act(async () => { fireEvent.click(screen.getByText('Post')); });
    expect(screen.getByPlaceholderText('Add a comment…').value).toBe('Ready for review');
    expect(screen.getByRole('alert').textContent).toMatch(/commenter access/);
  });

  it('clears and closes once the comment has posted', async () => {
    let posted = null;
    const ok = { ...store, addComment: (id, body) => { posted = [id, body]; return Promise.resolve({ id: 'c1' }); } };
    render(<BoardView visible={mockTasks} ctx={ctx} store={ok} onOpen={() => {}} lockedProjectId="" defaultAssigneeId="" />);
    openComment();
    fireEvent.change(screen.getByPlaceholderText('Add a comment…'), { target: { value: 'Done' } });
    await act(async () => { fireEvent.click(screen.getByText('Post')); });
    expect(posted).toEqual(['t1', 'Done']);
    expect(screen.queryByPlaceholderText('Add a comment…')).toBeNull();
  });
});

describe('board WIP limits are per board (Oct 21 2026)', () => {
  beforeEach(() => localStorage.clear());

  it('keys each project, My Tasks and the unscoped board apart', () => {
    expect(wipStorageKey('p1', '')).toBe('nexus.board.wip:project:p1');
    expect(wipStorageKey('p2', 'me@x.com')).toBe('nexus.board.wip:project:p2');
    expect(wipStorageKey('', 'me@x.com')).toBe('nexus.board.wip:mine');
    expect(wipStorageKey('', '')).toBe('nexus.board.wip:all');
  });

  it("one project's limit does not show on another project's board, and the old shared key is not read", () => {
    localStorage.setItem('nexus.board.wip', JSON.stringify({ not_started: 1 }));
    localStorage.setItem(wipStorageKey('p1', ''), JSON.stringify({ in_progress: 5 }));
    const { rerender } = render(<BoardView visible={mockTasks} ctx={ctx} store={store} onOpen={() => {}} lockedProjectId="p1" defaultAssigneeId="" />);
    expect(screen.getByText('1 / 5')).toBeInTheDocument();
    expect(screen.queryByText('1 / 1')).toBeNull();
    rerender(<BoardView visible={mockTasks} ctx={ctx} store={store} onOpen={() => {}} lockedProjectId="p2" defaultAssigneeId="" />);
    expect(screen.queryByText('1 / 5')).toBeNull();
    expect(screen.queryByText('1 / 1')).toBeNull();
  });
});

describe('board keyboard path (Oct 21 2026)', () => {
  it('a card is focusable and Enter opens it; keys in its own controls do not', () => {
    const onOpen = vi.fn();
    render(<BoardView visible={mockTasks} ctx={ctx} store={store} onOpen={onOpen} lockedProjectId="" defaultAssigneeId="" />);
    const card = screen.getByText('Board task A').closest('[data-task-row]');
    expect(card.tabIndex).toBe(0);
    fireEvent.keyDown(card, { key: 'Enter' });
    expect(onOpen).toHaveBeenCalledWith('t1');
    onOpen.mockClear();
    fireEvent.keyDown(card.querySelector('button'), { key: 'Enter' });
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('Move To changes the status without a drag, and does not open the card', async () => {
    const onOpen = vi.fn();
    const setStatus = vi.fn(() => Promise.resolve());
    render(<BoardView visible={mockTasks} ctx={ctx} store={{ ...store, setStatus }} onOpen={onOpen} lockedProjectId="" defaultAssigneeId="" />);
    fireEvent.click(screen.getByLabelText('Move Board task A to another status'));
    const menu = await screen.findByRole('menu', { name: 'Move To' });
    const items = [...menu.querySelectorAll('[role="menuitem"]')];
    expect(items.find((b) => b.textContent.includes('Not Started')).disabled).toBe(true);   // where it is now
    fireEvent.click(items.find((b) => b.textContent.includes('In Progress')));
    expect(setStatus).toHaveBeenCalledWith('t1', 'in_progress');
    expect(onOpen).not.toHaveBeenCalled();
  });
});

describe('From Cubby on the Board (Neil, 12/14/2026)', () => {
  const tasks = [...mockTasks,
    { ...mockTasks[0], id: 'c1', title: 'Call Past Due Tenants - B123', cubbyTaskId: 'task_1' },
    { ...mockTasks[0], id: 'c2', title: 'Finished in Cubby', cubbyTaskId: 'task_2', completed: true, status: 'completed' }];
  const board = (over = {}) => <BoardView visible={tasks} ctx={ctx} store={store} onOpen={() => {}} lockedProjectId="p1" defaultAssigneeId="" {...over} />;

  it('keeps open Cubby tasks in a folded row under the columns', () => {
    render(board());
    expect(screen.getByTestId('board-columns').textContent).toContain('Finished in Cubby');
    expect(screen.queryByText('Call Past Due Tenants - B123')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /From Cubby\s*1/ }));
    const row = screen.getByTestId('board-cubby');
    expect(row.textContent).toContain('Call Past Due Tenants - B123');
    expect(row.textContent).not.toContain('Board task A');
    expect(row.querySelector('[title="Add Task"]')).toBeNull();
  });

  it('a card there still moves between statuses by dragging', () => {
    const setStatus = vi.fn();
    render(board({ store: { ...store, tasks, setStatus } }));
    fireEvent.click(screen.getByRole('button', { name: /From Cubby/ }));
    const row = screen.getByTestId('board-cubby');
    fireEvent.dragStart(row.querySelector('[data-flip="c1"]'));
    fireEvent.drop(row.querySelector('[data-board-column="in_progress"]'));
    expect(setStatus).toHaveBeenCalledWith('c1', 'in_progress');
  });

  it('is the last lane when the board is grouped, and is not there with no Cubby tasks', () => {
    const { container, rerender } = render(board({ group: 'priority', columns: 'status' }));
    const keys = () => [...container.querySelectorAll('[data-board-lane]')].map((e) => e.dataset.boardLane);
    expect(keys()).toEqual(['high', 'medium', 'cubby']);
    expect(container.querySelector('[data-board-lane="medium"]').textContent).not.toContain('B123');
    rerender(board({ visible: mockTasks, group: 'priority', columns: 'status' }));
    expect(keys()).toEqual(['high', 'medium']);
  });
});

// A status is offered on the boards of the projects it belongs to, so a task
// carrying another project's status had no column at all (12/22/2026).
describe('statuses that belong to another project', () => {
  const review = { id: 'st-1', label: 'Review', color: '#123456', projectIds: ['p1'] };
  const mine = [
    { ...mockTasks[0], id: 'r', title: 'In review', status: 'st-1', projectId: 'p1' },
    { ...mockTasks[0], id: 'q', title: 'Same project', projectId: 'p1' },
    { ...mockTasks[0], id: 'z', title: 'Other project', projectId: 'p2' },
  ];
  const dt = { dataTransfer: { effectAllowed: '', dropEffect: '', setData: () => {} } };
  const column = (key) => document.querySelector(`[data-board-column="${key}"]`);
  const myBoard = (over = {}) => {
    const s = { ...store, tasks: mine, taskById: Object.fromEntries(mine.map((t) => [t.id, t])), customStatuses: [review], setStatus: vi.fn(), ...over };
    render(<BoardView visible={mine} ctx={ctx} store={s} onOpen={() => {}} defaultAssigneeId="me@x.com" />);
    return s;
  };

  it('still shows the task, in a column named for its status', () => {
    myBoard();
    expect(column('st-1').textContent).toContain('Review');
    expect(column('st-1').textContent).toContain('In review');
    // Not a place to start a task in: it would belong to no project there.
    expect(column('st-1').querySelector('[title="Add Task"]')).toBeNull();
    expect(column('not_started').querySelector('[title="Add Task"]')).toBeTruthy();
  });

  it("takes only its own project's tasks", () => {
    const s = myBoard();
    const drag = (title) => {
      fireEvent.dragStart(screen.getByText(title).closest('[data-task-row]'), dt);
      fireEvent.drop(column('st-1'), dt);
    };
    drag('Other project');
    expect(s.setStatus).not.toHaveBeenCalled();
    drag('Same project');
    expect(s.setStatus).toHaveBeenCalledWith('q', 'st-1');
  });

  const addColumn = async (createCustomStatus, projectId) => {
    render(<BoardView visible={mockTasks} ctx={ctx} store={{ ...store, createCustomStatus }} onOpen={() => {}} lockedProjectId={projectId} defaultAssigneeId="" />);
    fireEvent.click(screen.getByText('Add Column'));
    fireEvent.change(screen.getByPlaceholderText('Column name'), { target: { value: 'Permitting' } });
    await act(async () => { fireEvent.keyDown(screen.getByPlaceholderText('Column name'), { key: 'Enter' }); });
  };

  it("Add Column on a project's board makes the status for that project", async () => {
    const create = vi.fn(() => Promise.resolve({}));
    await addColumn(create, 'p1');
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ label: 'Permitting', projectIds: ['p1'] }));
    expect(screen.queryByPlaceholderText('Column name')).toBeNull();
  });

  it('says so when the person may not add one, and keeps the name', async () => {
    const say = vi.spyOn(dialog, 'alert').mockImplementation(() => Promise.resolve());
    await addColumn(() => Promise.reject(Object.assign(new Error('Insufficient permissions'), { status: 401 })), 'p1');
    expect(say).toHaveBeenCalledWith('Only a manager can add a column to the board.');
    expect(screen.getByPlaceholderText('Column name').value).toBe('Permitting');
    say.mockRestore();
  });
});
