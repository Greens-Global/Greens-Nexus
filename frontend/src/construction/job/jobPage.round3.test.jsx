// The Job page, 12/29/2026: who is offered Today's Log, what an outside guest
// who only receives the weekly reports sees, the History tab, an Overview
// that reads again after the job is saved, a work order's needs opening its
// own tabs, the days a log is owed for, people by name for non-managers, and
// Money read again when its tab is opened. Names and figures are made up.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

let manager = true;
vi.mock('../../api', () => ({ api: {
  getJobConnected: vi.fn(), getJobMoney: vi.fn(), getJobMoneyFresh: vi.fn(), getJobActivity: vi.fn(),
  getJobDraws: vi.fn(async () => ({ allowed: true, hasBudget: false, draws: [] })),
  getAccountingPrefs: vi.fn(async () => ({ prefs: {} })), saveAccountingPrefs: vi.fn(async () => ({})),
  getJobPropertyStage: vi.fn(async () => ({ offer: null })), getJobPropertyFacts: vi.fn(async () => ({ offer: null })),
} }));
vi.mock('../../contexts/RoleContext', () => ({ useRole: () => ({ can: () => manager, myEmail: 'pat.manager@example.com' }) }));
vi.mock('../constructionOffline', () => ({ prefetchJob: vi.fn(), loadPrefill: vi.fn(), startLog: vi.fn(), loadSchedule: vi.fn(), addPunch: vi.fn(), markPunchDone: vi.fn(), markPunchVerified: vi.fn() }));
vi.mock('../../components/MentionedIn', () => ({ default: () => null }));
vi.mock('../../components/PapersLink', () => ({ default: () => null }));
vi.mock('../SiteWeather', () => ({ SiteWeatherRow: () => null }));

const { api } = await import('../../api');
const offline = await import('../constructionOffline');
const { default: JobPage } = await import('./JobPage');
const { default: OverviewTab } = await import('./OverviewTab');

const job = (over = {}) => ({ id: 'j1', name: 'Gate Motor Repair', jobType: 'project', status: 'active', percentComplete: 0, address: '12 Gate Rd', canEdit: true, canLog: true,
  today: '2026-12-29', workerEmails: [], managerEmails: [], executiveEmails: [], names: {}, health: { state: 'on_track' }, ...over });
const connected = (attention = []) => ({ needsYou: {}, attention, onSite: { people: [] }, crew: { people: [] }, punch: {}, tickets: [], names: {}, safety: null });
const page = (project, tab = 'overview', onTab = () => {}) => <JobPage project={project} tab={tab} onTab={onTab} onBack={() => {}} onChanged={() => {}} />;

