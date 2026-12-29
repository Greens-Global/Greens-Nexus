import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// HR > Incidents (Corrective Action, Neil 12/07/2026): the list renders its
// sentence and rows, a case opens ready to issue with both ways to deliver
// it, and the manager's sheet says when a case goes to HR first. The rules
// are the server's (backend/hr_incidents.py) - these are render smoke tests.

const list = vi.fn();
const one = vi.fn();
const create = vi.fn();
const submit = vi.fn();
const noticePdf = vi.fn();
const catalog = {
  categories: [{ key: 'attendance', label: 'Attendance and Timekeeping', group: 'attendance', expect: 'Arrive on time.', needsEvidence: false },
    { key: 'coworkers', label: 'Behavior With Coworkers', group: 'conduct', expect: 'Be respectful.', needsEvidence: true }],
  items: [{ code: 'late_arrival', label: 'Late Arrival', category: 'attendance', fields: [], hold: false, holdText: '', note: '', pay: '', guidance: [], sick: false },
    { code: 'harassment', label: 'Possible Harassment', category: 'coworkers', fields: [], hold: true, holdText: 'Possible harassment - HR investigates.', note: '', pay: '', guidance: ['Write down only what you saw.'], sick: false }],
  screenQuestion: 'Did the employee mention ...?',
  protected: [{ key: 'medical', label: 'Their own illness' }],
  evidenceKinds: [{ key: 'observation', label: 'What I saw' }],
  levels: [{ key: 'coaching', label: 'Documented Coaching', notice: true, needsApproval: false, hrFirst: false, followUpDays: 30 },
    { key: 'final', label: 'Final Written Warning', notice: true, needsApproval: false, hrFirst: true, followUpDays: 90 }],
  closeDecisions: [{ key: 'no_action', label: 'No Action' }],
  labelWords: ['lazy', 'attitude'],
};
vi.mock('../api', () => ({
  api: {
    incidents: (...a) => list(...a),
    incident: (...a) => one(...a),
    incidentCatalog: () => Promise.resolve(catalog),
    incidentPeople: () => Promise.resolve([{ id: 'e1', name: 'Maria Delgado', email: 'maria@x.com', jobTitle: 'Site Manager', site: 'GS Temecula', state: 'CA', blocked: '' }]),
    incidentSuggest: () => Promise.resolve({ priors: [], suggested: 'coaching' }),
    incidentNoticePdf: (...a) => noticePdf(...a),
    incidentIssue: vi.fn(),
    incidentCreate: (...a) => create(...a),
    incidentSubmit: (...a) => submit(...a),
  },
}));
vi.mock('../components/esign/PdfDoc', () => ({ PdfDoc: () => <div>the notice pages</div> }));
vi.mock('../components/ModuleTabs', () => ({ ModuleActions: ({ children }) => <div>{children}</div> }));

const { default: IncidentsPage } = await import('./IncidentsPage');

const row = { id: 'i1', caseNo: 'INC-2026-0007', status: 'decided', queue: 'ready', state: { text: 'Documented Coaching - Ready to Issue', tone: 'warn' },
  employee: { id: 'e1', email: 'maria@x.com', name: 'Maria Delgado', jobTitle: 'Site Manager', site: 'GS Temecula' },
  incidentDate: '2026-12-04', itemLabel: 'Late Arrival', categoryLabel: 'Attendance and Timekeeping', reportedByName: 'Jordan Avery',
  reportedBy: 'jordan@x.com', level: 'coaching', levelLabel: 'Documented Coaching', followUpDate: '', late: false, updatedAt: '', mine: true, hr: false,
  waitsOnMe: 'Issue the notice' };
