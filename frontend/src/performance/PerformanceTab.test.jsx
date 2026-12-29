import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';

// Workday > Performance and People > Performance, made simple (Oct 29 2026):
// the employee page paints My Numbers, My Goals (computed status, Measured
// by Nexus, Proposed) and 1:1s; a manager's My Team lists direct reports
// with their numbers and opens one on the same page; HR's New Review Cycle is
// three fields; a phone gets one column with no sideways scroll.

const m = {
  perfMe: vi.fn(), perfGoals: vi.fn(), perfOneOnOnes: vi.fn(), perfTeam: vi.fn(), perfOneOnOne: vi.fn(),
  perfGoal: vi.fn(), getPeopleDirectory: vi.fn(), perfScorecard: vi.fn(), perfReviews: vi.fn(), perfCycles: vi.fn(),
  perfCycleCreate: vi.fn(), perfCycle: vi.fn(), perfGoalApprove: vi.fn(), perfHome: vi.fn(), perfPeople: vi.fn(), perfPeopleNumbers: vi.fn(),
  perfGoalAccept: vi.fn(), perfGoalTalk: vi.fn(), perfGoalCelebrated: vi.fn(), perfKpiOptions: vi.fn(), perfGoalCreate: vi.fn(), perfKpiGive: vi.fn(),
  perfKpiRoles: vi.fn(), perfPersonKpis: vi.fn(), perfReview: vi.fn(), perfReviewSecond: vi.fn(),
};
vi.mock('../api', () => ({ api: new Proxy({}, { get: (_t, k) => m[k] || (() => Promise.resolve({})) }), getActAsSessionId: () => '' }));
vi.mock('../ui/Confetti', () => ({ burstConfetti: () => () => {} }));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ can: () => false, myGrantedModules: new Set(), canAccessModule: () => false }) }));

const PerformanceTab = (await import('./PerformanceTab')).default;
const PerformanceAdmin = (await import('./PerformanceAdmin')).default;

const METRICS = [
  { key: 'on_time', label: 'On-Time Arrival', unit: '%', good: 'high', kind: 'rate', description: 'Shifts started on time' },
  { key: 'tasks_done', label: 'Tasks Completed', unit: '', good: 'high', kind: 'count', description: 'Tasks finished' },
];
const CTX = {
  email: 'erin@greensglobal.com', name: 'Erin Test', company: 'co', department: 'Ops',
  manager: { email: 'max@greensglobal.com', name: 'Max Test' }, reports: [], team: [], hasTeam: false,
  isHr: false, hrCompanies: [], settings: { checkinEveryDays: 14, oneOnOneReminder: true }, metrics: METRICS, maxGoals: 5,
};
const GOAL = {
  id: 'g1', level: 'personal', ownerEmail: 'erin@greensglobal.com', ownerName: 'Erin Test', title: 'Close 40 tickets',
  measure: 'number', currentValue: 12, targetValue: 40, startValue: 0, unit: 'tickets', status: 'at_risk', progress: 30,
  dueOn: '2026-12-31', canEdit: true, department: 'Ops', measuredByNexus: false, proposed: false,
};
const NEXUS_GOAL = {
  ...GOAL, id: 'g2', title: '95% on time', measuredByNexus: true, metricKey: 'on_time', metricLabel: 'On-Time Arrival',
  metricGood: 'high', unit: '%', currentValue: 92, targetValue: 95, status: 'at_risk', progress: 97, proposed: true,
};
const CARD = {
  period: { start: '2026-10-01', end: '2026-10-29', readTo: '2026-10-29' },
  metrics: [
    { key: 'on_time', label: 'On-Time Arrival', display: '92%', detail: '23 of 25 shifts on time', available: true },
    { key: 'hours', label: 'Hours vs Expected', display: '', available: false },
    { key: 'tasks_done', label: 'Tasks Completed', display: '7', detail: '7 finished', available: true },
  ],
};
const SERIES = {
  id: 's1', withName: 'Max Test', cadenceLabel: 'Weekly', status: 'active', current: true, teamsMeeting: true, side: 'report',
  managerEmail: 'max@greensglobal.com', managerName: 'Max Test', reportEmail: 'erin@greensglobal.com', reportName: 'Erin Test',
  next: { id: 'm1', at: '2099-11-02T18:00:00Z', label: '11/02/2099 at 10:00 AM' }, joinUrl: 'https://teams/x',
};

