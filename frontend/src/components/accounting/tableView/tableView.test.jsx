import { describe, it, expect, vi, beforeEach, afterEach, beforeAll } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';

// The standard table view on a screen (10/23 meeting, item 01): the Filters
// panel (rules, All / Any, the count on the button), a heading's value list
// and menu (sort, filter this column, manual width, move, hide, show hidden),
// saved views per person (Unsaved, Update, Clear) that survive a refresh, and
// totals / export that follow the filter.

vi.mock('../../../api', () => ({
  api: {
    getAccountingPrefs: vi.fn(async () => ({ prefs: {} })),
    saveAccountingPrefs: vi.fn(async (p) => ({ prefs: p })),
  },
}));

import { api } from '../../../api';
import { resetAccountingPrefs } from '../prefs';
import { TableViewBar, ViewHead, useTableView, viewTable } from '.';
import { sumColumn } from './model';

const COLUMNS = [
  { key: 'date', label: 'Date', type: 'date', value: (r) => r.date, text: (r) => `${r.date.slice(5, 7)}/${r.date.slice(8, 10)}/${r.date.slice(0, 4)}`, width: 100 },
  { key: 'customer', label: 'Customer', text: (r) => r.customer, width: 200 },
  { key: 'credit', label: 'Credit', type: 'amount', value: (r) => r.credit, text: (r) => r.credit.toFixed(2), width: 110, total: true },
  { key: 'memo', label: 'Memo', text: (r) => r.memo, off: true, width: 200 },
];
const ROWS = [
  { id: 1, date: '2026-09-23', customer: 'Greens Sachse', credit: 3000, memo: 'Sept' },
  { id: 2, date: '2026-09-23', customer: 'Greens Austin', credit: 3921.42, memo: 'Sept' },
  { id: 3, date: '2026-08-21', customer: 'Greens Fairfield', credit: 3000, memo: 'Aug' },
  { id: 4, date: '2026-08-21', customer: 'Greens Austin', credit: 3828.24, memo: 'Aug' },
];

let lastExport = null;
function Harness({ tableKey = 'test-table' }) {
  const view = useTableView(tableKey, COLUMNS, ROWS);
  const credit = COLUMNS[2];
  return (
    <div>
      <div role="toolbar" aria-label="Controls"><TableViewBar view={view} /></div>
      <button type="button" onClick={() => { lastExport = viewTable(view.rows, view.columns, { title: 'Lines' }); }}>Export Now</button>
      <table>
        <thead><tr>{view.columns.map((c) => <ViewHead key={c.key} view={view} col={c} style={{ position: 'relative', width: c.width }} data-testid={`th-${c.key}`} />)}</tr></thead>
        <tbody>
          {view.rows.map((r) => <tr key={r.id} data-testid="row">{view.columns.map((c) => <td key={c.key}>{c.text(r)}</td>)}</tr>)}
          <tr><td data-testid="total">{sumColumn(view.rows, credit).toFixed(2)}</td></tr>
        </tbody>
      </table>
    </div>
  );
}
const rows = () => screen.queryAllByTestId('row').map((tr) => tr.textContent);
const headings = () => Array.from(document.querySelectorAll('thead th')).map((th) => th.querySelector('.acct-vh-text')?.textContent);
const flushSave = () => act(async () => { await new Promise((r) => setTimeout(r, 450)); });

beforeEach(() => { vi.clearAllMocks(); resetAccountingPrefs(); localStorage.clear(); lastExport = null; });


