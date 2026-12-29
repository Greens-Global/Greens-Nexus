// Field and Closeout (Neil, 11/03/2026, plan phase 3): the Job page's Photos,
// Changes and Closeout tabs render and do what they say. The rules live on
// the server (backend/test_construction_field_*.py, test_construction_handover.py).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

vi.mock('../../api', () => ({ api: {
  getJobTimeline: vi.fn(), makePhotoPair: vi.fn(), removePhotoPair: vi.fn(), updateMediaMeta: vi.fn(), photoReportPdf: vi.fn(),
  addJobMedia: vi.fn(), getJobChanges: vi.fn(), sendChangeOrder: vi.fn(), approveChangeOrder: vi.fn(), createChangeOrder: vi.fn(), redraftChangeOrder: vi.fn(),
  getJobCloseout: vi.fn(), addCloseoutRecord: vi.fn(), linkCloseoutFollowTask: vi.fn(), linkCloseoutSchedule: vi.fn(), closeOutJob: vi.fn(), sendOwnerSignoff: vi.fn(),
} }));
vi.mock('../../contexts/RoleContext', () => ({ useRole: () => ({ can: () => true, myEmail: 'mgr2@greensglobal.com' }) }));
const taskCreate = vi.fn();
vi.mock('../../tasks/TaskCreate', () => ({ default: (p) => { taskCreate(p); return <button type="button" onClick={() => p.onCreated({ id: 'tNew' })}>Create It</button>; } }));
const scheduleSheet = vi.fn();
vi.mock('../../asset/components/maintenance/PreventiveScheduleSheet.jsx', () => ({ default: (p) => { scheduleSheet(p); return <button type="button" onClick={() => p.onSaved({ serviceId: 'svc9' })}>Save It</button>; } }));
vi.mock('../../tasks/openTask', () => ({ openTaskAnywhere: vi.fn() }));
vi.mock('../../ui/dialog', () => ({ dialog: { confirm: vi.fn(async () => true), prompt: vi.fn(), undo: vi.fn() } }));

const { api } = await import('../../api');
const { default: PhotosTab } = await import('./PhotosTab');
const { default: ChangesTab } = await import('./ChangesTab');
const { default: CloseoutTab } = await import('./CloseoutTab');

