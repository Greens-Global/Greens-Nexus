// The job's field tabs, 12/29/2026: the punch list brings back what the phone
// still holds and takes a pasted Done photo; adding photos counts them and
// names each one that did not go, a paste belongs to the popup that is open,
// and a photo can be removed; a field ticket opens to what was written and
// signed; a change order can be made with a sub; the hours punched with no
// job are put on the job; a meter reading under the last one is asked about.
// Names and figures are made up.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';

vi.mock('../../api', () => ({ api: {
  getJobSubs: vi.fn(async () => ({ subs: [] })), setPunchSub: vi.fn(),
  updateMediaMeta: vi.fn(), removeConstructionMedia: vi.fn(), makePhotoPair: vi.fn(), removePhotoPair: vi.fn(), photoReportPdf: vi.fn(),
  createChangeOrder: vi.fn(), updateChangeOrder: vi.fn(), sendChangeOrder: vi.fn(), approveChangeOrder: vi.fn(), sendBackChangeOrder: vi.fn(),
  redraftChangeOrder: vi.fn(), voidChangeOrder: vi.fn(), voidFieldTicket: vi.fn(),
  getJobLabor: vi.fn(), placeJobLaborDay: vi.fn(), getJobPhotos: vi.fn(async () => ({ photos: [] })), getJobForms: vi.fn(async () => ({ entries: [] })),
  getJobEquipment: vi.fn(), logFleetReading: vi.fn(), endJobEquipment: vi.fn(), linkJobFleet: vi.fn(), linkJobEquipment: vi.fn(),
} }));
const offline = {
  loadSchedule: vi.fn(), addPunch: vi.fn(), markPunchDone: vi.fn(), markPunchVerified: vi.fn(),
  addJobPhoto: vi.fn(), loadTimeline: vi.fn(), loadChanges: vi.fn(), sendFieldTicket: vi.fn(),
};
vi.mock('../constructionOffline', () => ({
  loadSchedule: (...a) => offline.loadSchedule(...a), addPunch: (...a) => offline.addPunch(...a), markPunchDone: (...a) => offline.markPunchDone(...a),
  markPunchVerified: (...a) => offline.markPunchVerified(...a), addJobPhoto: (...a) => offline.addJobPhoto(...a), loadTimeline: (...a) => offline.loadTimeline(...a),
  loadChanges: (...a) => offline.loadChanges(...a), sendFieldTicket: (...a) => offline.sendFieldTicket(...a),
}));
const listEntries = vi.fn(async () => []);
vi.mock('../../lib/offline/outbox', () => ({ listEntries: (...a) => listEntries(...a) }));
vi.mock('../../components/offline/SyncState', () => ({ default: ({ id }) => <span data-sync={id}>Waiting to Send</span> }));
vi.mock('../../contexts/RoleContext', () => ({ useRole: () => ({ can: () => true, myEmail: 'ana.lopez@example.com' }) }));
vi.mock('../../ui/dialog', () => ({ dialog: { confirm: vi.fn(async () => true), prompt: vi.fn(), alert: vi.fn(), undo: vi.fn() } }));
vi.mock('../../tasks/openTask', () => ({ openTaskProject: vi.fn(), openTaskAnywhere: vi.fn() }));

const { api } = await import('../../api');
const { dialog } = await import('../../ui/dialog');
const { openTaskProject } = await import('../../tasks/openTask');
const { default: PunchTab } = await import('./PunchTab');
const { default: PhotosTab } = await import('./PhotosTab');
const { default: ChangesTab } = await import('./ChangesTab');
const { default: FieldTab } = await import('./FieldTab');