// The standard table view's panels load on first use (10/23 item 01): fetched
// once up front, so a busy run never waits on them inside a test.
beforeAll(async () => { await import('./panels'); }, 30000);
describe('Filters panel', () => {
  it('adds rules (field, condition, value), matches All or Any, counts them, deletes one', async () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    const panel = await screen.findByRole('dialog', { name: 'Filters' });
    fireEvent.click(within(panel).getByRole('button', { name: /Add Filter/ }));
    fireEvent.change(within(panel).getByRole('combobox', { name: 'Rule 1 field' }), { target: { value: 'customer' } });
    expect(within(panel).getByRole('combobox', { name: 'Rule 1 condition' }).value).toBe('contains');
    fireEvent.change(within(panel).getByRole('textbox', { name: 'Rule 1 value' }), { target: { value: 'austin' } });
    expect(rows()).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Filters (1 on)' })).toBeTruthy();
    expect(screen.getByTestId('total').textContent).toBe('7749.66');

    // A second rule on the amount: All = both, Any = either.
    fireEvent.click(within(panel).getByRole('button', { name: /Add Filter/ }));
    fireEvent.change(within(panel).getByRole('combobox', { name: 'Rule 2 field' }), { target: { value: 'credit' } });
    fireEvent.change(within(panel).getByRole('combobox', { name: 'Rule 2 condition' }), { target: { value: 'lt' } });
    fireEvent.change(within(panel).getByRole('textbox', { name: 'Rule 2 value' }), { target: { value: '3,900' } });
    expect(rows()).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Filters (2 on)' })).toBeTruthy();
    fireEvent.change(within(panel).getByRole('combobox', { name: 'Match all or any rule' }), { target: { value: 'any' } });
    expect(rows()).toHaveLength(4);
    expect(screen.getByTestId('total').textContent).toBe('13749.66');

    fireEvent.click(within(panel).getByRole('button', { name: 'Delete rule 2' }));
    expect(rows()).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Filters (1 on)' })).toBeTruthy();
  });

  it('offers Between for amounts and dates, and Is Empty with no value box', async () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    const panel = await screen.findByRole('dialog', { name: 'Filters' });
    fireEvent.click(within(panel).getByRole('button', { name: /Add Filter/ }));
    fireEvent.change(within(panel).getByRole('combobox', { name: 'Rule 1 field' }), { target: { value: 'credit' } });
    fireEvent.change(within(panel).getByRole('combobox', { name: 'Rule 1 condition' }), { target: { value: 'between' } });
    fireEvent.change(within(panel).getByRole('textbox', { name: 'Rule 1 value' }), { target: { value: '3,500' } });
    fireEvent.change(within(panel).getByRole('textbox', { name: 'Rule 1 second value' }), { target: { value: '3,900' } });
    expect(rows().map((t) => t.includes('3828.24'))).toEqual([true]);
    fireEvent.change(within(panel).getByRole('combobox', { name: 'Rule 1 field' }), { target: { value: 'date' } });
    const conditions = Array.from(within(panel).getByRole('combobox', { name: 'Rule 1 condition' }).options).map((o) => o.textContent);
    expect(conditions).toEqual(expect.arrayContaining(['Is Before', 'Is After', 'Is Between', 'Is Empty']));
    fireEvent.change(within(panel).getByRole('combobox', { name: 'Rule 1 condition' }), { target: { value: 'empty' } });
    expect(within(panel).queryByRole('textbox', { name: 'Rule 1 value' })).toBeNull();
    expect(rows()).toHaveLength(0);
  });
});

