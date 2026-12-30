// Closeout, Permits, Drawings, Subs and Schedule, 12/29/2026: what is still
// open stands above Close Out; the owner's sign-off starts as the client
// contact and can be voided; a record carries its file; an inspection's
// state is said in words; a drawing set is added in one go; a sub shows its
// commitment to the people who may see cost; the small wording that was
// wrong. Names and figures are made up.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';

vi.mock('../../api', () => ({ api: {
  getJobCloseout: vi.fn(), addCloseoutRecord: vi.fn(), updateCloseoutRecord: vi.fn(), removeCloseoutRecord: vi.fn(), closeOutJob: vi.fn(),
  sendOwnerSignoff: vi.fn(), voidOwnerSignoff: vi.fn(), linkCloseoutFollowTask: vi.fn(), linkCloseoutSchedule: vi.fn(), getItems: vi.fn(async () => []),
  getJobDrawings: vi.fn(), addJobDrawing: vi.fn(), removeJobDrawing: vi.fn(),
  getJobSubs: vi.fn(), searchConstructionVendors: vi.fn(), addJobSub: vi.fn(), endJobSub: vi.fn(), getOutsideLinks: vi.fn(async () => ({ links: [] })),
  getJobSchedule: vi.fn(), getTaskPortfolios: vi.fn(async () => []), addJobToPortfolio: vi.fn(),
} }));
vi.mock('../lib/upload', () => ({
  uploadJobDocument: vi.fn(async (f) => ({ url: `https://x/construction-media/construction/j1/${f.name}`, name: f.name, error: null })),
  uploadConstructionMedia: vi.fn(async (f) => (f.name.startsWith('BAD')
    ? { payload: null, error: 'That drawing is 80 MB. The limit is 50 MB - try a smaller file.' }
    : { payload: { kind: 'drawing', url: `https://x/${f.name}`, original_name: f.name, mime_type: 'application/pdf', size_bytes: 9 }, error: null })),
  validate: () => '', filesFromPaste: () => [],
}));
vi.mock('../../contexts/RoleContext', () => ({ useRole: () => ({ can: () => true, myEmail: 'pat.manager@example.com' }) }));
vi.mock('../../ui/dialog', () => ({ dialog: { confirm: vi.fn(async () => true), prompt: vi.fn(), alert: vi.fn(), undo: vi.fn() } }));
vi.mock('../../tasks/openTask', () => ({ openTaskProject: vi.fn(), openTaskAnywhere: vi.fn() }));
vi.mock('../../tasks/TasksContext', () => ({ TasksProvider: ({ children }) => children, useTasks: () => ({ tasks: [], nameOf: (e) => e, taskById: new Map() }) }));
vi.mock('../../tasks/views/more', () => ({ TimelineView: () => <div data-testid="timeline" /> }));
vi.mock('../../tasks/TaskDetailDrawer', () => ({ default: () => null }));
vi.mock('../OutsideLinks', () => ({ OutsideLinksSection: () => null, SendLinkSheet: () => null }));

const { api } = await import('../../api');
const { openTaskProject } = await import('../../tasks/openTask');
const { default: CloseoutTab } = await import('./CloseoutTab');
const { default: PermitsTab } = await import('./PermitsTab');
const { default: DrawingsTab } = await import('./DrawingsTab');
const { default: SubsTab } = await import('./SubsTab');
const { default: ScheduleTab } = await import('./ScheduleTab');

const project = { id: 'j1', name: 'Gate Motor Repair', jobType: 'project', canEdit: true, today: '2026-12-29', taskProjectId: 'tp1',
  managerEmails: [], workerEmails: [], names: {}, clientContactName: 'Olive Owner', clientContactEmail: 'olive@example.com' };
const closeout = (over = {}) => ({ checklist: [{ id: 't1', title: 'Final clean', completed: false, checklistTotal: 0 }], records: [], propertyPermits: [], canSchedule: false,
  taskProjectId: 'tp1', closeout: {}, property: { id: 'p1', name: 'Escondido Yard', canWrite: true }, canAdd: true, canClose: true, kinds: [], ...over });