const theCase = {
  id: 'i1', caseNo: 'INC-2026-0007', status: 'decided', state: row.state, queue: 'ready', today: '2026-12-07',
  employee: { id: 'e1', email: 'maria@x.com', name: 'Maria Delgado', jobTitle: 'Site Manager', site: 'GS Temecula', managerName: 'Jordan Avery' },
  companyId: 'c1', jurisdiction: 'CA', reportedBy: 'jordan@x.com', reportedByName: 'Jordan Avery', incidentDate: '2026-12-04', incidentTime: '',
  discoveredDate: '2026-12-04', discussedDate: '2026-12-04', category: 'attendance', categoryLabel: 'Attendance and Timekeeping',
  itemCode: 'late_arrival', itemLabel: 'Late Arrival', items: [{ code: 'late_arrival', label: 'Late Arrival', primary: true, details: {}, detailWords: [] }],
  facts: 'Arrived at 8:47 AM for an 8:00 AM shift.', employeeAsked: true, employeeReason: 'Traffic', screenAnswer: 'no', screenNote: '',
  level: 'coaching', levelLabel: 'Documented Coaching', levelReason: '', expectations: 'Arrive on time.', followUpDate: '2027-01-06',
  submittedAt: '2026-12-07T10:00:00', late: false, outcome: '', outcomeNote: '', closedAt: '', linkedFromId: '', source: 'manual',
  evidence: [], guidance: [], payNotes: ['Pay all time worked.'], time: null,
  decision: { level: 'coaching', label: 'Documented Coaching', approvalNeeded: false, approved: true },
  notice: { id: 'n1', level: 'coaching', levelLabel: 'Documented Coaching', summary: 'On 12/04/2026, late arrival.', expectations: 'Arrive on time.',
    followUpDate: '2027-01-06', suspensionFrom: '', suspensionTo: '', issuerEmail: 'jordan@x.com', issuerName: 'Jordan Avery', delivery: '',
    issuedAt: '', meetingDate: '', signRequestId: '', signState: '', signNote: '', acknowledgedAt: '', statement: '', refused: false, refusedOn: '',
    witness: '', signedCopyUrl: '', signedCopyName: '', followUpResult: '', followUpNote: '', followUpAt: '' },
  trail: [{ at: '2026-12-07T10:00:00', by: 'jordan@x.com', byName: 'Jordan Avery', action: 'ready', to: 'decided', note: 'Documented Coaching' }],
  you: { hr: false, line: true, reporter: true, issuer: true, approver: false },
  can: { edit: false, submit: false, review: false, addEvidence: true, approve: false, editNotice: true, reopen: true, hrNote: false, issue: true,
    print: true, recordResult: false, switchToPaper: false, attachCopy: false, followUp: false, close: false, void: false, sendBack: false, hold: false, release: false },
};

