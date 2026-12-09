import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

// Accounting > Reports: the readability pass (Neil, 12/09/2026: "Build it all
// as one PR together"; plan https://claude.ai/artifact/5mGedf6waD69zV1bdma289).
// Looks and layout only - no figure changes. What these pin:
//   Export ends the control bar; the lines over a report are quiet text with a
//   Why, not a boxed strip; the footer keeps "Generated ..." and folds the
//   how-to behind a link; a zero steps back but still opens its lines; the
//   open section and the bottom line carry the classes that pin them; a Flux
//   review state is a plain word; Cash Position can fold its accounts at zero
//   and opens with a summary line, as Trial Balance does; a comparison column
//   is named for what it compares.

const pnl = {
  org: 'Greens Global',
  generated_at: '2026-09-25',
  sections: [
    { key: 'revenue', label: 'Revenue', total: 1500, accounts: [{ account_no: '41000', title: 'Rental Income', amount: 1000 }, { account_no: '41100', title: 'Parking Income', amount: 500 }] },
    { key: 'expense', label: 'Operating Expenses', total: 400, accounts: [{ account_no: '61000', title: 'Repairs', amount: 400 }] },
  ],
  totals: { gross_profit: 1500, operating_income: 1100, net_income: 1100 },
};

// DateField as a plain box (the house date picker), so a test can type a date.
vi.mock('../../tasks/components', async (importOriginal) => ({ ...(await importOriginal()),
  DateField: ({ value, onChange, title }) => <input aria-label={title} data-datefield="1" value={value || ''} onChange={(e) => onChange(e.target.value)} /> }));
vi.mock('../PersonHoverCard', () => ({ default: ({ children }) => children }));
vi.mock('../../api', () => ({
  api: {
    getAccountingLocations: vi.fn(async () => ({ entities: [
      { code: '32000', name: 'Greens Capital', parent_code: null }, { code: '15000', name: 'Greens Escondido', parent_code: null },
    ] })),
    getAccountingPnl: vi.fn(async () => pnl),
    getAccountingBalanceSheet: vi.fn(async () => ({ sections: [], totals: {} })),
    getAccountingCashPosition: vi.fn(async () => ({ accounts: [], total: 0 })),
    getAccountingTrialBalance: vi.fn(async () => ({ rows: [], totals: {} })),
    getAccountingBuckets: vi.fn(async () => ({
      org: 'Greens Global', generated_at: '2026-09-25', labels: {},
      rows: [
        { account_no: '41000', title: 'Rental Income', section: 'revenue', bucket: '2026-08-01', debit: 0, credit: 600 },
        { account_no: '41000', title: 'Rental Income', section: 'revenue', bucket: '2026-09-01', debit: 0, credit: 400 },
        { account_no: '61000', title: 'Repairs', section: 'expense', bucket: '2026-09-01', debit: 250, credit: 0 },
      ],
    })),
    getAccountingDimensionValues: vi.fn(async () => ({ values: [] })),
    getAccountingJournals: vi.fn(async () => ({ available: true, journals: [{ symbol: 'GJ', title: 'General Journal', kind: 'general' }] })),
    getAccountingFluxNotes: vi.fn(async () => ({ notes: [{ accountNo: '41100', note: 'New tenant in suite B.' }] })),
    getAccountingReportBudget: vi.fn(async () => ({ budget_id: 'STD', rows: [] })),
    getAccountingBudget: vi.fn(async () => ({ source: 'none', rows: [] })),
    saveAccountingFluxNote: vi.fn(async (body) => ({ accountNo: body.accountNo, note: body.note, by: 'me', at: '2026-10-02' })),
    saveAccountingFluxReview: vi.fn(async (body) => ({ accountNo: body.accountNo, note: '', closed: body.closed, closedBy: body.closed ? 'me' : '', status: body.closed ? 'closed' : 'answered' })),
    searchAccountingLedger: vi.fn(async () => ({ rows: [], total: 0, facets: {} })),
    getAccountingSavedReports: vi.fn(async () => []),
    saveAccountingReport: vi.fn(async (body) => ({ id: 'r1', ...body, mine: true })),
    updateAccountingSavedReport: vi.fn(async (id, body) => ({ id, ...body })),
    deleteAccountingSavedReport: vi.fn(async () => ({})),
    getAccountingPrefs: vi.fn(async () => ({ prefs: {} })),
    saveAccountingPrefs: vi.fn(async (prefs) => ({ prefs })),
    getRolesDirectory: vi.fn(async () => []),
    getPeopleDirectory: vi.fn(async () => []),
  },
  withFreshReads: vi.fn((fn) => fn()),
}));
vi.mock('./LedgerSearch', () => ({
  default: ({ drill, term, onBusy, onClose, backLabel }) => {
    onBusy?.(false);
    return (
      <>
        <div data-testid="ledger-search">{drill ? `drill:${drill.account}:${drill.from}:${drill.to}` : `search:${term}`}</div>
        <button type="button" onClick={onClose}>{backLabel || 'Back to Report'}</button>
      </>
    );
  },
}));