const find = (c, sel) => waitFor(() => { const el = c.querySelector(sel); expect(el).toBeTruthy(); return el; });

beforeEach(() => { api.getItems.mockResolvedValue([]); });
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('Close Out', () => {
  it('lists what is still open above the hold, each with the place that settles it', async () => {
    api.getJobCloseout.mockResolvedValue(closeout({ open: [
      { key: 'punch', text: '3 punch items are open', tab: 'punch' },
      { key: 'permits', text: '2 permits are not finaled', tab: 'permits' },
      { key: 'signoff', text: 'The owner has not signed off', tab: 'closeout' },
    ] }));
    // The server's keys are punch, punch-verify, permits, inspections and signoff; its tabs punch, permits or closeout.
    const onTab = vi.fn();
    const { container } = render(<CloseoutTab project={project} onTab={onTab} />);
    const open = await find(container, '[data-closeout-open]');
    expect([...open.querySelectorAll('[data-open-item]')].map((r) => r.textContent)).toEqual(['3 punch items are openOpen Punch List', '2 permits are not finaledOpen Permits', 'The owner has not signed off']);
    fireEvent.click(open.querySelector('[data-open-item="permits"]'));
    expect(onTab).toHaveBeenCalledWith('permits');
    // Close Out is still there, held: the list is read first, it does not stand in the way.
    expect(container.querySelector('[aria-label="Close Out"] .nx-hold')).toBeTruthy();
  });

  it('the sign-off starts as the client contact, and one that is out can be voided and sent again', async () => {
    api.getJobCloseout.mockResolvedValue(closeout());
    api.sendOwnerSignoff.mockResolvedValue({ signoff: { status: 'sent' } });
    const r = render(<CloseoutTab project={project} />);
    expect(await screen.findByLabelText('Owner or Client')).toHaveValue('Olive Owner');
    expect(screen.getByLabelText('Their Email')).toHaveValue('olive@example.com');
    fireEvent.click(screen.getByRole('button', { name: 'Send for Signature' }));
    await waitFor(() => expect(api.sendOwnerSignoff).toHaveBeenCalledWith('j1', { signer_name: 'Olive Owner', signer_email: 'olive@example.com' }));
    r.unmount();
    api.getJobCloseout.mockResolvedValue(closeout({ closeout: { signoff: { status: 'sent', signerName: 'Olive Owner', sentAt: '2026-12-20T18:00:00Z', expiresOn: '2027-01-19' } } }));
    const sent = render(<CloseoutTab project={project} />);
    const so = await find(sent.container, 'section[aria-label="Owner Sign-Off"]');
    expect(within(so).getByRole('button', { name: 'Void Sign-Off, press and hold' })).toBeInTheDocument();
    expect(within(so).queryByRole('button', { name: 'Send for Signature' })).toBeNull();
    expect(so.textContent).toContain('expires 01/19/2027');
    sent.unmount();
    // One that ran out is sent again.
    api.getJobCloseout.mockResolvedValue(closeout({ closeout: { signoff: { status: 'expired', signerName: 'Olive Owner', expiresOn: '2026-12-19' } } }));
    const old = render(<CloseoutTab project={project} />);
    const again = await find(old.container, 'section[aria-label="Owner Sign-Off"]');
    expect(again.textContent).toContain('Expired');
    expect(again.textContent).toContain('ran out 12/19/2026');
    expect(within(again).getByRole('button', { name: 'Send for Signature' })).toBeInTheDocument();
  });

  it('a record carries its file: attached on the form, sent with it, and opened from the row', async () => {
    api.getJobCloseout.mockResolvedValue(closeout({ records: [
      { id: 'r1', kind: 'document', title: 'As-built set', category: 'as_built', docUrl: 'https://x/as-built.pdf', docName: 'as-built.pdf', written: {} },
    ] }));
    api.addCloseoutRecord.mockResolvedValue({ id: 'r2' });
    const { container } = render(<CloseoutTab project={project} />);
    const link = await find(container, '[data-record-file="r1"]');
    expect(link.textContent).toBe('as-built.pdf');
    expect(link.getAttribute('href')).toBe('https://x/as-built.pdf');
    const form = screen.getByRole('form', { name: 'Add a Record' });
    fireEvent.click(within(form).getByRole('button', { name: 'Warranty' }));
    // The warranty's equipment is picked from Items - never an id typed in.
    expect(within(form).queryByLabelText(/Items Id/)).toBeNull();
    expect(form.querySelector('[data-item-pick]')).toBeTruthy();
    fireEvent.change(within(form).getByLabelText('Item Covered'), { target: { value: 'Gate motor' } });
    const file = new File(['%PDF'], 'warranty.pdf', { type: 'application/pdf' });
    fireEvent.change(form.querySelector('input[type="file"]'), { target: { files: [file] } });
    expect(await within(form).findByText('warranty.pdf')).toBeInTheDocument();
    fireEvent.click(within(form).getByRole('button', { name: 'Add Warranty' }));
    await waitFor(() => expect(api.addCloseoutRecord).toHaveBeenCalledWith('j1', expect.objectContaining({
      kind: 'warranty', title: 'Gate motor', doc_url: 'https://x/construction-media/construction/j1/warranty.pdf', doc_name: 'warranty.pdf' })));
  });
});