describe('a heading', () => {
  it('filters by picking values from its list, with a search in the list', async () => {
    render(<Harness />);
    // Excel's way (12/14/2026): tick in the list, then OK.
    fireEvent.click(screen.getByRole('button', { name: 'Customer sort and filter' }));
    let list = await screen.findByRole('dialog', { name: 'Customer column' });
    expect(within(list).getAllByRole('checkbox').map((b) => b.checked)).toEqual([true, true, true, true]);    // (Select All) + 3 customers
    fireEvent.click(within(list).getByRole('checkbox', { name: /Greens Austin/ }));
    expect(rows()).toHaveLength(4);                                    // nothing changes before OK
    fireEvent.click(within(list).getByRole('button', { name: 'OK' }));
    expect(rows()).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Filters (1 on)' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Customer sort and filter (filtered)' }));
    list = await screen.findByRole('dialog', { name: 'Customer column' });
    fireEvent.change(within(list).getByRole('textbox', { name: 'Search Customer values' }), { target: { value: 'fair' } });
    expect(within(list).getAllByRole('checkbox')).toHaveLength(2);    // select-all of the results + Fairfield
    fireEvent.click(within(list).getByRole('button', { name: /Clear Filter From/ }));
    expect(rows()).toHaveLength(4);
  });

  it('opens its menu: sort, move, hide, show hidden, manual width, filter this column', async () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: /^Credit - column menu/ }));
    let menu = await screen.findByRole('dialog', { name: 'Credit column' });
    fireEvent.click(within(menu).getByRole('menuitemradio', { name: /Sort (Descending|Z to A|Largest to Smallest|Newest to Oldest)/ }));
    expect(rows()[0]).toContain('3921.42');
    expect(screen.getByTestId('th-credit').getAttribute('aria-sort')).toBe('descending');

    fireEvent.click(screen.getByRole('button', { name: /^Credit, sorted descending - column menu/ }));
    menu = await screen.findByRole('dialog', { name: 'Credit column' });
    fireEvent.click(within(menu).getByRole('button', { name: /Move Left/ }));
    expect(headings()).toEqual(['Date', 'Credit', 'Customer']);

    fireEvent.click(screen.getByRole('button', { name: /^Date - column menu/ }));
    menu = await screen.findByRole('dialog', { name: 'Date column' });
    expect(within(menu).getByRole('button', { name: /Move Left/ }).disabled).toBe(true);
    fireEvent.click(within(menu).getByRole('button', { name: /Hide Column/ }));
    expect(headings()).toEqual(['Credit', 'Customer']);

    fireEvent.click(screen.getByRole('button', { name: /^Customer - column menu/ }));
    menu = await screen.findByRole('dialog', { name: 'Customer column' });
    fireEvent.click(within(menu).getByRole('button', { name: /Show Hidden Column \(2\)/ }));
    fireEvent.click(within(menu).getByRole('button', { name: 'Memo' }));
    expect(headings()).toEqual(['Credit', 'Customer', 'Memo']);

    fireEvent.click(screen.getByRole('button', { name: /^Customer - column menu/ }));
    menu = await screen.findByRole('dialog', { name: 'Customer column' });
    fireEvent.click(within(menu).getByRole('button', { name: /Manual Width/ }));
    fireEvent.change(within(menu).getByRole('spinbutton', { name: 'Customer width in pixels' }), { target: { value: '320' } });
    fireEvent.click(within(menu).getByRole('button', { name: 'Set' }));
    expect(screen.getByTestId('th-customer').style.width).toBe('320px');

    // A condition is written in the menu itself (Excel's Text / Number / Date Filters).
    fireEvent.click(screen.getByRole('button', { name: /^Customer - column menu/ }));
    menu = await screen.findByRole('dialog', { name: 'Customer column' });
    fireEvent.click(within(menu).getByRole('button', { name: /Text Filters|Filters/ }));
    expect(within(menu).getByRole('combobox', { name: 'Customer condition' })).toBeTruthy();
  });
});

describe('the Columns list', () => {
  // Neil, 12/01/2026: drag a row to reorder; the grip's Up / Down keys do the same.
  it('reorders by dragging a row onto another, and by the arrow keys on its grip', async () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Show or Hide Columns' }));
    const list = await screen.findByRole('dialog', { name: 'Columns' });
    const dt = { setData: () => {}, effectAllowed: '', dropEffect: '' };
    fireEvent.dragStart(within(list).getByTestId('col-row-credit'), { dataTransfer: dt });
    fireEvent.dragOver(within(list).getByTestId('col-row-date'), { dataTransfer: dt });
    fireEvent.drop(within(list).getByTestId('col-row-date'), { dataTransfer: dt });
    expect(headings()).toEqual(['Credit', 'Date', 'Customer']);
    fireEvent.keyDown(within(list).getByRole('button', { name: /^Move Credit/ }), { key: 'ArrowDown' });
    expect(headings()).toEqual(['Date', 'Credit', 'Customer']);
    expect(within(list).queryByRole('button', { name: /left$/ })).toBeNull();
  });
});

