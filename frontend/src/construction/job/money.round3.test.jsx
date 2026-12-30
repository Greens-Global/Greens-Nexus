// A job's Money, 12/29/2026: a job's managers keep the budget and the
// commitments without Accounting access while the books' figures say they
// need it; what is left to set up; the server's own overrun; a commitment
// voided only by a hold; the job's subs offered first; a record's history in
// its sheet; Retry reading past the cache; a draw's hand-set lines asked
// about before the books replace them. Every figure is made up.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';

vi.mock('../../api', () => ({ api: {
  getJobMoney: vi.fn(), getJobMoneyFresh: vi.fn(), getJobDraws: vi.fn(), getDraw: vi.fn(), proposeDraw: vi.fn(), updateDraw: vi.fn(), setDrawStatus: vi.fn(),
  getJobActivity: vi.fn(), getJobSubs: vi.fn(), getJobCostCodes: vi.fn(async () => ({ codes: [] })), searchConstructionVendors: vi.fn(async () => ({ vendors: [] })),
  addCommitment: vi.fn(), updateCommitment: vi.fn(), addCommitmentWaiver: vi.fn(), removeCommitmentWaiver: vi.fn(),
  addBudgetLine: vi.fn(), addBudgetLines: vi.fn(), updateBudgetLine: vi.fn(),
  getAccountingPrefs: vi.fn(async () => ({ prefs: {} })), saveAccountingPrefs: vi.fn(async () => ({})),
} }));
vi.mock('../../contexts/RoleContext', () => ({ useRole: () => ({ can: () => false, myEmail: 'pat.manager@example.com' }) }));
vi.mock('../../ui/dialog', () => ({ dialog: { confirm: vi.fn(async () => true), prompt: vi.fn(), alert: vi.fn(), undo: vi.fn() } }));
vi.mock('../../components/accounting/reportModel', async (orig) => ({ ...(await orig()), downloadCsv: vi.fn() }));
vi.mock('../../tasks/components', async (orig) => ({ ...(await orig()),
  DateField: ({ value, onChange, title }) => <input aria-label={title} value={value || ''} onChange={(e) => onChange(e.target.value)} /> }));

const { api } = await import('../../api');
const { dialog } = await import('../../ui/dialog');
const { resetAccountingPrefs } = await import('../../components/accounting/prefs');
const { default: MoneyTab } = await import('./MoneyTab');
const { default: MoneyLine } = await import('./MoneyLine');
const { default: DrawSheet } = await import('./DrawSheet');
const { useJobMoney } = await import('../lib/money');

const job = { id: 'j1', name: 'Sample Build', jobType: 'project', canEdit: true, today: '2026-12-29', contractValue: 0, clientId: '' };
const commitment = (over = {}) => ({ id: 'c1', number: 'CM-001', kind: 'subcontract', kindLabel: 'Subcontract', vendorId: 'V-100', vendorName: 'Acme Plumbing', title: 'Rough-in',
  costCode: '', originalAmount: 40000, amount: 46000, retainagePct: 10, status: 'active', contractUrl: '', contractName: '', notes: '', billed: null, billedAccounts: [],
  sharedVendor: false, remaining: null, retainageHeld: null, waivers: [], lastWaiver: null, waiverMissing: false, ...over });
const money = (over = {}) => ({
  allowed: true, jobId: 'j1', mapped: false, canMap: true, currency: 'USD', asOf: '2026-12-29', link: { project: '', entity: '' }, books: { allowed: true, reason: '' },
  budget: { amount: 0, contractValue: 0, approvedChanges: 0, source: 'contract' }, contract: 0, committed: { amount: 0, purchaseRequests: 0 },
  changes: { rows: [], approved: 0, pending: 0 }, actual: null, client: null, spend: { reimbursements: [], purchaseRequests: [] },
  commitments: { rows: [], total: 0, open: 0, billedKnown: false }, committedByCode: {}, budgetLines: { rows: [], notIn: [], totals: {} },
  forecast: null, variance: null, percentSpent: null, overBudget: false, booksError: '', ...over,
});
const loaded = (m) => ({ data: m, error: '', reload: vi.fn() });
const find = (c, sel) => waitFor(() => { const el = c.querySelector(sel); expect(el).toBeTruthy(); return el; });

