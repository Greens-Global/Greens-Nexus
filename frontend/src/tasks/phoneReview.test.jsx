// The phone review of 01/01/2027, the Tasks half: what could not be done, or
// was lost, on a phone. Each of these failed before its fix.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, within, waitFor } from '@testing-library/react';
import { __resetBackToClose } from '../lib/useBackToClose';
import { scrollLockCount } from '../lib/useScrollLock';

vi.mock('../components/PersonHoverCard', () => ({ default: ({ children }) => children }));
vi.mock('../components/esign/PdfDoc', () => ({ PdfDoc: ({ file, url }) => <div data-testid="pdf-doc">{file ? 'from the signed viewer' : url}</div> }));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ canAccessModule: () => true }) }));
const viewerBlob = vi.hoisted(() => vi.fn());
vi.mock('../api', () => ({ api: new Proxy({}, { get: (_, k) => (k === 'viewerBlob' ? viewerBlob
  : () => Promise.resolve(k === 'getPeopleDirectory' ? [{ email: 'sai@x.com', name: 'Sai Malladi' }] : [])) }) }));

const base = { status: 'not_started', priority: 'medium', projectId: '', parentTaskId: '', subtaskIds: [], commentIds: [], attachmentIds: [],
  followerIds: [], tags: [], customFieldValues: {}, completed: false };
const main = { ...base, id: 'p', title: 'Inspect the roof', subtaskIds: ['a', 'b', 'c'] };
const subs = ['a', 'b', 'c'].map((id, i) => ({ ...base, id, title: `Step ${id}`, parentTaskId: 'p', position: i + 1 }));

let state;
vi.mock('./TasksContext', () => ({ useTasks: () => state }));
const store = () => {
  const tasks = [main, ...subs];
  return { tasks, taskById: Object.fromEntries(tasks.map((t) => [t.id, t])), teams: [], projects: [], customFields: [], savedViews: [],
    statusMeta: { not_started: { label: 'Not Started', color: '#888', tint: '#eee' } }, statusOrder: ['not_started'], statusOrderFor: () => ['not_started'],
    customStatuses: [], loading: false, projectName: () => '', teamName: () => '', nameOf: (e) => e, myEmail: 'me@x.com',
    updateTask: vi.fn(() => Promise.resolve({})), createTask: vi.fn(() => Promise.resolve({})),
    getComments: vi.fn(() => Promise.resolve([{ id: 'c1', taskId: 'p', authorId: 'sai@x.com', createdAt: '2027-01-01T10:00:00Z', reactions: {},
      body: '<p>See</p><img src="data:image/png;base64,AAAA" alt="roof">' }])) };
};

