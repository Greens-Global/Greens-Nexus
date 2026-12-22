// Manage: an option keeps its id when it is renamed, a refused save says why
// and keeps the sheet open, and a list that could not be loaded never reads as
// an empty one (the Tasks review, 12/22/2026).
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { fieldOption } from './lib';
import { historyValueParts } from './fieldHistory';

vi.mock('../components/PersonHoverCard', () => ({ default: ({ children }) => children }));
const net = vi.hoisted(() => ({ fail: true, alert: null }));
const load = (rows) => () => (net.fail ? Promise.reject(new Error('offline')) : Promise.resolve(rows));
vi.mock('../api', () => ({ api: {
  getPeopleDirectory: () => Promise.resolve([]),
  getTaskSections: () => Promise.resolve([]),
  getRecycleBin: () => load([{ id: 't1', kind: 'task', name: 'Old gate task', deletedAt: '2026-12-01T00:00:00Z' }])(),
  getGlobalTaskActivity: () => load([{ id: 'a1', type: 'created', at: '2026-12-01T00:00:00Z', detail: 'created this task', entityTitle: 'Gate' }])(),
  getTaskAutomationRuns: () => load([{ id: 'r1', ruleName: 'Escalate', taskId: 't1', taskTitle: 'Gate', actions: [], at: '2026-12-01T00:00:00Z', event: 'created' }])(),
} }));
let store;
vi.mock('./TasksContext', () => ({ useTasks: () => store }));
vi.mock('./TasksWorkspace', () => ({ default: () => null }));
vi.mock('../ui/dialog', () => ({ dialog: { alert: (m) => { net.alert = m; }, confirm: () => Promise.resolve(true) } }));

const { default: ManageView, FieldModal, DeletedTasksTab } = await import('./ManageView');

beforeEach(() => {
  net.fail = true; net.alert = null;
  globalThis.matchMedia = (q) => ({
    matches: false, media: q, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false; },
  });
  store = {
    tasks: [], projects: [], teams: [], sections: [], customFields: [], customStatuses: [], templates: [], rules: [],
    statusOrder: ['not_started'], statusMeta: { not_started: { label: 'Not Started' } }, nameOf: (e) => e, refresh() {},
  };
});

const openTab = (label) => {
  render(<ManageView />);
  fireEvent.click(screen.getByRole('button', { name: label }));
};

const stage = {
  id: 'f1', name: 'Stage', type: 'select', appliesTo: ['task'],
  options: [{ id: 'Phase 1', label: 'Phase 1', color: '#2563eb' }, { id: 'x9', label: 'Build', color: '#16a34a' }],
};
const openField = (field, onSave = vi.fn()) => {
  render(<FieldModal field={field} onClose={() => {}} onSave={onSave} />);
  return onSave;
};
const optionsSaved = (onSave) => onSave.mock.calls[0][0].options.map((o) => [o.id, o.label]);