describe('Permits', () => {
  it('says where an inspection stands, and opens a permit\'s file from its row', async () => {
    api.getJobCloseout.mockResolvedValue(closeout({ records: [
      { id: 'i1', kind: 'inspection', title: 'Final building', dueOn: '2027-01-05', result: '', written: {} },
      { id: 'i2', kind: 'inspection', title: 'Rough plumbing', result: '', written: {} },
      { id: 'i3', kind: 'inspection', title: 'Footing', dateOn: '2026-12-01', result: 'passed', written: {} },
      { id: 'p1', kind: 'permit', number: 'B-100', title: 'Building', dateOn: '2026-10-01', endOn: '2027-10-01', result: '', docUrl: 'https://x/b100.pdf', docName: 'B-100.pdf', written: {} },
    ] }));
    const { container } = render(<PermitsTab project={project} />);
    const row = async (id) => (await find(container, `[data-closeout-record="${id}"]`)).textContent;
    expect(await row('i1')).toContain('Scheduled');
    expect(await row('i2')).toContain('Not Scheduled');
    expect(await row('i3')).toContain('Passed');
    expect(container.querySelector('[data-record-file="p1"]').getAttribute('href')).toBe('https://x/b100.pdf');
  });
});

describe('Drawings', () => {
  it('adds a set in one go: a row per file read from its name, counted as it goes, the one that failed left with its reason', async () => {
    api.getJobDrawings.mockResolvedValue({ drawings: [], canEdit: true });
    api.addJobDrawing.mockResolvedValue({ drawings: [], canEdit: true });
    render(<DrawingsTab project={project} />);
    fireEvent.click(await screen.findByRole('button', { name: 'New Sheets' }));
    const sheet = await screen.findByRole('dialog', { name: 'Add Sheets' });
    const files = [new File(['%PDF'], 'A-201 First Floor Plan Rev 3.pdf', { type: 'application/pdf' }), new File(['%PDF'], 'S101.pdf', { type: 'application/pdf' }),
      new File(['%PDF'], 'BAD-900 Too Big.pdf', { type: 'application/pdf' })];
    fireEvent.change(within(sheet).getByLabelText('Sheet Files'), { target: { files } });
    expect(within(sheet).getByLabelText('Sheet Number for A-201 First Floor Plan Rev 3.pdf')).toHaveValue('A-201');
    expect(within(sheet).getByLabelText('Title for A-201 First Floor Plan Rev 3.pdf')).toHaveValue('First Floor Plan');
    expect(within(sheet).getByLabelText('Revision for A-201 First Floor Plan Rev 3.pdf')).toHaveValue('3');
    expect(within(sheet).getByLabelText('Sheet Number for S101.pdf')).toHaveValue('S101');
    // S101 has no revision in its name: the button waits until one is given for all.
    const add = within(sheet).getByRole('button', { name: 'Add 3 Sheets' });
    expect(add).toBeDisabled();
    fireEvent.change(within(sheet).getByLabelText('Revision for All'), { target: { value: '0' } });
    fireEvent.click(add);
    await waitFor(() => expect(api.addJobDrawing).toHaveBeenCalledTimes(2));
    expect(api.addJobDrawing).toHaveBeenCalledWith('j1', expect.objectContaining({ sheet_number: 'A-201', revision: '3', title: 'First Floor Plan', file: expect.objectContaining({ kind: 'drawing' }) }));
    expect(api.addJobDrawing).toHaveBeenCalledWith('j1', expect.objectContaining({ sheet_number: 'S101', revision: '0' }));
    // The sheet stays open on the one that did not go, with why.
    await waitFor(() => expect(within(sheet).queryByLabelText('Sheet Number for S101.pdf')).toBeNull());
    expect(within(sheet).getByLabelText('Sheet Number for BAD-900 Too Big.pdf')).toBeInTheDocument();
    expect(sheet.textContent).toContain('The limit is 50 MB');
    expect(sheet.textContent).toContain('1 sheet was not added');
  });
});