beforeEach(() => {
  manager = true;
  api.getJobConnected.mockResolvedValue(connected());
  api.getJobMoney.mockResolvedValue({ allowed: false });
  api.getJobMoneyFresh.mockResolvedValue({ allowed: false });
  api.getJobActivity.mockResolvedValue({ rows: [], more: false });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe("Today's Log", () => {
  it('is offered only to someone who may file one, on a job that is still open', async () => {
    const { unmount } = render(page(job()));
    expect(await screen.findByRole('button', { name: "Start Today's Log" })).toBeInTheDocument();
    unmount();
    const r2 = render(page(job({ canLog: false })));
    await screen.findByText('Nothing needs a look today.');
    expect(screen.queryByRole('button', { name: "Start Today's Log" })).toBeNull();
    r2.unmount();
    render(page(job({ closeout: { closedOutAt: '2026-12-20T18:00:00Z' } })));
    await screen.findByText('Nothing needs a look today.');
    expect(screen.queryByRole('button', { name: "Start Today's Log" })).toBeNull();
  });
});

describe('Someone who only receives the weekly reports', () => {
  it('sees the job, one line that says so, and no tab - and nothing is read for them', async () => {
    manager = false;
    const onNav = vi.fn();
    window.addEventListener('nexus:navigate', onNav);
    const { container } = render(page(job({ reportsOnly: true, canEdit: false, canLog: false })));
    expect(screen.getByRole('heading', { name: 'Gate Motor Repair' })).toBeInTheDocument();
    expect(container.querySelector('[data-job-reports-only]').textContent).toContain("You receive this job's published weekly reports.");
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.queryByRole('button', { name: "Start Today's Log" })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Open Weekly Reports' }));
    expect(onNav.mock.calls[0][0].detail).toEqual({ view: 'ops', sub: 'activity:j1' });
    window.removeEventListener('nexus:navigate', onNav);
    expect(api.getJobConnected).not.toHaveBeenCalled();
    expect(api.getJobMoney).not.toHaveBeenCalled();
    expect(offline.prefetchJob).not.toHaveBeenCalled();
  });
});

describe('History', () => {
  it('stands under More for a job manager and lists who changed what; nobody else gets the tab', async () => {
    api.getJobActivity.mockResolvedValue({ rows: [
      { id: 'a1', at: '2026-12-28T18:05:00Z', actorName: 'Pat Manager', text: 'CM-001 $40,000.00 to $46,000.00: rock at the north pad', entity: 'commitment', entityId: 'c1' },
    ], more: true });
    const r = render(page(job(), 'history'));
    const row = (await screen.findByText(/rock at the north pad/)).closest('[data-history-row]');
    expect(row.textContent).toContain('Pat Manager');
    expect(row.textContent).toContain('12/28/2026');
    expect(api.getJobActivity).toHaveBeenCalledWith('j1', { limit: 50, entityId: '' });
    expect(screen.getByRole('tab', { name: 'History' })).toHaveAttribute('aria-selected', 'true');
    // Show Older asks for what came before the last row shown.
    api.getJobActivity.mockResolvedValue({ rows: [{ id: 'a0', at: '2026-12-01T18:00:00Z', actorName: 'Pat Manager', text: 'added drawing A-201 Rev 1', entity: 'drawing', entityId: 'd1' }], more: false });
    fireEvent.click(screen.getByRole('button', { name: 'Show Older' }));
    await screen.findByText('added drawing A-201 Rev 1');
    expect(api.getJobActivity).toHaveBeenLastCalledWith('j1', { limit: 50, entityId: '', before: '2026-12-28T18:05:00Z' });
    expect(screen.queryByRole('button', { name: 'Show Older' })).toBeNull();
    r.unmount();
    // Not a manager of the job: no History tab, and the address lands on Overview.
    render(page(job({ canEdit: false }), 'history'));
    await screen.findByText('Nothing needs a look today.');
    expect(screen.queryByRole('tab', { name: 'History' })).toBeNull();
  });
});

describe('The Overview', () => {
  it('reads again after the job is saved, so a need that was fixed leaves the list', async () => {
    api.getJobConnected.mockResolvedValue(connected([{ key: 'property', tone: 'warn', tab: 'edit', text: 'Not linked to a property' }]));
    const props = { project: job(), onTab: () => {}, money: { data: null }, onEdit: () => {} };
    const { rerender } = render(<OverviewTab {...props} refresh={0} />);
    await screen.findByText('Not linked to a property');
    api.getJobConnected.mockResolvedValue(connected([]));
    rerender(<OverviewTab {...props} refresh={1} />);
    await waitFor(() => expect(screen.queryByText('Not linked to a property')).toBeNull());
    expect(api.getJobConnected).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Nothing needs a look today.')).toBeInTheDocument();
  });

  it("a work order's overdue steps open Tasks; a need with no place, or not theirs to do, is words", async () => {
    api.getJobConnected.mockResolvedValue(connected([
      { key: 'tasks', tone: 'warn', tab: 'schedule', text: '2 tasks overdue' },
      { key: 'rfis', tone: 'bad', tab: 'rfis', text: '1 RFI overdue' },
      { key: 'property', tone: 'warn', tab: 'edit', text: 'Not linked to a property' },
    ]));
    const onTab = vi.fn();
    const { container } = render(<OverviewTab project={job({ jobType: 'work_order', canEdit: false })} onTab={onTab} money={{ data: null }} />);
    const tasks = (await screen.findByText('2 tasks overdue')).closest('[data-need]');
    expect(tasks.textContent).toContain('Open Tasks');
    fireEvent.click(tasks);
    expect(onTab).toHaveBeenCalledWith('punch');
    // No RFIs tab on a work order, and no Edit Job for someone who may not edit: plain rows, nothing offered.
    for (const key of ['rfis', 'property']) {
      const row = container.querySelector(`[data-need="${key}"]`);
      expect(row.tagName).toBe('DIV');
      expect(row.querySelector('.cj-row-end')).toBeNull();
    }
  });

  it('a daily log that is owed names its days, newest three, each filed from here', async () => {
    api.getJobConnected.mockResolvedValue(connected([
      { key: 'log', tone: 'warn', tab: 'log', text: '4 work days with no daily log in the last 7 days', days: ['2026-12-28', '2026-12-26', '2026-12-24', '2026-12-23'] },
    ]));
    const onNav = vi.fn();
    window.addEventListener('nexus:navigate', onNav);
    const { container } = render(<OverviewTab project={job()} onTab={() => {}} money={{ data: null }} onStartLog={() => {}} />);
    await screen.findByText(/4 work days with no daily log/);
    const days = [...container.querySelectorAll('[data-need-days] button')].map((b) => b.textContent);
    expect(days).toEqual(['File 12/28/2026', 'File 12/26/2026', 'File 12/24/2026']);
    fireEvent.click(screen.getByRole('button', { name: 'File 12/26/2026' }));
    expect(onNav.mock.calls[0][0].detail).toEqual({ view: 'ops', sub: 'activity:j1:2026-12-26' });
    window.removeEventListener('nexus:navigate', onNav);
  });

  it('shows people by name, with no address to open, to someone who is not a manager of the job', async () => {
    const { container } = render(<OverviewTab onTab={() => {}} money={{ data: null }} project={job({
      canEdit: false, managerEmails: [], workerEmails: ['pat.manager@example.com'], superintendentEmail: '',
      superintendentName: 'Sam Lee', managerNames: ['Dana Cole'], workerNames: ['Ana Lopez', 'Pat Manager'] })} />);
    await screen.findByText('Nothing needs a look today.');
    const people = container.querySelector('section[aria-label="People"]').textContent;
    expect(people).toContain('SuperintendentSam Lee');
    expect(people).toContain('ManagersDana Cole');
    expect(people).toContain('CrewAna Lopez, Pat Manager');
    expect(people).not.toContain('@');
    expect(people).not.toContain('Executives');
  });
});

describe('A source ticket', () => {
  it('can be taken off the job by a job manager (held); nobody else is offered it', async () => {
    const withTicket = { ...connected(), tickets: [{ id: 'tk1', code: 'TK-12', subject: 'Gate will not open', requesterEmail: '' }] };
    api.getJobConnected.mockResolvedValue(withTicket);
    const { container, unmount } = render(<OverviewTab project={job()} onTab={() => {}} money={{ data: null }} />);
    await screen.findByText(/Gate will not open/);
    const row = container.querySelector('[data-source-ticket="tk1"]');
    expect(row.querySelector('.nx-hold').getAttribute('aria-label')).toBe('Take TK-12 off this job, press and hold');
    unmount();
    const crew = render(<OverviewTab project={job({ canEdit: false })} onTab={() => {}} money={{ data: null }} />);
    await crew.findByText(/Gate will not open/);
    expect(crew.container.querySelector('[data-source-ticket="tk1"] .nx-hold')).toBeNull();
  });
});

describe('Money', () => {
  it('is read again when its tab is opened', async () => {
    const m = { allowed: true, mapped: false, canMap: false, budget: { amount: 0 }, committed: { amount: 0 }, changes: { rows: [], approved: 0, pending: 0 },
      commitments: { rows: [], total: 0, open: 0 }, spend: { purchaseRequests: [], reimbursements: [] }, actual: null, client: null, forecast: null, variance: null };
    api.getJobMoney.mockResolvedValue(m);
    api.getJobMoneyFresh.mockResolvedValue({ ...m, changes: { rows: [], approved: 0, pending: 4200 } });
    const { rerender, container } = render(page(job({ contractValue: 0 })));
    await screen.findByRole('tab', { name: 'Money' });
    expect(api.getJobMoney).toHaveBeenCalledTimes(1);
    expect(api.getJobMoneyFresh).not.toHaveBeenCalled();
    rerender(page(job({ contractValue: 0 }), 'money'));
    await waitFor(() => expect(api.getJobMoneyFresh).toHaveBeenCalledWith('j1'));
    await waitFor(() => expect(container.querySelector('[data-money-figure="pending"]').textContent).toContain('$4,200.00'));
  });
});