// `side`: a phone held sideways - wider than 640px, still a finger.
const screenIs = (kind) => {
  window.matchMedia = globalThis.matchMedia = (q) => ({
    matches: (kind === 'phone' && /max-width/.test(q)) || (kind !== 'computer' && /pointer: coarse/.test(q)),
    media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
};
const back = async () => { await act(async () => { window.history.back(); await new Promise((r) => setTimeout(r, 60)); }); };

const { default: TaskDetailDrawer } = await import('./TaskDetailDrawer');
const { AttachmentViewer } = await import('./components');
const { BottomSheet } = await import('./MobileTaskBar');
const { MobileFilters } = await import('./productivity');
const { ListColumnControls } = await import('./views/richlist');
const { CalendarView } = await import('./views/extras');
const { CustomChartsPanel } = await import('./views/charts');
const { caretMenuPos } = await import('./caretMenu');
const { default: RichDescription } = await import('./RichDescription');
const { EditorView } = await import('@tiptap/pm/view');

beforeEach(async () => {
  await new Promise((r) => setTimeout(r, 20));   // a history step of the last test lands first
  __resetBackToClose();
  localStorage.clear();
  window.scrollTo = vi.fn();
  window.history.replaceState({ depth: 2 }, '', '/tasks');
  state = store();
  screenIs('phone');
});
afterEach(() => { delete window.visualViewport; screenIs('computer'); });

describe('Add Subtask on a phone', () => {
  it('has a line of its own, with the choices and Add under it', () => {
    render(<TaskDetailDrawer taskId="p" onClose={() => {}} />);
    const row = screen.getByTestId('subtask-add');
    expect(row.style.flexWrap).toBe('wrap');
    expect(within(row).getByPlaceholderText('Add subtask').style.flex).toBe('1 1 calc(100% - 24px)');
  });
  it('stays one line on a computer', () => {
    screenIs('computer');
    render(<TaskDetailDrawer taskId="p" onClose={() => {}} />);
    const row = screen.getByTestId('subtask-add');
    expect(row.style.flexWrap).toBe('');
    expect(within(row).getByPlaceholderText('Add a subtask').style.minWidth).toBe('0');
  });
});

describe('the task drawer on a phone', () => {
  it('is a dialog over a page that stays still; a computer is unchanged', () => {
    const { unmount } = render(<TaskDetailDrawer taskId="p" onClose={() => {}} />);
    expect(screen.getByRole('dialog', { name: main.title }).getAttribute('aria-modal')).toBe('true');
    expect(scrollLockCount()).toBe(1);
    expect(document.body.style.overflow).toBe('hidden');   // what pull-to-refresh stands down for
    unmount();
    expect(scrollLockCount()).toBe(0);
    screenIs('computer');
    render(<TaskDetailDrawer taskId="p" onClose={() => {}} />);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(scrollLockCount()).toBe(0);
  });

  it('ends above the keyboard', () => {
    Object.defineProperty(window, 'visualViewport', { configurable: true,
      value: { height: 400, offsetTop: 30, offsetLeft: 0, width: 390, scale: 1, addEventListener() {}, removeEventListener() {} } });
    render(<TaskDetailDrawer taskId="p" onClose={() => {}} />);
    const overlay = document.querySelector('[data-nx-task-drawer]');
    expect(overlay.style.top).toBe('30px');
    expect(overlay.style.height).toBe('400px');
    fireEvent.click(screen.getByTitle('Share'));
    expect(screen.getByRole('dialog', { name: /^Share / }).parentElement.style.height).toBe('400px');
  });

  it.each(['phone', 'side'])('Back closes the task, not the screen (%s)', async (kind) => {
    screenIs(kind);
    const onClose = vi.fn();
    render(<TaskDetailDrawer taskId="p" onClose={onClose} />);
    await back();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(window.location.pathname).toBe('/tasks');
  });

  it('Back from a photo closes the photo and leaves the task open', async () => {
    const onClose = vi.fn();
    render(<TaskDetailDrawer taskId="p" onClose={onClose} />);
    fireEvent.click(await screen.findByAltText('roof'));
    expect(screen.getByLabelText('Close viewer')).toBeTruthy();
    await back();
    expect(screen.queryByLabelText('Close viewer')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: main.title })).toBeTruthy();
  });

  it('Back from Share closes Share only', async () => {
    const onClose = vi.fn();
    render(<TaskDetailDrawer taskId="p" onClose={onClose} />);
    fireEvent.click(screen.getByTitle('Share'));
    await back();
    expect(screen.queryByRole('dialog', { name: /^Share / })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });
});

it('Back closes a bottom sheet on a phone held sideways', async () => {
  screenIs('side');
  const onClose = vi.fn();
  render(<BottomSheet title="View" onClose={onClose}>x</BottomSheet>);
  await back();
  expect(onClose).toHaveBeenCalledTimes(1);
});

describe('reordering subtasks', () => {
  it('a finger drags the grip, and the order is saved', () => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function () {
      const i = ['a', 'b', 'c'].indexOf(this.dataset?.testid?.replace('drag-row-', ''));
      return { top: Math.max(0, i) * 40, height: 40, bottom: 0, left: 0, right: 0, width: 300, x: 0, y: 0 };
    });
    render(<TaskDetailDrawer taskId="p" onClose={() => {}} />);
    const grip = screen.getAllByLabelText('Drag to reorder subtask')[0];
    // jsdom's fireEvent has no pointer coordinates of its own.
    const at = (type, clientY) => fireEvent(grip, Object.assign(new MouseEvent(type, { bubbles: true, clientY }), { pointerId: 1 }));
    at('pointerdown', 20); at('pointermove', 110); at('pointerup', 110);
    expect(state.updateTask.mock.calls).toEqual([['b', { position: 1 }], ['c', { position: 2 }], ['a', { position: 3 }], ['p', { subtaskOrder: 'manual' }]]);
    // Letting go on the grip is not a tap on the row.
    fireEvent.click(grip);
    expect(screen.queryByTestId('subtask-of')).toBeNull();
    vi.restoreAllMocks();
  });
  it('a mouse keeps its own drag', () => {
    screenIs('computer');
    render(<TaskDetailDrawer taskId="p" onClose={() => {}} />);
    expect(document.querySelector('[data-subtask-row="a"]').getAttribute('draggable')).toBe('true');
    expect(screen.getByLabelText('Move Step a (drag, or Up / Down)')).toBeTruthy();
    expect(screen.queryByLabelText('Drag to reorder subtask')).toBeNull();
  });
});

it('Hide and + Column open over the phone\'s Filter & Sort sheet', () => {
  render(<MobileFilters filters={{ statuses: [], priorities: [], assigneeIds: [] }} setFilters={() => {}} sort={{ key: 'title', dir: 'asc' }} setSort={() => {}} onClose={() => {}}
    columnControls={<ListColumnControls hidden={new Set()} setHidden={() => {}} customFields={[]} createCustomField={vi.fn()} teams={[]} allCustomFields={[]} />} />);
  const sheet = Number(screen.getByRole('dialog', { name: 'Filter & Sort' }).parentElement.style.zIndex);
  fireEvent.click(screen.getByTitle('Hide Columns'));
  let panel = screen.getByText('Priority');
  while (panel.parentElement !== document.body) panel = panel.parentElement;
  expect(Number(panel.style.zIndex)).toBeGreaterThan(sheet);
});