describe('HR > Incidents', () => {
  beforeEach(() => {
    list.mockReset().mockResolvedValue({ rows: [row], hr: false, today: '2026-12-07' });
    one.mockReset().mockResolvedValue(theCase);
    noticePdf.mockReset().mockResolvedValue({ blob: new Blob(['x']), filename: 'n.pdf' });
  });

  it('lists the case with where it stands, in words', async () => {
    render(<IncidentsPage />);
    expect(await screen.findByText('Maria Delgado')).toBeTruthy();
    expect(screen.getByText('Documented Coaching - Ready to Issue')).toBeTruthy();
    expect(screen.getByText(/1 waiting on you/)).toBeTruthy();
    expect(screen.getByText(/1 ready to issue/)).toBeTruthy();
  });

  it('opens a case ready to issue, in Nexus Sign or on paper', async () => {
    render(<IncidentsPage />);
    fireEvent.click(await screen.findByTestId('incident-row'));
    expect(await screen.findByText('Send in Nexus Sign')).toBeTruthy();
    // The sheet leads with the person and the stage the case is at.
    expect(screen.getByRole('img', { name: /Stage: Notice Ready\. 1 of 6 done/ })).toBeTruthy();
    expect(screen.getByText(/Reports to Jordan Avery - Works in CA/)).toBeTruthy();
    expect(screen.getByText('Print for Signature')).toBeTruthy();
    expect(screen.getByText('Back to Draft')).toBeTruthy();
    expect(screen.queryByText('HR Review')).toBeNull();
    // It opens on the finished notice; the fields are one click away, and back.
    expect(await screen.findByText('the notice pages')).toBeTruthy();
    expect(screen.queryByLabelText('What is expected')).toBeNull();
    fireEvent.click(screen.getByText('Edit the Notice'));
    expect(screen.getByLabelText('What is expected')).toBeTruthy();
    expect(screen.queryByText('Send in Nexus Sign')).toBeNull();
    fireEvent.click(screen.getByText('Back to the Notice'));
    expect(screen.getByText('Send in Nexus Sign')).toBeTruthy();
  });

  // Charmi, 12/29/2026: 73 items in one list was too long.
  it('asks for the kind of issue, then what happened in it, and the expectations follow the kind', async () => {
    render(<IncidentsPage />);
    await screen.findByText('Maria Delgado');
    fireEvent.click(screen.getByTestId('incident-new'));
    const kind = await screen.findByLabelText('Kind of issue');
    expect(screen.queryByLabelText('What happened')).toBeNull();
    fireEvent.change(kind, { target: { value: 'attendance' } });
    const names = () => [...screen.getByLabelText('What happened').options].map((o) => o.textContent);
    expect(names()).toEqual(['Pick one', 'Late Arrival']);
    fireEvent.change(screen.getByLabelText('What happened'), { target: { value: 'late_arrival' } });
    await waitFor(() => expect(screen.getByLabelText('What is expected').value).toBe('Arrive on time.'));
    fireEvent.click(screen.getByText('Add a Related Item'));
    expect(screen.getByLabelText('Related item')).toBeTruthy();
    // Another kind starts over: the old item and its related one are gone.
    fireEvent.change(screen.getByLabelText('Kind of issue'), { target: { value: 'coworkers' } });
    expect(names()).toEqual(['Pick one', 'Possible Harassment']);
    expect(screen.getByLabelText('What happened').value).toBe('');
    expect(screen.queryByLabelText('Related item')).toBeNull();
  });

  it('the sheet says when a case goes to HR first', async () => {
    render(<IncidentsPage />);
    await screen.findByText('Maria Delgado');
    fireEvent.click(screen.getByTestId('incident-new'));
    await waitFor(() => expect(screen.getByText('Continue to the Notice')).toBeTruthy());
    fireEvent.click(await screen.findByLabelText('Final Written Warning', { exact: false }));
    expect(await screen.findByText('This one goes to HR first.')).toBeTruthy();
    expect(await screen.findByText('Send to HR First')).toBeTruthy();
  });

  // 12/09/2026, "it isn't pulling everybody": the picker lists only the people
  // the caller may report on and never the caller - and now says so.
  it('the picker says who it lists and that you are never on it', async () => {
    render(<IncidentsPage />);
    await screen.findByText('Maria Delgado');
    fireEvent.click(screen.getByTestId('incident-new'));
    const box = await screen.findByRole('combobox', { name: 'Employee' });
    expect(screen.getByText(/You are not on it: a report about you is written by your manager or HR/)).toBeTruthy();
    fireEvent.focus(box);
    expect(screen.getByText(/You are never on your own list/)).toBeTruthy();
    fireEvent.change(box, { target: { value: 'zzz' } });
    expect(screen.getByText(/Nobody matches\. Only the people you may report on are listed/)).toBeTruthy();
  });

  // 12/09/2026, "highlight what is missing so nobody hunts for it": a problem
  // Continue finds is marked on its own field, and the bar says which part.
  it('marks each problem on its field and clears it when the field is fixed', async () => {
    create.mockReset().mockResolvedValue({ id: 'new1', evidence: [] });
    submit.mockReset().mockRejectedValue({ status: 422, message: 'x', detail: { problems: ['Describe what you saw.', 'Pick the level.'],
      fields: [{ field: 'facts', message: 'Describe what you saw.' }, { field: 'level', message: 'Pick the level.' }] } });
    render(<IncidentsPage />);
    await screen.findByText('Maria Delgado');
    fireEvent.click(screen.getByTestId('incident-new'));
    // Continue with nobody picked: the mark is on the Employee field, and nothing is saved.
    // The button waits for the form's lists (it is disabled until they land): click it once it is live,
    // or on a loaded runner the click hits a disabled button and nothing happens.
    const go = (await screen.findByText('Continue to the Notice')).closest('button');
    await waitFor(() => expect(go.disabled).toBe(false));
    fireEvent.click(go);
    expect(await screen.findByText('Pick the employee.')).toBeTruthy();
    expect(create).not.toHaveBeenCalled();
    const box = screen.getByRole('combobox', { name: 'Employee' });
    fireEvent.focus(box);
    fireEvent.click(screen.getByRole('option', { name: /Maria Delgado/ }));
    expect(screen.queryByText('Pick the employee.')).toBeNull();
    fireEvent.click(screen.getByText('Continue to the Notice'));
    expect(await screen.findByText('Describe what you saw.')).toBeTruthy();
    expect(screen.getByText('Pick the level.')).toBeTruthy();
    expect(screen.getByText('2 things to fix before this can go on.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Facts and Evidence, 1 to fix' })).toBeTruthy();
    expect(screen.getByLabelText('Facts').closest('.nx-inc-field').className).toContain('is-bad');
    // Typing in the field takes its mark off; the other one stays.
    fireEvent.change(screen.getByLabelText('Facts'), { target: { value: 'Arrived 47 minutes late with no call.' } });
    expect(screen.queryByText('Describe what you saw.')).toBeNull();
    expect(screen.getByText('1 thing to fix before this can go on.')).toBeTruthy();
  });
});