const realMatch = window.matchMedia;
function phone(on) {
  window.matchMedia = (q) => ({ matches: on && /max-width/.test(q), media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
}

beforeEach(() => {
  Object.values(m).forEach(f => f.mockReset());
  m.getPeopleDirectory.mockResolvedValue([]);
  m.perfScorecard.mockResolvedValue(CARD);
  m.perfReviews.mockResolvedValue({ mine: [], team: [] });
  m.perfHome.mockResolvedValue({ hello: 'Hello, Erin.', sentence: '', kpis: [], wins: [], reached: [], first: 'Erin' });
  m.perfPeopleNumbers.mockResolvedValue({});
  m.perfKpiOptions.mockResolvedValue({});
  m.perfKpiRoles.mockResolvedValue([]);
  m.perfPersonKpis.mockResolvedValue({ kpis: [], counts: {}, canAdd: true });
  phone(false);
});
afterEach(() => { window.matchMedia = realMatch; });

const KPIS = [
  { key: 'site:occupancy', name: 'Units Rented', from: 'Escondido, from Cubby', display: '91%', value: 91, targetText: '90%', trend: 'Up 2 points from November', status: 'met', kind: 'person' },
  { key: 'on_time', name: 'On-Time Arrival', from: 'Shifts. Time off never counts', display: '94%', value: 94, targetText: '95%', trend: '', status: 'partly', kind: 'role' },
];
const HOME = { hello: 'Good quarter so far, Erin.', sentence: 'Escondido is 91% rented.', first: 'Erin', kpis: KPIS, kpiCounts: { total: 2, measured: 2, met: 1 },
  wins: [{ id: 'kudos:1', kind: 'kudos', title: 'Thanked by Pat Test', line: '"Covered my Saturday"' }, { id: 'own:w1', kind: 'own', title: 'Fixed the gate', line: '12/01/2026', mine: true }], reached: [] };
const row = (email, name, manager, more = {}) => ({ email, name, title: 'Clerk', department: 'Ops', manager, managerName: '', goals: { total: 0 }, review: null, nextOneOnOne: null, ...more });

describe('Workday > Performance > Me (12/21/2026)', () => {
  it('opens on what went well, then goals, KPIs and Kudos the full width under them', async () => {
    m.perfMe.mockResolvedValue(CTX);
    m.perfHome.mockResolvedValue(HOME);
    m.perfGoals.mockResolvedValue([{ ...GOAL, canCheckIn: true }, NEXUS_GOAL]);
    m.perfOneOnOnes.mockResolvedValue([SERIES]);
    render(<PerformanceTab />);
    expect(await screen.findByRole('heading', { name: 'Good quarter so far, Erin.' })).toBeTruthy();
    const goals = await screen.findByRole('region', { name: 'My Goals' });
    expect(within(goals).getByText('Close 40 tickets')).toBeTruthy();
    expect(within(goals).getByText('12 of 40 tickets')).toBeTruthy();
    expect(within(goals).getAllByText(/At risk, could use a push/).length).toBe(2);          // honest, and never the red label
    expect(within(goals).getByText(/Waiting for your manager to agree/)).toBeTruthy();
    const kpis = screen.getByRole('region', { name: 'My KPIs' });
    expect(within(kpis).getByText('1 of 2 on target this month')).toBeTruthy();
    expect(within(kpis).getByText('Close')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'My Numbers' })).toBeNull();
    const wins = screen.getByRole('region', { name: 'My Wins' });
    expect(within(wins).getByText('Thanked by Pat Test')).toBeTruthy();
    expect(within(wins).getAllByRole('button', { name: /Remove/ }).length).toBe(1);          // only one they wrote
    // Neil, 12/16/2026: Kudos the full width of the page, under the score - the KPIs stand there now.
    const kudos = await screen.findByRole('region', { name: 'Kudos' });
    const after = (a, b) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(after(kpis, kudos)).toBe(true);
    expect(kudos.closest('.nx-me-cols')).toBeNull();
    fireEvent.click(within(kpis).getByRole('button', { name: 'See All My Numbers' }));
    expect(await screen.findByText('Tasks Completed')).toBeTruthy();
    expect(screen.queryByText('Hours vs Expected')).toBeNull();          // does not apply: hidden
    expect(screen.queryByRole('tab', { name: 'My Team' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Ask for a 1:1' })).toBeNull();      // they have one
    expect(screen.getByText('With Max Test')).toBeTruthy();
  });

  it('with no KPIs yet the numbers stand on the page, and nothing is praised', async () => {
    m.perfMe.mockResolvedValue(CTX);
    m.perfGoals.mockResolvedValue([]);
    m.perfOneOnOnes.mockResolvedValue([]);
    render(<PerformanceTab />);
    expect(await screen.findByText('Hello, Erin.')).toBeTruthy();
    expect(await screen.findByText(/your manager can add one with you/)).toBeTruthy();
    expect(await screen.findByText('On-Time Arrival')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'My KPIs' })).toBeNull();
    expect(screen.queryByText(/KPI scorecard/)).toBeNull();              // never a setting they cannot open
  });

  it('a goal somebody set asks: I\'m In, or Talk It Over', async () => {
    m.perfMe.mockResolvedValue(CTX);
    m.perfOneOnOnes.mockResolvedValue([]);
    m.perfGoals.mockResolvedValue([{ ...GOAL, id: 'mine', title: 'My own' }, { ...GOAL, asked: true, canAnswer: true, askedByName: 'Max Test', description: 'Tenants wait less' }]);
    m.perfGoalAccept.mockResolvedValue({});
    m.perfGoalTalk.mockResolvedValue({ onAgenda: true });
    const ok = vi.fn();
    render(<PerformanceTab toastOk={ok} />);
    expect(await screen.findByText('1 new from Max')).toBeTruthy();
    const rows = screen.getAllByRole('listitem').filter(n => n.dataset.goal);
    expect(rows[0].dataset.goal).toBe('g1');                             // it comes first
    expect(within(rows[0]).getByText('Tenants wait less')).toBeTruthy();
    fireEvent.click(within(rows[0]).getByRole('button', { name: /Talk It Over/ }));
    fireEvent.change(screen.getByLabelText(/talk about/), { target: { value: 'Is 40 fair?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(m.perfGoalTalk).toHaveBeenCalledWith('g1', 'Is 40 fair?'));
    await waitFor(() => expect(ok).toHaveBeenCalledWith('Max has it, and it is on your next 1:1.'));
    fireEvent.click(screen.getByRole('button', { name: /I'm In/ }));
    await waitFor(() => expect(m.perfGoalAccept).toHaveBeenCalledWith('g1'));
  });

  it('a goal Nexus measures says where it started', async () => {
    m.perfMe.mockResolvedValue(CTX);
    m.perfOneOnOnes.mockResolvedValue([]);
    m.perfGoals.mockResolvedValue([{ ...GOAL, measuredByNexus: true, metricKey: 'site:occupancy', metricGood: 'high', unit: '%', startValue: 91.1, currentValue: 91.1, targetValue: 93, progress: 0, status: 'on_track' }]);
    render(<PerformanceTab />);
    expect(await screen.findByText('91.1% of 93%')).toBeTruthy();
    expect(screen.getByText('On track - started at 91.1%')).toBeTruthy();
  });

  it('a goal reached is a moment, once', async () => {
    m.perfMe.mockResolvedValue(CTX);
    m.perfGoals.mockResolvedValue([]);
    m.perfOneOnOnes.mockResolvedValue([]);
    m.perfGoalCelebrated.mockResolvedValue({});
    m.perfHome.mockResolvedValue({ ...HOME, reached: [{ id: 'g9', title: 'Finish the unit audit', early: '9 days early', manager: 'Max' }] });
    render(<PerformanceTab />);
    const cardEl = await screen.findByRole('dialog', { name: 'Goal reached' });
    expect(within(cardEl).getByText('You did it, Erin.')).toBeTruthy();
    fireEvent.click(within(cardEl).getByRole('button', { name: 'Nice' }));
    await waitFor(() => expect(m.perfGoalCelebrated).toHaveBeenCalledWith('g9', ''));
    expect(screen.queryByRole('dialog', { name: 'Goal reached' })).toBeNull();
  });
});

describe('My Team (12/21/2026)', () => {
  const PRINCIPAL = { ...CTX, email: 'neil@x.com', name: 'Neil Test', manager: null, hasTeam: true, seesEveryone: true, canSetRoleKpis: true, reports: [{ email: 'val@x.com', name: 'Val Test' }] };
  const TEAM = [row('val@x.com', 'Val Test', 'neil@x.com'), row('pat@x.com', 'Pat Test', 'val@x.com', { managerName: 'Val Test', goals: { total: 2, behind: 1, proposed: 1 } }),
    row('rk@x.com', 'Raj Test', ''), row('jim@x.com', 'Jim Test', 'rk@x.com', { managerName: 'Raj Test' })];
  const open = async () => {
    m.perfMe.mockResolvedValue(PRINCIPAL);
    m.perfGoals.mockResolvedValue([]);
    m.perfOneOnOnes.mockResolvedValue([]);
    m.perfPeople.mockResolvedValue(TEAM);
    m.perfPeopleNumbers.mockResolvedValue({ 'val@x.com': { numbers: [{ key: 'tasks_done', label: 'Tasks Completed', display: '37' }], kpis: { total: 4, measured: 4, met: 3 } } });
    render(<PerformanceTab focus={{ sub: 'performance:team' }} />);
    return screen.findByRole('region', { name: 'My Team' });
  };

  it('direct reports first, their team under them, everyone else for a principal', async () => {
    const team = await open();
    expect(await within(team).findByText('1 person, 1 more on their teams')).toBeTruthy();
    expect(within(team).queryByText('Pat Test')).toBeNull();
    fireEvent.click(within(team).getByRole('button', { name: /Show Val's team, 1 person/ }));
    expect(within(team).getByText('Pat Test')).toBeTruthy();
    expect(within(team).getByRole('heading', { name: 'Everyone Else' })).toBeTruthy();
    expect(within(team).getByText('Raj Test')).toBeTruthy();
    expect(within(team).queryByText('Jim Test')).toBeNull();
    expect(await within(team).findByText('3 of 4 on target')).toBeTruthy();
    // Find anyone, and the filter with its count.
    fireEvent.change(within(team).getByLabelText('Find someone'), { target: { value: 'jim' } });
    expect(within(team).getByText(/Reports to Raj Test/)).toBeTruthy();
    fireEvent.change(within(team).getByLabelText('Find someone'), { target: { value: '' } });
    fireEvent.click(within(team).getByRole('tab', { name: 'Behind 1' }));
    expect([...team.querySelectorAll('[data-person]')].map(n => n.dataset.person)).toEqual(['pat@x.com']);
  });

  it('a manager who is not a principal sees no Everyone Else', async () => {
    m.perfMe.mockResolvedValue({ ...PRINCIPAL, seesEveryone: false });
    m.perfGoals.mockResolvedValue([]);
    m.perfOneOnOnes.mockResolvedValue([]);
    m.perfPeople.mockResolvedValue(TEAM.slice(0, 2));
    render(<PerformanceTab focus={{ sub: 'performance:team' }} />);
    expect(await screen.findByText('Val Test')).toBeTruthy();
    expect(screen.queryByText('Everyone Else')).toBeNull();
  });

  it('Add Goal on a row two levels down, measured by a KPI at a site somebody confirms', async () => {
    m.perfKpiOptions.mockResolvedValue({
      kpis: [{ key: 'site:occupancy', group: 'A Storage Site', label: 'Units Rented', unit: '%', good: 'high', from: 'Escondido, from Cubby', now: '91%', nowWord: 'today', description: '' }],
      sites: [{ id: 'f1', name: 'Escondido' }, { id: 'f2', name: 'Fairfield' }], people: [{ email: 'pat@x.com', name: 'Pat Test', site: 'f1', confirmed: false }] });
    m.perfGoalCreate.mockResolvedValue({});
    const team = await open();
    fireEvent.click(await within(team).findByRole('button', { name: /Show Val's team/ }));
    fireEvent.click(within(team).getByRole('button', { name: 'Add a goal for Pat Test' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByPlaceholderText('What should they achieve?'), { target: { value: '93% rented' } });
    fireEvent.click(await within(dialog).findByRole('radio', { name: /Units Rented/ }));
    expect(within(dialog).getByText(/check it is right/)).toBeTruthy();
    fireEvent.change(within(dialog).getByPlaceholderText('Now 91%'), { target: { value: '93' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add Goal' }));
    await waitFor(() => expect(m.perfGoalCreate).toHaveBeenCalledWith(expect.objectContaining({
      owner_email: 'pat@x.com', metric_key: 'site:occupancy', target_value: 93, kpi_sites: { 'pat@x.com': 'f1' } })));
  });

  it('opens anyone on the same page, with who they report to', async () => {
    const team = await open();
    m.perfGoals.mockResolvedValue([{ ...NEXUS_GOAL, ownerEmail: 'pat@x.com', ownerName: 'Pat Test', canApprove: true }]);
    m.perfGoalApprove.mockResolvedValue({});
    fireEvent.click(await within(team).findByRole('button', { name: /Show Val's team/ }));
    fireEvent.click(within(team).getByRole('button', { name: 'Pat Test' }));
    expect(await screen.findByText(/Reports to Val Test, who reports to you/)).toBeTruthy();
    expect(await screen.findByText("Pat's Numbers")).toBeTruthy();
    expect(await screen.findByRole('region', { name: 'KPIs' })).toBeTruthy();
    expect(screen.queryByText("Pat's Score")).toBeNull();                // no scorecard, no empty score card
    fireEvent.click(await screen.findByRole('button', { name: /Approve/ }));
    await waitFor(() => expect(m.perfGoalApprove).toHaveBeenCalledWith('g2'));
    fireEvent.click(screen.getByRole('button', { name: /My Team/ }));
    expect(await screen.findByRole('region', { name: 'My Team' })).toBeTruthy();
  });

  it('Add KPI: a whole role only where the server offers roles, a new one is named and given', async () => {
    m.perfKpiRoles.mockResolvedValue([{ id: 'r1', name: 'Site Manager I', people: 3 }]);
    m.perfKpiGive.mockResolvedValue({});
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'New' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /KPI/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(await within(dialog).findByRole('tab', { name: 'A Whole Role' }));
    fireEvent.change(within(dialog).getByLabelText('Role'), { target: { value: 'r1' } });
    fireEvent.click(await within(dialog).findByRole('radio', { name: /A New KPI/ }));
    fireEvent.change(within(dialog).getByPlaceholderText('Online Reviews Answered'), { target: { value: 'Reviews Answered' } });
    fireEvent.change(within(dialog).getByLabelText('Target'), { target: { value: '95' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add KPI' }));
    await waitFor(() => expect(m.perfKpiGive).toHaveBeenCalledWith(expect.objectContaining({ role_id: 'r1', name: 'Reviews Answered', target: 95 })));
  });
});

describe('Workday > Performance', () => {
  it('opens a 1:1 from a bell link, without private notes for the report', async () => {
    m.perfMe.mockResolvedValue(CTX);
    m.perfGoals.mockResolvedValue([]);
    m.perfOneOnOnes.mockResolvedValue([SERIES]);
    m.perfOneOnOne.mockResolvedValue({ ...SERIES, meetings: [{ id: 'm1', at: '2099-11-02T18:00:00Z', label: '11/02/2099 at 10:00 AM',
      status: 'scheduled', sharedNotes: '', agenda: [{ id: 'a1', text: 'Promotion path', byName: 'Erin Test', done: false, mine: true }], actions: [] }] });
    render(<PerformanceTab focus={{ sub: 'performance:1on1:s1' }} />);
    expect(await screen.findByText('Promotion path')).toBeTruthy();
    expect(screen.queryByText(/Private Notes/)).toBeNull();
    await waitFor(() => expect(m.perfOneOnOne).toHaveBeenCalledWith('s1'));
  });

  it('the shared notes take dictation (Oct 30 2026)', async () => {
    let rec;
    window.webkitSpeechRecognition = function SR() { rec = this; this.start = vi.fn(); this.stop = vi.fn(() => this.onend?.()); this.abort = vi.fn(); };
    try {
      m.perfMe.mockResolvedValue(CTX);
      m.perfGoals.mockResolvedValue([]);
      m.perfOneOnOnes.mockResolvedValue([SERIES]);
      m.perfOneOnOne.mockResolvedValue({ ...SERIES, meetings: [{ id: 'm1', at: '2099-11-02T18:00:00Z', label: '11/02/2099 at 10:00 AM',
        status: 'scheduled', sharedNotes: '', agenda: [], actions: [] }] });
      render(<PerformanceTab focus={{ sub: 'performance:1on1:s1' }} />);
      fireEvent.click(await screen.findByRole('button', { name: /Say the Shared Notes/ }));
      await act(async () => { rec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'wants to lead the Austin rollout' } }] }); });
      expect(screen.getByLabelText('Shared Notes').value).toBe('Wants to lead the Austin rollout');
      expect(screen.getByRole('button', { name: 'Save Notes' })).toBeTruthy();
    } finally { delete window.webkitSpeechRecognition; }
  });

  it('on a phone My Team is rows with the goals in words and no column words', async () => {
    phone(true);
    m.perfMe.mockResolvedValue({ ...CTX, hasTeam: true, reports: [{ email: 'pat@x.com', name: 'Pat Test' }] });
    m.perfGoals.mockResolvedValue([GOAL]);
    m.perfOneOnOnes.mockResolvedValue([]);
    m.perfPeople.mockResolvedValue([row('pat@x.com', 'Pat Test', CTX.email)]);
    render(<PerformanceTab />);
    expect(await screen.findByText('Close 40 tickets')).toBeTruthy();
    fireEvent.click(await screen.findByRole('tab', { name: 'My Team' }));
    expect(await screen.findByText('No goals yet')).toBeTruthy();
    expect(screen.queryByText('This Quarter')).toBeNull();
    expect(screen.getByRole('button', { name: 'Add a goal for Pat Test' })).toBeTruthy();
  });
});

describe('a review', () => {
  const REVIEW = { id: 'r1', employeeEmail: 'erin@greensglobal.com', employeeName: 'Erin Test', managerEmail: 'max@x.com', managerName: 'Max Test', stage: 'manager_review',
    cycle: { name: 'Year End', periodStart: '2026-07-01', periodEnd: '2026-12-31', selfDue: '2026-12-20', due: '2026-12-30' }, goals: [], selfAnswers: {}, secondReviews: [],
    role: {}, can: {}, wins: [{ id: '1', kind: 'goal', title: 'Unit audit', line: 'Goal reached 12/12/2026' }, { id: '2', kind: 'own', title: 'Fixed the gate', line: '12/01/2026' }] };

  it('the self review starts from their wins', async () => {
    const { ReviewModal } = await import('./Reviews');
    m.perfReview.mockResolvedValue({ ...REVIEW, stage: 'self_review', role: { employee: true }, can: { editSelf: true } });
    render(<ReviewModal reviewId="r1" onClose={() => {}} />);
    expect((await screen.findByLabelText('What went well?')).value).toBe('- Unit audit (Goal reached 12/12/2026)\n- Fixed the gate');
  });

  it('a principal picks: a second review beside the manager\'s, or write it instead', async () => {
    const { ReviewModal } = await import('./Reviews');
    m.perfReview.mockResolvedValue({ ...REVIEW, role: { principal: true }, can: { editManager: true, secondReview: true }, managerAnswers: {}, rating: '' });
    m.perfReviewSecond.mockImplementation((id, body) => Promise.resolve({ ...REVIEW, role: { principal: true }, can: { editManager: true, secondReview: true }, managerAnswers: {}, rating: '',
      secondReviews: [{ email: 'neil@x.com', name: 'Neil Test', title: 'Managing Principal', mine: true, answers: body.answers, rating: body.rating, ratingLabel: 'Exceeds', submittedAt: '2026-12-22T18:00:00Z' }] }));
    render(<ReviewModal reviewId="r1" onClose={() => {}} />);
    expect(await screen.findByText(/Max Test writes this review/)).toBeTruthy();
    expect(screen.queryByLabelText('What went well?')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Add a Second Review' }));
    fireEvent.change(screen.getByLabelText('What went well?'), { target: { value: 'Steady' } });
    fireEvent.click(screen.getByRole('tab', { name: 'Exceeds' }));
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await waitFor(() => expect(m.perfReviewSecond).toHaveBeenCalledWith('r1', { answers: { well: { text: 'Steady' } }, rating: 'exceeds', submit: true }));
    expect(await screen.findByText(/The overall rating is the manager's/)).toBeTruthy();
  });
});

describe('the goal form and the profile', () => {
  it('offers Nexus numbers for a personal goal only', async () => {
    const { GoalFormModal } = await import('./Goals');
    const ctx = { ...CTX, isHr: true, hrCompanies: [{ id: 'co', name: 'Co' }] };
    const { unmount } = render(<GoalFormModal ctx={ctx} defaults={{ level: 'company', companyId: 'co' }} onClose={() => {}} />);
    expect(screen.queryByRole('option', { name: 'On-Time Arrival' })).toBeNull();
    unmount();
    render(<GoalFormModal ctx={ctx} defaults={{}} onClose={() => {}} />);
    expect(screen.getByRole('option', { name: 'On-Time Arrival' })).toBeTruthy();
  });

  it('Restore shows only to someone who may change the goal', async () => {
    const { GoalDetailModal } = await import('./Goals');
    m.perfGoal.mockResolvedValue({ ...GOAL, archived: true, canEdit: false, canRestore: false, checkins: [] });
    const { unmount } = render(<GoalDetailModal goalId="g1" ctx={CTX} onClose={() => {}} />);
    expect(await screen.findByText('Close 40 tickets', { selector: '*' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Restore/ })).toBeNull();
    unmount();
    m.perfGoal.mockResolvedValue({ ...GOAL, archived: true, canEdit: false, canRestore: true, checkins: [] });
    render(<GoalDetailModal goalId="g1" ctx={CTX} onClose={() => {}} />);
    expect(await screen.findByRole('button', { name: /Restore/ })).toBeTruthy();
  });

  it('my own profile shows my own reviews, never a team list', async () => {
    const Section = (await import('./PersonPerformanceSection')).default;
    m.perfMe.mockResolvedValue({ ...CTX, isHr: true });
    m.perfGoals.mockResolvedValue([]);
    m.perfReviews.mockResolvedValue({ mine: [{ id: 'own', cycleName: 'My Own Review', stage: 'complete', employeeName: 'Erin Test' }],
      team: [{ id: 'other', cycleName: 'Someone Else', stage: 'complete', employeeName: 'Pat Test' }] });
    render(<Section email="erin@greensglobal.com" name="Erin Test" />);
    expect(await screen.findByText('My Own Review')).toBeTruthy();
    expect(screen.queryByText('Someone Else')).toBeNull();
  });
});

describe('People > Performance', () => {
  it('tells a non-HR person where their own goals are', async () => {
    m.perfMe.mockResolvedValue(CTX);
    render(<PerformanceAdmin />);
    expect(await screen.findByText(/for HR/)).toBeTruthy();
  });

  it('says how the goals stand in a sentence that narrows the list, and a status is a word (round 3, 12/28/2026)', async () => {
    m.perfMe.mockResolvedValue({ ...CTX, isHr: true, hrCompanies: [{ id: 'co', name: 'Perf Co' }] });
    m.perfGoals.mockResolvedValue([{ ...GOAL, id: 'p1', title: 'Fine one', status: 'on_track' }, { ...GOAL, id: 'p2', title: 'Late one', status: 'behind', proposed: true },
      { ...GOAL, id: 'p3', title: 'Other late one', status: 'behind' }]);
    m.perfCycles.mockResolvedValue([]);
    const { container } = render(<PerformanceAdmin />);
    const line = await screen.findByRole('group', { name: 'Goals' });
    // What is zero is not said; no boxed counts.
    expect(line.textContent).toBe('3 goals - 2 behind - 1 on track');
    expect(container.querySelector('.nx-perf-figs')).toBeNull();
    const everyone = screen.getByRole('region', { name: "Everyone's Goals" });
    fireEvent.click(within(line).getByRole('button', { name: '2 behind' }));
    expect(within(within(everyone).getByRole('list')).getAllByText(/one$/).map(n => n.textContent)).toEqual(['Late one', 'Other late one']);
    expect(within(everyone).getByText('Behind only')).toBeTruthy();
    fireEvent.click(within(line).getByRole('button', { name: '3 goals' }));
    expect(within(within(everyone).getByRole('list')).getAllByText(/one$/)).toHaveLength(3);
    // A goal's status is a word in its color, and Proposed is said before it - never a pill.
    const late = within(everyone).getByText('Late one').closest('[role="listitem"]');
    expect(late.querySelector('[data-goal-status="behind"]').textContent).toBe('Behind');
    expect(within(late).getByText('Proposed -')).toBeTruthy();
    expect(everyone.querySelector('.nx-label')).toBeNull();
    // Every section is a title over a hairline: no card, no icon chip.
    expect(container.querySelector('.wkc-chip')).toBeNull();
  });

  it('lists the goals, Behind first, and starts a review with three fields', async () => {
    m.perfMe.mockResolvedValue({ ...CTX, isHr: true, hrCompanies: [{ id: 'co', name: 'Perf Co' }] });
    m.perfGoals.mockResolvedValue([{ ...GOAL, id: 'c1', level: 'company', title: 'Grow 10%', status: 'on_track' },
      { ...GOAL, id: 'p1', title: 'Fine one', status: 'on_track' }, { ...GOAL, id: 'p2', title: 'Late one', status: 'behind' }]);
    m.perfCycles.mockResolvedValue([]);
    render(<PerformanceAdmin />);
    expect(await screen.findByText('Grow 10%')).toBeTruthy();
    const everyone = screen.getByRole('region', { name: "Everyone's Goals" });
    const titles = within(within(everyone).getByRole('list')).getAllByText(/one$/).map(n => n.textContent);
    expect(titles).toEqual(['Late one', 'Fine one']);
    fireEvent.click(screen.getByText('New Review Cycle'));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Name')).toBeTruthy();
    expect(within(dialog).getByText('Due Date')).toBeTruthy();
    expect(within(dialog).queryByText('Questions')).toBeNull();
    expect(within(dialog).queryByText('Departments')).toBeNull();
    expect(within(dialog).getByText(/past probation/)).toBeTruthy();
    m.perfCycleCreate.mockResolvedValue({ id: 'c9', counts: { total: 6 } });
    m.perfCycle.mockResolvedValue({ id: 'c9', name: '2026 Year-End Review', status: 'active', counts: { total: 6 }, reviews: [] });
    fireEvent.click(within(dialog).getByText('Start Review'));
    expect(await within(dialog).findByText('Pick the due date.')).toBeTruthy();
    expect(m.perfCycleCreate).not.toHaveBeenCalled();
  });
});