describe('a PDF attachment', () => {
  const own = { name: 'plans.pdf', url: 'http://localhost:3000/files/view?u=x.pdf' };
  it('is drawn page by page on a touch screen', async () => {
    render(<AttachmentViewer att={{ name: 'plans.pdf', url: 'https://x/plans.pdf' }} onClose={() => {}} />);
    expect((await screen.findByTestId('pdf-doc')).textContent).toBe('https://x/plans.pdf');
    expect(document.querySelector('iframe')).toBeNull();
  });
  it('reads one of our files through the signed viewer, and says when it cannot', async () => {
    const view = await import('../lib/storageView');
    const url = `${view.VIEW_PREFIX}plans.pdf`;
    viewerBlob.mockResolvedValueOnce({ blob: new Blob(['x']) });
    const { unmount } = render(<AttachmentViewer att={{ ...own, url }} onClose={() => {}} />);
    expect((await screen.findByTestId('pdf-doc')).textContent).toBe('from the signed viewer');
    unmount();
    viewerBlob.mockRejectedValueOnce(new Error('offline'));
    render(<AttachmentViewer att={{ ...own, url }} onClose={() => {}} />);
    expect((await screen.findByRole('alert')).textContent).toContain('could not be opened here');
  });
  it('keeps the browser\'s own viewer on a computer', () => {
    screenIs('computer');
    render(<AttachmentViewer att={{ name: 'plans.pdf', url: 'https://x/plans.pdf' }} onClose={() => {}} />);
    expect(document.querySelector('iframe')).not.toBeNull();
  });
});

describe('a list opened by typing', () => {
  const editor = (top) => ({ state: { doc: { content: { size: 99 } } }, view: { coordsAtPos: () => ({ left: 380, top, bottom: top + 20 }) } });
  const seen = (height) => Object.defineProperty(window, 'visualViewport', { configurable: true,
    value: { height, offsetTop: 0, offsetLeft: 0, width: 390, scale: 1 } });
  it('goes above the caret when the keyboard has the room below it', () => {
    seen(400);
    const at = caretMenuPos(editor(330), 1, 260, 200);
    expect(at.top + 200).toBeLessThanOrEqual(330);
    expect(at.left + 260).toBeLessThanOrEqual(window.innerWidth);
  });
  const typeAt = async () => {
    vi.spyOn(EditorView.prototype, 'coordsAtPos').mockReturnValue({ left: 40, right: 40, top: 360, bottom: 380 });
    const { container } = render(<RichDescription value="" onChange={() => {}} mentionPeople={[{ email: 'sai@x.com', name: 'Sai Malladi' }]} />);
    await waitFor(() => expect(container.querySelector('.ProseMirror')?.editor).toBeTruthy());
    await act(async () => { container.querySelector('.ProseMirror').editor.chain().insertContent('@sai').run(); });
    return screen.findByTestId('mention-list');
  };
  it('is the @ list of a comment box: over the page and above the keyboard on a phone', async () => {
    seen(400);
    window.visualViewport.addEventListener = window.visualViewport.removeEventListener = () => {};
    const list = await typeAt();
    expect(list.parentElement).toBe(document.body);
    expect(list.style.position).toBe('fixed');
    expect(parseInt(list.style.top, 10)).toBeLessThan(360);
    vi.restoreAllMocks();
  });
  it('and stays under the box on a computer', async () => {
    screenIs('computer');
    const list = await typeAt();
    expect(list.style.position).toBe('absolute');
    expect(list.style.bottom).toBe('-6px');
    vi.restoreAllMocks();
  });
  it('goes below when it fits there', () => {
    seen(700);
    expect(caretMenuPos(editor(100), 1, 260, 200).top).toBe(126);
  });
});

describe('the calendar\'s + on a day', () => {
  const cal = () => render(<CalendarView tasks={[]} onOpen={() => {}} onCreate={onCreate} />);
  const onCreate = vi.fn();
  it('stands on every day of the month on a touch screen', () => {
    cal();
    const plus = screen.getAllByTitle('Add Task');
    expect(plus.length).toBeGreaterThan(27);
    fireEvent.click(plus[0]);
    expect(onCreate).toHaveBeenCalledWith(expect.stringMatching(/-01$/));
  });
  it('waits for the mouse on a computer', () => {
    screenIs('computer');
    cal();
    expect(screen.queryByTitle('Add Task')).toBeNull();
  });
});

describe('Add Chart on a phone', () => {
  it('covers the floating bar, and Back closes it after asking', async () => {
    render(<CustomChartsPanel scopeKey="workspace" tasks={[]} store={state} />);
    fireEvent.click(screen.getAllByRole('button', { name: /Add Chart/ })[0]);
    const sheet = screen.getByRole('dialog', { name: 'Add Chart' });
    expect(sheet.parentElement.parentElement).toBe(document.body);
    expect(Number(sheet.parentElement.style.zIndex)).toBeGreaterThan(2500);
    fireEvent.change(sheet.querySelector('input'), { target: { value: 'Open by person' } });
    await back();
    expect(screen.getByRole('dialog', { name: 'Add Chart' })).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Discard Changes' })); });
    expect(screen.queryByRole('dialog', { name: 'Add Chart' })).toBeNull();
    expect(window.location.pathname).toBe('/tasks');
  });
});