beforeEach(() => {
  resetAccountingPrefs();
  api.getJobDraws.mockResolvedValue({ allowed: true, hasBudget: false, draws: [] });
  api.getJobActivity.mockResolvedValue({ rows: [], more: false });
  api.getJobSubs.mockResolvedValue({ subs: [] });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('Without Accounting access', () => {
  it('a job manager keeps the budget and the commitments; what is read from the books says what it needs', async () => {
    const m = money({ books: { allowed: false, reason: 'Actual cost needs Accounting access.' }, budget: { amount: 500000, contractValue: 500000, approvedChanges: 0, source: 'contract' },
      commitments: { rows: [commitment()], total: 46000, open: 46000, billedKnown: false } });
    const { container } = render(<MoneyTab project={{ ...job, contractValue: 500000 }} money={loaded(m)} onEdit={() => {}} />);
    expect((await find(container, '[data-money-no-books]')).textContent).toBe('Actual cost needs Accounting access.');
    expect(container.querySelector('[data-money-unmapped]')).toBeNull();
    expect(screen.queryByRole('button', { name: /Map to the Books|Change Mapping/ })).toBeNull();
    expect(container.querySelector('[data-money-figure="budget"]').textContent).toContain('$500,000.00');
    expect(container.querySelector('[data-money-figure="commitments"]').textContent).toContain('$46,000.00');
    expect(container.querySelector('[data-money-figure="actual"]').textContent).toContain('Actual cost needs Accounting access.');
    expect(screen.getByRole('button', { name: /Add Commitment/ })).toBeInTheDocument();
    // The Overview's line says the same, never "not linked to the books".
    const line = render(<MoneyLine money={loaded(m)} onOpen={() => {}} />);
    expect(line.container.querySelector('[data-money-line]').textContent).toContain('Actual cost needs Accounting access.');
  });
});

describe('Who keeps the budget, and who maps the books', () => {
  const line = (over = {}) => ({ id: 'b1', key: '02-100', code: '02-100', label: 'Sitework', originalAmount: 40000, amount: 40000, changes: 8000, budget: 48000, committed: 0, actual: null, left: null, over: 0, accounts: [], ...over });
  const lines = { rows: [line(), line({ id: 'approved-changes', key: 'approved-changes', code: '', label: 'Approved Changes', carried: true, originalAmount: 0, amount: 0, changes: 5000, budget: 5000 })],
    notIn: [], totals: { original: 40000, amount: 40000, budget: 53000 }, note: 'The budget is $53,000.00: the lines with $13,000.00 of approved changes.' };

  it('canEdit keeps the lines and the commitments with no books: dashes, never $0, and the server says why', async () => {
    const m = money({ canEdit: true, canMap: false, books: { allowed: false, reason: 'This job books to an entity outside your accounting access.' },
      budget: { amount: 53000, contractValue: 0, approvedChanges: 13000, source: 'lines', linesTotal: 40000 }, budgetLines: lines, overBy: null,
      commitments: { rows: [commitment()], total: 46000, open: 46000, billedKnown: false }, setup: [] });
    const { container } = render(<MoneyTab project={job} money={loaded(m)} onEdit={() => {}} />);
    expect((await find(container, '[data-money-no-books]')).textContent).toBe('This job books to an entity outside your accounting access.');
    expect(screen.queryByRole('button', { name: /Map to the Books|Change Mapping/ })).toBeNull();
    // Theirs to keep: Add Line, Add Several, Add Commitment, and a commitment that opens.
    expect(screen.getByRole('button', { name: 'Add Line' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Add Commitment/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'CM-001' })).toBeInTheDocument();
    // What the books would say is a dash.
    for (const key of ['actual', 'forecast']) expect(container.querySelector(`[data-money-figure="${key}"]`).textContent).toContain('-');
    expect(container.querySelector('[data-money-figure="actual"]').textContent).not.toContain('$0');
    expect(container.querySelector('[data-commitment="CM-001"]').textContent).not.toContain('$0.00');
    expect(container.querySelector('[data-money-setup]')).toBeNull();       // the server's list is empty
  });

  it('a line shows its budget with the approved changes on it; the carried line is the server\'s and never opens', async () => {
    const m = money({ canEdit: true, canMap: false, budget: { amount: 53000, contractValue: 0, approvedChanges: 13000, source: 'lines', linesTotal: 40000 }, budgetLines: lines, setup: [] });
    const { container } = render(<MoneyTab project={job} money={loaded(m)} onEdit={() => {}} />);
    const own = await find(container, '[data-budget-line="02-100"]');
    expect(own.textContent).toContain('48,000.00');
    expect(within(own).getByRole('button', { name: 'Open the budget line Sitework' })).toBeInTheDocument();
    const carried = container.querySelector('[data-budget-carried]');
    expect(carried.textContent).toContain('Approved Changes');
    expect(carried.textContent).toContain('5,000.00');
    expect(carried.querySelector('button')).toBeNull();
    expect(container.querySelector('.acct-grand').textContent).toContain('53,000.00');
    expect(container.querySelector('[data-budget-note]').textContent).toBe('The budget is $53,000.00: the lines with $13,000.00 of approved changes.');
    expect(container.querySelector('[data-budget-sum]')).toBeNull();
  });

  it('canMap alone maps the books and keeps nothing else', async () => {
    const m = money({ canEdit: false, canMap: true, commitments: { rows: [commitment()], total: 46000, open: 46000, billedKnown: false }, setup: [{ key: 'books', text: 'Map the job to its Project-Job in the books' }] });
    const { container } = render(<MoneyTab project={job} money={loaded(m)} onEdit={() => {}} />);
    await find(container, '[data-money-commitments]');
    expect(screen.getByRole('button', { name: 'Map to the Books' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Add Commitment/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add Line' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'CM-001' })).toBeNull();
    // The server's own step, in its words, with the place that does it.
    const step = container.querySelector('[data-setup-step="books"]');
    expect(step.textContent).toContain('Map the job to its Project-Job in the books');
    expect(within(step).getByRole('button', { name: 'Edit Job' })).toBeInTheDocument();
  });
});

describe('What is left to set up', () => {
  it('lists each step with the place that does it, and goes once the job is set up', async () => {
    const onEdit = vi.fn();
    const { container, unmount } = render(<MoneyTab project={job} money={loaded(money())} onEdit={onEdit} />);
    const steps = await find(container, '[data-money-setup]');
    expect([...steps.querySelectorAll('[data-setup-step]')].map((r) => r.getAttribute('data-setup-step'))).toEqual(['contract', 'books', 'budget', 'commitments', 'client']);
    fireEvent.click(within(steps.querySelector('[data-setup-step="contract"]')).getByRole('button', { name: 'Edit Job' }));
    expect(onEdit).toHaveBeenCalled();
    fireEvent.click(within(steps.querySelector('[data-setup-step="budget"]')).getByRole('button', { name: 'Add Several' }));
    expect(await screen.findByRole('dialog', { name: 'Add Several Budget Lines' })).toBeInTheDocument();
    unmount();
    const done = money({ mapped: true, link: { project: 'PJ-1', entity: 'E1', entityName: 'Test Entity' }, budget: { amount: 500000, contractValue: 500000, approvedChanges: 0, source: 'lines', linesTotal: 500000 },
      budgetLines: { rows: [{ id: 'b1', key: '02-100', code: '02-100', label: 'Sitework', originalAmount: 500000, amount: 500000, committed: 0, actual: 0, left: 500000, over: 0, accounts: [] }], notIn: [], totals: { original: 500000, amount: 500000 } },
      commitments: { rows: [commitment()], total: 46000, open: 46000, billedKnown: true }, actual: { amount: 0, by: 'item', rows: [], left: [] }, forecast: 500000, variance: 0 });
    const r = render(<MoneyTab project={{ ...job, contractValue: 500000, clientId: 'C-1' }} money={loaded(done)} onEdit={onEdit} />);
    await find(r.container, '[data-money-figure="budget"]');
    expect(r.container.querySelector('[data-money-setup]')).toBeNull();
  });
});

describe('Over Budget', () => {
  it('says the server\'s overrun on the tab and the Overview, never a negative one', async () => {
    const m = money({ mapped: true, link: { project: 'PJ-1', entity: 'E1' }, budget: { amount: 100000, contractValue: 100000, approvedChanges: 0, source: 'contract' },
      actual: { amount: 60000, by: 'item', rows: [], left: [] }, commitments: { rows: [commitment({ amount: 50000 })], total: 50000, open: 50000, billedKnown: true },
      forecast: 110000, variance: -10000, percentSpent: 0.6, overBudget: true, overBy: 10000 });
    const { container } = render(<MoneyTab project={{ ...job, contractValue: 100000 }} money={loaded(m)} onEdit={() => {}} />);
    await find(container, '[data-money-figure="actual"]');
    expect(container.textContent).toContain('Over Budget by $10,000.00');
    expect(container.textContent).not.toContain('($40,000.00)');
    const line = render(<MoneyLine money={loaded(m)} onOpen={() => {}} />);
    expect(line.container.querySelector('[data-money-line]').textContent).toContain('Over Budget by $10,000.00');
  });
});

describe('A commitment', () => {
  const withOne = money({ commitments: { rows: [commitment()], total: 46000, open: 46000, billedKnown: false } });

  it('is voided by a hold, never by a pick in the Status list, and lists who changed it and why', async () => {
    api.getJobActivity.mockResolvedValue({ rows: [{ id: 'a1', at: '2026-12-20T18:00:00Z', actorName: 'Pat Manager', text: 'CM-001 $40,000.00 to $46,000.00: two more hose bibs', entity: 'commitment', entityId: 'c1' }], more: false });
    render(<MoneyTab project={job} money={loaded(withOne)} onEdit={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'CM-001' }));
    const sheet = await screen.findByRole('dialog', { name: 'CM-001 Acme Plumbing' });
    const status = within(sheet).getByLabelText('Status');
    expect([...status.options].map((o) => o.textContent)).toEqual(['Active', 'Closed']);
    expect(within(sheet).getByRole('button', { name: 'Void CM-001, press and hold' }).className).toContain('nx-hold');
    // The reason that was asked for can be read again.
    const history = await waitFor(() => { const el = sheet.querySelector('[data-record-history="c1"]'); expect(el).toBeTruthy(); return el; });
    expect(history.textContent).toContain('two more hose bibs');
    expect(history.textContent).toContain('Pat Manager');
    expect(api.getJobActivity).toHaveBeenCalledWith('j1', { limit: 20, entityId: 'c1' });
  });

  it('offers the job\'s own subs first when one is added', async () => {
    api.getJobSubs.mockResolvedValue({ subs: [{ linkId: 'l1', vendorId: 'V-200', name: 'Bolt Electric', trade: 'Electrical' }] });
    api.addCommitment.mockResolvedValue({ ok: true });
    const m = loaded(money());
    render(<MoneyTab project={job} money={m} onEdit={() => {}} />);
    fireEvent.click(within(await find(document.body, '[data-money-commitments]')).getByRole('button', { name: /Add Commitment/ }));
    const sheet = await screen.findByRole('dialog', { name: 'Add a Commitment' });
    fireEvent.click(await within(sheet).findByRole('button', { name: 'Bolt Electric (Electrical)' }));
    expect(within(sheet).getByLabelText('Find a vendor')).toHaveValue('Bolt Electric');
    fireEvent.change(within(sheet).getByLabelText('Amount'), { target: { value: '9000' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.addCommitment).toHaveBeenCalledWith('j1', expect.objectContaining({ vendor_id: 'V-200', amount: 9000, kind: 'subcontract' })));
    await waitFor(() => expect(m.reload).toHaveBeenCalled());
  });
});

describe('Retry', () => {
  function Harness() {
    const m = useJobMoney(job);
    return <MoneyTab project={job} money={m} onEdit={() => {}} />;
  }
  it('reads past the 60-second cache after the books could not be read', async () => {
    api.getJobMoney.mockResolvedValue(money({ mapped: true, link: { project: 'PJ-1', entity: 'E1' }, booksError: 'The books did not answer.' }));
    api.getJobMoneyFresh.mockResolvedValue(money({ mapped: true, link: { project: 'PJ-1', entity: 'E1', entityName: 'Test Entity' }, actual: { amount: 1200, by: 'item', rows: [], left: [] }, forecast: 1200 }));
    const { container } = render(<Harness />);
    expect(await screen.findByText('The books did not answer.')).toBeInTheDocument();
    expect(api.getJobMoney).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: /Retry|Try Again/ }));
    await waitFor(() => expect(api.getJobMoneyFresh).toHaveBeenCalledWith('j1'));
    await waitFor(() => expect(container.querySelector('[data-money-figure="actual"]').textContent).toContain('$1,200.00'));
    expect(screen.queryByText('The books did not answer.')).toBeNull();
    expect(api.getJobMoney).toHaveBeenCalledTimes(1);
  });
});

describe('A draw', () => {
  const rows = [
    { lineId: 'a', code: '02-100', label: 'Sitework', budget: 50000, previous: 28000, amount: 24000, toDate: 52000, left: -2000, over: 2000, actual: 52000 },
    { lineId: 'b', code: '03-300', label: 'Concrete', budget: 20000, previous: 12000, amount: 0, toDate: 12000, left: 8000, over: 0, actual: 12000 },
  ];
  const draw = { id: 'd2', number: 2, jobId: 'j1', jobName: 'Sample Build', throughOn: '2026-11-20', status: 'draft', amount: 24000, lender: '', submittedAt: '', fundedOn: '',
    fundedAmount: null, canEdit: true, booksRead: true, mapped: true, waiversMissing: [], rows, totals: { budget: 70000, previous: 40000, amount: 24000, toDate: 64000, left: 6000 } };

  it('asks before the books replace lines set by hand, and exports only saved figures', async () => {
    api.getDraw.mockResolvedValue(draw);
    api.proposeDraw.mockResolvedValue({ ok: true });
    render(<DrawSheet drawId="d2" onClose={() => {}} />);
    const propose = await screen.findByRole('button', { name: 'Propose From the Books' });
    dialog.confirm.mockResolvedValueOnce(false);
    fireEvent.click(propose);
    await waitFor(() => expect(dialog.confirm).toHaveBeenCalledTimes(1));
    expect(dialog.confirm.mock.calls[0][0]).toContain("Replace this draw's lines");
    await new Promise((r) => setTimeout(r, 20));
    expect(api.proposeDraw).not.toHaveBeenCalled();          // Cancel: the lines stand
    fireEvent.click(screen.getByRole('button', { name: 'Propose From the Books' }));
    await waitFor(() => expect(api.proposeDraw).toHaveBeenCalledWith('d2'));
    // What Draw 1 asked for and was not funded rides on this one, in one line.
    expect(document.querySelector('[data-draw-carried]')).toBeNull();
    // A line typed and not saved: the file would not match the screen, so Export waits for Save.
    expect(screen.getByRole('button', { name: 'Export as CSV' })).not.toBeDisabled();
    fireEvent.change(screen.getByLabelText('This Draw for Sitework'), { target: { value: '20000' } });
    expect(screen.getByRole('button', { name: 'Export as CSV' })).toBeDisabled();
  });

  it('says what it carries from a draw funded short, and the server\'s words after Mark Funded', async () => {
    api.getDraw.mockResolvedValue({ ...draw, status: 'submitted', carriedFrom: { number: 1, amount: 10000 }, note: 'Draw 1 was funded $10,000.00 short.', books: { allowed: true } });
    api.setDrawStatus.mockResolvedValue({ ok: true, shortfall: 4000, note: 'Funded $4,000.00 short. The difference is carried into the next draw.' });
    render(<DrawSheet drawId="d2" onClose={() => {}} />);
    expect((await find(document.body, '[data-draw-carried]')).textContent).toBe('Includes $10,000.00 not funded on Draw 1.');
    expect(document.querySelector('[data-draw-note]').textContent).toBe('Draw 1 was funded $10,000.00 short.');
    fireEvent.change(screen.getByLabelText('Funded On'), { target: { value: '2026-11-25' } });
    fireEvent.change(screen.getByLabelText('Amount Funded'), { target: { value: '20000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Mark Funded' }));
    await waitFor(() => expect(api.setDrawStatus).toHaveBeenCalledWith('d2', { action: 'fund', funded_on: '2026-11-25', funded_amount: 20000 }));
    expect((await find(document.body, '[data-draw-said]')).textContent).toBe('Funded $4,000.00 short. The difference is carried into the next draw.');
  });

  it('without Accounting access says so in the server\'s words where the posted cost would be', async () => {
    api.getDraw.mockResolvedValue({ ...draw, booksRead: false, mapped: true, books: { allowed: false, reason: 'Actual cost needs Accounting access.' },
      rows: rows.map((r) => ({ ...r, actual: null })) });
    render(<DrawSheet drawId="d2" onClose={() => {}} />);
    await screen.findByRole('button', { name: 'Propose From the Books' });
    expect(screen.getAllByRole('status').map((el) => el.textContent).join(' ')).toContain('Actual cost needs Accounting access.');
    expect(document.body.textContent).not.toContain('could not be read just now');
  });
});
