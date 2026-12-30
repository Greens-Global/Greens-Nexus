// Daily Logs, the 12/29/2026 build. What these pin:
//   * a day that is owed can be filed - from the days offered on the page and
//     from a link that names the day (the missing-log bell, My Work);
//   * Weekly Reports stands above the logs; the logs show the latest ten,
//     then Show More, then Show Older (past the 60 days the server answers);
//   * every log opens: a submitted one reads back all the crew captured;
//   * a read of the jobs that failed says so and can be tried again - it is
//     never "No jobs yet";
//   * a jobsite switched while its logs were on their way never shows the
//     other jobsite's logs;
//   * a person who only receives the reports sees the reports only.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup, within } from '@testing-library/react';

vi.mock('../api', () => ({ api: {
  getConstructionOverview: vi.fn(), getConstructionLogs: vi.fn(), getConstructionLogsFrom: vi.fn(),
  getConstructionReviewQueue: vi.fn(async () => []), getConstructionReviewQueueFor: vi.fn(async () => []),
  getConstructionReports: vi.fn(async () => []), getConstructionMedia: vi.fn(async () => []),
  startConstructionLog: vi.fn(), getLogPrefill: vi.fn(async () => null), discardConstructionLog: vi.fn(),
  getJobSubs: vi.fn(async () => ({ subs: [] })), getJobEquipment: vi.fn(async () => ({ fleet: [] })),
  getJobTimeline: vi.fn(async () => ({ photos: [], pairs: [] })), getPeopleDirectory: vi.fn(async () => []),
} }));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ can: () => true, myEmail: 'crew@greensglobal.com' }) }));

const { api } = await import('../api');
const { default: SiteActivity } = await import('./SiteActivity');

const job = { id: 'p1', name: 'Valley Center Phase 2', today: '2026-12-29', weekStart: '2026-12-28', canEdit: false, canLog: true, status: 'active' };
const job2 = { ...job, id: 'p2', name: 'Harbor View' };
const row = (n, more = {}) => ({ id: `l${n}`, projectId: 'p1', logDate: `2026-12-${String(n).padStart(2, '0')}`, status: 'approved',
  authorEmail: 'someone@greensglobal.com', authorName: 'Sam Whitfield', notes: `Day ${n}`, geofenceOk: true, tags: [], delays: [], subs: [], ...more });

beforeEach(() => {
  vi.clearAllMocks();
  api.getConstructionOverview.mockResolvedValue({ projects: [job] });
  api.getConstructionLogs.mockResolvedValue([row(28)]);
  api.getConstructionLogsFrom.mockResolvedValue([row(28), row(1, { logDate: '2026-09-01', notes: 'Long ago' })]);
  api.getConstructionReports.mockResolvedValue([]);
  api.getConstructionReviewQueueFor.mockResolvedValue([]);
  api.getConstructionMedia.mockResolvedValue([]);
});
afterEach(cleanup);