describe('dragging a heading', () => {
  // Neil, 12/02/2026: "add drag on the headers too ... Excel style or better".
  // jsdom lays nothing out: each heading is given a 100px slot in its order.
  let rectSpy;
  beforeEach(() => {
    rectSpy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function rect() {
      const th = this.closest?.('[data-col]');
      const i = th ? Array.from(th.parentElement.children).indexOf(th) : 0;
      const left = th ? i * 100 : 0;
      const width = th ? 100 : 400;
      return { left, right: left + width, top: 0, bottom: 300, width, height: 300, x: left, y: 0, toJSON: () => ({}) };
    });
  });
  // The click guard a drag leaves lives one tick (headDrag's swallowClick).
  afterEach(async () => { rectSpy.mockRestore(); await new Promise((r) => setTimeout(r, 0)); });
  const label = (key) => within(screen.getByTestId(`th-${key}`)).getByRole('button', { name: /column menu/ });
  const pointer = (type, x, target = window) => act(() => {
    target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: 10, button: 0 }));
  });

  it('moves the column to the gap it is dropped in, without opening the menu', async () => {
    render(<Harness />);
    expect(headings()).toEqual(['Date', 'Customer', 'Credit']);
    pointer('pointerdown', 250, label('credit'));
    pointer('pointermove', 240);
    pointer('pointermove', 30);
    expect(document.querySelector('.nx-col-ghost')?.textContent).toMatch(/^Credit/);
    expect(document.querySelector('.nx-col-drop').style.display).toBe('block');
    expect(screen.getByTestId('th-credit').classList.contains('nx-col-lifted')).toBe(true);
    pointer('pointerup', 30);
    fireEvent.click(label('credit'));
    expect(headings()).toEqual(['Credit', 'Date', 'Customer']);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.querySelector('.nx-col-ghost')).toBeNull();
    expect(document.querySelector('.nx-col-drop')).toBeNull();
    expect(screen.getByText('Unsaved')).toBeTruthy();
  });

  it('drops after the last column past its middle, shows no line where it already is, and Escape puts it back', async () => {
    render(<Harness />);
    pointer('pointerdown', 50, label('date'));
    pointer('pointermove', 60);
    expect(document.querySelector('.nx-col-drop').style.display).toBe('none');
    pointer('pointermove', 280);
    pointer('pointerup', 280);
    expect(headings()).toEqual(['Customer', 'Credit', 'Date']);

    pointer('pointerdown', 150, label('credit'));
    pointer('pointermove', 20);
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(document.querySelector('.nx-col-ghost')).toBeNull();
    pointer('pointerup', 20);
    expect(headings()).toEqual(['Customer', 'Credit', 'Date']);
  });

  it('a press that does not move is still the click that opens the menu', async () => {
    render(<Harness />);
    pointer('pointerdown', 150, label('customer'));
    pointer('pointermove', 152);
    pointer('pointerup', 152);
    fireEvent.click(label('customer'));
    expect(await screen.findByRole('dialog', { name: 'Customer column' })).toBeTruthy();
    expect(headings()).toEqual(['Date', 'Customer', 'Credit']);
  });
});