const project = { id: 'j1', name: 'Gate Motor Repair', jobType: 'project', canEdit: true, today: '2026-11-03', managerEmails: ['mgr@greensglobal.com'], workerEmails: [], names: {}, taskProjectId: 'tp1' };
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('Photos', () => {
  const photos = [
    { id: 'a', url: 'https://x/a.jpg', takenAt: '2026-11-03T18:00:00Z', day: '2026-11-03', tags: ['after'], locationText: 'North wall', uploadedByName: 'Ana Lopez', kind: 'photo' },
    { id: 'b', url: 'https://x/b.jpg', takenAt: '2026-11-01T18:00:00Z', day: '2026-11-01', tags: ['before'], locationText: 'North wall', uploadedByName: 'Ana Lopez', kind: 'photo' },
  ];
  it('groups by day, filters by tag, and two picked photos make a pair (the earlier is Before)', async () => {
    api.getJobTimeline.mockResolvedValue({ photos, pairs: [], tags: ['after', 'before'], logs: [], canAdd: true, canReview: true, timeZone: 'America/Los_Angeles' });
    api.makePhotoPair.mockResolvedValue({ id: 'pr1' });
    const { container } = render(<PhotosTab project={project} />);
    await waitFor(() => expect(container.querySelector('[data-photo="a"]')).toBeTruthy());
    expect(screen.getByRole('region', { name: '11/03/2026' })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Tag'), { target: { value: 'before' } });
    expect(container.querySelector('[data-photo="a"]')).toBeNull();
    fireEvent.change(screen.getByLabelText('Tag'), { target: { value: '' } });
    const picks = screen.getAllByLabelText('Pick this photo');
    fireEvent.click(picks[0]);
    fireEvent.click(picks[1]);
    // The label on each says the same as the pair will: Before is the earlier photo.
    expect(container.querySelector('[data-photo="b"]').textContent).toContain('Before');
    expect(container.querySelector('[data-photo="a"]').textContent).toContain('After');
    fireEvent.click(screen.getByRole('button', { name: /Make Before and After/ }));
    await waitFor(() => expect(api.makePhotoPair).toHaveBeenCalledWith('j1', { before_media_id: 'b', after_media_id: 'a' }));
  });

  it('shows a pair side by side', async () => {
    api.getJobTimeline.mockResolvedValue({ photos, pairs: [{ id: 'pr1', beforeId: 'b', afterId: 'a', caption: 'North wall patch' }], tags: [], logs: [], canAdd: false });
    const { container } = render(<PhotosTab project={project} />);
    await waitFor(() => expect(container.querySelector('[data-pair="pr1"]')).toBeTruthy());
    expect(container.querySelector('[data-pair="pr1"]').textContent).toContain('Before');
    expect(container.querySelector('[data-pair="pr1"]').textContent).toContain('North wall patch');
  });
});

describe('Changes', () => {
  it('a declined change order is changed and sent again, never a dead end (12/27/2026)', async () => {
    const co = { id: 'co3', number: 'CO-003', title: 'Extra footing', amount: 4200, scheduleImpactDays: 0, status: 'declined', declineReason: 'Too high', signerName: 'Dana Owens', reasonLabel: 'Owner Request' };
    api.getJobChanges.mockResolvedValue({ fieldTickets: [], changeOrders: [co], totals: { signed: 0, pending: 0 }, contractValue: 0, canWrite: true, canPrice: true, reasons: [], today: '2026-11-03' });
    api.redraftChangeOrder.mockResolvedValue({ ...co, status: 'draft' });
    render(<ChangesTab project={project} />);
    expect(await screen.findByText('Declined: Too high')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Change and Send Again/ }));
    await waitFor(() => expect(api.redraftChangeOrder).toHaveBeenCalledWith('co3'));
    expect((await screen.findByLabelText('Title')).value).toBe('Extra footing');
  });

  it('a new change order from a picked field ticket brings its words and its signer (12/27/2026)', async () => {
    api.getJobChanges.mockResolvedValue({
      fieldTickets: [{ id: 'ft1', number: 'FT-001', workDate: '2026-11-02', description: 'Moved the gas line\n6 ft north', laborHours: 6, materials: [], photoUrls: [], status: 'signed', signedName: 'Dana Owens', customerName: 'Dana Owens', customerEmail: 'dana@owner.com' }],
      changeOrders: [], totals: { signed: 0, pending: 0 }, contractValue: 0, canWrite: true, canPrice: true, reasons: [{ key: 'owner_request', label: 'Owner Request' }], today: '2026-11-03' });
    api.createChangeOrder.mockResolvedValue({});
    render(<ChangesTab project={project} />);
    fireEvent.click(await screen.findByRole('button', { name: 'New' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /Change Order/ }));
    fireEvent.change(screen.getByLabelText('From a Field Ticket'), { target: { value: 'ft1' } });
    expect(screen.getByLabelText('Title').value).toBe('Moved the gas line');
    fireEvent.click(screen.getByRole('button', { name: 'Save Draft' }));
    await waitFor(() => expect(api.createChangeOrder).toHaveBeenCalledWith('j1', expect.objectContaining({
      field_ticket_id: 'ft1', description: 'Moved the gas line\n6 ft north', signer_name: 'Dana Owens', signer_email: 'dana@owner.com' })));
  });

  it('lists field tickets and change orders with soft statuses; the named approver approves', async () => {
    api.getJobChanges.mockResolvedValue({
      fieldTickets: [{ id: 'ft1', number: 'FT-001', workDate: '2026-11-02', description: 'Moved the gas line', laborHours: 6, materials: [], photoUrls: [], status: 'signed', signedName: 'Dana Owens' }],
      changeOrders: [{ id: 'co1', number: 'CO-001', title: 'Move the gas line', amount: 4200, scheduleImpactDays: 2, status: 'awaiting_approval',
        approverEmail: 'mgr2@greensglobal.com', approverName: 'Mo Green', signerName: 'Dana Owens', reasonLabel: 'Owner Request', fieldTicketId: 'ft1' }],
      totals: { signed: 0, pending: 4200, signedDays: 0, pendingDays: 2 }, contractValue: 100000, canWrite: true, canPrice: true,
      reasons: [{ key: 'owner_request', label: 'Owner Request' }], today: '2026-11-03',
    });
    api.approveChangeOrder.mockResolvedValue({});
    const { container } = render(<ChangesTab project={project} />);
    await waitFor(() => expect(container.querySelector('[data-change-order="co1"]')).toBeTruthy());
    expect(container.querySelector('[data-field-ticket="ft1"]').textContent).toContain('Signed');
    expect(container.querySelector('[data-change-order="co1"]').textContent).toContain('Awaiting Approval');
    expect(container.querySelector('[data-change-order="co1"]').textContent).toContain('$4,200.00');
    expect(screen.getByText('$104,200.00')).toBeInTheDocument();     // the forecast
    fireEvent.click(screen.getByRole('button', { name: /Approve/ }));
    await waitFor(() => expect(api.approveChangeOrder).toHaveBeenCalledWith('co1'));
  });

  it('a signed change order opens its signed copy in Nexus Sign', async () => {
    api.getJobChanges.mockResolvedValue({
      fieldTickets: [], changeOrders: [{ id: 'co2', number: 'CO-002', title: 'Footings', amount: 900, scheduleImpactDays: 0, status: 'signed',
        signedAt: '2026-12-04T18:00:00Z', contractBefore: 1000, contractAfter: 1900, esignRequestId: 'r 9' }],
      totals: { signed: 900, pending: 0, signedDays: 0, pendingDays: 0 }, contractValue: 1000, canWrite: true, canPrice: true, reasons: [], today: '2026-12-05',
    });
    const { container } = render(<ChangesTab project={project} />);
    await waitFor(() => expect(container.querySelector('[data-co-signed-copy]')).toBeTruthy());
    expect(container.querySelector('[data-co-signed-copy]').getAttribute('href')).toBe('/files/documents-esign-requests?request=r%209');
  });

  it('the crew sees field tickets and no money', async () => {
    api.getJobChanges.mockResolvedValue({ fieldTickets: [], changeOrders: [], totals: null, contractValue: null, canWrite: true, canPrice: false, reasons: [] });
    render(<ChangesTab project={project} />);
    expect(await screen.findByRole('button', { name: /New Field Ticket/ })).toBeInTheDocument();
    expect(screen.queryByText('Contract Value')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Change Orders' })).toBeNull();
  });
});