describe('a day that is owed', () => {
  const owing = { ...job, attention: [{ key: 'log', tone: 'warn', tab: 'log', text: '4 work days with no daily log in the last 7 days', days: ['2026-12-22', '2026-12-28', '2026-12-26', '2026-12-23'] }] };

  it('is offered by date, the newest three, and starts as that day', async () => {
    api.getConstructionOverview.mockResolvedValue({ projects: [owing] });
    api.startConstructionLog.mockImplementation(async (pid, body) => ({ id: 'd1', projectId: pid, logDate: body.log_date, status: 'draft', notes: '', tags: [] }));
    render(<SiteActivity />);
    expect(await screen.findByRole('button', { name: 'File 12/28/2026' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'File 12/26/2026' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'File 12/23/2026' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'File 12/22/2026' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'File 12/26/2026' }));
    await waitFor(() => expect(api.startConstructionLog).toHaveBeenCalled());
    expect(api.startConstructionLog.mock.calls[0][1]).toEqual(expect.objectContaining({ log_date: '2026-12-26' }));
    expect(await screen.findByRole('dialog', { name: 'Daily Log' })).toHaveTextContent('12/26/2026');
    expect(api.getLogPrefill).toHaveBeenCalledTimes(1);   // the sheet's own read - the start did not wait on one
  });

  it("a link that names a day starts that day's log once, and the address goes back to the job", async () => {
    api.startConstructionLog.mockImplementation(async (pid, body) => ({ id: 'd2', projectId: pid, logDate: body.log_date, status: 'draft', notes: '', tags: [] }));
    const onProjectChange = vi.fn();
    const { rerender } = render(<SiteActivity projectId="p1" logDay="2026-12-28" onProjectChange={onProjectChange} />);
    await waitFor(() => expect(api.startConstructionLog).toHaveBeenCalledTimes(1));
    expect(api.startConstructionLog.mock.calls[0][1]).toEqual(expect.objectContaining({ log_date: '2026-12-28' }));
    expect(onProjectChange).toHaveBeenCalledWith('p1');
    rerender(<SiteActivity projectId="p1" logDay="2026-12-28" onProjectChange={onProjectChange} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(api.startConstructionLog).toHaveBeenCalledTimes(1);
  });

  it('is not offered to someone who may not file on the job', async () => {
    api.getConstructionOverview.mockResolvedValue({ projects: [{ ...owing, canLog: false }] });
    render(<SiteActivity />);
    await screen.findByText(/4 work days with no daily log/);
    expect(screen.queryByRole('button', { name: /^File / })).toBeNull();
    expect(screen.queryByRole('button', { name: /Start Today's Log/ })).toBeNull();
  });
});

describe('the page', () => {
  it('puts Weekly Reports above the logs, shows the latest ten, then more, then older', async () => {
    api.getConstructionLogs.mockResolvedValue(Array.from({ length: 14 }, (_, i) => row(28 - i)));
    const { container } = render(<SiteActivity />);
    await waitFor(() => expect(container.querySelectorAll('[data-log-row]').length).toBe(10));
    const reports = container.querySelector('[data-weekly-reports]');
    const logs = container.querySelector('[data-logs-list]');
    expect(reports.compareDocumentPosition(logs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show 4 More' }));
    expect(container.querySelectorAll('[data-log-row]').length).toBe(14);
    fireEvent.click(screen.getByRole('button', { name: 'Show Older' }));
    await waitFor(() => expect(api.getConstructionLogsFrom).toHaveBeenCalledWith('p1', '2000-01-01'));
    expect(await screen.findByText('Long ago')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Show Older' })).toBeNull();
  });

  it('opens a submitted log to be read, with what the crew captured', async () => {
    api.getConstructionLogs.mockResolvedValue([row(28, { status: 'submitted', weather: 'Rain', temperatureF: 51, crewSize: 6, hoursWorked: 44.5,
      delays: [{ cause: 'weather', hours: 1.5, note: 'Rain until 9' }], subs: [{ name: 'Acme Concrete', headcount: 4, hours: 32 }],
      signedName: 'Sam Whitfield', signedAt: '2026-12-28T23:10:00Z' })]);
    render(<SiteActivity />);
    fireEvent.click(await screen.findByRole('button', { name: /Open the daily log of 12\/28\/2026/ }));
    const sheet = await screen.findByRole('dialog', { name: 'Daily Log - 12/28/2026' });
    expect(within(sheet).getByText(/Weather, 1h 30m lost - Rain until 9/)).toBeInTheDocument();
    expect(within(sheet).getByText(/Acme Concrete, 4 people, 32h/)).toBeInTheDocument();
    expect(within(sheet).getByText(/Sam Whitfield, 12\/28\/2026/)).toBeInTheDocument();
    expect(within(sheet).getByText(/Rain, 51°F/)).toBeInTheDocument();
    expect(api.getConstructionMedia).toHaveBeenCalledWith('l28');
  });

  it("offers Discard Draft on a person's own draft only", async () => {
    api.getConstructionLogs.mockResolvedValue([
      row(28, { status: 'draft', authorEmail: 'crew@greensglobal.com' }),
      row(27, { status: 'draft', authorEmail: 'someone@greensglobal.com' }),
    ]);
    const { container } = render(<SiteActivity />);
    await waitFor(() => expect(container.querySelector('[data-log-row="l28"]')).toBeTruthy());
    expect(within(container.querySelector('[data-log-row="l28"]')).getByRole('button', { name: /Discard the draft of 12\/28\/2026/ })).toBeInTheDocument();
    expect(within(container.querySelector('[data-log-row="l27"]')).queryByRole('button', { name: /Discard/ })).toBeNull();
  });

  it('a read of the jobs that failed says so and can be tried again - never "No jobs yet"', async () => {
    api.getConstructionOverview.mockRejectedValueOnce(Object.assign(new Error('The server is busy.'), { status: 503 }));
    render(<SiteActivity />);
    expect(await screen.findByText('The server is busy.')).toBeInTheDocument();
    expect(screen.queryByText('No jobs yet')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Day 28')).toBeInTheDocument();
    expect(screen.queryByText('The server is busy.')).toBeNull();
  });

  it("never shows another jobsite's logs when its answer comes late", async () => {
    api.getConstructionOverview.mockResolvedValue({ projects: [job, job2] });
    let answerP1;
    api.getConstructionLogs.mockImplementation((id) => (id === 'p1'
      ? new Promise((res) => { answerP1 = () => res([row(28, { notes: 'Valley Center words' })]); })
      : Promise.resolve([row(27, { id: 'h1', projectId: 'p2', notes: 'Harbor View words' })])));
    render(<SiteActivity />);
    await waitFor(() => expect(screen.getByLabelText('Jobsite')).toBeTruthy());
    fireEvent.click(screen.getByLabelText('Jobsite'));
    fireEvent.click(screen.getByText('Harbor View'));
    expect(await screen.findByText('Harbor View words')).toBeInTheDocument();
    answerP1();
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText('Valley Center words')).toBeNull();
    expect(screen.getByText('Harbor View words')).toBeInTheDocument();
  });

  it('someone who only receives the reports sees the reports and no logs', async () => {
    api.getConstructionOverview.mockResolvedValue({ projects: [{ ...job, reportsOnly: true, canLog: false }] });
    const { container } = render(<SiteActivity />);
    expect(await screen.findByText(/You receive this job's published weekly reports/)).toBeInTheDocument();
    expect(container.querySelector('[data-weekly-reports]')).toBeTruthy();
    expect(container.querySelector('[data-logs-list]')).toBeNull();
    expect(api.getConstructionLogs).not.toHaveBeenCalled();
  });
});