describe('saved views', () => {
  // MRE in production showed Unsaved and Update on a fresh open: a press on a
  // heading's edge that never moved it wrote the width the column already had.
  // A real drag is kept for the person but never makes the view read Unsaved
  // (Neil, 12/16/2026: widths save themselves, the way Excel keeps them).
  it('a press on the resize edge that does not move it saves nothing; a real drag is saved and leaves the view clean', async () => {
    render(<Harness />);
    const edge = within(screen.getByTestId('th-customer')).getByRole('separator');
    // jsdom has no PointerEvent: a MouseEvent of the pointer type carries clientX.
    const press = (to) => {
      fireEvent(edge, new MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 100 }));
      act(() => { window.dispatchEvent(new MouseEvent('pointermove', { clientX: to })); });
      act(() => { window.dispatchEvent(new MouseEvent('pointerup', { clientX: to })); });
    };
    press(100);
    await flushSave();
    expect(screen.queryByText('Unsaved')).toBeNull();
    expect(api.saveAccountingPrefs).not.toHaveBeenCalled();
    press(220);
    await flushSave();
    expect(screen.queryByText('Unsaved')).toBeNull();
    await waitFor(() => expect(api.saveAccountingPrefs).toHaveBeenCalled(), { timeout: 2000 });
    const sent = JSON.stringify(api.saveAccountingPrefs.mock.calls.at(-1));
    expect(sent).toMatch(/"widths":\{"customer":\d+\}/);
  });

  it('marks a change Unsaved, saves it as a view, updates it, clears back to it - per person, kept on the server', async () => {
    const { unmount } = render(<Harness />);
    expect(screen.queryByText('Unsaved')).toBeNull();
    expect(screen.getByRole('button', { name: 'View: Built-in Default' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Customer sort and filter' }));
    const list = await screen.findByRole('dialog', { name: 'Customer column' });
    fireEvent.click(within(list).getByRole('checkbox', { name: /Greens Austin/ }));
    fireEvent.click(within(list).getByRole('button', { name: 'OK' }));
    expect(screen.getByText('Unsaved')).toBeTruthy();

    // Update on the built-in default asks for a name.
    fireEvent.click(screen.getByRole('button', { name: /Update/ }));
    const views = await screen.findByRole('menu', { name: 'Views' });
    fireEvent.change(within(views).getByRole('textbox', { name: 'Save As a New View' }), { target: { value: 'No Austin' } });
    fireEvent.click(within(views).getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('button', { name: 'View: No Austin' })).toBeTruthy();
    expect(screen.queryByText('Unsaved')).toBeNull();

    // A change on the saved view, then Clear goes back to the view's state.
    fireEvent.click(screen.getByRole('button', { name: /^Credit - column menu/ }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Credit column' })).getByRole('menuitemradio', { name: /Sort (Ascending|A to Z|Smallest to Largest|Oldest to Newest)/ }));
    expect(screen.getByText('Unsaved')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(screen.queryByText('Unsaved')).toBeNull();
    expect(rows()).toHaveLength(2);
    expect(screen.getByTestId('th-credit').getAttribute('aria-sort')).toBeNull();

    // Update writes the change into the view.
    fireEvent.click(screen.getByRole('button', { name: /^Credit - column menu/ }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Credit column' })).getByRole('menuitemradio', { name: /Sort (Ascending|A to Z|Smallest to Largest|Oldest to Newest)/ }));
    fireEvent.click(screen.getByRole('button', { name: /Update/ }));
    expect(screen.queryByText('Unsaved')).toBeNull();

    // Kept on the server (the person's own layout) - a refresh / sign-out finds it there.
    await waitFor(() => expect(api.saveAccountingPrefs).toHaveBeenCalled(), { timeout: 2000 });
    const saved = api.saveAccountingPrefs.mock.calls.at(-1)[0];
    const entry = saved.tableViews['test-table'];
    expect(entry.list).toHaveLength(1);
    expect(entry.list[0]).toMatchObject({ name: 'No Austin', state: { picks: { customer: { out: ['Greens Austin'] } }, sort: { col: 'credit', dir: 'asc' } } });
    expect(entry.active).toBe(entry.list[0].id);
    unmount();

    // A new session: nothing local, the server hands the layout back.
    resetAccountingPrefs();
    localStorage.clear();
    api.getAccountingPrefs.mockResolvedValueOnce({ prefs: saved });
    render(<Harness />);
    expect(await screen.findByRole('button', { name: 'View: No Austin' })).toBeTruthy();
    expect(rows()).toHaveLength(2);
    expect(rows()[0]).toContain('3000.00');

    // Back to the built-in default, and the view can be deleted.
    fireEvent.click(screen.getByRole('button', { name: 'View: No Austin' }));
    const menu = await screen.findByRole('menu', { name: 'Views' });
    fireEvent.click(within(menu).getByRole('menuitemradio', { name: /Built-in Default/ }));
    expect(rows()).toHaveLength(4);
  });

  it('keeps an unsaved change through a refresh, still marked Unsaved', async () => {
    const { unmount } = render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: /^Credit - column menu/ }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Credit column' })).getByRole('menuitemradio', { name: /Sort (Descending|Z to A|Largest to Smallest|Newest to Oldest)/ }));
    await flushSave();
    unmount();
    render(<Harness />);
    expect(screen.getByText('Unsaved')).toBeTruthy();
    expect(rows()[0]).toContain('3921.42');
  });

  it('each table keeps its own views', async () => {
    render(<><Harness tableKey="a" /><Harness tableKey="b" /></>);
    const [first] = screen.getAllByRole('button', { name: /^Credit - column menu/ });
    fireEvent.click(first);
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Credit column' })).getByRole('menuitemradio', { name: /Sort (Descending|Z to A|Largest to Smallest|Newest to Oldest)/ }));
    expect(screen.getAllByText('Unsaved')).toHaveLength(1);
  });
});

describe('round 3 fixes', () => {
  const saveView = async (name) => {
    fireEvent.click(screen.getByRole('button', { name: /^Credit - column menu/ }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Credit column' })).getByRole('menuitemradio', { name: /Sort (Descending|Z to A|Largest to Smallest|Newest to Oldest)/ }));
    fireEvent.click(screen.getByRole('button', { name: /Update/ }));
    const views = await screen.findByRole('menu', { name: 'Views' });
    fireEvent.change(within(views).getByRole('textbox', { name: 'Save As a New View' }), { target: { value: name } });
    fireEvent.click(within(views).getByRole('button', { name: 'Save' }));
  };

  it('fix 3: Manual Width takes any whole number in range, not only multiples of 10', async () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: /^Customer - column menu/ }));
    const menu = await screen.findByRole('dialog', { name: 'Customer column' });
    fireEvent.click(within(menu).getByRole('button', { name: /Manual Width/ }));
    const box = within(menu).getByRole('spinbutton', { name: 'Customer width in pixels' });
    expect(box.getAttribute('step')).toBe('1');
    expect([box.getAttribute('min'), box.getAttribute('max')]).toEqual(['40', '1200']);
    fireEvent.change(box, { target: { value: '333' } });
    expect(box.validity?.stepMismatch ?? false).toBe(false);
    fireEvent.click(within(menu).getByRole('button', { name: 'Set' }));
    expect(screen.getByTestId('th-customer').style.width).toBe('333px');
  });

  it('fix 4: the button, the panel from a heading and the bar panel are all "Filters"; Add a Rule is Title Case', async () => {
    render(<Harness />);
    expect(screen.getByRole('button', { name: 'Filters' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    const panel = await screen.findByRole('dialog', { name: 'Filters' });
    expect(within(panel).getByText('Filters')).toBeTruthy();
    expect(within(panel).getByRole('button', { name: /Add Filter/ }).getAttribute('title')).toBe('Add a Rule');
    expect(screen.queryByText(/Row Filters/)).toBeNull();
  });

  it('fix 6: a saved view the server refuses says so, and that it may be lost on a reload', async () => {
    api.saveAccountingPrefs.mockRejectedValue(Object.assign(new Error('Forbidden'), { status: 403 }));
    render(<Harness />);
    await saveView('Mine');
    const alert = await screen.findByRole('alert', {}, { timeout: 2000 });
    expect(alert.textContent).toContain("Couldn't save your view to your account. It may be lost when you reload the page.");
    expect(JSON.parse(localStorage.getItem('nexus-accounting-prefs')).tableViews['test-table'].list[0].name).toBe('Mine');
    fireEvent.click(within(alert).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('alert')).toBeNull();
    api.saveAccountingPrefs.mockReset();
    api.saveAccountingPrefs.mockImplementation(async (p) => ({ prefs: p }));
  });

  it('fix 6: no connection says so too, and the next good save takes the message away', async () => {
    api.saveAccountingPrefs.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    render(<Harness />);
    await saveView('Mine');
    expect((await screen.findByRole('alert', {}, { timeout: 2000 })).textContent).toContain('the server could not be reached');
    fireEvent.click(screen.getByRole('button', { name: /^Credit, sorted descending - column menu/ }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Credit column' })).getByRole('menuitemradio', { name: /Sort (Ascending|A to Z|Smallest to Largest|Oldest to Newest)/ }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull(), { timeout: 2500 });
  });

  it('fix 6: views over the 120,000-character limit are not sent and the message says to remove some', async () => {
    // A layout already near the limit (many views ticking long value lists).
    const big = Array.from({ length: 30 }, (_, i) => ({ id: `v${i}`, name: `View ${i}`, state: { picks: { customer: { in: Array.from({ length: 400 }, (_, j) => `Customer number ${j}`) } } } }));
    localStorage.setItem('nexus-accounting-prefs', JSON.stringify({ tableViews: { other: { list: big } } }));
    render(<Harness />);
    await saveView('One More');
    expect((await screen.findByRole('alert', {}, { timeout: 2000 })).textContent).toBe("Couldn't save your view to your account. It may be lost when you reload the page. Remove some saved views, then try again.");
    expect(api.saveAccountingPrefs).not.toHaveBeenCalled();
  });

  it('fix 6: two tables on one screen show one message', async () => {
    api.saveAccountingPrefs.mockRejectedValueOnce(Object.assign(new Error('That layout is too large to save.'), { status: 400 }));
    render(<><Harness tableKey="a" /><Harness tableKey="b" /></>);
    const [first] = screen.getAllByRole('button', { name: /^Credit - column menu/ });
    fireEvent.click(first);
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Credit column' })).getByRole('menuitemradio', { name: /Sort (Descending|Z to A|Largest to Smallest|Newest to Oldest)/ }));
    fireEvent.click(screen.getByRole('button', { name: /Update/ }));
    const views = await screen.findByRole('menu', { name: 'Views' });
    fireEvent.change(within(views).getByRole('textbox', { name: 'Save As a New View' }), { target: { value: 'A' } });
    fireEvent.click(within(views).getByRole('button', { name: 'Save' }));
    await screen.findByRole('alert', {}, { timeout: 2000 });
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByRole('alert').textContent).toContain('Remove some saved views, then try again.');
  });

  it('a date rule reads in the shared MM/DD/YYYY format', async () => {
    const { ruleText } = await import('./model');
    expect(ruleText({ col: 'date', op: 'gt', a: '2026-09-01' }, COLUMNS[0])).toBe('Date is after 09/01/2026');
    expect(ruleText({ col: 'date', op: 'between', a: '2026-09-01', b: '2026-12-31' }, COLUMNS[0])).toBe('Date is between 09/01/2026 and 12/31/2026');
  });
});

describe('export', () => {
  it('downloads exactly the filtered, sorted, visible columns', async () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Customer sort and filter' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Customer column' })).getByRole('checkbox', { name: /Greens Sachse/ }));
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Customer column' })).getByRole('button', { name: 'OK' }));
    fireEvent.click(screen.getByRole('button', { name: /^Credit - column menu/ }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Credit column' })).getByRole('menuitemradio', { name: /Sort (Descending|Z to A|Largest to Smallest|Newest to Oldest)/ }));
    fireEvent.click(screen.getByRole('button', { name: /^Date - column menu/ }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Date column' })).getByRole('button', { name: /Hide Column/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Export Now' }));
    expect(lastExport.columns.map((c) => c.label)).toEqual(['Customer', 'Credit']);
    expect(lastExport.rows).toEqual([['Greens Austin', 3921.42], ['Greens Austin', 3828.24], ['Greens Fairfield', 3000]]);
    expect(lastExport.totals).toEqual(['Total - 3 rows', 10749.66]);
  });
});

// A one-time return to the built-in default (Neil, 12/14/2026: Ask My
// Accountant's new order "should reset to the new default once").
describe('resetOnce', () => {
  it('drops the working arrangement and the view picked once, keeps saved views, and never again', async () => {
    const { useTableViewWith } = await import('./useTableView');
    const COLS = [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }];
    let prefs = { tableViews: { t: { active: 'v1', list: [{ id: 'v1', name: 'Mine', state: { order: ['b', 'a'] } }], draft: { order: ['b', 'a'], vis: { a: false } } } } };
    const setPrefs = (fn) => { prefs = { ...prefs, ...(typeof fn === 'function' ? fn(prefs) : fn) }; };
    function Host({ ready }) {
      const view = useTableViewWith([prefs, setPrefs], 't', COLS, [], { resetOnce: 'r1', ready });
      return <div data-testid="cols">{view.columns.map((c) => c.key).join(',')}</div>;
    }
    const { rerender } = render(<Host ready={false} />);
    expect(prefs.tableViews.t.draft).toBeTruthy();                       // waits for the layout to be read
    rerender(<Host ready />);
    await waitFor(() => expect(prefs.tableViews.t.reset).toBe('r1'));
    expect(prefs.tableViews.t.active).toBeUndefined();
    expect(prefs.tableViews.t.draft).toBeUndefined();
    expect(prefs.tableViews.t.list.map((v) => v.name)).toEqual(['Mine']);
    // The widths a person set stay through a later reset (12/23/2026).
    prefs = { tableViews: { t: { draft: { order: ['b', 'a'], vis: { a: false }, widths: { a: 210 } }, reset: 'r0' } } };
    rerender(<Host ready />);
    await waitFor(() => expect(prefs.tableViews.t.reset).toBe('r1'));
    expect(prefs.tableViews.t.draft).toMatchObject({ order: [], vis: {}, widths: { a: 210 } });
    // A change made after the reset stays.
    prefs = { tableViews: { t: { ...prefs.tableViews.t, draft: { order: ['b', 'a'] } } } };
    rerender(<Host ready />);
    expect(prefs.tableViews.t.draft).toEqual({ order: ['b', 'a'] });
  });
});
