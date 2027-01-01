import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

// The Construction dashboard after the code review of 01/01/2027.
const role = vi.hoisted(() => ({ manager: true }));
vi.mock('../api', () => ({ api: {
  getConstructionOverview: vi.fn(), getConstructionReviewQueue: vi.fn(), getConstructionProjects: vi.fn(), getConstructionProject: vi.fn(),
  getConstructionWeather: vi.fn(async () => ({ sites: [] })), getConstructionMeta: vi.fn(async () => ({ aiEnabled: false })), getJobMoneyFlags: vi.fn(async () => ({ flags: {} })),
  getPeopleDirectory: vi.fn(async () => []), getTicketProperties: vi.fn(async () => ({ properties: [] })), getTaskProjectTemplates: vi.fn(async () => []),
} }));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ can: () => role.manager }) }));
vi.mock('../components/WorkSiteAddressMap', () => ({ default: () => null }));
vi.mock('./job/JobPage', () => ({ default: ({ project }) => <div>Job page: {project.name}</div> }));
const cols = vi.hoisted(() => ({ saved: {} }));
vi.mock('../components/accounting/reportControls', () => ({ ColumnResizer: ({ label, onFit }) => <button type="button" aria-label={label} onClick={() => onFit(200)} /> }));
vi.mock('../tasks/tableCols', async (orig) => ({ ...(await orig()), useTableValue: (_t, key, initial) => [key === 'colWidths' ? {} : initial, (v) => { cols.saved = v; }] }));

import { api } from '../api';
import ConstructionDashboard from './ConstructionDashboard';
import JobsList from './JobsList';
import ProgramTable from './ProgramTable';
import ReviewQueue from './ReviewQueue';

const job = (o = {}) => ({ id: 'p1', name: 'Austin', status: 'active', percentComplete: 10, today: '2026-12-01', canEdit: false, health: { state: 'on_track' }, attention: [], onSite: { people: [], last: '', count: 0 }, ...o });
const overview = (o) => api.getConstructionOverview.mockResolvedValue({ pendingReview: 0, onSiteCount: 0, finished: 0, projects: [job()], ...o });
beforeEach(() => { cleanup(); vi.clearAllMocks(); role.manager = true; api.getConstructionReviewQueue.mockResolvedValue([]); });

describe('someone who manages a job without the Manager tier', () => {
  it('gets the review queue and the money flags, and no New button', async () => {
    role.manager = false;
    overview({ pendingReview: 1, projects: [job({ canEdit: true })] });
    render(<ConstructionDashboard />);
    expect(await screen.findByText('Review Queue')).toBeTruthy();
    await waitFor(() => expect(api.getJobMoneyFlags).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: /New/ })).toBeNull();
  });
  it('with no jobs, is told how one arrives', async () => {
    role.manager = false;
    overview({ projects: [] });
    render(<ConstructionDashboard />);
    expect(await screen.findByText('A job shows here once its manager puts you on it.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'New Job' })).toBeNull();
  });
});

it('offers the finished jobs instead of saying there are none', async () => {
  overview({ projects: [], finished: 1 });
  api.getConstructionProjects.mockResolvedValue([job({ id: 'p9', name: 'Old Build', status: 'complete' })]);
  render(<ConstructionDashboard />);
  expect(await screen.findByText('No open jobs')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Show 1 finished job' }));
  expect(await screen.findByRole('button', { name: 'Old Build' })).toBeTruthy();
  expect(screen.getByText('Complete')).toBeTruthy();
});

it('a job read by its weekly report is never judged', async () => {
  const p = job({ reportsOnly: true, health: undefined, onSite: undefined });
  const { container } = render(<><JobsList projects={[p]} onOpen={() => {}} /><ProgramTable projects={[p]} onOpen={() => {}} /></>);
  expect(container.textContent).toMatch(/You get the weekly report for this job/);
  expect(container.textContent).toMatch(/Weekly report only/);
  expect(container.textContent).not.toMatch(/Nothing needs a look|No one on site|No logs yet|On Track/);
  cleanup();
  overview({ projects: [p] });
  render(<ConstructionDashboard />);
  expect(await screen.findByText(/You get the weekly report on it/)).toBeTruthy();
  expect(screen.queryByText(/on track/)).toBeNull();
});

it('the review queue keeps its logs when a read fails', async () => {
  api.getConstructionReviewQueue.mockRejectedValue(new Error('No signal'));
  render(<ReviewQueue />);
  expect(await screen.findByText('No signal')).toBeTruthy();
  expect(screen.queryByText('Nothing waiting on you')).toBeNull();
});

it('an answer for the job before never opens over this one', async () => {
  overview({ projects: [] });
  const wait = {};
  api.getConstructionProject.mockImplementation((id) => new Promise((ok, no) => { wait[id] = { ok, no }; }));
  const { rerender } = render(<ConstructionDashboard projectId="a" onOpenProject={() => {}} />);
  await waitFor(() => expect(wait.a).toBeTruthy());
  rerender(<ConstructionDashboard projectId="b" onOpenProject={() => {}} />);
  await waitFor(() => expect(wait.b).toBeTruthy());
  await act(async () => { wait.b.ok(job({ id: 'b', name: 'Second' })); });
  await act(async () => { wait.a.no(new Error('Gone')); });
  expect(await screen.findByText('Job page: Second')).toBeTruthy();
  expect(screen.queryByText('Gone')).toBeNull();
});

it('counts people before their names', () => {
  render(<JobsList projects={[job({ onSite: { people: ['Someone not in People'], count: 3, last: '2026-11-30' } })]} onOpen={() => {}} />);
  expect(screen.getByText('3 on site this week')).toBeTruthy();
});

it('fitting every column keeps every width', () => {
  render(<ProgramTable projects={[job()]} onOpen={() => {}} />);
  act(() => { screen.getAllByRole('button', { name: /^Resize the/ }).forEach((b) => b.click()); });
  expect(Object.keys(cols.saved)).toHaveLength(6);
});