import ReportsTab from './ReportsTab';
import { api } from '../../api';
import { resetAccountingPrefs } from './prefs';

const SRC = path.resolve(__dirname, '../..');
const table = () => document.querySelector('table.acct-report');
const headers = () => within(table().tHead.rows[0]).getAllByRole('columnheader').map((h) => h.textContent.trim());

// The standard table view's panels load on first use: fetched once up front.
beforeAll(async () => { await import('./tableView/panels'); }, 30000);
beforeEach(() => {
  localStorage.clear(); sessionStorage.clear(); resetAccountingPrefs(); vi.clearAllMocks(); window.scrollTo = vi.fn();
  api.getAccountingPnl.mockImplementation(async () => pnl);
  api.getAccountingCashPosition.mockImplementation(async () => ({ accounts: [], total: 0 }));
  api.getAccountingTrialBalance.mockImplementation(async () => ({ rows: [], totals: {} }));
});

describe('Reports: the readability pass (Neil, 12/09/2026)', () => {
  it('ends the control bar with Export, after the end group and not inside it', async () => {
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    const bar = document.querySelector('.acct-controlbar');
    const end = bar.querySelector('.acct-bar-end');
    expect(within(end).queryByRole('button', { name: 'Export' })).toBeNull();
    const exportBtn = within(bar).getByRole('button', { name: 'Export' });
    expect(end.compareDocumentPosition(exportBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Nothing of the bar comes after it.
    const buttons = [...bar.querySelectorAll('button')];
    expect(buttons.at(-1).closest('.acct-export, [data-export], div') && buttons.indexOf(exportBtn)).toBe(buttons.length - 1);
  });

  it('draws the lines over a report as quiet text: a Why that opens in place, a warning in the warning color, no boxed strip', async () => {
    // Statement of Cash Flows: one line with a Why, and - with Cash Position
    // unreadable - one real warning.
    api.getAccountingCashPosition.mockImplementation(async () => { throw new Error('statement timeout'); });
    render(<ReportsTab report="cash-flow" />);
    const notes = await waitFor(() => { const n = document.querySelector('.acct-notes'); expect(n).toBeTruthy(); return n; });
    const lines = [...notes.querySelectorAll('.acct-note-line')];
    expect(lines.length).toBeGreaterThanOrEqual(2);
    const quiet = lines.find((l) => /^Indirect method\. Ending cash ties to Cash Position as of \d{2}\/\d{2}\/\d{4}\./.test(l.textContent));
    expect(quiet).toBeTruthy();
    expect(quiet.className).not.toContain('acct-note-warn');
    // The explanation is one click away, not on screen.
    expect(notes.querySelector('.acct-note-more')).toBeNull();
    const why = within(quiet).getByRole('button', { name: 'Why' });
    expect(why.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(why);
    expect(quiet.querySelector('.acct-note-more').textContent).toMatch(/Net income, plus depreciation and amortization/);
    expect(why.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(why);
    expect(notes.querySelector('.acct-note-more')).toBeNull();
    // The warning keeps its color and its icon, and has no Why.
    const warn = lines.find((l) => l.className.includes('acct-note-warn'));
    expect(warn.textContent).toMatch(/Cash Position could not be read/);
    expect(warn.querySelector('svg')).toBeTruthy();
    expect(within(warn).queryByRole('button')).toBeNull();
    // No yellow boxed strip (the 11/17 rule): no note paints a background or a border of its own.
    document.querySelectorAll('[role="note"]').forEach((n) => {
      expect(n.style.background).toBe('');
      expect(n.style.backgroundColor).toBe('');
      expect(n.style.border).toBe('');
    });
  });

  it('gives a note its own link word: General Ledger says what to pick, Flux keeps its rule behind How Flags Work', async () => {
    // More accounts than the listing opens at once (25): balances only, and the line says what to do.
    const many = Array.from({ length: 26 }, (_x, i) => ({ account_no: String(61000 + i), title: `Expense ${i + 1}`, type: 'expense', section: 'expense', opening: 0, debit: 100, credit: 0, closing: 100 }));
    api.getAccountingTrialBalance.mockImplementation(async () => ({ org: 'Greens Global', generated_at: '2026-10-22', totals: { opening: 0, debit: 2600, credit: 0, closing: 2600 }, rows: many }));
    // The service cannot count these lines: the summary says what to do, never "Not counted".
    api.searchAccountingLedger.mockImplementation(async () => { throw new Error('statement timeout'); });
    const { unmount } = render(<ReportsTab report="general-ledger" />);
    const gl = await screen.findByText(/^26 accounts have activity\. Pick up to 25 under Accounts to list and count their lines\.$/);
    const line = gl.closest('.acct-note-line');
    fireEvent.click(within(line).getByRole('button', { name: 'Why' }));
    expect(line.querySelector('.acct-note-more').textContent).toMatch(/up to 25 accounts at a time/);
    expect(screen.getByLabelText('Summary').textContent).toContain('Pick accounts to list their lines');
    expect(screen.getByLabelText('Summary').textContent).not.toMatch(/Not counted/i);
    unmount();

    render(<ReportsTab report="flux" />);
    await screen.findByRole('columnheader', { name: 'Variance $' });
    const flux = await screen.findByRole('button', { name: 'How Flags Work' });
    const fluxLine = flux.closest('.acct-note-line');
    expect(fluxLine.textContent).toMatch(/over the thresholds \(10% and 5,000\.00\)/);
    expect(fluxLine.querySelector('.acct-note-more')).toBeNull();
    fireEvent.click(flux);
    expect(fluxLine.querySelector('.acct-note-more').textContent.length).toBeGreaterThan(40);
  });

  it('keeps "Generated ..." under the report and folds the how-to behind How This Table Works', async () => {
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    const foot = document.querySelector('.acct-report-foot');
    expect(foot.textContent).toMatch(/^Generated 09\/25\/2026 from the Nexus Accounting ledger\.\s*How This Table Works$/);
    expect(screen.queryByText(/Click any underlined amount/)).toBeNull();
    const how = within(foot).getByRole('button', { name: 'How This Table Works' });
    fireEvent.click(how);
    expect(foot.querySelector('.acct-note-more').textContent).toMatch(/^Click any underlined amount for the lines behind it; click a section to fold it; drag the edge of a column heading to change its width \(double-click fits it\)\.$/);
    fireEvent.click(how);
    expect(foot.querySelector('.acct-note-more')).toBeNull();
  });

  it('steps a zero back without taking its drill-down away', async () => {
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    fireEvent.change(screen.getByLabelText('Period'), { target: { value: 'custom' } });
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-08-01' } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-09-25' } });
    fireEvent.change(screen.getByLabelText('Columns'), { target: { value: 'month' } });
    await screen.findByRole('columnheader', { name: 'Sep 2026' });
    // Repairs posted 250.00 in September and nothing in August.
    const row = screen.getByText('Repairs').closest('tr');
    const cells = [...row.querySelectorAll('td.acct-num')];
    expect(cells.map((c) => c.className.includes('acct-zero'))).toEqual([false, true, false]);
    const zero = cells[1];
    expect(zero.textContent.trim()).not.toBe('');
    expect(zero.textContent).not.toMatch(/\d/);
    // A zero takes no color of its own (the stylesheet fades it).
    expect(zero.style.color).toBe('');
    // Still a figure that opens its lines (Charmi, 10/27: every amount drills).
    const drill = zero.querySelector('button.acct-drill');
    expect(drill).toBeTruthy();
    fireEvent.click(drill);
    expect((await screen.findByTestId('ledger-search')).textContent).toBe('drill:61000:2026-08-01:2026-08-31');
  });

  it('marks the table, the open section and the bottom line so the stylesheet can pin them', async () => {
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    expect(table().className.split(' ')).toEqual(expect.arrayContaining(['acct-report', 'acct-rpt', 'acct-sticky-head']));
    expect(table().className).not.toContain('acct-flux');
    // Only ONE row is pinned to the foot: the statement's bottom line.
    const pinned = [...table().querySelectorAll('tr.acct-pin-bottom')];
    expect(pinned).toHaveLength(1);
    expect(pinned[0].className).toContain('acct-grand');
    expect(pinned[0].cells[0].textContent).toBe('Net Income');
    // Statement order: Gross Profit and Operating Income sit where they are earned, above Net Income.
    const labels = [...table().tBodies[0].rows].map((tr) => tr.cells[0].textContent);
    expect(labels.indexOf('Operating Income')).toBeGreaterThan(labels.findIndex((l) => l.includes('Repairs')));
    expect(labels.indexOf('Operating Income')).toBeLessThan(labels.indexOf('Net Income'));
    // An open section stays under the headings; a folded one scrolls as a list.
    const section = () => [...table().querySelectorAll('tr.acct-section')].find((tr) => tr.cells[0].textContent.includes('Revenue'));
    expect(section().className).toContain('acct-open');
    fireEvent.click(section());
    await waitFor(() => expect(screen.queryByText('Rental Income')).toBeNull());
    expect(section().className).not.toContain('acct-open');
    fireEvent.click(section());
    await screen.findByText('Rental Income');
    expect(section().className).toContain('acct-open');
  });

  it('says a Flux review state as a plain word, with no chip and no wash class of its own', async () => {
    const year = new Date().getFullYear();
    const prior = { ...pnl, sections: [
      { key: 'revenue', label: 'Revenue', accounts: [{ account_no: '41000', title: 'Rental Income', amount: 1000 }, { account_no: '41100', title: 'Parking Income', amount: 500 }] },
      { key: 'expense', label: 'Operating Expenses', accounts: [{ account_no: '61000', title: 'Repairs', amount: 6000 }] },
    ] };
    api.getAccountingPnl.mockImplementation(async (from) => (from < `${year}-01-01` ? prior : pnl));
    render(<ReportsTab report="flux" />);
    await screen.findByRole('columnheader', { name: 'Variance $' });
    expect(table().className.split(' ')).toEqual(expect.arrayContaining(['acct-rpt', 'acct-flux']));
    expect(headers().slice(-2)).toEqual(['Review', 'Explanation']);
    // The pinned columns read their widths from the table.
    expect(table().style.getPropertyValue('--acct-flux-note-w')).toMatch(/^\d+px$/);
    expect(table().style.getPropertyValue('--acct-flux-flag-w')).toMatch(/^\d+px$/);
    const repairs = screen.getByText('Repairs').closest('tr');
    const open = within(repairs).getByText('Open');
    expect(open.className.split(' ')).toEqual(expect.arrayContaining(['acct-review', 'acct-review-open']));
    // Parking Income has an explanation and no flag: Answered.
    await screen.findByText('New tenant in suite B.');
    const answered = within(screen.getByText('Parking Income').closest('tr')).getByText('Answered');
    expect(answered.className.split(' ')).toEqual(expect.arrayContaining(['acct-review', 'acct-review-answered']));
    // The reviewer closes Repairs: Reviewed, muted.
    fireEvent.click(within(repairs).getByRole('button', { name: /Mark 61000 Repairs Reviewed/ }));
    const reviewed = await waitFor(() => within(screen.getByText('Repairs').closest('tr')).getByText('Reviewed'));
    expect(reviewed.className.split(' ')).toEqual(expect.arrayContaining(['acct-review', 'acct-review-muted']));
    expect(document.querySelector('[class*="acct-chip"]')).toBeNull();
    // The count of open lines is said in the line over the report.
    expect(document.querySelector('.acct-notes').textContent).toMatch(/No line over the thresholds \(10% and 5,000\.00\) is still open\./);
  });

  it('opens Cash Position with its summary and folds the accounts at zero from Customize', async () => {
    api.getAccountingCashPosition.mockImplementation(async () => ({ org: 'Greens Global', generated_at: '2026-12-08', accounts: [
      { gl_code: '10100', account_name: 'Operating', balance: 12.5, last_activity: '2026-09-20' },
      { gl_code: '10200', account_name: 'Old Savings', balance: 0, last_activity: '2019-03-01' },
      { gl_code: '10300', account_name: 'Reserve', balance: 100, last_activity: '' },
      { gl_code: '10400', account_name: 'Closed Escrow', balance: 0, last_activity: '' },
    ], total: 112.5 }));
    render(<ReportsTab report="cash-position" />);
    await screen.findByText('Old Savings');
    const summary = () => screen.getByLabelText('Summary').textContent.replace(/\s+/g, ' ');
    expect(summary()).toMatch(/Cash\s?112\.50/);
    expect(summary()).toMatch(/Accounts With a Balance\s?2/);
    expect(summary()).toMatch(/At Zero\s?2/);
    // Off by default: every account is listed.
    fireEvent.click(screen.getByRole('button', { name: /Customize/ }));
    const toggle = screen.getByLabelText(/Hide Accounts at Zero/);
    expect(toggle.checked).toBe(false);
    expect(screen.getByText('Closed Escrow')).toBeTruthy();
    fireEvent.click(toggle);
    await waitFor(() => expect(screen.queryByText('Old Savings')).toBeNull());
    expect(screen.queryByText('Closed Escrow')).toBeNull();
    expect(screen.getByText('Operating')).toBeTruthy();
    expect(screen.getByText('Reserve')).toBeTruthy();
    expect(screen.getByText('2 accounts at zero hidden (Customize).').closest('.acct-note-line')).toBeTruthy();
    // The line over the report and the total still count every account.
    expect(summary()).toMatch(/At Zero\s?2/);
    expect(table().querySelector('tr.acct-grand').textContent).toContain('112.50');
    // Nothing was read again for it.
    expect(api.getAccountingCashPosition).toHaveBeenCalledTimes(1);
    // Back on: the accounts return and the note goes.
    fireEvent.click(screen.getByLabelText(/Hide Accounts at Zero/));
    await screen.findByText('Old Savings');
    expect(screen.queryByText(/at zero hidden/)).toBeNull();
  });

  it('does not offer Hide Accounts at Zero on another report', async () => {
    render(<ReportsTab />);
    await screen.findByText('Rental Income');
    fireEvent.click(screen.getByRole('button', { name: /Customize/ }));
    expect(screen.queryByLabelText(/Hide Accounts at Zero/)).toBeNull();
  });

  it('opens Trial Balance by saying whether the books are in balance', async () => {
    // As of a date, the balances are added up from the ledger's totals by account.
    api.getAccountingBuckets.mockImplementation(async () => ({ org: 'Greens Global', generated_at: '2026-10-22', labels: {}, rows: [
      { account_no: '11310', title: 'Chase Checking 6532', section: 'asset', bucket: 'total', debit: 1600, credit: 0 },
      { account_no: '21500', title: 'Amex Credit Card 1001', section: 'liability', bucket: 'total', debit: 0, credit: 1600 },
    ] }));
    render(<ReportsTab report="trial-balance" />);
    await screen.findByText('Chase Checking 6532');
    // The line says what the report's own Total row says - nothing is worked out twice.
    const [debits, credits] = [...table().querySelector('tr.acct-grand').querySelectorAll('td.acct-num')].slice(0, 2).map((c) => c.textContent);
    expect(debits).toMatch(/^[\d,]+\.\d{2}$/);
    expect(credits).toBe(debits);
    const summary = screen.getByLabelText('Summary').textContent.replace(/\s+/g, ' ');
    expect(summary).toContain(`Debits ${debits}`);
    expect(summary).toContain(`Credits ${credits}`);
    expect(summary).toMatch(/Difference\s?0\.00 - In Balance/);
  });

  it('names what a comparison column compares, instead of heading it with a date range', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 8, 14, 0, 0));   // 12/08/2026
    try {
      render(<ReportsTab report="pnl" view="pnl-mom" />);
      await screen.findByText('Rental Income');
      await waitFor(() => expect(headers()).toContain('Nov 2026, Full Month'));
      // Eight days of December beside all of November - and the headings say so.
      expect(headers().slice(0, 3)).toEqual(['Account', 'Dec 2026, 8 of 31 Days', 'Nov 2026, Full Month']);
      expect(headers().some((h) => /\d{2}\/\d{2}\/\d{4}\s*-\s*\d{2}\/\d{2}\/\d{4}/.test(h))).toBe(false);
      // The dates themselves stay in the line under the title.
      expect(document.body.textContent).toMatch(/11\/01\/2026\s*-\s*11\/30\/2026/);
    } finally {
      vi.useRealTimers();
    }
  });
});

