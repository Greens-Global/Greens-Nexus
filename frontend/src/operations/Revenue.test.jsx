import { openFilter } from './testFilters';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

// Operations > ECRI Management (Oct 20 2026; was Revenue Management): the tab renders the tenant
// table, a strategy can be built, and the preview shows the revenue impact.
// The numbers come from the server; these tests check the screen draws them.
// Push to Cubby is locked behind the Operations switch (Oct 21 2026): off = a
// row reaches Cubby only when staff mark it Entered in Cubby and no Push button
// shows; on (with a key) = a Push to Cubby button per row.

const api = {
  opsRevenueTenants: vi.fn(), opsRevenueStrategies: vi.fn(), opsRevenueBatches: vi.fn(),
  opsRevenueSaveStrategy: vi.fn(), opsRevenuePreview: vi.fn(), opsRevenueCreateBatch: vi.fn(),
  opsRevenueBatch: vi.fn(), opsRevenueEntered: vi.fn(), opsRevenuePush: vi.fn(),
  opsRevenuePushMany: vi.fn(), opsRevenueCheck: vi.fn(), opsRevenueImportFile: vi.fn(),
  opsRevenueNotSent: vi.fn(), opsRevenueSetStatus: vi.fn(), opsRevenueLeaveOut: vi.fn(), opsRevenueLetters: vi.fn(),
  opsRevenueNotEntered: vi.fn(), opsRevenueExport: vi.fn(),
};
vi.mock('../api', () => ({ api: new Proxy({}, { get: (_, k) => (...a) => api[k](...a) }) }));
// The shared Modal pulls in the Tasks module's providers; a plain dialog is enough here.
vi.mock('../tasks/components', () => ({
  Modal: ({ title, children, footer }) => <div role="dialog" aria-label={title}>{children}<div>{footer}</div></div>,
  DateField: ({ value, onChange, title }) => <input aria-label={title} value={value} onChange={(e) => onChange(e.target.value)} />,
}));

const { default: Revenue, filterTenants, defaultEffective, toBody, blankStrategy, overUnderPct, overUnderText } = await import('./Revenue');
const { dialog: nxDialog } = await import('../ui/dialog');
// jsdom has no object URLs; a download frees its URL a second later, after a
// test may have put its own stub back - so a quiet one stays for the file.
URL.createObjectURL ??= () => 'blob:x';
URL.revokeObjectURL ??= () => {};

const FAC = { id: 'fac_t', shortName: 'Temecula' };
const tenant = (key, extra = {}) => ({
  key, leaseId: key, unitId: key, tenant: `Tenant ${key}`, unit: key.toUpperCase(), unitType: '10x10',
  moveIn: '2024-01-10', monthsStayed: 33, rent: 10000, street: 15000, gap: 5000, gapPct: 33.3,
  lastIncrease: '', lastIncreaseSource: '', monthsSinceIncrease: null, balance: 0, pastDue: false,
  scheduled: null, pending: null, url: '', ...extra,
});
const DATA = {
  facilityId: 'fac_t', facility: 'Temecula', asOf: '2026-10-20',
  unitTypes: ['10x10', '10x20'],
  defaults: { method: 'percent', increasePct: 8, capMode: 'street', minMonthsIn: 12, minMonthsSince: 12, skipBalance: true, noticeDays: 30, roundDollar: true },
  tenants: [
    tenant('a1'),
    tenant('a2', { rent: 14500, gap: 500, gapPct: 3.3, monthsStayed: 6 }),
    tenant('b1', { unitType: '10x20', balance: 5000, pastDue: true, lastIncrease: '2026-05-01', lastIncreaseSource: 'cubby', monthsSinceIncrease: 5 }),
  ],
};

beforeEach(() => {
  Object.values(api).forEach((f) => f.mockReset());
  api.opsRevenueTenants.mockResolvedValue(DATA);
  api.opsRevenueStrategies.mockResolvedValue({ strategies: [] });
  api.opsRevenueBatches.mockResolvedValue({ batches: [] });
});