describe('custom field options', () => {
  it('a renamed option keeps its id; a new one is made with its name', () => {
    const onSave = openField(stage);
    fireEvent.change(screen.getByDisplayValue('Phase 1'), { target: { value: 'Phase One' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add Option' }));
    fireEvent.change(screen.getByPlaceholderText('Option 3'), { target: { value: 'Punch List' } });
    fireEvent.click(screen.getByText('Save Field'));
    expect(optionsSaved(onSave)).toEqual([['Phase 1', 'Phase One'], ['x9', 'Build'], ['Punch List', 'Punch List']]);
  });

  it('a new option never takes the id a renamed one was made with', () => {
    const onSave = openField({ ...stage, options: [{ id: 'Phase 1', label: 'Phase One' }] });
    fireEvent.click(screen.getByRole('button', { name: 'Add Option' }));
    fireEvent.change(screen.getByPlaceholderText('Option 2'), { target: { value: 'Phase 1' } });
    fireEvent.click(screen.getByText('Save Field'));
    expect(optionsSaved(onSave)).toEqual([['Phase 1', 'Phase One'], ['Phase 1 (2)', 'Phase 1']]);
  });

  it('nor the id of a renamed option removed in the same edit', () => {
    const onSave = openField({ ...stage, options: [{ id: 'Phase 1', label: 'Phase One' }, { id: 'x9', label: 'Build' }] });
    fireEvent.click(screen.getAllByTitle('Remove Option')[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Add Option' }));
    fireEvent.change(screen.getByPlaceholderText('Option 2'), { target: { value: 'Phase 1' } });
    fireEvent.click(screen.getByText('Save Field'));
    expect(optionsSaved(onSave)).toEqual([['x9', 'Build'], ['Phase 1 (2)', 'Phase 1']]);
  });

  it('options stored as plain words keep reading the same', () => {
    const onSave = openField({ ...stage, options: ['North', 'South'] });
    fireEvent.change(screen.getByDisplayValue('North'), { target: { value: 'North Yard' } });
    fireEvent.click(screen.getByText('Save Field'));
    expect(optionsSaved(onSave)).toEqual([['North', 'North Yard'], ['South', 'South']]);
  });

  it('a stored value is read by id before it is read by name', () => {
    const swapped = { id: 'f1', type: 'select', options: [{ id: 'A', label: 'B' }, { id: 'B', label: 'A' }] };
    expect(fieldOption(swapped, 'B').label).toBe('A');
    expect(fieldOption(swapped, 'A').label).toBe('B');
    const change = { field: 'customField', fieldId: 'f1', kind: 'select', from: 'A', to: 'B', labels: {} };
    expect(historyValueParts(change, 'to', { customFields: [swapped] })[0].text).toBe('A');
  });
});

describe('a refused save', () => {
  const refuse = () => Promise.reject(new Error('Only a manager can do that.'));

  it('keeps the field sheet open and says why', async () => {
    openField(stage, vi.fn(refuse));
    await act(async () => { fireEvent.click(screen.getByText('Save Field')); });
    expect(screen.getByRole('alert').textContent).toBe('Only a manager can do that.');
    expect(screen.getByText('Save Field').disabled).toBe(false);
  });

  it.each([
    ['Automation Rules', 'Add Rule', /Escalate anything/, 'createRule', 'Add Rule'],
    ['Custom Statuses', 'New Status', /Blocked/, 'createCustomStatus', 'Add Status'],
    ['Templates', 'New Template', /New hire onboarding/, 'createTemplate', 'Add Template'],
  ])('and so does one under %s', async (tab, open, name, call, button) => {
    store[call] = vi.fn(refuse);
    openTab(tab);
    fireEvent.click(screen.getAllByRole('button', { name: open })[0]);
    fireEvent.change(screen.getByPlaceholderText(name), { target: { value: 'Something' } });
    await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: button }).at(-1)); });
    expect(store[call]).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('alert').textContent).toBe('Only a manager can do that.');
    expect(screen.getByPlaceholderText(name).value).toBe('Something');
  });

  it('a rule that could not be switched says so', async () => {
    store.rules = [{ id: 'r1', name: 'Escalate', enabled: true, trigger: { type: 'created' }, conditions: [], actions: [] }];
    store.updateRule = vi.fn(refuse);
    openTab('Automation Rules');
    await act(async () => { fireEvent.click(screen.getByTitle('Enabled')); });
    expect(net.alert).toBe('Only a manager can do that.');
  });
});

describe('a load that failed', () => {
  const recovers = async (failedText, emptyText, loadedText) => {
    expect(await screen.findByText(failedText)).toBeTruthy();
    expect(screen.queryByText(emptyText)).toBeNull();
    net.fail = false;
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try Again' })); });
    expect(await screen.findByText(loadedText)).toBeTruthy();
  };

  it('the Recycle Bin', async () => {
    render(<DeletedTasksTab store={store} />);
    await recovers('The Recycle Bin could not be loaded.', 'Recycle Bin Is Empty', 'Old gate task');
  });

  it('the Activity Log', async () => {
    openTab('Activity Log');
    await recovers('The activity log could not be loaded.', 'No Activity Yet', 'Gate');
  });

  it('Automation Runs', async () => {
    openTab('Automation Rules');
    fireEvent.click(screen.getByRole('button', { name: 'Runs' }));
    await recovers('The runs could not be loaded.', 'No Runs Yet', 'Escalate');
  });
});