const ANA = 'ana.lopez@example.com';
const project = { id: 'j1', name: 'Gate Motor Repair', jobType: 'project', canEdit: true, today: '2026-12-29', managerEmails: ['dana.cole@example.com'], workerEmails: [ANA], names: { [ANA]: 'Ana Lopez', 'dana.cole@example.com': 'Dana Cole' } };
const view = (over = {}) => ({
  taskProject: { id: 'tp1', name: 'Gate Motor Repair' }, punchSectionId: 'sec-p', verifiedStatusId: 'st-v', today: '2026-12-29', canEdit: true, canLog: true,
  lookAheadIds: [], milestoneIds: [], punch: { open: 2, done: 0, verified: 0, total: 2 }, punchMeta: {},
  tasks: [
    { id: 'p1', title: 'Touch up paint', sectionId: 'sec-p', completed: false, assigneeIds: [ANA] },
    { id: 'p2', title: 'Caulk window', sectionId: 'sec-p', completed: false, assigneeIds: [] },
  ], ...over,
});
const picture = (name = 'shot.png') => new File(['x'], name, { type: 'image/png' });
const find = (c, sel) => waitFor(() => { const el = c.querySelector(sel); expect(el).toBeTruthy(); return el; });
const paste = (target, file) => fireEvent.paste(target, { clipboardData: { items: [{ kind: 'file', type: file.type, getAsFile: () => file }] } });

