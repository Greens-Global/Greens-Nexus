import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';

// A job and its property, closer (Neil, 12/04/2026, plan
// https://claude.ai/artifact/42b1pfYfdYoDoRzycPSDBX, Round One):
//   * Asset Management's New Job lands on /construction/new-job:<property>,
//     which opens the dashboard's own New Job form with the property picked;
//   * Edit Job offers the property's address, units and square feet - never
//     copied by itself, and only when the job says something else;
//   * the property's Work rail says each open job's percent complete and, for
//     people the server gave money figures to, what has been spent.

vi.mock('../api', () => ({ api: {
  getConstructionOverview: vi.fn(),
  getConstructionWeather: vi.fn(),
  getConstructionReviewQueue: vi.fn(),
  getConstructionMeta: vi.fn(),
  getConstructionProject: vi.fn(),
  getNotifications: vi.fn(),
  markNotifRead: vi.fn(),
  getPeopleDirectory: vi.fn(),
  getTicketProperties: vi.fn(),
  getTaskProjectTemplates: vi.fn(),
  getJobMoneyFlags: vi.fn(),
  getPropertyJobs: vi.fn(),
  resolveProjectLink: vi.fn(),
  createConstructionProject: vi.fn(),
  getJobPropertyStage: vi.fn(), getJobPropertyFacts: vi.fn(), decideJobPropertyFacts: vi.fn(),
  decideJobPropertyStage: vi.fn(),
  logFleetReading: vi.fn(),
  linkJobFleet: vi.fn(),
  endJobEquipment: vi.fn(),
} }));
vi.mock('../components/WorkSiteAddressMap', () => ({ default: () => null }));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ can: () => true }) }));

import { api } from '../api';
import { parseConstructionSub, newJobSub } from './lib/navigation';
import { propertyOffers } from './lib/jobForm';
import ConstructionDashboard from './ConstructionDashboard';
import PropertyJobs from '../components/PropertyJobs';
import { lateText, milestoneText, percentText, spendText } from '../components/propertyJobsText';
import StageOffer, { stageWords } from './job/StageOffer';
import FactsOffer from './job/FactsOffer';
import FleetRows from './job/FleetRows';
import { fireEvent } from '@testing-library/react';

beforeEach(() => {
  vi.clearAllMocks();
  api.getConstructionOverview.mockResolvedValue({ totals: {}, projects: [] });
  api.getConstructionWeather.mockResolvedValue({ sites: [] });
  api.getConstructionReviewQueue.mockResolvedValue([]);
  api.getConstructionMeta.mockResolvedValue({ ai: false });
  api.getNotifications.mockResolvedValue([]);
  api.getPeopleDirectory.mockResolvedValue([]);
  api.getTaskProjectTemplates.mockResolvedValue([]);
  api.getJobMoneyFlags.mockResolvedValue({ flags: {} });
  api.getTicketProperties.mockResolvedValue({ properties: [{ id: 'austin', name: 'Greens Austin', city: 'Austin', state: 'TX' }] });
});

describe('New Job from a property', () => {
  it('reads new-job:<property> as the dashboard with the form asked for', () => {
    expect(newJobSub('austin')).toBe('new-job:austin');
    expect(parseConstructionSub('new-job:austin')).toEqual({ tab: 'construction-dashboard', projectId: '', newJob: true, newJobProperty: 'austin' });
    expect(parseConstructionSub('project:p1')).toEqual({ tab: 'construction-dashboard', projectId: 'p1' });
  });

  it("opens the module's own New Job form with the property picked", async () => {
    render(<ConstructionDashboard newJobAsk={{ n: 1, propertyId: 'austin' }} />);
    const select = await screen.findByLabelText('Property');
    await waitFor(() => expect(select.value).toBe('austin'));
    expect(document.querySelector('[data-project-place]').textContent).toContain("the job stands at its property's address");
  });
});

describe('Edit Job offers what the property knows', () => {
  const facts = { address: '1200 E Parmer Ln, Austin, TX 78753', latitude: 30.4122, longitude: -97.6618, units: 1204, squareFeet: 98500, entityCode: '67000' };

  it('offers the place only to a job with no jobsite', () => {
    expect(propertyOffers(facts, { address: '', latitude: '', longitude: '', units: '', squareFeet: '' }).place)
      .toEqual({ address: facts.address, latitude: '30.412200', longitude: '-97.661800' });
    expect(propertyOffers(facts, { address: '9 Elm St', latitude: '', longitude: '', units: '', squareFeet: '' }).place).toBeUndefined();
  });

  it('offers units and square feet only when the job says something else', () => {
    const o = propertyOffers(facts, { address: 'x', units: '50', squareFeet: '98500' });
    expect(o.units).toBe(1204);
    expect(o.squareFeet).toBeUndefined();
    expect(propertyOffers(null, {})).toEqual({});
  });
});