describe('Closeout', () => {
  it('lists the checklist and the records, says what did not hand over, and offers Close Out held', async () => {
    api.getJobCloseout.mockResolvedValue({
      checklist: [{ id: 't9', title: 'Closeout checklist', checklistTotal: 6, checklistDone: 2, completed: false }],
      records: [{ id: 'r1', kind: 'warranty', title: 'Gate motor', vendor: 'LiftMaster', startOn: '2026-11-01', endOn: '2028-11-01', written: { error: 'You do not have edit access to Asset Management - an editor there can send it.' } }],
      closeout: {}, property: { id: 'prop1', name: 'Escondido Yard', canWrite: false }, canAdd: true, canClose: true,
    });
    const { container } = render(<CloseoutTab project={project} />);
    await waitFor(() => expect(container.querySelector('[data-closeout-record="r1"]')).toBeTruthy());
    expect(container.querySelector('[data-closeout="t9"]').textContent).toContain('2 of 6 checked');
    expect(container.querySelector('[data-closeout-record="r1"]').textContent).not.toContain('Handed Over');
    expect(screen.getByText(/do not have edit access to Asset Management/)).toBeInTheDocument();
    expect(container.querySelector('[aria-label="Close Out"] .nx-hold')).toBeTruthy();
  });

  it('a warranty offers Start a Preventive Schedule in the property form; a made one shows on the row', async () => {
    api.getJobCloseout.mockResolvedValue({
      checklist: [], closeout: {}, property: { id: 'prop1', name: 'Escondido Yard', canWrite: false }, canAdd: true, canClose: true, canSchedule: true,
      records: [
        { id: 'w1', kind: 'warranty', title: 'Gate operator', vendor: 'LiftMaster', endOn: '2028-11-01', written: {} },
        { id: 'w2', kind: 'warranty', title: 'Roof', written: {}, schedule: { id: 'svc2', subject: 'Roof Service', active: true, label: 'Every 6 months' } },
        { id: 'd1', kind: 'document', title: 'Survey', category: 'other', written: {} },
      ],
    });
    api.linkCloseoutSchedule.mockResolvedValue({});
    const { container } = render(<CloseoutTab project={project} />);
    await waitFor(() => expect(container.querySelector('[data-start-schedule="w1"]')).toBeTruthy());
    expect(container.querySelector('[data-start-schedule="d1"]')).toBeNull();
    expect(container.querySelector('[data-record-schedule="svc2"]').textContent).toContain('Roof Service - Every 6 months');
    fireEvent.click(container.querySelector('[data-start-schedule="w1"]'));
    const btn = await screen.findByRole('button', { name: 'Save It' });
    const p = scheduleSheet.mock.calls.at(-1)[0];
    expect(p.propertyId).toBe('prop1');
    expect(p.seed.subject).toBe('Gate operator Service');
    expect(p.seed.description).toContain('Warranty by LiftMaster until 11/01/2028');
    fireEvent.click(btn);
    await waitFor(() => expect(api.linkCloseoutSchedule).toHaveBeenCalledWith('w1', 'svc9'));
  });

  it('a failed inspection offers Make a Task in the job schedule; a made one shows on the row', async () => {
    api.getJobCloseout.mockResolvedValue({
      checklist: [], closeout: {}, property: null, canAdd: true, canClose: true, taskProjectId: 'tp1',
      records: [
        { id: 'r2', kind: 'inspection', title: 'Footing', ahj: 'City of Austin', result: 'failed', waitingOnUs: true, written: {} },
        { id: 'r3', kind: 'permit', title: 'Building', result: 'partial', waitingOnUs: true, written: {}, followTask: { id: 't7', title: 'Clear the Permit: Building', completed: true } },
        { id: 'r4', kind: 'inspection', title: 'Final', result: 'passed', waitingOnUs: false, written: {} },
      ],
    });
    api.linkCloseoutFollowTask.mockResolvedValue({});
    const { container } = render(<CloseoutTab project={project} />);
    await waitFor(() => expect(container.querySelector('[data-make-task="r2"]')).toBeTruthy());
    expect(container.querySelector('[data-make-task="r4"]')).toBeNull();
    expect(container.querySelector('[data-follow-task="t7"]').textContent).toMatch(/Clear the Permit: Building - Done/);
    fireEvent.click(container.querySelector('[data-make-task="r2"]'));
    const btn = await screen.findByRole('button', { name: 'Create It' });
    const p = taskCreate.mock.calls.at(-1)[0];
    expect(p.lockedProjectId).toBe('tp1');
    expect(p.defaults).toMatchObject({ title: 'Schedule the Re-Inspection: Footing', projectId: 'tp1' });
    expect(p.defaults.description).toContain('came back Failed on the job Gate Motor Repair');
    fireEvent.click(btn);
    await waitFor(() => expect(api.linkCloseoutFollowTask).toHaveBeenCalledWith('r2', 'tNew'));
  });
});
