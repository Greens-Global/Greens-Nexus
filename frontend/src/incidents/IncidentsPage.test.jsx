import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// HR > Incidents (Corrective Action, Neil 12/07/2026): the list renders its
// sentence and rows, a case opens ready to issue with both ways to deliver
// it, and the manager's sheet says when a case goes to HR first. The rules
// are the server's (backend/hr_incidents.py) - these are render smoke tests.

const list = vi.fn();
const one = vi.fn();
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
    incidentNoticePdf: vi.fn(),
    incidentIssue: vi.fn(),
  },
}));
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
    expect(screen.getByText('Print for Signature')).toBeTruthy();
    expect(screen.getByText('Back to Draft')).toBeTruthy();
    expect(screen.queryByText('HR Review')).toBeNull();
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
});