describe('ECRI Management', () => {
  it('points at the page Facility dropdown when none is picked, and has no picker of its own', () => {
    render(<Revenue facility={null} />);
    expect(screen.getByText(/Pick a facility above to see ECRI Management/)).toBeTruthy();
    expect(screen.queryByLabelText('Facility')).toBeNull();
  });

  it('renders the tenant table with the over/under percent, balance and last change', async () => {
    render(<Revenue facility={FAC} />);
    expect(await screen.findByText('Tenant a1')).toBeTruthy();
    // Cubby's words (Miranda, Oct 21): Current Rate, Current Standard Rate, Over/Under Standard Rate.
    const heads = screen.getAllByRole('columnheader').map((h) => h.textContent);
    expect(heads).toEqual(expect.arrayContaining(['Current Rate', 'Current Standard Rate', 'Over/Under Standard Rate']));
    expect(heads).not.toContain('Rent');
    expect(heads).not.toContain('Street Rate');
    // A percent, not dollars: ($100 - $150) / $150. Under the standard rate is red.
    const under = screen.getAllByText('-33.3%');
    expect(under).toHaveLength(2);
    expect(under[0]).toHaveAttribute('data-under', 'true');
    expect(under[0].style.color).toBe('var(--bad-fg)');
    expect(screen.getByText('$50.00 Past Due')).toBeTruthy();
    expect(screen.getByText('05/01/2026')).toBeTruthy();
    openFilter('Under Standard by');
    fireEvent.change(screen.getByLabelText('Under standard rate by more than percent'), { target: { value: '10' } });
    expect(screen.queryByText('Tenant a2')).toBeNull();
  });

  it('builds a new strategy and previews the impact', async () => {
    api.opsRevenuePreview.mockResolvedValue({
      scopeLabel: 'Unit type 10x10', effectiveDate: '2026-12-01', noticeDate: '2026-11-01',
      strategy: { summary: '+10%, capped at street rate' },
      totals: { inScope: 2, eligible: 1, skipped: 1, currentMonthly: 10000, newMonthly: 11000, monthlyIncrease: 1000,
        annualIncrease: 12000, avgIncreasePct: 10, capped: 0, skippedBy: {} },
      rows: [
        { ...tenant('a1'), eligible: true, reasons: [], newRent: 11000, increase: 1000, increasePct: 10, capped: false },
        { ...tenant('a2'), eligible: false, reasons: ['Moved in less than 12 months before the effective date'], newRent: 14500, increase: 0, increasePct: 0, capped: false },
      ],
    });
    render(<Revenue facility={FAC} />);
    await screen.findByText('Tenant a1');
    fireEvent.click(screen.getByRole('button', { name: /Apply Strategy/ }));
    const dialog = screen.getByRole('dialog', { name: 'Apply a Strategy' });
    // No saved strategies: the form for a new one is open.
    fireEvent.change(within(dialog).getByLabelText('Increase percent'), { target: { value: '10' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Preview' }));
    await waitFor(() => expect(api.opsRevenuePreview).toHaveBeenCalled());
    const body = api.opsRevenuePreview.mock.calls[0][0];
    expect(body.strategy.increase_pct).toBe(10);
    expect(body.scope).toEqual({ type: 'unit_type', unitType: '10x10' });
    expect(body.effective_date).toBe('2026-12-01');
    expect(await within(dialog).findByText('1 of 2 tenants change, +$10.00 a month.')).toBeTruthy();
    expect(within(dialog).getByText('+$120.00 a year')).toBeTruthy();
    expect(within(dialog).getByText(/Moved in less than 12 months/)).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Save as Draft' }).disabled).toBe(false);
  });

  it('marks each row Entered in Cubby and shows no Push button while the switch is off', async () => {
    const change = (id, status) => ({ id, leaseId: `lease_${id}`, tenant: `Tenant ${id}`, unit: id.toUpperCase(), unitType: '10x10',
      rent: 10000, newRent: 10800, increase: 800, status, cubbyChangeDate: '', url: '', pushedBy: '', pushedAt: '' });
    const batch = (statuses) => ({
      id: 'b1', facility: 'Greens Storage Temecula', scopeLabel: 'Unit type 10x10', strategyName: 'Annual 8%',
      status: 'notified', effectiveDate: '2026-12-01', noticeDate: '2026-11-01', createdAt: '2026-10-20T17:00:00Z', createdBy: 'ops@greensglobal.com',
      count: 2, monthlyIncrease: 1600, annualIncrease: 19200, inCubby: statuses.filter((x) => x === 'entered').length,
      changes: [change('a1', statuses[0]), change('a2', statuses[1])], audit: [],
    });
    api.opsRevenueBatches.mockResolvedValue({ batches: [batch(['pending', 'pending'])] });
    api.opsRevenueBatch.mockResolvedValue(batch(['pending', 'pending']));
    api.opsRevenueEntered.mockResolvedValue(batch(['entered', 'pending']));
    render(<Revenue facility={FAC} />);
    await screen.findByText('Tenant a1');
    fireEvent.change(screen.getByLabelText('View'), { target: { value: 'batches' } });
    fireEvent.click(await screen.findByRole('button', { name: '10/20/2026' }));
    const dialog = await screen.findByRole('dialog', { name: 'Unit type 10x10 - Annual 8%' });
    expect(await within(dialog).findByText(/Nexus doesn't change rents in Cubby/)).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: /push/i })).toBeNull();
    expect(within(dialog).queryByText(/Manager role/i)).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Mark Applied' }).disabled).toBe(true);

    fireEvent.click(within(dialog).getByRole('button', { name: 'Mark Tenant a1 Entered in Cubby' }));
    await waitFor(() => expect(api.opsRevenueEntered).toHaveBeenCalledWith('b1', 'a1'));
    await waitFor(() => expect(within(dialog).queryByRole('button', { name: 'Mark Tenant a1 Entered in Cubby' })).toBeNull());
    // A state is words on the row's own line, never a pill (12/09/2026).
    const entered = within(dialog).getAllByText('Entered in Cubby').find((el) => el.dataset.state === 'entered');
    expect(entered).toBeTruthy();
    expect(entered.classList.contains('status-badge')).toBe(false);
    expect(within(dialog).getByRole('button', { name: 'Mark Tenant a2 Entered in Cubby' })).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Mark Applied' }).disabled).toBe(true);   // every row first
  });
});

describe('Revenue push switch', () => {
  it('pushes one row to Cubby when the switch is on', async () => {
    const change = (id, status) => ({ id, leaseId: `lease_${id}`, tenant: `Tenant ${id}`, unit: id.toUpperCase(), unitType: '10x10',
      rent: 10000, newRent: 10800, increase: 800, status, cubbyChangeDate: '', url: '', pushedBy: '', pushedAt: '' });
    const batch = (s0) => ({
      id: 'b1', facility: 'Greens Storage Temecula', scopeLabel: 'Unit type 10x10', strategyName: 'Annual 8%',
      status: 'approved', effectiveDate: '2026-12-01', noticeDate: '2026-11-01', createdAt: '2026-10-20T17:00:00Z', createdBy: 'ops@greensglobal.com',
      count: 1, monthlyIncrease: 800, annualIncrease: 9600, inCubby: s0 === 'pushed' ? 1 : 0,
      changes: [change('a1', s0)], audit: [], pushOn: true, writeConfigured: true, pushReady: true, pushHere: true, mayPush: true,
    });
    api.opsRevenueTenants.mockResolvedValue(DATA);
    api.opsRevenueStrategies.mockResolvedValue({ strategies: [] });
    api.opsRevenueBatches.mockResolvedValue({ batches: [batch('pending')] });
    api.opsRevenueBatch.mockResolvedValue(batch('pending'));
    api.opsRevenuePush.mockResolvedValue({ result: { id: 'a1', status: 'pushed', message: '' }, batch: batch('pushed') });
    const confirm = vi.spyOn(nxDialog, 'confirm').mockResolvedValue(true);
    render(<Revenue facility={FAC} />);
    await screen.findByText('Tenant a1');
    fireEvent.change(screen.getByLabelText('View'), { target: { value: 'batches' } });
    fireEvent.click(await screen.findByRole('button', { name: '10/20/2026' }));
    const dialog = await screen.findByRole('dialog', { name: 'Unit type 10x10 - Annual 8%' });
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Push Tenant a1 to Cubby' }));
    await waitFor(() => expect(api.opsRevenuePush).toHaveBeenCalledWith('b1', 'a1'));
    expect(await within(dialog).findByText('Sent')).toBeTruthy();
    expect(confirm).toHaveBeenCalled();
    expect(confirm.mock.calls.some(([msg]) => /Cubby's date\?/.test(String(msg)))).toBe(false);   // the old date prompt is gone
    confirm.mockRestore();
  });
});

// The Cubby push (12/09/2026): who sees the push buttons, the whole batch in
// groups of 25, every row's state in words, Check Again and the import file.
describe('ECRI Cubby push', () => {
  const change = (id, status, extra = {}) => ({ id, leaseId: `lease_${id}`, tenant: `Tenant ${id}`, unit: id.toUpperCase(), unitType: '10x10',
    rent: 10000, newRent: 10800, increase: 800, status, pushDetail: '', cubbyChangeDate: '', cubbyNoticeDate: '', url: '', pushedBy: '', pushedAt: '', ...extra });
  const batch = (changes, extra = {}) => ({
    id: 'b1', facility: 'Greens Storage Temecula', scopeLabel: 'Unit type 10x10', strategyName: 'Annual 8%',
    status: 'approved', effectiveDate: '2027-01-15', noticeDate: '2026-12-16', createdAt: '2026-10-20T17:00:00Z', createdBy: 'ops@greensglobal.com',
    count: changes.filter((c) => c.status !== 'removed').length, monthlyIncrease: 800, annualIncrease: 9600, inCubby: 0,
    changes, audit: [], pushOn: true, writeConfigured: true, pushReady: true, pushHere: true, mayPush: true, ...extra,
  });
  const openBatch = async (b) => {
    api.opsRevenueBatches.mockResolvedValue({ batches: [b] });
    api.opsRevenueBatch.mockResolvedValue(b);
    render(<Revenue facility={FAC} />);
    await screen.findByText('Tenant a1');
    fireEvent.change(screen.getByLabelText('View'), { target: { value: 'batches' } });
    fireEvent.click(await screen.findByRole('button', { name: '10/20/2026' }));
    const dialog = await screen.findByRole('dialog', { name: 'Unit type 10x10 - Annual 8%' });
    await within(dialog).findByText('Tenant p0');
    return dialog;
  };
  const pendingRows = (n) => Array.from({ length: n }, (_, i) => change(`p${i}`, 'pending'));

  it.each([
    ['below Manager', { mayPush: false }],
    ['no Manager key', { pushReady: false }],
    ['the switch off', { pushOn: false }],
    ['a dev copy of Nexus', { pushHere: false }],
  ])('shows no push buttons with %s', async (_, extra) => {
    const dialog = await openBatch(batch(pendingRows(2), extra));
    expect(within(dialog).queryByRole('button', { name: 'Push the Whole Batch' })).toBeNull();
    expect(within(dialog).queryByRole('button', { name: /^Push Tenant/ })).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Mark Tenant p0 Entered in Cubby' })).toBeTruthy();
    if (extra.pushHere === false) {
      expect(within(dialog).getByText(/This copy of Nexus does not push to Cubby - push from nexus.greensglobal.com/)).toBeTruthy();
      // The server makes the import file on production only: no button, no words about it.
      expect(within(dialog).queryByRole('button', { name: 'Download Cubby Import File' })).toBeNull();
      expect(within(dialog).queryByText(/import file/i)).toBeNull();
    }
    if (extra.mayPush === false) expect(within(dialog).queryByRole('button', { name: 'Download Cubby Import File' })).toBeNull();
  });

  it('pushes the whole batch in groups of 25 after a hold to confirm', async () => {
    const rows = pendingRows(30);
    const confirm = vi.spyOn(nxDialog, 'confirm').mockResolvedValue(true);
    api.opsRevenuePushMany.mockImplementation(async (bid, ids) => ({
      results: ids.map((id) => ({ id, status: 'confirmed' })),
      batch: batch(rows.map((c) => (ids.includes(c.id) ? { ...c, status: 'confirmed' } : c))),
    }));
    const dialog = await openBatch(batch(rows));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Push the Whole Batch' }));
    await waitFor(() => expect(api.opsRevenuePushMany).toHaveBeenCalledTimes(2));
    expect(api.opsRevenuePushMany.mock.calls[0][1]).toHaveLength(25);
    expect(api.opsRevenuePushMany.mock.calls[1][1]).toHaveLength(5);
    expect(api.opsRevenuePushMany.mock.calls[1][1]).toEqual(['p25', 'p26', 'p27', 'p28', 'p29']);
    const [msg, opts] = confirm.mock.calls[0];
    expect(msg).toMatch(/30 tenants' rents will change in Cubby/);
    expect(opts).toMatchObject({ hold: true, holdMs: 1800 });
    confirm.mockRestore();
  });

  it('stops the whole-batch push on a gate refusal with the server\'s words', async () => {
    const confirm = vi.spyOn(nxDialog, 'confirm').mockResolvedValue(true);
    const refusal = Object.assign(new Error('Push to Cubby is off'), { status: 403 });
    api.opsRevenuePushMany.mockRejectedValueOnce(refusal);
    const dialog = await openBatch(batch(pendingRows(30)));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Push the Whole Batch' }));
    expect(await within(dialog).findByText('Push to Cubby is off')).toBeTruthy();
    expect(api.opsRevenuePushMany).toHaveBeenCalledTimes(1);
    confirm.mockRestore();
  });

  it('says every state in words, with the reason and Cubby\'s dates', async () => {
    const rows = [
      change('p0', 'pending'), change('h1', 'held', { pushDetail: 'Cubby would change the rent before the notice ends' }),
      change('s1', 'pushed'), change('c1', 'confirmed', { cubbyChangeDate: '2027-01-15', cubbyNoticeDate: '2026-12-16' }),
      change('m1', 'mismatch'), change('u1', 'unknown'), change('f1', 'in_file'), change('e1', 'entered'),
      change('x1', 'failed'), change('r1', 'removed'),
    ];
    const dialog = await openBatch(batch(rows, { counts: { pending: 1, held: 1, pushed: 1, confirmed: 1, mismatch: 1, unknown: 1, in_file: 1, entered: 1, failed: 1, removed: 1 } }));
    for (const words of ['Pending', 'Held', 'Sent', 'Confirmed in Cubby', "Doesn't Match Cubby", 'Not Sure It Landed', 'In Import File', 'Entered in Cubby', 'Failed', 'Removed']) {
      expect(within(dialog).getAllByText(words).length).toBeGreaterThan(0);
    }
    expect(within(dialog).getByText('Cubby would change the rent before the notice ends')).toBeTruthy();
    expect(within(dialog).getByText('Rent changes 01/15/2027 - notice 12/16/2026')).toBeTruthy();
    expect(within(dialog).getByText('Held').closest('[data-state]').style.color).toBe('var(--warn-fg)');
    expect(within(dialog).getByText('Failed').closest('[data-state]').style.color).toBe('var(--bad-fg)');
    expect(within(dialog).getByTestId('ecri-summary').textContent)
      .toBe("9 tenants - 1 confirmed in Cubby - 1 entered in Cubby - 1 sent - 1 in an import file - 1 waiting - 1 held - 1 not sure - 1 doesn't match Cubby - 1 failed");
    // Check Again only where Cubby may still answer.
    for (const id of ['s1', 'm1', 'u1', 'f1']) expect(within(dialog).getByRole('button', { name: `Check Tenant ${id} Again in Cubby` })).toBeTruthy();
    for (const id of ['p0', 'h1', 'c1', 'e1']) expect(within(dialog).queryByRole('button', { name: `Check Tenant ${id} Again in Cubby` })).toBeNull();
  });

  it('checks a row again in Cubby', async () => {
    const rows = [change('p0', 'pending'), change('u1', 'unknown')];
    api.opsRevenueCheck.mockResolvedValue({ result: { id: 'u1', status: 'confirmed', message: '' },
      batch: batch([rows[0], { ...rows[1], status: 'confirmed' }]) });
    const dialog = await openBatch(batch(rows));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Check Tenant u1 Again in Cubby' }));
    await waitFor(() => expect(api.opsRevenueCheck).toHaveBeenCalledWith('b1', 'u1'));
    expect(await within(dialog).findByText('Confirmed in Cubby')).toBeTruthy();
  });

  it('downloads the Cubby import file and says what it held', async () => {
    const rows = [change('p0', 'pending'), change('p1', 'pending'), change('p2', 'pending'), change('c1', 'confirmed')];
    const created = vi.fn(() => 'blob:x');
    const origCreate = URL.createObjectURL; const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = created; URL.revokeObjectURL = vi.fn();
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    api.opsRevenueImportFile.mockResolvedValue({ blob: new Blob(['x']), filename: 'Temecula Tenant Rates.xlsx', inFile: 1, held: 2 });
    const dialog = await openBatch(batch(rows));
    api.opsRevenueBatch.mockResolvedValue(batch([change('p0', 'in_file'), change('p1', 'held'), change('p2', 'held'), rows[3]]));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Download Cubby Import File' }));
    await waitFor(() => expect(api.opsRevenueImportFile).toHaveBeenCalledWith('b1', ['p0', 'p1', 'p2']));
    expect(await within(dialog).findByText('1 tenant in the file - 2 held (see each row)')).toBeTruthy();
    expect(within(dialog).getByText(/In Cubby: Tenant rates > Import, choose this file/)).toBeTruthy();
    expect(click).toHaveBeenCalled();
    expect(await within(dialog).findByText('In Import File')).toBeTruthy();
    click.mockRestore(); URL.createObjectURL = origCreate; URL.revokeObjectURL = origRevoke;
  });

  it('counts the import file from the rows when the server headers are not readable', async () => {
    const rows = [change('p0', 'pending'), change('p1', 'pending'), change('i9', 'in_file')];
    const origCreate = URL.createObjectURL; const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:x'); URL.revokeObjectURL = vi.fn();
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    api.opsRevenueImportFile.mockResolvedValue({ blob: new Blob(['x']), filename: 'Tenant Rates.xlsx', inFile: null, held: null });
    const dialog = await openBatch(batch(rows));
    api.opsRevenueBatch.mockResolvedValue(batch([change('p0', 'in_file'), change('p1', 'in_file'), rows[2]]));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Download Cubby Import File' }));
    // The earlier file's row goes in again (a second download), and is counted.
    await waitFor(() => expect(api.opsRevenueImportFile).toHaveBeenCalledWith('b1', ['p0', 'p1', 'i9']));
    expect(await within(dialog).findByText('3 tenants in the file')).toBeTruthy();
    click.mockRestore(); URL.createObjectURL = origCreate; URL.revokeObjectURL = origRevoke;
  });
});

// The push rules match the server's (12/09/2026): what each state may do.
describe('ECRI push rules', () => {
  const change = (id, status, extra = {}) => ({ id, leaseId: `lease_${id}`, tenant: `Tenant ${id}`, unit: id.toUpperCase(), unitType: '10x10',
    rent: 10000, newRent: 10800, increase: 800, status, pushDetail: '', cubbyChangeDate: '', cubbyNoticeDate: '', url: '', pushedBy: '', pushedAt: '', ...extra });
  const batch = (changes, extra = {}) => ({
    id: 'b1', facility: 'Greens Storage Temecula', scopeLabel: 'Unit type 10x10', strategyName: 'Annual 8%',
    status: 'approved', effectiveDate: '2027-01-15', noticeDate: '2026-12-16', createdAt: '2026-10-20T17:00:00Z', createdBy: 'ops@greensglobal.com',
    count: changes.filter((c) => c.status !== 'removed').length, monthlyIncrease: 800, annualIncrease: 9600, inCubby: 0,
    changes, audit: [], pushOn: true, writeConfigured: true, pushReady: true, pushHere: true, mayPush: true, ...extra,
  });
  const openBatch = async (b) => {
    api.opsRevenueBatches.mockResolvedValue({ batches: [b] });
    api.opsRevenueBatch.mockResolvedValue(b);
    render(<Revenue facility={FAC} />);
    await screen.findByText('Tenant a1');
    fireEvent.change(screen.getByLabelText('View'), { target: { value: 'batches' } });
    fireEvent.click(await screen.findByRole('button', { name: '10/20/2026' }));
    const dialog = await screen.findByRole('dialog', { name: 'Unit type 10x10 - Annual 8%' });
    await within(dialog).findByText('Tenant p0');
    return dialog;
  };
  const minutesAgo = (n) => new Date(Date.now() - n * 60_000).toISOString();

  it('never offers Mark Entered on a row Not Sure It Landed, and pushes Held and Failed rows', async () => {
    const dialog = await openBatch(batch([change('p0', 'pending'), change('h1', 'held'), change('x1', 'failed'), change('u1', 'unknown', { pushedAt: minutesAgo(5) }),
      change('m1', 'mismatch'), change('f1', 'in_file'), change('c1', 'confirmed')]));
    expect(within(dialog).queryByRole('button', { name: 'Mark Tenant u1 Entered in Cubby' })).toBeNull();
    for (const id of ['p0', 'h1', 'x1', 'm1', 'f1']) expect(within(dialog).getByRole('button', { name: `Mark Tenant ${id} Entered in Cubby` })).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: 'Mark Tenant c1 Entered in Cubby' })).toBeNull();
    for (const id of ['p0', 'h1', 'x1']) expect(within(dialog).getByRole('button', { name: `Push Tenant ${id} to Cubby` })).toBeTruthy();
    for (const id of ['u1', 'm1', 'f1', 'c1']) expect(within(dialog).queryByRole('button', { name: `Push Tenant ${id} to Cubby` })).toBeNull();
  });

  it('pushes a Held row after saying Nexus reads Cubby again first', async () => {
    const confirm = vi.spyOn(nxDialog, 'confirm').mockResolvedValue(true);
    const rows = [change('p0', 'pending'), change('h1', 'held')];
    api.opsRevenuePush.mockResolvedValue({ result: { id: 'h1', status: 'pushed', message: '' }, batch: batch([rows[0], { ...rows[1], status: 'pushed' }]) });
    const dialog = await openBatch(batch(rows));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Push Tenant h1 to Cubby' }));
    await waitFor(() => expect(api.opsRevenuePush).toHaveBeenCalledWith('b1', 'h1'));
    expect(String(confirm.mock.calls[0][0])).toMatch(/Nexus reads Cubby again first/);
    confirm.mockRestore();
  });

  it('pushes the Pending, Held and Failed rows in Push the Whole Batch', async () => {
    const confirm = vi.spyOn(nxDialog, 'confirm').mockResolvedValue(true);
    const rows = [change('p0', 'pending'), change('h1', 'held'), change('x1', 'failed'), change('u1', 'unknown'), change('c1', 'confirmed'), change('e1', 'entered')];
    api.opsRevenuePushMany.mockImplementation(async (bid, ids) => ({ results: ids.map((id) => ({ id, status: 'pushed' })), batch: batch(rows) }));
    const dialog = await openBatch(batch(rows));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Push the Whole Batch' }));
    await waitFor(() => expect(api.opsRevenuePushMany).toHaveBeenCalledTimes(1));
    expect(api.opsRevenuePushMany.mock.calls[0][1]).toEqual(['p0', 'h1', 'x1']);
    expect(String(confirm.mock.calls[0][0])).toMatch(/^3 tenants' rents will change in Cubby/);
    confirm.mockRestore();
  });

  it('offers Mark Not Sent only 30 minutes after the send, and asks the server', async () => {
    const rows = [change('p0', 'pending'), change('u1', 'unknown', { pushedAt: minutesAgo(10) }), change('u2', 'unknown', { pushedAt: minutesAgo(45) })];
    api.opsRevenueNotSent.mockResolvedValue({ result: { id: 'u2', status: 'pending', message: '' },
      batch: batch([rows[0], rows[1], { ...rows[2], status: 'pending', pushedAt: '' }]) });
    const confirm = vi.spyOn(nxDialog, 'confirm').mockResolvedValue(true);
    const dialog = await openBatch(batch(rows));
    expect(within(dialog).queryByRole('button', { name: /Mark Tenant u1 Not Sent/ })).toBeNull();
    const btn = within(dialog).getByRole('button', { name: 'Mark Tenant u2 Not Sent, press and hold' });
    expect(within(dialog).getByText('Only if Cubby still shows no change - Nexus checks Cubby again first.')).toBeTruthy();
    // A click with no press behind it (assistive tech) asks with the ordinary confirm.
    fireEvent.click(btn);
    await waitFor(() => expect(api.opsRevenueNotSent).toHaveBeenCalledWith('b1', 'u2'));
    await waitFor(() => expect(within(dialog).queryByText('Only if Cubby still shows no change - Nexus checks Cubby again first.')).toBeNull());
    confirm.mockRestore();
  });

  it('hides Mark Not Sent below Manager', async () => {
    const dialog = await openBatch(batch([change('p0', 'pending'), change('u2', 'unknown', { pushedAt: minutesAgo(45) })], { mayPush: false }));
    expect(within(dialog).queryByRole('button', { name: /Mark Tenant u2 Not Sent/ })).toBeNull();
  });

  it('says in red what date Cubby shows when it is not the date sent', async () => {
    const dialog = await openBatch(batch([
      change('p0', 'pending'),
      change('m1', 'mismatch', { cubbyChangeDate: '2027-01-15', cubbySeenDate: '2027-02-01' }),
      change('c1', 'confirmed', { cubbyChangeDate: '2027-01-15', cubbySeenDate: '2027-01-15' }),
    ]));
    const seen = within(dialog).getAllByTestId('cubby-seen');
    expect(seen).toHaveLength(1);
    expect(seen[0].textContent).toBe('Cubby shows 02/01/2027');
    expect(seen[0].style.color).toBe('var(--bad-fg)');
    expect(seen[0].parentElement.textContent).toBe('Rent changes 01/15/2027 - Cubby shows 02/01/2027');
  });

  it('hides Cancel Batch while rows are in Cubby or an import file, and says why', async () => {
    const dialog = await openBatch(batch([change('p0', 'pending'), change('s1', 'pushed')]));
    expect(within(dialog).queryByRole('button', { name: 'Cancel Batch' })).toBeNull();
    expect(within(dialog).getByText("A row is in Cubby, or in an import file, so this batch can't be canceled yet.")).toBeTruthy();
  });

  it('keeps Cancel Batch when nothing has gone to Cubby', async () => {
    const dialog = await openBatch(batch([change('p0', 'pending'), change('h1', 'held'), change('x1', 'failed')]));
    expect(within(dialog).getByRole('button', { name: 'Cancel Batch' })).toBeTruthy();
    expect(within(dialog).queryByText("A row is in Cubby, or in an import file, so this batch can't be canceled yet.")).toBeNull();
  });

  it('says how many rows were already in an earlier import file', async () => {
    const rows = [change('p0', 'pending'), change('i9', 'in_file')];
    const origCreate = URL.createObjectURL; const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:x'); URL.revokeObjectURL = vi.fn();
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    api.opsRevenueImportFile.mockResolvedValue({ blob: new Blob(['x']), filename: 'Tenant Rates.xlsx', inFile: 2, held: 0, keptInFile: 1 });
    const dialog = await openBatch(batch(rows));
    api.opsRevenueBatch.mockResolvedValue(batch([change('p0', 'in_file'), rows[1]]));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Download Cubby Import File' }));
    expect(await within(dialog).findByText('2 tenants in the file - 1 already in an earlier file')).toBeTruthy();
    click.mockRestore(); URL.createObjectURL = origCreate; URL.revokeObjectURL = origRevoke;
  });

  it('offers Leave Out on Pending, Held, Failed and In Import File rows to a Manager', async () => {
    const rows = [change('p0', 'pending'), change('h1', 'held'), change('x1', 'failed'), change('f1', 'in_file'),
      change('u1', 'unknown'), change('m1', 'mismatch'), change('s1', 'pushed'), change('c1', 'confirmed'), change('e1', 'entered')];
    const dialog = await openBatch(batch(rows));
    for (const id of ['p0', 'h1', 'x1', 'f1']) expect(within(dialog).getByRole('button', { name: `Leave Tenant ${id} Out, press and hold` })).toBeTruthy();
    for (const id of ['u1', 'm1', 's1', 'c1', 'e1']) expect(within(dialog).queryByRole('button', { name: `Leave Tenant ${id} Out, press and hold` })).toBeNull();
    // Only the In Import File row carries the warning about the file already out.
    expect(within(dialog).getAllByText("Throw away the import file or delete this tenant's row from it - Nexus keeps watching this tenant for 60 days.")).toHaveLength(1);
    // An approved batch with no letters printed: nobody holds a letter yet.
    expect(within(dialog).queryByText('Leaving out a tenant who was sent a letter? Tell them the increase is off.')).toBeNull();
  });

  it('leaves a row out through the server and draws what it answered', async () => {
    const rows = [change('p0', 'pending'), change('f1', 'in_file')];
    api.opsRevenueLeaveOut.mockResolvedValue({ result: { id: 'f1', status: 'removed', message: '' },
      batch: batch([rows[0], { ...rows[1], status: 'removed' }]) });
    const confirm = vi.spyOn(nxDialog, 'confirm').mockResolvedValue(true);
    const dialog = await openBatch(batch(rows));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Leave Tenant f1 Out, press and hold' }));
    await waitFor(() => expect(api.opsRevenueLeaveOut).toHaveBeenCalledWith('b1', 'f1'));
    expect(await within(dialog).findByText('Removed')).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: 'Leave Tenant f1 Out, press and hold' })).toBeNull();
    confirm.mockRestore();
  });

  it('says what Leave Out came to when Cubby already shows the change', async () => {
    const rows = [change('p0', 'pending'), change('f1', 'in_file')];
    api.opsRevenueLeaveOut.mockResolvedValue({ result: { id: 'f1', status: 'confirmed', message: '' },
      batch: batch([rows[0], { ...rows[1], status: 'confirmed' }]) });
    const confirm = vi.spyOn(nxDialog, 'confirm').mockResolvedValue(true);
    const dialog = await openBatch(batch(rows));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Leave Tenant f1 Out, press and hold' }));
    expect(await within(dialog).findByTestId('ecri-leave-note')).toHaveTextContent('Tenant f1: Confirmed in Cubby');
    expect(within(dialog).getAllByText('Confirmed in Cubby').some((el) => el.dataset.state === 'confirmed')).toBe(true);
    expect(within(dialog).queryByText(/Left Out/)).toBeNull();
    // The in-file question never says the rent is unchanged in Cubby - it may not be.
    expect(String(confirm.mock.calls[0][0])).not.toMatch(/not changed in Cubby/);
    confirm.mockRestore();
  });

  it('draws a row left out while Nexus watches its file, with nothing to press', async () => {
    const rows = [change('p0', 'pending'), change('w1', 'withdrawn', { pushDetail: 'Left out after the import file went out', withdrawnUntil: '2027-02-07' })];
    const dialog = await openBatch(batch(rows, { count: 1 }));
    const words = within(dialog).getByText('Left Out - Watching the File');
    expect(words.closest('[data-state]').style.color).toBe('var(--muted)');
    expect(within(dialog).getByText('Left out after the import file went out')).toBeTruthy();
    expect(within(dialog).getByText('Watching until 02/07/2027')).toBeTruthy();
    for (const name of ['Push Tenant w1 to Cubby', 'Mark Tenant w1 Entered in Cubby', 'Check Tenant w1 Again in Cubby', 'Leave Tenant w1 Out, press and hold']) {
      expect(within(dialog).queryByRole('button', { name })).toBeNull();
    }
    // Out of the batch: no block on Cancel, counted apart.
    expect(within(dialog).getByRole('button', { name: 'Cancel Batch' })).toBeTruthy();
    expect(within(dialog).getByTestId('ecri-summary').textContent).toBe('1 tenant - 1 waiting - 1 left out');
  });

  it('reminds that a tenant holding a letter must hear the increase is off', async () => {
    const rows = [change('p0', 'pending'), change('h1', 'held'), change('x1', 'failed'), change('f1', 'in_file')];
    const dialog = await openBatch(batch(rows, { status: 'notified' }));
    expect(within(dialog).getByText('Leaving out a tenant who was sent a letter? Tell them the increase is off.')).toBeTruthy();
    expect(within(dialog).getAllByText('Letter sent')).toHaveLength(4);
  });

  it('says Letter Sent only for the tenants who were in a print', async () => {
    const audit = [{ action: 'letters', actor: 'x', at: '2026-12-09T15:00:00Z', detail: { letters: 1, leftOut: 1, changeIds: ['p0'] } }];
    const dialog = await openBatch(batch([change('p0', 'pending'), change('h1', 'held')], { lettersPrintedAt: '2026-12-09T15:00:00', audit }));
    expect(within(dialog).getAllByText('Letter sent')).toHaveLength(1);
    expect(within(dialog).getByText(/^1 tenant left out of the letters/)).toBeTruthy();
  });

  it('reminds about the letter once letters are printed, before Notified', async () => {
    const dialog = await openBatch(batch([change('p0', 'pending')], { lettersPrintedAt: '2026-12-09T15:00:00' }));
    expect(within(dialog).getByText('Leaving out a tenant who was sent a letter? Tell them the increase is off.')).toBeTruthy();
  });

  it.each([
    ['below Manager', { mayPush: false }],
    ['a draft batch', { status: 'draft' }],
  ])('offers no Leave Out %s', async (_, extra) => {
    const dialog = await openBatch(batch([change('p0', 'pending'), change('f1', 'in_file')], extra));
    expect(within(dialog).queryByRole('button', { name: /Leave Tenant .* Out/ })).toBeNull();
  });

  it('says when the letters were printed and the date Cubby must use', async () => {
    const dialog = await openBatch(batch([change('p0', 'pending')], { status: 'notified', lettersPrintedAt: '2026-12-09T15:00:00' }));
    expect(within(dialog).getByText("Letters printed 12/09/2026 - Cubby must use the letters' date for every tenant who has one.")).toBeTruthy();
  });

  it('reads the batch again after printing the letters, so the printed line shows', async () => {
    const origCreate = URL.createObjectURL; const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:x'); URL.revokeObjectURL = vi.fn();
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    api.opsRevenueLetters.mockResolvedValue({ blob: new Blob(['x']), filename: 'Letters.pdf' });
    const dialog = await openBatch(batch([change('p0', 'pending')]));
    expect(within(dialog).queryByTestId('ecri-letters-printed')).toBeNull();
    api.opsRevenueBatch.mockResolvedValue(batch([change('p0', 'pending')], { lettersPrintedAt: '2026-12-09T15:00:00' }));
    fireEvent.click(within(dialog).getByRole('button', { name: /Print Notices/ }));
    expect(await within(dialog).findByText("Letters printed 12/09/2026 - Cubby must use the letters' date for every tenant who has one.")).toBeTruthy();
    click.mockRestore(); URL.createObjectURL = origCreate; URL.revokeObjectURL = origRevoke;
  });

  it('says how many tenants the letters leave out', async () => {
    const dialog = await openBatch(batch([change('p0', 'pending'), change('m1', 'mismatch'), change('u1', 'unknown')]));
    expect(within(dialog).getByText('2 tenants left out of the letters - on hold, leaving, too late for the notice days, or their Cubby change needs a check.')).toBeTruthy();
  });
});

describe('ECRI, the 12/27/2026 review', () => {
  const PREVIEW = { scopeLabel: 'Unit type 10x10', effectiveDate: '2026-12-01', noticeDate: '2026-11-01', strategy: { summary: 'x' },
    totals: { inScope: 1, eligible: 1, skipped: 0, currentMonthly: 10000, newMonthly: 10800, monthlyIncrease: 800, annualIncrease: 9600, avgIncreasePct: 8, capped: 0, skippedBy: {} },
    rows: [{ ...tenant('a1'), eligible: true, reasons: [], newRent: 10800, increase: 800, increasePct: 8, capped: false }] };
  const strategy = (id, name) => ({ id, name, summary: name, noticeDays: 30, minMonthsIn: 12, minMonthsSince: 12, skipBalance: true, roundDollar: true });
  const later = () => { let done; const p = new Promise((r) => { done = r; }); return [p, done]; };

  it('drops a preview whose strategy was changed while it loaded, and saves the plan that was previewed', async () => {
    api.opsRevenueStrategies.mockResolvedValue({ strategies: [strategy('s8', 'Eight'), strategy('s15', 'Fifteen')] });
    const [slow, answer] = later();
    api.opsRevenuePreview.mockReturnValueOnce(slow);
    render(<Revenue facility={FAC} />);
    await screen.findByText('Tenant a1');
    fireEvent.click(screen.getByRole('button', { name: /Apply Strategy/ }));
    const box = screen.getByRole('dialog', { name: 'Apply a Strategy' });
    fireEvent.click(within(box).getByRole('button', { name: 'Preview' }));
    fireEvent.change(within(box).getByLabelText('Strategy'), { target: { value: 's15' } });
    answer(PREVIEW);
    await waitFor(() => expect(within(box).getByRole('button', { name: 'Preview' }).disabled).toBe(false));
    expect(within(box).queryByText(/tenants change/)).toBeNull();
    expect(within(box).getByRole('button', { name: 'Save as Draft' }).disabled).toBe(true);
    api.opsRevenuePreview.mockResolvedValue(PREVIEW);
    api.opsRevenueCreateBatch.mockResolvedValue(null);
    fireEvent.click(within(box).getByRole('button', { name: 'Preview' }));
    await within(box).findByText(/1 of 1 tenants change/);
    fireEvent.click(within(box).getByRole('button', { name: 'Save as Draft' }));
    await waitFor(() => expect(api.opsRevenueCreateBatch).toHaveBeenCalled());
    expect(api.opsRevenueCreateBatch.mock.calls[0][0]).toEqual(api.opsRevenuePreview.mock.calls[1][0]);
    expect(api.opsRevenueCreateBatch.mock.calls[0][0].strategy_id).toBe('s15');
  });

  it('never shows one facility under another, and says when the rent changes did not load', async () => {
    const [slow, answer] = later();
    api.opsRevenueTenants.mockImplementation((id) => (id === 'fac_t' ? slow : Promise.resolve({ ...DATA, facilityId: 'fac_b', tenants: [tenant('z9')] })));
    api.opsRevenueBatches.mockImplementation((id) => (id === 'fac_t' ? Promise.resolve({ batches: [] }) : Promise.reject(new Error('Nexus did not answer'))));
    const { rerender } = render(<Revenue facility={FAC} />);
    rerender(<Revenue facility={{ id: 'fac_b', shortName: 'Murrieta' }} />);
    await screen.findByText('Tenant z9');
    answer(DATA);
    await Promise.resolve();
    expect(screen.queryByText('Tenant a1')).toBeNull();
    fireEvent.change(screen.getByLabelText('View'), { target: { value: 'batches' } });
    expect(await screen.findByText('Nexus did not answer')).toBeTruthy();
    expect(screen.queryByText('No rent changes at this facility yet.')).toBeNull();
  });

  it('says a tenant is on hold', async () => {
    api.opsRevenueTenants.mockResolvedValue({ ...DATA, tenants: [tenant('a1', { hold: { by: 'Ana', at: '2026-12-01', text: 'Fixed income' } })] });
    render(<Revenue facility={FAC} />);
    expect((await screen.findByText('On Hold')).getAttribute('title')).toBe('Fixed income');
  });

  const row = (id, status) => ({ id, leaseId: `lease_${id}`, tenant: `Tenant ${id}`, unit: id, unitType: '10x10', rent: 1, newRent: 2, increase: 1, status, pushDetail: '' });
  const batchOf = (changes, extra = {}) => ({ id: 'b1', facility: 'T', scopeLabel: 'S', strategyName: 'N', status: 'approved', effectiveDate: '2027-01-15',
    noticeDate: '2026-12-16', createdAt: '2026-10-20T17:00:00Z', createdBy: 'x', count: changes.length, monthlyIncrease: 1, annualIncrease: 12, inCubby: 0,
    changes, audit: [], pushOn: true, pushReady: true, pushHere: true, mayPush: true, ...extra });
  const open = async (b) => {
    api.opsRevenueBatches.mockResolvedValue({ batches: [b] });
    api.opsRevenueBatch.mockResolvedValue(b);
    render(<Revenue facility={FAC} />);
    await screen.findByText('Tenant a1');
    fireEvent.change(screen.getByLabelText('View'), { target: { value: 'batches' } });
    fireEvent.click(await screen.findByRole('button', { name: '10/20/2026' }));
    return screen.findByRole('dialog', { name: 'S - N' });
  };

  it('reads the batch again when a push does not come back', async () => {
    const confirm = vi.spyOn(nxDialog, 'confirm').mockResolvedValue(true);
    const box = await open(batchOf([row('p0', 'pending')]));
    api.opsRevenuePush.mockRejectedValue(new Error("Can't reach Nexus"));
    api.opsRevenueBatch.mockResolvedValue(batchOf([row('p0', 'confirmed')]));
    fireEvent.click(within(box).getByRole('button', { name: 'Push Tenant p0 to Cubby' }));
    expect(await within(box).findByText("Can't reach Nexus")).toBeTruthy();
    expect(await within(box).findByText('Confirmed in Cubby')).toBeTruthy();
    expect(within(box).queryByRole('button', { name: 'Push Tenant p0 to Cubby' })).toBeNull();
    confirm.mockRestore();
  });

  it('keeps a batch with a rent typed in Cubby, and offers the way back', async () => {
    const box = await open(batchOf([row('p0', 'entered')]));
    expect(within(box).queryByRole('button', { name: 'Cancel Batch' })).toBeNull();
    expect(within(box).getByRole('button', { name: /^Tenant p0 Was Not Entered in Cubby/ })).toBeTruthy();
  });
});

describe('Revenue helpers', () => {
  it('filters tenants', () => {
    expect(filterTenants(DATA.tenants, { unitType: '10x20' }).map((t) => t.key)).toEqual(['b1']);
    expect(filterTenants(DATA.tenants, { stayed: '12' }).map((t) => t.key)).toEqual(['a1', 'b1']);
    expect(filterTenants(DATA.tenants, { noIncrease: '12' }).map((t) => t.key)).toEqual(['a1']);
    expect(filterTenants(DATA.tenants, { underPct: '10' }).map((t) => t.key)).toEqual(['a1', 'b1']);
  });

  it('shows over/under the standard rate as a signed percent', () => {
    expect(overUnderPct({ rent: 10000, street: 15000 })).toBe(-33.3);
    expect(overUnderPct({ rent: 16000, street: 15000 })).toBe(6.7);
    expect(overUnderPct({ rent: 15000, street: 15000 })).toBe(0);
    expect(overUnderPct({ rent: 15000, street: 0 })).toBeNull();
    expect(overUnderText(-33.3)).toBe('-33.3%');
    expect(overUnderText(6.7)).toBe('+6.7%');
    expect(overUnderText(0)).toBe('0.0%');
    expect(overUnderText(null)).toBe('-');
  });

  it('picks the first of the month after the notice period', () => {
    expect(defaultEffective('2026-10-20', 30)).toBe('2026-12-01');
    expect(defaultEffective('2026-10-02', 30)).toBe('2026-11-01');
  });

  it('counts a row left out while Nexus watches its file apart from the batch', async () => {
    const { batchSentence } = await import('./revenue/cubbyPush');
    const changes = [{ status: 'pending' }, { status: 'withdrawn' }, { status: 'withdrawn' }, { status: 'removed' }];
    expect(batchSentence({ changes })).toBe('1 tenant - 1 waiting - 2 left out');
  });

  it('turns the form into the API body', () => {
    const b = toBody({ ...blankStrategy(), name: 'Flat', method: 'amount', increase_dollars: '25' });
    expect(b).toMatchObject({ name: 'Flat', method: 'amount', increase_cents: 2500, increase_pct: 0, notice_days: 30 });
  });
});