describe("The property's Work rail", () => {
  it('words the percent and the spend', () => {
    expect(percentText({ percentComplete: 42.4 })).toBe('42% complete');
    expect(percentText({ percentComplete: 0 })).toBe('');
    expect(spendText({ actual: 120400, budget: 300000 })).toBe('$120,400 of $300,000 spent');
    expect(spendText({ actual: 320000, budget: 300000, overBudget: true })).toBe('$320,000 of $300,000 spent - over budget');
    expect(spendText({ actual: 5, budget: 0 })).toBe('');
    expect(spendText(undefined)).toBe('');
    const fmt = (d) => `${d.slice(5, 7)}/${d.slice(8, 10)}/${d.slice(0, 4)}`;
    expect(milestoneText({ nextMilestone: { title: 'Framing Complete', dueOn: '2026-12-18' } }, fmt)).toBe('Next: Framing Complete 12/18/2026');
    expect(milestoneText({ nextMilestone: null }, fmt)).toBe('');
    expect(lateText({ lateTasks: 3 })).toBe('3 tasks late');
    expect(lateText({ lateTasks: 1 })).toBe('1 task late');
    expect(lateText({ lateTasks: 0 })).toBe('');
  });

  it("shows money only for the jobs the server gave figures for", async () => {
    api.getPropertyJobs.mockResolvedValue({ open: [
      { id: 'j1', name: 'Austin Phase 2', jobType: 'project', percentComplete: 42, health: { state: 'on_track' } },
      { id: 'j2', name: 'Gate Repair', jobType: 'work_order', percentComplete: 0, health: { state: 'late' } },
    ], recent: [] });
    api.getJobMoneyFlags.mockResolvedValue({ flags: { j1: { actual: 120400, budget: 300000, overBudget: false } } });
    render(<PropertyJobs property={{ id: 'austin' }} variant="rail" />);
    await screen.findByText(/42% complete/);
    await screen.findByText('$120,400 of $300,000 spent');
    expect(document.querySelectorAll('[data-job-spend]')).toHaveLength(1);
  });
});

describe("The property's stage, offered (Round Two)", () => {
  const offer = { propertyId: 'austin', propertyName: 'Greens Austin', stage: 'Entitlement', suggest: 'Construction' };

  it('says where the property stands', () => {
    expect(stageWords(offer)).toBe('Greens Austin is in Entitlement in Asset Management.');
    expect(stageWords({ ...offer, stage: '' })).toBe('Greens Austin has no stage in Asset Management.');
  });

  it('shows nothing when the server offers nothing', async () => {
    api.getJobPropertyStage.mockResolvedValue({ offer: null });
    render(<StageOffer jobId="j1" />);
    await waitFor(() => expect(api.getJobPropertyStage).toHaveBeenCalled());
    expect(document.querySelector('[data-stage-offer]')).toBeNull();
  });

  it('moves it only when asked, with the move the person saw', async () => {
    api.getJobPropertyStage.mockResolvedValue({ offer });
    api.decideJobPropertyStage.mockResolvedValue({ offer: null, stage: 'Construction' });
    render(<StageOffer jobId="j1" />);
    fireEvent.click(await screen.findByText('Move It to Construction'));
    await screen.findByText('Greens Austin is now in Construction.');
    expect(api.decideJobPropertyStage).toHaveBeenCalledWith('j1', { action: 'move', suggest: 'Construction', stage: 'Entitlement' });
  });
});

describe('Vehicles and heavy equipment on the job (Round Two)', () => {
  const data = { canEdit: true, canLinkFleet: false, fleetCandidates: [], fleet: [
    { linkId: 'l1', assetId: 'exc3', name: 'Excavator 3', meter: 'hours', unit: 'h', meterLabel: 'Hour Meter', reading: 1262.5, openTickets: 1 },
  ] };

  it('says the reading and the open ticket in words, and logs hours from the job', async () => {
    api.logFleetReading.mockResolvedValue({ reading: 1270 });
    const reload = vi.fn();
    render(<FleetRows project={{ id: 'pa' }} data={data} reload={reload} />);
    expect(screen.getByText(/1,262.5 hours/)).toBeTruthy();
    expect(screen.getByText(/1 open ticket/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Hours on Excavator 3'), { target: { value: '1270' } });
    fireEvent.click(screen.getByText('Log Hours'));
    // Sent with a key the server answers a resend by (12/29/2026).
    await waitFor(() => expect(api.logFleetReading).toHaveBeenCalledWith('l1', { value: 1270 }, { headers: { 'Idempotency-Key': expect.any(String) } }));
    expect(reload).toHaveBeenCalled();
  });

  it('shows nothing when no machine is on the job and none can be added', () => {
    const { container } = render(<FleetRows project={{ id: 'pa' }} data={{ fleet: [], fleetCandidates: [] }} reload={() => {}} />);
    expect(container.textContent).toBe('');
  });
});

describe("The property's new size, offered at close out (item 9)", () => {
  const offer = { propertyId: 'austin', propertyName: 'Greens Austin',
    units: { now: 1204, job: 108, suggest: 1312, how: "1,204 plus the job's 108" } };
  it('asks nothing before close out', async () => {
    render(<FactsOffer jobId="j1" />);
    await new Promise((r) => setTimeout(r, 0));
    expect(api.getJobPropertyFacts).not.toHaveBeenCalled();
  });
  it('offers the figure, the person may change it, Save sends what they typed', async () => {
    api.getJobPropertyFacts.mockResolvedValue({ offer });
    api.decideJobPropertyFacts.mockResolvedValue({ offer: null });
    const { container } = render(<FactsOffer jobId="j1" closedOut />);
    const box = await screen.findByLabelText('Units');
    expect(box.value).toBe('1,312');
    expect(container.textContent).toContain("Units 1,204 to");
    expect(container.textContent).toContain("1,204 plus the job's 108");
    expect(screen.queryByLabelText('Square Feet')).toBeNull();
    fireEvent.change(box, { target: { value: '1,300' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save to the Property' }));
    await waitFor(() => expect(api.decideJobPropertyFacts).toHaveBeenCalledWith('j1', { action: 'save', units: 1300 }));
    expect(await screen.findByRole('status')).toHaveTextContent('Greens Austin is updated in Asset Management.');
  });
});
