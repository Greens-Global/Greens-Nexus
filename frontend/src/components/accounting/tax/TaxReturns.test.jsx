// Accounting > Tax Returns on screen (Neil, 12/22/2026). Every company and figure here is made up.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const { apiMock } = vi.hoisted(() => ({ apiMock: {} }));
vi.mock('../../../api', () => ({ api: apiMock, default: apiMock }));
vi.mock('../../../lib/useNameResolver', () => ({ useNameResolver: () => (e) => e }));
vi.mock('../../PageTrail', () => ({ useTrailCrumbs: () => {} }));
vi.mock('../LinesPanel', () => ({ default: ({ title, queries }) => <div data-testid="lines">{title}|{queries[0].from}|{queries[0].to}|{queries[0].book}|{queries[0].location}</div> }));
import TaxReturns, { parseTaxSub } from './TaxReturns';

const ENTITIES = [
  { code: '90000', name: 'Oak Storage, LLC.', parent_code: null, is_active: true }, { code: '90001', name: 'Oak - Building A', parent_code: '90000', is_active: true },
  { code: '91000', name: 'Pine Storage, LLC', parent_code: null, is_active: true }, { code: '92000', name: 'Elm Storage, LLC', parent_code: null, is_active: true }, { code: '93000', name: 'Pat Example', parent_code: null, is_active: true },
];
const A = [['40101', 'Storage Income', 'revenue', -100000], ['62201', 'Property Taxes', 'expense', 12000], ['62902', 'Electric (Utilities)', 'expense', 3000], ['62906', 'Trash (Utilities)', 'expense', 700]];
const sections = ['revenue', 'cogs', 'expense', 'other_income', 'other_expense'].map((key) => ({ key, accounts: A.filter((a) => a[2] === key).map(([account_no, title, , v]) => ({ account_no, title, amount: Math.abs(v) })) }));
const profile = (entity, x = {}) => ({ entity, form: 'form_1065', book: 'cash', activity: 'rental', state: 'CA', yearEnd: '', ...x });
const CPA = { r2a: 100000, r5: 700, r10: 12000, r12: 3000, r20a: 100000, r20b: 15700, r23: 84300, m1: 84300 };
const kept = (x = {}) => ({ entity: '90000', year: 2025, form: 'form_1065', cpa: CPA, source: 'oak.pdf', cpaBy: 'pat@example.com', cpaAt: '2026-04-01T00:00:00Z', snapshot: {}, notes: {}, estimates: {}, rev: 3, ...x });
let answer;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-12-22T18:00:00Z'));
  answer = { profiles: [profile('90000'), profile('91000'), profile('93000', { form: 'person' })], returns: [kept()], before: [], lines: [] };
  Object.assign(apiMock, {
    getAccountingTaxReturns: vi.fn(async (y) => ({ ...answer, returns: answer.returns.filter((r) => r.year === y), before: answer.returns.filter((r) => r.year === y - 1) })), getAccountingLocations: vi.fn(async () => ({ entities: ENTITIES })),
    getAccountingPnl: vi.fn(async () => ({ sections })), getAccountingBalanceSheet: vi.fn(async () => ({ sections: [] })),
    getAccountingBuckets: vi.fn(async ({ by, from }) => ({ rows: by === 'month'
      ? A.flatMap(([account_no, title, section, v]) => [from.slice(0, 4), String(Number(from.slice(0, 4)) + 1)].flatMap((y) => ['03', '12'].map((m) => ({ account_no, title, section, bucket: `${y}-${m}`, debit: v > 0 ? v / 2 : 0, credit: v < 0 ? -v / 2 : 0 }))))
      : ['90000', '91000'].flatMap((bucket) => A.map(([account_no, title, section, v]) => ({ account_no, title, section, bucket, debit: v > 0 ? v : 0, credit: v < 0 ? -v : 0 }))) })),
    saveAccountingTaxReturn: vi.fn(async (entity, year, b) => kept({ rev: 4, notes: b.note ? { [b.note.key]: { text: b.note.text, done: b.note.done, by: 'pat@example.com', at: '2026-12-22T00:00:00Z' } } : {}, estimates: b.estimates || {}, year })),
    saveAccountingTaxLines: vi.fn(async ({ form, entity, lines }) => { answer = { ...answer, lines: lines.filter((l) => l.line).map((l) => ({ ...l, form, entity })) }; return { lines: answer.lines }; }),
    saveAccountingTaxProfile: vi.fn(async (entity, b) => ({ entity, ...b })),
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('the list', () => {
  it('says how each company stands, by whether net income agrees', async () => {
    const go = vi.fn();
    render(<TaxReturns sub="tax-returns" onSubChange={go} canEdit />);
    expect(await screen.findByText('1 of 1 CPA returns have the same net income as our books')).toBeTruthy();
    expect(apiMock.getAccountingTaxReturns).toHaveBeenCalledWith(2025);
    const oak = screen.getByRole('button', { name: /Oak Storage, LLC/ });
    expect(oak.textContent).toMatch(/2 of 4 lines differ/);
    expect(screen.getByRole('button', { name: /Pine Storage/ }).textContent).toMatch(/Ready to check/);
    expect(screen.getByRole('button', { name: /Elm Storage/ }).textContent).toMatch(/Pick a Form/);
    expect(screen.queryByText('Oak - Building A')).toBeNull();          // a property files with its company
    expect(screen.queryByText('Pat Example')).toBeNull();               // a person: not here yet
    expect(screen.getByText(/1 entity not listed/)).toBeTruthy();
    fireEvent.click(oak);
    expect(go).toHaveBeenCalledWith('tax-returns:2025:90000');
    fireEvent.click(screen.getByRole('button', { name: '2026 Projection' }));
    expect(go).toHaveBeenCalledWith('tax-returns:2026');
  });
  it('sets a company up', async () => {
    render(<TaxReturns sub="tax-returns:2025" onSubChange={() => {}} canEdit />);
    fireEvent.click(await screen.findByRole('button', { name: /Elm Storage/ }));
    fireEvent.change(await screen.findByLabelText('Files'), { target: { value: 'form_1120s' } });
    fireEvent.change(screen.getByLabelText('Prepared on'), { target: { value: 'accrual' } });
    fireEvent.click(screen.getByRole('button', { name: /^Save/ }));
    await waitFor(() => expect(apiMock.saveAccountingTaxProfile).toHaveBeenCalledWith('92000', expect.objectContaining({ form: 'form_1120s', book: 'accrual' })));
  });
  it('a failed load says so', async () => {
    apiMock.getAccountingTaxReturns.mockRejectedValue(new Error('x'));
    render(<TaxReturns sub="tax-returns" onSubChange={() => {}} />);
    expect(await screen.findByText('Could not load the tax returns.')).toBeTruthy();
  });
});

describe('one return', () => {
  it('stands beside the CPA\'s, explains a difference, and follows it in one click', async () => {
    render(<TaxReturns sub="tax-returns:2025:90000" onSubChange={() => {}} canEdit />);
    expect(await screen.findByText(/2 lines of 4/)).toBeTruthy();
    expect(apiMock.getAccountingPnl).toHaveBeenCalledWith('2025-01-01', '2025-12-31', '90000', null, 'cash');
    expect(screen.getByText(/The return has Trash here/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Put It Here Too' }));
    await waitFor(() => expect(apiMock.saveAccountingTaxLines).toHaveBeenCalledWith({ form: 'form_1065', entity: '90000', lines: [{ accountNo: '62906', line: 'r5' }] }));
    expect(await screen.findByText(/Every line agrees/)).toBeTruthy();
  });
  it('a line opens to its accounts and an amount to its ledger lines', async () => {
    render(<TaxReturns sub="tax-returns:2025:90000" onSubChange={() => {}} canEdit />);
    fireEvent.click(await screen.findByRole('button', { name: /Real estate taxes/ }));
    fireEvent.click(screen.getAllByTitle('See the ledger lines')[0]);
    expect(screen.getByTestId('lines').textContent).toBe('62201 Property Taxes|2025-01-01|2025-12-31|cash|90000');
  });
  it('a viewer reads and changes nothing', async () => {
    render(<TaxReturns sub="tax-returns:2025:90000" onSubChange={() => {}} />);
    await screen.findByText(/2 lines of 4/);
    ['Put It Here Too', 'Change', 'CPA\'s Return', 'Add a Note'].forEach((name) => expect(screen.queryByRole('button', { name })).toBeNull());
  });
  it('the CPA\'s lines can be typed, and only the lines are sent', async () => {
    render(<TaxReturns sub="tax-returns:2025:91000" onSubChange={() => {}} canEdit />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add CPA\'s Return' }));
    const sheet = await screen.findByRole('dialog');
    expect(within(sheet).getByText(/never uploaded/)).toBeTruthy();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Type the Lines Instead' }));
    fireEvent.focus(within(sheet).getByLabelText('Gross rents'));
    fireEvent.change(within(sheet).getByLabelText('Gross rents'), { target: { value: '100,000' } });
    fireEvent.click(within(sheet).getByRole('button', { name: /Save 1 Line/ }));
    await waitFor(() => expect(apiMock.saveAccountingTaxReturn).toHaveBeenCalledWith('91000', 2025, expect.objectContaining({ rev: 0, form: 'form_1065', cpa: { r2a: 100000 }, source: 'Typed' })));
    expect(Object.keys(apiMock.saveAccountingTaxReturn.mock.calls[0][2]).sort()).toEqual(['cpa', 'form', 'rev', 'snapshot', 'source']);
  });
  it('projects the year still running and takes a typed estimate', async () => {
    render(<TaxReturns sub="tax-returns:2026:90000" onSubChange={() => {}} canEdit />);
    expect(await screen.findByText(/2026 is heading for income of \$84,300/)).toBeTruthy();
    expect(screen.getByText('Through Nov')).toBeTruthy();
    fireEvent.click(screen.getAllByTitle(/Estimated from last year/)[0]);
    const box = screen.getByLabelText(/Gross rents, Rest of Year/);
    fireEvent.change(box, { target: { value: '60,000' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(apiMock.saveAccountingTaxReturn).toHaveBeenCalledWith('90000', 2026, { rev: 0, estimates: { r2a: 60000 } }));
  });
  it('a company with no book asks for it and reads nothing', async () => {
    answer.profiles[0].book = '';
    render(<TaxReturns sub="tax-returns:2025:90000" onSubChange={() => {}} canEdit />);
    expect(await screen.findByText(/Pick the book the return is prepared on/)).toBeTruthy();
    expect(apiMock.getAccountingPnl).not.toHaveBeenCalled();
  });
});
it('the address', () => { expect(parseTaxSub('tax-returns:2025:67000')).toEqual({ year: 2025, code: '67000' }); expect(parseTaxSub('tax-returns')).toEqual({ year: null, code: '' }); });