beforeEach(() => { listEntries.mockResolvedValue([]); });
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('Punch list', () => {
  it('brings back what was changed with no signal when the tab is opened again', async () => {
    offline.loadSchedule.mockResolvedValue(view());
    listEntries.mockResolvedValue([
      { id: 'e1', seq: 1, group: 'construction:punch:j1', state: 'parked', payload: { jobId: 'j1', body: { id: 'punch-9', title: 'Fix the latch', location_text: 'Gate 2', assignee_emails: [], due_on: '' } } },
      { id: 'e2', seq: 2, group: 'construction:punch:j1', state: 'parked', payload: { jobId: 'j1', taskId: 'p1', done: true } },
    ]);
    const { container } = render(<PunchTab project={project} />);
    // The item added offline is in the list again, waiting to send.
    const added = (await screen.findByText('Fix the latch')).closest('[data-punch-row]');
    expect(added.textContent).toContain('Gate 2');
    expect(within(added).getByText('Waiting to Send')).toBeInTheDocument();
    // The item marked Done offline reads Done - not Open with Mark Done offered again.
    const done = container.querySelector('[data-punch-row="p1"]');
    await waitFor(() => expect(within(done).getByText('Done')).toBeInTheDocument());
    expect(within(done).queryByRole('button', { name: /Mark Done/ })).toBeNull();
    expect(done.querySelector('[data-sync="e2"]')).toBeTruthy();
  });

  it('a pasted picture is the Done photo of the item whose Mark Done was pressed', async () => {
    offline.loadSchedule.mockResolvedValue(view());
    offline.markPunchDone.mockResolvedValue({ result: { id: 'p2', completed: true } });
    const { container } = render(<PunchTab project={project} />);
    const row = (await screen.findByText('Caulk window')).closest('[data-punch-row]');
    paste(document.body, picture());                       // nothing is waiting for a photo yet
    expect(offline.markPunchDone).not.toHaveBeenCalled();
    fireEvent.click(within(row).getByRole('button', { name: /Mark Done/ }));
    expect(container.querySelector('[data-done-paste]').textContent).toContain('press Ctrl+V to paste it');
    const file = picture('done.png');
    paste(document.body, file);
    await waitFor(() => expect(offline.markPunchDone).toHaveBeenCalledWith('j1', 'p2', true, file));
  });

  it('Open in Tasks stays inside the app, and a refusal to take Done back is said in words', async () => {
    offline.loadSchedule.mockResolvedValue(view({ tasks: [{ id: 'p3', title: 'Fix latch', sectionId: 'sec-p', completed: true, status: 'completed', assigneeIds: [] }] }));
    offline.markPunchDone.mockRejectedValue(new Error('Only a job manager can take back a verified item.'));
    const { container } = render(<PunchTab project={project} />);
    await screen.findByText('Fix latch');
    fireEvent.click(container.querySelector('[data-open-tasks]'));
    expect(openTaskProject).toHaveBeenCalledWith('tp1');
    fireEvent.click(screen.getByRole('button', { name: 'Not Done' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Only a job manager can take back a verified item.');
  });
});

describe('Photos', () => {
  const timeline = (over = {}) => ({ photos: [], pairs: [], tags: [], logs: [], canAdd: true, canReview: true, timeZone: 'America/Los_Angeles', ...over });

  it('counts the photos as they go and names each one that did not', async () => {
    offline.loadTimeline.mockResolvedValue(timeline());
    let release;
    offline.addJobPhoto.mockImplementationOnce(() => new Promise((r) => { release = r; }))
      .mockRejectedValueOnce(new Error('The upload was refused.'));
    const { container } = render(<PhotosTab project={project} />);
    await screen.findByText('Or press Ctrl+V to paste a picture.');
    const bad = new File(['x'], 'notes.txt', { type: 'text/plain' });
    fireEvent.change(container.querySelector('[data-photo-library]'), { target: { files: [picture('one.png'), picture('two.png'), bad] } });
    await waitFor(() => expect(container.querySelector('[data-photo-adding]').textContent).toBe('Adding 1 of 3…'));
    expect(screen.getByRole('button', { name: 'Add Photos' })).toBeDisabled();
    release({});
    const failed = await waitFor(() => { const el = container.querySelector('[data-photo-failed]'); expect(el).toBeTruthy(); return el; });
    expect(failed.textContent).toContain('2 photos were not added.');
    expect(failed.textContent).toContain('two.png: The upload was refused.');
    expect(failed.textContent).toContain('notes.txt:');
    expect(container.querySelector('[data-photo-adding]')).toBeNull();
    expect(screen.getByRole('button', { name: 'Add Photos' })).not.toBeDisabled();
  });

  it('takes a Photo Date for the photos being added, and changes one already there', async () => {
    offline.loadTimeline.mockResolvedValue(timeline({ photos: [
      { id: 'a', url: 'https://x/a.jpg', takenAt: '2026-12-29T04:30:00+00:00', day: '2026-12-28', tags: [], uploadedBy: ANA, uploadedAt: '2026-12-29T09:20:00Z', uploadedByName: 'Ana Lopez' },
      { id: 'b', url: 'https://x/b.jpg', takenAt: '2026-12-15', day: '2026-12-15', tags: [], uploadedBy: ANA, uploadedAt: '2026-12-29T09:20:00Z', uploadedByName: 'Ana Lopez' },
    ] }));
    offline.addJobPhoto.mockResolvedValue({});
    api.updateMediaMeta.mockResolvedValue({});
    // `today` far off: the calendar opens on the real month, whenever this runs.
    const { container } = render(<PhotosTab project={{ ...project, today: '2999-12-31' }} />);
    const lib = await find(container, '[data-photo-library]');
    // Left alone, each photo speaks for itself.
    fireEvent.change(lib, { target: { files: [picture('one.png')] } });
    await waitFor(() => expect(offline.addJobPhoto).toHaveBeenCalledTimes(1));
    expect(offline.addJobPhoto.mock.calls[0][2]).not.toHaveProperty('taken_on');
    await waitFor(() => expect(container.querySelector('[data-photo-adding]')).toBeNull());
    fireEvent.click(screen.getByTitle('Photo Date'));
    const pick = await find(document, '[data-day$="-16"]');
    const day = pick.getAttribute('data-day');
    fireEvent.click(pick);
    expect(await screen.findByText(`Every photo you add now is dated ${day.slice(5, 7)}/16/${day.slice(0, 4)}.`)).toBeInTheDocument();
    fireEvent.change(lib, { target: { files: [picture('two.png'), picture('three.png')] } });
    await waitFor(() => expect(offline.addJobPhoto).toHaveBeenCalledTimes(3));
    expect(offline.addJobPhoto.mock.calls.slice(1).map((c) => c[2].taken_on)).toEqual([day, day]);
    // A photo known only by its day claims no time; one with a time says it on the jobsite's clock.
    expect(container.querySelector('[data-photo="b"] button').getAttribute('aria-label')).toBe('Open the photo from 12/15/2026');
    expect(container.querySelector('[data-photo="a"] button').getAttribute('aria-label')).toBe('Open the photo from 12/28/2026, 8:30 PM');
    fireEvent.click(container.querySelector('[data-photo="a"] button'));
    const sheet = await screen.findByRole('dialog');
    fireEvent.click(within(sheet).getByTitle('Photo Date'));
    fireEvent.click(await find(document, '[data-day="2026-12-14"]'));
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.updateMediaMeta).toHaveBeenCalledWith('a', expect.objectContaining({ taken_on: '2026-12-14' })));
  });

  it('leaves a paste to the popup that is open over the tab', async () => {
    offline.loadTimeline.mockResolvedValue(timeline());
    offline.addJobPhoto.mockResolvedValue({});
    render(<PhotosTab project={project} />);
    await screen.findByText('Or press Ctrl+V to paste a picture.');
    const popup = document.createElement('div');
    popup.className = 'nx-overlay';
    document.body.appendChild(popup);
    paste(document.body, picture());
    await new Promise((r) => setTimeout(r, 30));
    expect(offline.addJobPhoto).not.toHaveBeenCalled();
    popup.remove();
    paste(document.body, picture());
    await waitFor(() => expect(offline.addJobPhoto).toHaveBeenCalledTimes(1));
  });

  it('a job manager removes a photo by saying why; the person who just added it holds to remove it', async () => {
    const now = new Date().toISOString();
    offline.loadTimeline.mockResolvedValue(timeline({ photos: [
      { id: 'a', url: 'https://x/a.jpg', takenAt: '2026-12-28T18:00:00Z', day: '2026-12-28', tags: [], uploadedBy: 'sam.lee@example.com', uploadedAt: '2026-12-01T18:00:00Z', uploadedByName: 'Sam Lee' },
      { id: 'b', url: 'https://x/b.jpg', takenAt: '2026-12-27T18:00:00Z', day: '2026-12-27', tags: [], uploadedBy: ANA, uploadedAt: now, uploadedByName: 'Ana Lopez' },
    ] }));
    dialog.prompt.mockImplementation(async (_m, opts) => { await opts.onConfirm('Wrong jobsite'); return 'Wrong jobsite'; });
    api.removeConstructionMedia.mockResolvedValue(undefined);
    const { container } = render(<PhotosTab project={project} />);
    fireEvent.click(await find(container, '[data-photo="a"] button'));
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Photo' }));
    await waitFor(() => expect(api.removeConstructionMedia).toHaveBeenCalledWith('a', 'Wrong jobsite'));
    expect(dialog.prompt.mock.calls[0][1]).toMatchObject({ hold: true, required: true });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    // My own photo, added today: a held button right on the sheet, no reason asked.
    fireEvent.click(container.querySelector('[data-photo="b"] button'));
    const sheet = await screen.findByRole('dialog');
    expect(sheet.querySelector('.nx-hold')).toBeTruthy();
    expect(sheet.querySelector('[data-photo-remove]')).toBeNull();
    // The shared sheet: Escape closes it.
    fireEvent.keyDown(sheet, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

describe('Changes', () => {
  const ticket = { id: 'ft1', number: 'FT-001', workDate: '2026-12-22', description: 'Moved the gas line', status: 'signed', laborHours: 6.5,
    labor: [{ email: ANA, name: 'Ana Lopez', hours: 4 }, { email: '', name: 'Sam Lee', hours: 2.5 }], laborFromPunches: true,
    materials: [{ description: '3/4 in black pipe', quantity: 40, unit: 'ft' }], photoUrls: ['https://x/p1.jpg'], signatureUrl: 'https://x/sig.png',
    signedName: 'Olive Owner', signedAt: '2026-12-22T22:10:00Z', customerName: 'Olive Owner', createdByName: 'Ana Lopez' };
  const changes = (over = {}) => ({ fieldTickets: [ticket], changeOrders: [], totals: { signed: 0, pending: 0 }, contractValue: 0, targetFinishOn: '',
    canWrite: true, canPrice: true, today: '2026-12-29', reasons: [{ key: 'owner_request', label: 'Owner Request' }], ...over });
  const money = { data: { allowed: true, commitments: { rows: [
    { id: 'c1', number: 'CM-001', vendorId: 'V-100', vendorName: 'Acme Plumbing', title: 'Rough-in', status: 'active', amount: 40000, costCode: '02-100' },
    { id: 'c2', number: 'CM-002', vendorId: 'V-200', vendorName: 'Bolt Electric', title: '', status: 'closed', amount: 9000 },
  ] }, budgetLines: { rows: [
    { id: 'b1', code: '02-100', label: 'Sitework', amount: 420000, budget: 420000 },
    { id: 'approved-changes', code: '', label: 'Approved Changes', carried: true, amount: 0, budget: 5000 },
  ] } } };

  it('a field ticket opens to its labor, materials, photos and signature, and a manager can void it', async () => {
    offline.loadChanges.mockResolvedValue(changes());
    const { container } = render(<ChangesTab project={project} money={money} />);
    fireEvent.click(await find(container, '[data-ticket-open="ft1"]'));
    const sheet = await screen.findByRole('dialog');
    expect(sheet.textContent).toContain('Ana Lopez4h');
    expect(sheet.textContent).toContain('Sam Lee2h 30m');
    expect(sheet.textContent).toContain('3/4 in black pipe40 ft');
    expect(sheet.textContent).toContain('Signed by Olive Owner');
    expect(within(sheet).getByAltText('Photo 1 of FT-001')).toBeInTheDocument();
    expect(sheet.querySelector('.nx-hold')).toBeTruthy();          // Void Ticket, held
  });

  it('says the contract in words that are true when no contract value is set', async () => {
    offline.loadChanges.mockResolvedValue(changes({ totals: { signed: 5000, pending: 0 } }));
    const onEdit = vi.fn();
    const { container } = render(<ChangesTab project={project} money={money} onEdit={onEdit} />);
    const line = await waitFor(() => { const el = container.querySelector('[data-contract-line]'); expect(el).toBeTruthy(); return el; });
    expect(line.textContent).toContain('No contract value is set on this job, so the $5,000.00 of approved changes was not added to one.');
    expect(line.textContent).not.toContain('including');
    fireEvent.click(within(line).getByRole('button', { name: 'Set It on Edit Job' }));
    expect(onEdit).toHaveBeenCalled();
  });

  it('a new change order with a sub goes against its commitment, with no signer asked for', async () => {
    offline.loadChanges.mockResolvedValue(changes());
    api.createChangeOrder.mockResolvedValue({ id: 'co1' });
    const onChanged = vi.fn();
    render(<ChangesTab project={project} money={money} onChanged={onChanged} />);
    fireEvent.click(await screen.findByRole('button', { name: 'New' }));
    fireEvent.click(await screen.findByText('Change Order'));
    const withSel = await screen.findByLabelText('With');
    // The job's live commitments are offered; a closed one is not.
    expect([...withSel.options].map((o) => o.textContent)).toEqual(['The client - signed in Nexus Sign', 'CM-001 Acme Plumbing - Rough-in']);
    expect(screen.getByLabelText('Owner or Client Who Signs')).toBeInTheDocument();
    fireEvent.change(withSel, { target: { value: 'c1' } });
    expect(screen.queryByLabelText('Owner or Client Who Signs')).toBeNull();
    expect(screen.queryByLabelText('From a Field Ticket')).toBeNull();
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Two more hose bibs' } });
    fireEvent.change(screen.getByLabelText('Amount ($)'), { target: { value: '1800' } });
    // The budget line it lands on is an optional pick from the job's own lines - never the carried one.
    const line = screen.getByLabelText('Budget Line');
    expect([...line.options].map((o) => o.textContent)).toEqual(['None - carried on Approved Changes', '02-100 - Sitework']);
    expect(line.value).toBe('02-100');   // it starts on the commitment's own line
    fireEvent.click(screen.getByRole('button', { name: 'Save Draft' }));
    await waitFor(() => expect(api.createChangeOrder).toHaveBeenCalledWith('j1', expect.objectContaining({
      commitment_id: 'c1', cost_code: '02-100', title: 'Two more hose bibs', amount: 1800, signer_name: '', signer_email: '' })));
    expect(api.createChangeOrder.mock.calls[0][1].field_ticket_id).toBeUndefined();
    // Money and the job's line hear about it.
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it('a change order with a sub is approved here, never sent for a signature; cancelling Send Back says nothing', async () => {
    const sub = { id: 'co1', number: 'CO-001', title: 'Two more hose bibs', status: 'draft', amount: 1800, kind: 'sub', commitmentId: 'c1', vendorName: 'Acme Plumbing', approverEmail: '', reasonLabel: 'Owner Request', scheduleImpactDays: 0 };
    const waiting = { id: 'co2', number: 'CO-002', title: 'Move the gate', status: 'awaiting_approval', amount: -500, kind: 'client', approverEmail: ANA, approverName: 'Ana Lopez', signerName: 'Olive Owner', reasonLabel: 'Owner Request', scheduleImpactDays: 0 };
    offline.loadChanges.mockResolvedValue(changes({ changeOrders: [sub, waiting] }));
    api.approveChangeOrder.mockResolvedValue({});
    dialog.prompt.mockResolvedValue(null);               // Send Back, then Cancel
    const { container } = render(<ChangesTab project={project} money={money} />);
    const card = await waitFor(() => { const el = container.querySelector('[data-change-order="co1"]'); expect(el).toBeTruthy(); return el; });
    expect(card.textContent).toContain('With Acme Plumbing');
    expect(within(card).queryByRole('button', { name: /Send for/ })).toBeNull();
    fireEvent.click(within(card).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(api.approveChangeOrder).toHaveBeenCalledWith('co1'));
    const other = container.querySelector('[data-change-order="co2"]');
    expect(other.textContent).toContain('($500.00)');      // a credit reads as it does on Money
    fireEvent.click(within(other).getByRole('button', { name: 'Send Back' }));
    await waitFor(() => expect(dialog.prompt).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 30));
    expect(api.sendBackChangeOrder).not.toHaveBeenCalled();
    expect(within(other).queryByRole('alert')).toBeNull();
  });
});

describe('A change order with a sub, by who approves it', () => {
  const money = { data: { allowed: true, commitments: { rows: [] } } };
  const base = { number: 'CO-00', title: 'Extra', amount: 900, kind: 'sub', commitmentId: 'c1', vendorName: 'Acme Plumbing', reasonLabel: 'Owner Request', scheduleImpactDays: 0 };
  const load = (cos, totals = { signed: 0, pending: 0 }) => offline.loadChanges.mockResolvedValue({ fieldTickets: [], changeOrders: cos, totals, contractValue: 0, targetFinishOn: '',
    canWrite: true, canPrice: true, today: '2026-12-29', reasons: [] });
  const card = async (c, id) => { await waitFor(() => expect(c.querySelector(`[data-change-order="${id}"]`)).toBeTruthy()); return c.querySelector(`[data-change-order="${id}"]`); };
  const names = (el) => [...el.querySelectorAll('button')].map((b) => b.getAttribute('aria-label') || b.textContent.replace(/(Sending…|Sent|Approving…|Approved|Sending Back…|Sent Back|Opening…|Opened)+$/, '')).filter(Boolean);

  it('one that names someone else is sent to them for approval; they approve it from Draft or once it waits on them', async () => {
    load([
      { ...base, id: 'd1', status: 'draft', approverEmail: 'dana.cole@example.com', approverName: 'Dana Cole' },
      { ...base, id: 'd2', status: 'draft', approverEmail: ANA, approverName: 'Ana Lopez' },
      { ...base, id: 'w1', status: 'awaiting_approval', approverEmail: 'dana.cole@example.com', approverName: 'Dana Cole' },
      { ...base, id: 'w2', status: 'awaiting_approval', approverEmail: ANA, approverName: 'Ana Lopez' },
    ]);
    api.sendChangeOrder.mockResolvedValue({});
    const { container } = render(<ChangesTab project={project} money={money} />);
    // Named, and not me: Send for Approval tells them; I am not offered Approve.
    const other = await card(container, 'd1');
    expect(within(other).queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(within(other).queryByRole('button', { name: 'Send for Signature' })).toBeNull();
    fireEvent.click(within(other).getByRole('button', { name: 'Send for Approval' }));
    await waitFor(() => expect(api.sendChangeOrder).toHaveBeenCalledWith('d1'));
    // Named, and me: Approve straight from Draft, and from Awaiting Approval (with Send Back).
    expect(within(await card(container, 'd2')).getByRole('button', { name: 'Approve' })).toBeInTheDocument();
    const mine = await card(container, 'w2');
    expect(within(mine).getByRole('button', { name: 'Approve' })).toBeInTheDocument();
    expect(within(mine).getByRole('button', { name: 'Send Back' })).toBeInTheDocument();
    // Waiting on someone else: nothing for me but Void.
    expect(names(await card(container, 'w1'))).toEqual(['Void, press and hold']);
  });

  it("one over the company's limit waits for a name: no Approve, no Send, and the sheet asks who (12/29/2026)", async () => {
    offline.loadChanges.mockResolvedValue({ fieldTickets: [], totals: { signed: 0, pending: 0 }, contractValue: 0, targetFinishOn: '', canWrite: true, canPrice: true, today: '2026-12-29',
      reasons: [{ key: 'other', label: 'Other' }], limit: 25000, approvers: [{ email: 'pat@example.com', name: 'Pat Owner' }], commitments: [],
      changeOrders: [{ ...base, id: 'big', amount: 30000, overLimit: true, status: 'draft' },
        { ...base, id: 'ok', amount: 30000, overLimit: true, status: 'draft', approverEmail: 'pat@example.com', approverName: 'Pat Owner' }] });
    const { container } = render(<ChangesTab project={project} money={money} />);
    const big = await card(container, 'big');
    expect(names(big)).toEqual(['Edit', 'Void, press and hold']);
    expect(big.textContent).toContain('Edit it and pick who approves it');
    expect(names(await card(container, 'ok'))).toContain('Send for Approval');
    fireEvent.click(within(big).getByRole('button', { name: 'Edit' }));
    const who = await screen.findByLabelText('Who Approves It');
    expect([...who.options].map((o) => o.textContent)).toEqual(['Pick who approves it', 'Pat Owner']);
    expect(document.querySelector('[data-over-limit]').textContent).toContain('$25,000.00');
    fireEvent.change(screen.getByLabelText('Amount ($)'), { target: { value: '25000' } });
    expect(document.querySelector('[data-over-limit]')).toBeNull();         // at the limit is not over it
  });

  it('an approved one reads Approved and can still be voided; nobody named and no longer a draft offers no Approve', async () => {
    load([{ ...base, id: 'a1', status: 'approved', approvedAt: '2026-12-28T18:00:00Z', costCode: '02-100' }, { ...base, id: 'v1', status: 'void' }],
      { signed: 12000, pending: 5000, draft: 900, clientSigned: 12000, clientPending: 3000, subApproved: 900 });
    const { container } = render(<ChangesTab project={{ ...project }} money={money} />);
    const done = await card(container, 'a1');
    expect(done.textContent).toContain('Approved');
    expect(done.textContent).toContain("Acme Plumbing's commitment rose by $900.00");
    expect(done.textContent).toContain('Budget line 02-100');
    expect(names(done)).toEqual(['Void, press and hold']);
    expect(names(await card(container, 'v1'))).toEqual([]);
  });

  it('says the contract without adding the signed changes a second time, the client\'s pending and the drafts apart', async () => {
    offline.loadChanges.mockResolvedValue({ fieldTickets: [], changeOrders: [], contractValue: 112000, targetFinishOn: '',
      totals: { signed: 12900, pending: 3000, draft: 900, clientSigned: 12000, clientPending: 3000, subApproved: 900 },
      canWrite: true, canPrice: true, today: '2026-12-29', reasons: [] });
    const { container } = render(<ChangesTab project={project} money={money} />);
    const line = await find(container, '[data-contract-line]');
    expect(line.textContent).toBe('The contract is $112,000.00, with $12,000.00 of approved changes in it. $3,000.00 of changes is not decided yet - with it the contract would come to $115,000.00. $900.00 of changes with subs is approved. $900.00 is still in draft.');
  });
});

describe('Field', () => {
  it('lists the days punched with no job and puts one on this job', async () => {
    api.getJobLabor.mockResolvedValue({ total: 0, byDay: {}, byPerson: {}, byCode: [], names: { [ANA]: 'Ana Lopez' }, ownOnly: false,
      unplaced: [{ email: ANA, date: '2026-12-28', hours: 8 }] });
    api.getJobEquipment.mockResolvedValue({ equipment: [], candidates: [], canEdit: true, fleet: [], canLinkFleet: false, fleetCandidates: [] });
    api.placeJobLaborDay.mockResolvedValue({ ok: true });
    const { container } = render(<FieldTab project={project} />);
    const row = await waitFor(() => { const el = container.querySelector('[data-hours-unplaced]'); expect(el).toBeTruthy(); return el; });
    expect(api.getJobLabor).toHaveBeenCalledWith('j1', '', '', { unplaced: true });
    expect(row.textContent).toContain('Ana Lopez - 8h on 12/28/2026 with no job on the punch');
    fireEvent.click(within(row).getByRole('button', { name: 'Put On This Job' }));
    await waitFor(() => expect(api.placeJobLaborDay).toHaveBeenCalledWith('j1', ANA, '2026-12-28', { headers: { 'Idempotency-Key': expect.any(String) } }));
    await waitFor(() => expect(api.getJobLabor).toHaveBeenCalledTimes(2));
  });

  it('asks before a meter reading under the last one is sent, and says when the server calls it lower', async () => {
    api.getJobLabor.mockResolvedValue({ total: 0, byDay: {}, byPerson: {}, byCode: [], names: {}, ownOnly: false });
    api.getJobEquipment.mockResolvedValue({ equipment: [], candidates: [], canEdit: true, canLinkFleet: false, fleetCandidates: [],
      fleet: [{ linkId: 'fl1', assetId: 'as1', name: 'Skid Steer 3', unit: 'h', meterLabel: 'Hours', reading: 1204.5, openTickets: 0 }] });
    api.logFleetReading.mockResolvedValue({ reading: 1100, unit: 'h', lower: true });
    const { container } = render(<FieldTab project={project} />);
    const box = await screen.findByLabelText('Hours on Skid Steer 3');
    fireEvent.change(box, { target: { value: '1100' } });
    dialog.confirm.mockResolvedValueOnce(false);
    fireEvent.click(screen.getByRole('button', { name: 'Log Hours' }));
    await waitFor(() => expect(dialog.confirm).toHaveBeenCalledTimes(1));
    expect(dialog.confirm.mock.calls[0][0]).toContain('under the last reading on Skid Steer 3');
    expect(api.logFleetReading).not.toHaveBeenCalled();           // Cancel: nothing sent
    fireEvent.click(screen.getByRole('button', { name: 'Log Hours' }));
    await waitFor(() => expect(api.logFleetReading).toHaveBeenCalledWith('fl1', { value: 1100 }, { headers: { 'Idempotency-Key': expect.any(String) } }));
    await waitFor(() => expect(container.querySelector('[data-fleet-lower]').textContent).toContain('under the reading before it'));
  });
});