// The stylesheet and the screen's own source: the look that must not come back.
describe('Reports restyle guard (11/17 rule; the readability pass, 12/09/2026)', () => {
  const css = fs.readFileSync(path.join(SRC, 'style.css'), 'utf8');
  const jsx = fs.readFileSync(path.join(SRC, 'components/accounting/ReportsTab.jsx'), 'utf8');

  it('writes the sort arrows as escapes, with no damaged characters (the stray "95")', () => {
    const rules = css.match(/\.acct-sort-mark[^{}]*::after\s*\{[^}]*\}/g) || [];
    expect(rules.length).toBeGreaterThanOrEqual(3);
    // eslint-disable-next-line no-control-regex
    rules.forEach((r) => expect(r).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/));
    expect(rules.join('\n')).toMatch(/content:\s*"\\2195"/);
    expect(rules.join('\n')).toMatch(/content:\s*"\\25B2"/);
    expect(rules.join('\n')).toMatch(/content:\s*"\\25BC"/);
  });

  it('heads the report and ledger columns in Title Case words, not capitals', () => {
    const rule = css.match(/\.acct-report\.acct-rpt th\s*,\s*\.acct-lines\.acct-ledger th\s*\{[^}]*\}/);
    expect(rule).toBeTruthy();
    expect(rule[0]).toMatch(/text-transform:\s*none/);
    expect(rule[0]).toMatch(/letter-spacing:\s*0\b/);
    expect(rule[0]).toMatch(/font-size:\s*12px/);
  });

  it('keeps the readability block free of colored bars, pills and capitals', () => {
    const at = css.indexOf('Accounting reports: the readability pass');
    expect(at).toBeGreaterThan(0);
    const block = css.slice(at);
    expect(block).not.toMatch(/text-transform:\s*uppercase/);
    expect(block).not.toMatch(/border-(left|top):\s*[2-9]px/);
    expect(block).not.toMatch(/border-radius:\s*999px/);
    // The Flux wash and the chips are gone from the stylesheet.
    expect(css).not.toMatch(/\.acct-report tbody tr\.acct-flag td\s*\{/);
    expect(css).not.toMatch(/\.acct-report \.acct-chip\b/);
    // Every size in the block is on the type scale.
    const sizes = [...block.matchAll(/font-size:\s*(\d+(?:\.\d+)?)px/g)].map((m) => Number(m[1]));
    sizes.forEach((s) => expect([11, 12, 13, 14, 15, 18, 24, 32]).toContain(s));
  });

  it('draws no chip and no uppercase label in the Reports screen', () => {
    expect(jsx).not.toContain('acct-chip');
    expect(jsx).not.toMatch(/textTransform:\s*['"]uppercase['"]/);
    // No em dash in the copy this screen prints.
    expect(jsx.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l) && !/\/\/.*\u2014/.test(l)).join('\n')).not.toContain('\u2014');
  });
});