describe('Subs', () => {
  const acme = { linkId: 'l1', vendorId: 'V-100', name: 'Acme Plumbing', trade: 'Plumbing', compliance: { state: 'expired', issues: ['License expired 12/01/2026.'] } };
  const bolt = { linkId: 'l2', vendorId: 'V-200', name: 'Bolt Electric', trade: '', compliance: { state: 'ok', issues: [] } };

  it('says papers, not insurance, and shows each sub\'s commitment to someone who may see the cost', async () => {
    api.getJobSubs.mockResolvedValue({ subs: [acme, bolt], canEdit: true });
    const money = { data: { allowed: true, commitments: { rows: [
      { id: 'c1', number: 'CM-001', kindLabel: 'Subcontract', vendorId: 'V-100', amount: 46000, status: 'active', billed: 12000, sharedVendor: false, waiverMissing: true },
    ] } } };
    const { container, unmount } = render(<SubsTab project={project} money={money} />);
    const row = await find(container, '[data-sub-commitment="V-100"]');
    expect(row.textContent).toBe('Subcontract CM-001 $46,000.00, $12,000.00 billed, no lien waiver on file.');
    expect(container.querySelector('[data-sub-commitment="V-200"]').textContent).toBe('No subcontract or purchase order on Money yet.');
    expect(container.textContent).toContain('1 with papers out of date');
    expect(container.textContent).not.toContain('without current insurance');
    unmount();
    // Someone who may not see cost gets no such line.
    const crew = render(<SubsTab project={project} money={{ data: { allowed: false } }} />);
    await crew.findByText('Acme Plumbing');
    expect(crew.container.querySelector('[data-sub-commitment]')).toBeNull();
  });

  it('says when it is looking for a vendor and when none matches', async () => {
    api.getJobSubs.mockResolvedValue({ subs: [], canEdit: true });
    api.searchConstructionVendors.mockResolvedValue({ vendors: [] });
    const { container } = render(<SubsTab project={project} />);
    fireEvent.change(await screen.findByLabelText('Find a vendor'), { target: { value: 'zeta' } });
    expect(container.querySelector('[data-vendor-search="looking"]')).toBeTruthy();
    const none = await find(container, '[data-vendor-search="none"]');
    expect(none.textContent).toBe('No vendor on the Intacct list matches "zeta".');
  });
});

describe('Schedule', () => {
  it('counts one open task as one, and opens Tasks inside the app', async () => {
    api.getJobSchedule.mockResolvedValue({ taskProject: { id: 'tp1', name: 'Gate Motor Repair', portfolioId: '' }, today: '2026-12-29', canEdit: false,
      lookAheadIds: [], milestoneIds: [], tasks: [{ id: 't1', title: 'Make the repair', completed: false, dueOn: '2026-12-30' }, { id: 't2', title: 'Order parts', completed: true }] });
    const { container } = render(<ScheduleTab project={project} />);
    await screen.findByText('1 open task');
    expect(container.textContent).not.toContain('1 open tasks');
    fireEvent.click(container.querySelector('[data-open-tasks]'));
    expect(openTaskProject).toHaveBeenCalledWith('tp1');
    expect(container.querySelector('a[href^="/tasks/projects"]')).toBeNull();
  });
});
