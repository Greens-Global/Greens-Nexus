import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act as rtlAct } from '@testing-library/react';
import { HOLD_RECORD_MS } from '../../../ui/HoldButton';

// Accounting -> Data (Oct 7): no browser dialogs. A schedule that is not
// JSON and a save the server refuses say so in a line under the row (no
// window.alert); Delete is a press and hold on the row (no window.confirm);
// the entity cells are the module's entity picker, found by number.

const act = vi.fn(async () => ({ ok: true }));
const tables = {
  loans: [{ id: 'FL1', loan_no: '6870', kind: 'external', lender: 'F&M Bank', entity_code: '15000', gl_account: '27100', balance_source: 'manual', balance: 1000, rate_pct: 6, rate_type: 'fixed', maturity: null, monthly_pi: 0, dscr: null, covenant_min: null, is_active: true }],
  deadlines: [{ id: 'D1', title: 'Property Tax', owner: 'Charmi', kind: 'dates', schedule: [[4, 10]], sort: 1, is_active: true }],
};
const ix = { roots: [{ code: '15000', name: 'Greens Escondido, LLC.' }, { code: '56000', name: 'MCD Services, Inc.' }] };

vi.mock('./DashContext', () => ({ useBooksDown: () => false, useDash: () => ({ tables, tablesLoading: false, act, ix }) }));

vi.mock('../LinesPanel', () => ({ default: ({ title, caption, queries, figure }) => <div data-testid="lines-panel">{title}|{caption}|{queries[0].account}|{queries[0].location}|{queries[0].to}|{figure}</div> }));

import DataTab from './DataTab';

let alertSpy;
let confirmSpy;
beforeEach(() => {
  act.mockReset();
  act.mockImplementation(async () => ({ ok: true }));
  alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
  confirmSpy = vi.spyOn(window, 'confirm').mockImplementation(() => true);
});
afterEach(() => { alertSpy.mockRestore(); confirmSpy.mockRestore(); });

describe('DataTab', () => {
  // 12/06/2026 (Accounting UI pass, step 1 - One Page Frame): plain underlined
  // tabs, and the house "+ New" on the tab line instead of "Add Row" in the grid.
  it('has underlined tabs and starts a row from + New', () => {
    render(<DataTab exclude={['loans', 'holdings']} />);
    const tabs = screen.getByRole('tablist', { name: 'Reference Data' });
    expect(tabs.className).toContain('acct-tabs');
    expect(screen.getByRole('tab', { name: 'Partner Capital' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByRole('button', { name: /Add Row/ })).toBeNull();
    expect(screen.getByText(/Start a row with New, or bring in the standard set with Seed Defaults/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'New Partner Capital Row' }));
    expect(screen.getByLabelText('Class')).toBeTruthy();
    // Moving to another grid drops the unsaved row.
    fireEvent.click(screen.getByRole('tab', { name: 'Cap Rates' }));
    expect(screen.queryByLabelText('Class')).toBeNull();
  });

  // 12/17/2026 hotfix: the description and the grid shared the key def.id,
  // and every re-render left one more copy of the description on screen.
  it('keeps one description line however often the screen draws', async () => {
    const { rerender } = render(<DataTab exclude={['loans', 'holdings']} />);
    for (let i = 0; i < 4; i += 1) rerender(<DataTab exclude={['loans', 'holdings']} />);
    fireEvent.click(screen.getByRole('button', { name: 'Seed Defaults' }));
    await waitFor(() => expect(act).toHaveBeenCalledWith('seed'));
    fireEvent.click(screen.getByRole('tab', { name: 'Cap Rates' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Partner Capital' }));
    expect(screen.getAllByText(/Investor classes per entity/)).toHaveLength(1);
  });

  it('a screen of one grid shows its description beside + New, and no Seed Defaults', () => {
    render(<DataTab only={['holdings']} />);
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Seed Defaults' })).toBeNull();
    expect(screen.getByText(/Brokerage and money-market holdings/).closest('.acct-tabs-lead')).not.toBeNull();
    expect(screen.getByText('Nothing here yet. Start a row with New.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'New Investments Row' })).toBeTruthy();
    // How it works is one link away, not a paragraph over the grid (step 3).
    expect(screen.queryByText(/Edits save when you leave a field/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'How This Table Works' }));
    expect(screen.getByText(/dashboard shows market value.*Edits save when you leave a field/)).toBeTruthy();
  });

  it('says inline, not in an alert, when a schedule is not JSON', async () => {
    render(<DataTab />);
    fireEvent.click(screen.getByRole('tab', { name: 'Filing Calendar' }));
    const box = screen.getByLabelText('Schedule');
    fireEvent.change(box, { target: { value: '[[4,' } });
    fireEvent.blur(box);
    expect((await screen.findByRole('alert')).textContent).toMatch(/schedule must be JSON/);
    expect(alertSpy).not.toHaveBeenCalled();
    expect(act).not.toHaveBeenCalled();
  });

  it('says inline when the server will not save the row', async () => {
    act.mockImplementation(async () => { throw new Error('Lender is required'); });
    render(<DataTab />);
    const lender = screen.getByLabelText('Lender');
    fireEvent.change(lender, { target: { value: 'Chase' } });
    fireEvent.blur(lender);
    expect((await screen.findByRole('alert')).textContent).toBe('Lender is required');
    expect(alertSpy).not.toHaveBeenCalled();
  });

  it('deletes a saved row only after a press and hold', async () => {
    render(<DataTab />);
    const del = screen.getByRole('button', { name: 'Delete row, press and hold' });
    vi.useFakeTimers();
    try {
      // A quick tap does nothing.
      fireEvent.pointerDown(del, { button: 0, pointerId: 1 });
      fireEvent.pointerUp(del, { pointerId: 1 });
      expect(act).not.toHaveBeenCalled();
      fireEvent.pointerDown(del, { button: 0, pointerId: 1 });
      await rtlAct(async () => { vi.advanceTimersByTime(HOLD_RECORD_MS); });
    } finally { vi.useRealTimers(); }
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(act).toHaveBeenCalledWith('row-delete', { table: 'fin_loans', match: { id: 'FL1' } });
  });

  it('says why when Seed Defaults is refused', async () => {
    act.mockImplementation(async () => { throw new Error('Seeding is off'); });
    render(<DataTab />);
    fireEvent.click(screen.getByRole('button', { name: 'Seed Defaults' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Seeding is off');
  });

  it('picks the entity with the module picker, by number', async () => {
    render(<DataTab />);
    const pick = screen.getByRole('button', { name: 'Entity / Property' });
    expect(pick.textContent).toContain('Greens Escondido, LLC. (15000)');
    fireEvent.click(pick);
    fireEvent.change(screen.getByPlaceholderText('Search entity by name or code'), { target: { value: '56000' } });
    fireEvent.click(screen.getByRole('option', { name: /MCD Services/ }));
    await waitFor(() => expect(act).toHaveBeenCalledWith('row-save', expect.objectContaining({ table: 'fin_loans', row: expect.objectContaining({ entity_code: '56000' }) })));
  });

  it('has no browser alert or confirm in its source', async () => {
    const src = (await import('./DataTab.jsx?raw')).default;
    expect(src).not.toMatch(/window\.(alert|confirm)\(/);
  });
});

// 12/10/2026 (Neil: "It's critical we can drill down everything"): a loan's
// balance read from the ledger opens the lines behind it.
describe('DataTab - a ledger loan balance', () => {
  it('opens its GL account in its entity through the date it was read', async () => {
    const saved = tables.loans;
    tables.loans = [{ ...saved[0], balance_source: 'ledger', ledger_balance: 1252000, ledger_asof: '2026-09-30' }];
    render(<DataTab only={['loans']} />);
    const btn = screen.getByRole('button', { name: '1,252,000.00' });
    expect(btn.getAttribute('title')).toMatch(/From the ledger as of 09\/30\/2026/);
    fireEvent.click(btn);
    expect((await screen.findByTestId('lines-panel')).textContent).toBe('27100 F&M Bank|Balance through 09/30/2026|27100|15000|2026-09-30|-1252000');
    tables.loans = saved;
  });
});

// The dashboards' code review, 01/01/2027.
describe('DataTab - what was typed is kept, and a row is saved once', () => {
  const start = (title) => {
    render(<DataTab />);
    fireEvent.click(screen.getByRole('tab', { name: title }));
  };
  it('a new row saves with its Save button, once, never on leaving a field', async () => {
    start('Partner Capital');
    fireEvent.click(screen.getByRole('button', { name: 'New Partner Capital Row' }));
    fireEvent.change(screen.getByLabelText('Class'), { target: { value: 'LP' } });
    fireEvent.blur(screen.getByLabelText('Class'));
    fireEvent.change(screen.getByLabelText('Capital'), { target: { value: '5000' } });
    fireEvent.blur(screen.getByLabelText('Capital'));
    expect(act).not.toHaveBeenCalled();
    const save = screen.getByRole('button', { name: 'Save' });
    fireEvent.click(save);
    fireEvent.click(save);
    await waitFor(() => expect(act).toHaveBeenCalled());
    await rtlAct(async () => {});
    expect(act).toHaveBeenCalledTimes(1);
    expect(act.mock.calls[0][1].row).toMatchObject({ class_name: 'LP', capital: 5000 });
  });
  it('says what a new row still needs', async () => {
    start('Partner Capital');
    fireEvent.click(screen.getByRole('button', { name: 'New Partner Capital Row' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Class is needed - not saved.');
    expect(act).not.toHaveBeenCalled();
  });
  it('a fresh copy of the row keeps the field being typed, and it is saved after the save that was running', async () => {
    const saved = tables.loans;
    let finish;
    act.mockImplementationOnce(() => new Promise((r) => { finish = r; }));
    const { rerender } = render(<DataTab />);
    fireEvent.change(screen.getByLabelText('Lender'), { target: { value: 'Chase' } });
    fireEvent.blur(screen.getByLabelText('Lender'));
    await waitFor(() => expect(act).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByLabelText('Loan #'), { target: { value: '9999' } });
    tables.loans = [{ ...saved[0], lender: 'Chase', rate_pct: 7 }];      // the server's answer arrives
    rerender(<DataTab />);
    expect(screen.getByLabelText('Loan #').value).toBe('9999');
    expect(screen.getByLabelText('Rate %').value).toBe('7');
    fireEvent.blur(screen.getByLabelText('Loan #'));
    expect(act).toHaveBeenCalledTimes(1);                                // one save at a time
    await rtlAct(async () => { finish({ ok: true }); });
    await waitFor(() => expect(act).toHaveBeenCalledTimes(2));
    expect(act.mock.calls[1][1].row).toMatchObject({ loan_no: '9999', lender: 'Chase', rate_pct: 7 });
    tables.loans = saved;
  });
  it('refuses a schedule that does not fit its kind', async () => {
    start('Filing Calendar');
    fireEvent.change(screen.getByLabelText('Schedule'), { target: { value: '[15]' } });
    fireEvent.blur(screen.getByLabelText('Schedule'));
    expect((await screen.findByRole('alert')).textContent).toMatch(/lists \[month, day\] pairs.*Not saved/);
    expect(act).not.toHaveBeenCalled();
  });
});
