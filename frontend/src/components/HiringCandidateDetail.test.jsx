import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// Render-smoke for the candidate card (Neil, Oct 8): each stage offers its
// own next step and nothing from a later stage.

const rounds = [{ id: 'r1', status: 'scheduled', at: '2026-11-02T17:00:00Z', durationMin: 45,
  interviewerNames: ['Neil K'], templateName: 'Analyst' }];
const ctl = { choices: [], optionsFail: false, events: [], decision: { votes: [], decision: '', deciderName: 'Hedy Lead' } };
vi.mock('../api', () => ({
  api: {
    getCandidateHistory: () => Promise.resolve([]),
    ivList: (id) => Promise.resolve(id === 'with-round' ? rounds : []),
    getLifeEvents: () => Promise.resolve(ctl.events),
    hiringPacketOptions: () => Promise.resolve({ picked: null, options: [] }),
    offerOptions: () => (ctl.optionsFail ? Promise.reject(new Error('API error 500')) : Promise.resolve({ choices: ctl.choices })),
    candidateDecision: () => Promise.resolve(ctl.decision),
    voidLifeEvent: (...a) => voidMock(...a),
    candidateHiredAs: (...a) => hiredAsMock(...a),
  },
}));
const hiredAsMock = vi.fn(() => Promise.resolve({ id: 'c1', stage: 'hired', employeeId: 'e1', inPeople: null }));
const voidMock = vi.fn(() => Promise.resolve({}));
const confirmMock = vi.fn();
const promptMock = vi.fn();
vi.mock('../ui/dialog', () => ({ dialog: { confirm: (...a) => confirmMock(...a), prompt: (...a) => promptMock(...a), alert: vi.fn() } }));
vi.mock('./ESign', () => ({ SignModal: () => null, AttachmentPlacer: () => null, MERGE_FIELDS: [['salary', 'Salary']] }));
vi.mock('../lib/queries', () => ({ useEntities: () => ({ data: [] }) }));

const { default: CandidateDetailModal, offerSteps } = await import('./HiringCandidateDetail');
// canSkip: the caller is HR for the company (Skip To, Mark Hired By Hand - 12/16/2026).
const base = { id: 'c1', firstName: 'Jane', lastName: 'Doe', email: 'jane@gmail.com', roleTitle: 'Analyst', canSkip: true };
const noop = () => {};
const props = { onClose: noop, onStage: vi.fn(), onSchedule: vi.fn(), onOpenRoom: noop, onSendPacket: noop, onEdit: noop };
// Everything but the one next step sits under More (11/14/2026).
const openMore = () => fireEvent.click(screen.getByRole('button', { name: /More/ }));
const menuItem = (name) => screen.getByRole('menuitem', { name });

// Skip To (Pranshu, 12/16/2026): HR++ sends a candidate to any stage at once.
describe('Skip To', () => {
  const openSkip = () => fireEvent.click(screen.getByRole('button', { name: /Skip To/ }));

  it('is not there for someone who is not HR for the company, nor is Mark Hired By Hand', () => {
    render(<CandidateDetailModal {...props} candidate={{ ...base, canSkip: false, stage: 'decision' }} />);
    expect(screen.queryByRole('button', { name: /Skip To/ })).toBeNull();
    // Mark Hired By Hand was the only thing under More at Decision - so there is no More at all.
    expect(screen.queryByRole('button', { name: /More/ })).toBeNull();
    expect(screen.queryByText('Mark Hired By Hand')).toBeNull();
  });

  it('lists every other stage, and moves straight there with a note', async () => {
    const onStage = vi.fn();
    promptMock.mockResolvedValueOnce('Interviewed at the job fair');
    render(<CandidateDetailModal {...props} onStage={onStage} candidate={{ ...base, stage: 'applied' }} />);
    openSkip();
    expect(screen.getAllByRole('menuitem').map(b => b.textContent)).toEqual(['Screening', 'Interview', 'Decision', 'Offer', 'Hired']);
    fireEvent.click(menuItem('Decision'));
    await waitFor(() => expect(onStage).toHaveBeenCalledWith(expect.objectContaining({ id: 'c1' }), 'decision',
      'Interviewed at the job fair', { skip_to: true }));
  });

  it('Offer opens Make An Offer and Hired is Mark Hired By Hand', async () => {
    ctl.choices = [{ id: 'o1', name: 'Offer Letter' }];
    const onMakeOffer = vi.fn();
    const onMarkHired = vi.fn();
    render(<CandidateDetailModal {...props} onMakeOffer={onMakeOffer} onMarkHired={onMarkHired} candidate={{ ...base, stage: 'screening' }} />);
    openSkip();
    fireEvent.click(menuItem('Offer'));
    await waitFor(() => expect(onMakeOffer).toHaveBeenCalled());
    expect(confirmMock).not.toHaveBeenCalled();        // no "no interview yet" question on a skip
    openSkip();
    fireEvent.click(menuItem('Hired'));
    await waitFor(() => expect(onMarkHired).toHaveBeenCalled());
    ctl.choices = [];
  });
});

describe('CandidateDetailModal', () => {
  it('Applied: move to Screening or reject - no Interview Room', async () => {
    render(<CandidateDetailModal {...props} candidate={{ ...base, stage: 'applied' }} />);
    expect(screen.getByText('Move To Screening')).toBeTruthy();
    expect(screen.getByText('Reject')).toBeTruthy();
    expect(screen.queryByText('Interview Room')).toBeNull();
    expect(screen.queryByText('Schedule Interview')).toBeNull();
  });

  it('Screening: schedule the interview - not "move to interview"', () => {
    const onSchedule = vi.fn();
    render(<CandidateDetailModal {...props} onSchedule={onSchedule} candidate={{ ...base, stage: 'screening' }} />);
    expect(screen.queryByText(/Move To Interview/)).toBeNull();
    fireEvent.click(screen.getByText('Schedule Interview'));
    expect(onSchedule).toHaveBeenCalled();
  });

  it('Screening without an email cannot schedule and says why', () => {
    const onSchedule = vi.fn();
    const toastErr = vi.fn();
    render(<CandidateDetailModal {...props} onSchedule={onSchedule} toastErr={toastErr} candidate={{ ...base, email: '', stage: 'screening' }} />);
    fireEvent.click(screen.getByText('Schedule Interview'));
    expect(onSchedule).not.toHaveBeenCalled();
    expect(toastErr).toHaveBeenCalled();
    expect(screen.getByText(/No email yet/)).toBeTruthy();
  });

  it('Interview: shows the round with who it is with, and the room', async () => {
    render(<CandidateDetailModal {...props} candidate={{ ...base, id: 'with-round', stage: 'interview' }} />);
    await waitFor(() => expect(screen.getByText(/With Neil K/)).toBeTruthy());
    expect(screen.getByText(/Questionnaire: Analyst/)).toBeTruthy();
    openMore();
    expect(menuItem('Interview Room')).toBeTruthy();
    expect(screen.getByText('Move To Decision')).toBeTruthy();     // Neil, Oct 19: interview over, then a decision
    expect(screen.queryByText('Make Offer')).toBeNull();
  });

  it('Decision: shows each Yes / No with why and the final call; Make Offer is green, Reject red', async () => {
    ctl.decision = { deciderName: 'Hedy Lead', decision: 'hire', decisionByName: 'Hedy Lead', decisionAt: '2026-10-20T15:00:00Z',
      votes: [{ email: 'neil@x.com', name: 'Neil K', vote: 'no', note: 'No - not enough Intacct', at: '2026-10-20T14:00:00Z' },
              { email: 'head@x.com', name: 'Hedy Lead', vote: 'yes', note: 'Yes - I will train them', final: true, at: '2026-10-20T15:00:00Z' },
              { email: 'sam@x.com', name: 'Sam P', vote: '', note: '' }] };
    render(<CandidateDetailModal {...props} candidate={{ ...base, stage: 'decision', decision: 'hire' }} />);
    expect(await screen.findByText('No - not enough Intacct')).toBeTruthy();
    expect(screen.getByText('Yes - I will train them')).toBeTruthy();
    expect(screen.getByText('Waiting for their answer')).toBeTruthy();
    expect(screen.getByText('Final Call: Hire')).toBeTruthy();
    expect(screen.getByText('Make Offer').closest('button').style.background).toContain('--color-green');
    expect(screen.getByText('Reject').closest('button').style.color).toContain('--color-red');   // a quiet red word
    ctl.decision = { votes: [], decision: '', deciderName: 'Hedy Lead' };
  });

  // Neil, 12/08/2026: "built properly, but not yet set up" - say why HR has the final call, and where to fix it.
  it('Decision with no department head: says who decides instead and links to the setting', async () => {
    ctl.decision = { deciderName: 'Charmi D', decision: '', noHead: true, department: 'Operations', companyId: 'ent-1',
      votes: [{ email: 'charmi@x.com', name: 'Charmi D', vote: '', note: '', final: true }] };
    const seen = vi.fn();
    window.addEventListener('nexus:navigate', seen);
    render(<CandidateDetailModal {...props} candidate={{ ...base, stage: 'decision' }} />);
    expect(await screen.findByText(/Operations has no department head, so Charmi D makes the final call/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Set One' }));
    expect(seen.mock.calls[0][0].detail).toEqual({ view: 'admin-console', sub: 'companies:company-profile@ent-1' });
    window.removeEventListener('nexus:navigate', seen);
    ctl.decision = { votes: [], decision: '', deciderName: 'Hedy Lead' };
  });

  it('Offer: the hiring packet is the next step; another interview still possible', async () => {
    render(<CandidateDetailModal {...props} candidate={{ ...base, stage: 'offer' }} />);
    await waitFor(() => expect(screen.getByText('Send Hiring Packet').closest('button')).not.toBeDisabled());
    expect(screen.getByText('Send Hiring Packet').closest('[data-next-box]')).toBeTruthy();   // the ONE next step
    openMore();
    expect(menuItem('Another Interview')).toBeTruthy();
    expect(menuItem('Mark Hired By Hand')).toBeTruthy();
  });

  it('Decision: Mark Hired By Hand is there too - an offer made outside Nexus (Neil, 12/15/2026)', async () => {
    const onMarkHired = vi.fn();
    render(<CandidateDetailModal {...props} onMarkHired={onMarkHired} candidate={{ ...base, stage: 'decision' }} />);
    openMore();
    fireEvent.click(menuItem('Mark Hired By Hand'));
    expect(onMarkHired).toHaveBeenCalledWith(expect.objectContaining({ stage: 'decision' }));
  });

  // 12/18/2026: Mark Hired By Hand asks Employee or Contractor - it decides their Egnyte folder.
  it('Mark Hired By Hand asks Employee or Contractor first and sends it with the hire', async () => {
    const onStage = vi.fn();
    confirmMock.mockReset().mockResolvedValueOnce('extra');          // Contractor
    promptMock.mockReset().mockResolvedValueOnce('Signed on paper');
    render(<CandidateDetailModal {...props} onStage={onStage} candidate={{ ...base, stage: 'decision' }} />);
    openMore();
    fireEvent.click(menuItem('Mark Hired By Hand'));
    await waitFor(() => expect(onStage).toHaveBeenCalled());
    expect(confirmMock.mock.calls[0][1]).toMatchObject({ title: 'Employee or Contractor?', confirmText: 'Employee', extraText: 'Contractor' });
    expect(onStage).toHaveBeenCalledWith(expect.objectContaining({ id: 'c1' }), 'hired', 'Signed on paper', { worker_type: 'contractor' });
  });

  it('Mark Hired By Hand stops when the Employee or Contractor question is cancelled', async () => {
    const onStage = vi.fn();
    confirmMock.mockReset().mockResolvedValueOnce(false);
    promptMock.mockReset();
    render(<CandidateDetailModal {...props} onStage={onStage} candidate={{ ...base, stage: 'decision' }} />);
    openMore();
    fireEvent.click(menuItem('Mark Hired By Hand'));
    await waitFor(() => expect(confirmMock).toHaveBeenCalled());
    expect(promptMock).not.toHaveBeenCalled();
    expect(onStage).not.toHaveBeenCalled();
  });

  it('a skipped interview is drawn skipped on the stage bar - no words that run into the next stage (11/14/2026)', () => {
    const { baseElement } = render(<CandidateDetailModal {...props} candidate={{ ...base, stage: 'decision', interviewSkippedBy: 'hr@greensglobal.com' }} />);
    const step = baseElement.querySelector('li[data-stage="interview"]');
    expect(step.getAttribute('data-state')).toBe('skipped');
    expect(step.getAttribute('aria-label')).toBe('Interview - skipped');
    expect(step.textContent).toBe('Interview');
    expect(baseElement.querySelector('[data-seg="skipped"]')).toBeTruthy();       // the phone's track too
    expect(screen.queryByText(/\(Skipped\)/)).toBeNull();
  });

  it('Rejected: reopen', () => {
    const onStage = vi.fn();
    render(<CandidateDetailModal {...props} onStage={onStage} candidate={{ ...base, stage: 'rejected' }} />);
    fireEvent.click(screen.getByText('Reopen'));
    expect(onStage).toHaveBeenCalledWith(expect.anything(), 'applied', 'Reopened');
  });
});


// The offer comes first (Pranshu, Oct 15 2026).
describe('Make Offer and the offer progress', () => {
  const reset = (over = {}) => { Object.assign(ctl, { choices: [], optionsFail: false, events: [] }, over); confirmMock.mockReset(); };

  it('with no offer letter set up, says so instead of moving the stage', async () => {
    reset({ choices: [] });
    confirmMock.mockResolvedValueOnce(true).mockResolvedValueOnce(false);   // "no interview yet - continue", then the set-up prompt
    const onStage = vi.fn(), onMakeOffer = vi.fn();
    render(<CandidateDetailModal {...props} onStage={onStage} onMakeOffer={onMakeOffer} candidate={{ ...base, stage: 'decision', decision: 'hire' }} />);
    fireEvent.click(await screen.findByText('Set Up Offer Letter'));
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(2));
    expect(confirmMock.mock.calls[1][1]).toMatchObject({ title: 'Set Up an Offer Letter First', confirmText: 'Open Hiring Documents' });
    expect(onStage).not.toHaveBeenCalled();
    expect(onMakeOffer).not.toHaveBeenCalled();
  });

  it('with an offer letter, opens Make An Offer', async () => {
    reset({ choices: [{ id: 'o1', name: 'Offer Letter' }] });
    confirmMock.mockResolvedValue(true);
    const onStage = vi.fn(), onMakeOffer = vi.fn();
    render(<CandidateDetailModal {...props} onStage={onStage} onMakeOffer={onMakeOffer} candidate={{ ...base, stage: 'decision', decision: 'hire' }} />);
    fireEvent.click(await screen.findByText('Make Offer'));
    await waitFor(() => expect(onMakeOffer).toHaveBeenCalled());
    expect(onStage).not.toHaveBeenCalled();
  });

  it('a failed check is an error, never a silent move', async () => {
    reset({ optionsFail: true });
    confirmMock.mockResolvedValue(true);
    const onStage = vi.fn(), onMakeOffer = vi.fn(), toastErr = vi.fn();
    render(<CandidateDetailModal {...props} onStage={onStage} onMakeOffer={onMakeOffer} toastErr={toastErr} candidate={{ ...base, stage: 'decision', decision: 'hire' }} />);
    fireEvent.click(await screen.findByText('Make Offer'));
    await waitFor(() => expect(toastErr).toHaveBeenCalledWith('Could not check the offer letters for this company - try again.'));
    expect(onStage).not.toHaveBeenCalled();
    expect(onMakeOffer).not.toHaveBeenCalled();
  });

  it('Offer stage: an offer sent before Oct 22 still shows HR, and Send Hiring Packet waits for the candidate', async () => {
    reset({ choices: [{ id: 'o1', name: 'Offer Letter' }], events: [{
      id: 'e1', kind: 'offer', status: 'sent', createdAt: '2026-10-15T10:00:00Z', verifiedAt: '2026-10-15T10:05:00Z', flags: [],
      parties: [{ id: 'p1', name: 'Charmi Desai', isSubject: false, signedAt: '2026-10-15T10:10:00Z', order: 1 },
        { id: 'p2', name: 'Jane Doe', isSubject: true, signedAt: '', order: 2 }] }] });
    render(<CandidateDetailModal {...props} onMakeOffer={vi.fn()} candidate={{ ...base, stage: 'offer' }} />);
    const list = await screen.findByRole('list', { name: 'Hiring progress' });
    expect(list.querySelector('[data-step="verified"]')).toBeNull();                  // no "Checked by HR" line (12/09/2026)
    expect(list.querySelector('[data-step="prepared"]').textContent).toContain('Offer letter created and sent');
    expect(list.querySelector('[data-step="company"]').textContent).toContain('Signed by Charmi Desai');
    expect(list.querySelector('[data-step="candidate"]').textContent).toContain('Waiting for Jane to sign');
    expect(list.querySelector('[data-step="packet"]').hasAttribute('data-done')).toBe(false);
    // Where it stands is marked in the list and said at the top of the card (Neil, 12/18/2026).
    expect(list.querySelector('[data-now]').getAttribute('data-step')).toBe('candidate');
    expect(document.querySelector('[data-now-line]').textContent).toBe('Now: Waiting for Jane to sign (no login)');
    openMore();
    const send = menuItem('Send Hiring Packet');
    expect(send.disabled).toBe(true);
    expect(send.getAttribute('title')).toMatch(/once Jane has signed/);
  });

  it('Offer stage with no offer letter: says so, links to set one up, and the packet stays closed', async () => {
    reset({ choices: [] });
    render(<CandidateDetailModal {...props} onMakeOffer={vi.fn()} candidate={{ ...base, stage: 'offer' }} />);
    expect(await screen.findByText(/No offer letter is set up for/)).toBeTruthy();
    expect(screen.getByText('Set Up Offer Letter')).toBeTruthy();
    expect(screen.queryByText('Make Offer')).toBeNull();
    openMore();
    expect(menuItem('Send Hiring Packet').disabled).toBe(true);
  });
});

describe('offerSteps', () => {
  it('a new offer is signed by the candidate only - no company step (Neil, Oct 22 2026)', async () => {
    const { offerSteps } = await import('./HiringCandidateDetail');
    const st = offerSteps([{ kind: 'offer', status: 'sent', createdAt: 'x', verifiedAt: 'y', flags: [],
      parties: [{ isSubject: true, signedAt: '', name: 'Jane', order: 1, partyRole: 'signer' },
        { isSubject: false, signedAt: '', name: 'Max', order: 2, partyRole: 'cc' }] }], 'Jane');
    // No "Checked by HR" line, and the packet is two lines (Neil, 12/09/2026).
    expect(st.steps.map(s => s.key)).toEqual(['prepared', 'candidate', 'packet', 'packetDone', 'complete']);
    expect(st.steps.filter(s => s.done).map(s => s.key)).toEqual(['prepared']);
    expect(st.steps.map(s => s.label).join(' | ')).not.toMatch(/HR/);
    expect(st.steps.slice(-2).map(s => s.label)).toEqual(['Waiting for Jane to complete the hiring packet', 'Hiring complete']);
    expect(st.current.key).toBe('candidate');            // the step it is on now
  });

  it('an offer not sent yet says so, and never claims a check that did not happen', async () => {
    const { offerSteps } = await import('./HiringCandidateDetail');
    const st = offerSteps([{ kind: 'offer', status: 'review', createdAt: 'x', verifiedAt: '', flags: [],
      parties: [{ isSubject: true, signedAt: '', name: 'Jane', order: 1, partyRole: 'signer' }] }], 'Jane');
    expect(st.steps.slice(0, 2).map(s => [s.label, s.done])).toEqual([['Offer letter created', true], ['Not sent yet - check it and click Verify And Send', false]]);
  });

  it('the offer steps are done once both signed and the packet went out; the packet steps wait', async () => {
    const { offerSteps } = await import('./HiringCandidateDetail');
    const st = offerSteps([
      { kind: 'offer', status: 'completed', createdAt: 'x', verifiedAt: 'y', flags: [],
        parties: [{ isSubject: false, signedAt: 'a', name: 'HR' }, { isSubject: true, signedAt: 'b', name: 'Jane' }] },
      { kind: 'hire', status: 'intake', createdAt: 'z' },
    ], 'Jane');
    expect(st.steps.filter(s => s.done).map(s => s.key)).toEqual(['prepared', 'candidate', 'company', 'packet']);
    expect(st.steps.find(s => s.key === 'packetDone').label).toBe('Waiting for Jane to complete the hiring packet');
  });

  it('a finished hiring packet turns every step green, the countersign included', async () => {
    const { offerSteps } = await import('./HiringCandidateDetail');
    const st = offerSteps([
      { kind: 'offer', status: 'completed', createdAt: 'x', verifiedAt: 'y', flags: [], parties: [{ isSubject: true, signedAt: 'b', name: 'Jane' }] },
      { kind: 'hire', status: 'completed', createdAt: 'z', completedAt: 'w',
        parties: [{ isSubject: true, signedAt: 'c', name: 'Jane' }, { isSubject: false, signedAt: 'd', name: 'HR', partyRole: 'countersigner' }] },
    ], 'Jane');
    expect(st.steps.every(s => s.done)).toBe(true);
    expect(st.steps.slice(-2).map(s => s.label)).toEqual(['Hiring packet completed by Jane', 'Hiring complete']);
  });

  it('a hiring packet signed on paper turns every step green and says so', async () => {
    const { offerSteps } = await import('./HiringCandidateDetail');
    const st = offerSteps([
      { kind: 'offer', status: 'completed', createdAt: 'x', verifiedAt: 'y', flags: [], parties: [{ isSubject: true, signedAt: 'b', name: 'Jane' }] },
      { kind: 'hire', status: 'completed', createdAt: 'z', completedAt: 'w', parties: [], inputs: { paper_path: 'paper/e1/scan.pdf' } },
    ], 'Jane');
    expect(st.steps.every(s => s.done)).toBe(true);
    expect(st.steps.find(s => s.key === 'packetDone').label).toBe('Hiring packet completed on paper by Jane');
  });

  it('a packet that could not start is shown as a problem, with why', async () => {
    const { offerSteps } = await import('./HiringCandidateDetail');
    const st = offerSteps([{ kind: 'offer', status: 'completed', verifiedAt: 'y', parties: [],
      flags: [{ code: 'packet_not_started', message: 'No hiring packet is set up.' }] }], 'Jane');
    const packet = st.steps.find(s => s.key === 'packet');
    expect(packet.error).toBe(true);
    expect(packet.label).toContain('No hiring packet is set up.');
  });
});

// The hiring fixes of 11/14/2026.
describe('Hiring fixes', () => {
  const reset = (over = {}) => { Object.assign(ctl, { choices: [{ id: 'o1', name: 'Offer Letter' }], optionsFail: false, events: [] }, over); };

  it('Offer with the letter out: Reject, Another Interview and Mark Hired By Hand say to void it first, and Void is right there', async () => {
    reset({ events: [{ id: 'e1', kind: 'offer', status: 'sent', createdAt: '2026-11-10T10:00:00Z', verifiedAt: '2026-11-10T10:05:00Z', flags: [],
      parties: [{ id: 'p2', name: 'Jane Doe', isSubject: true, signedAt: '', order: 1 }] }] });
    render(<CandidateDetailModal {...props} onMakeOffer={vi.fn()} candidate={{ ...base, stage: 'offer' }} />);
    const voidBtn = await screen.findByRole('button', { name: /Void Offer Letter/ });
    expect(voidBtn).toBeTruthy();
    const rej = screen.getByText('Reject').closest('button');
    expect(rej.disabled).toBe(true);
    expect(rej.getAttribute('title')).toBe('Void the offer letter first');
    openMore();
    for (const label of ['Another Interview', 'Mark Hired By Hand']) {
      expect(menuItem(label).disabled).toBe(true);
      expect(menuItem(label).getAttribute('title')).toBe('Void the offer letter first');
    }
  });

  it('Offer with nothing out: Reject and Another Interview work and there is no Void', async () => {
    reset();
    render(<CandidateDetailModal {...props} onMakeOffer={vi.fn()} candidate={{ ...base, stage: 'offer' }} />);
    await waitFor(() => expect(screen.getByText('Make Offer')).toBeTruthy());
    expect(screen.getByText('Reject').closest('button').disabled).toBe(false);
    openMore();
    expect(menuItem('Another Interview').disabled).toBe(false);
    expect(screen.queryByRole('button', { name: /Void Offer Letter/ })).toBeNull();
  });

  it('a round still booked on a rejected card can be canceled, never rescheduled', async () => {
    reset();
    render(<CandidateDetailModal {...props} candidate={{ ...base, id: 'with-round', stage: 'rejected' }} />);
    fireEvent.click(await screen.findByRole('tab', { name: /Interviews/ }));
    await waitFor(() => expect(screen.getByText('Cancel')).toBeTruthy());
    expect(screen.queryByText('Reschedule')).toBeNull();
  });

  // Neil, 12/08/2026: editable "at any stage" - up to Offer (Pranshu).
  it('through Decision, Edit opens the whole record', () => {
    reset();
    const onEdit = vi.fn();
    render(<CandidateDetailModal {...props} onEdit={onEdit} candidate={{ ...base, stage: 'decision' }} />);
    fireEvent.click(screen.getByText('Edit'));
    expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ id: 'c1' }), { emailOnly: false });
  });

  it('in Decision, Another Round stands in the footer, not under More', () => {
    reset();
    const onSchedule = vi.fn();
    render(<CandidateDetailModal {...props} onSchedule={onSchedule} candidate={{ ...base, stage: 'decision' }} />);
    fireEvent.click(screen.getByRole('button', { name: /Another Round/ }));
    expect(onSchedule).toHaveBeenCalled();
  });

  it('from Offer on, Edit opens the email alone', () => {
    reset();
    const onEdit = vi.fn();
    render(<CandidateDetailModal {...props} onEdit={onEdit} candidate={{ ...base, stage: 'offer' }} />);
    fireEvent.click(screen.getByText('Edit Email'));
    expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ id: 'c1' }), { emailOnly: true });
  });

  it('Hired: Open In People opens the new employee', () => {
    reset();
    const onOpenPerson = vi.fn();
    render(<CandidateDetailModal {...props} onOpenPerson={onOpenPerson} candidate={{ ...base, stage: 'hired', employeeId: 'emp-9' }} />);
    fireEvent.click(screen.getByText('Open In People'));
    expect(onOpenPerson).toHaveBeenCalledWith(expect.objectContaining({ employeeId: 'emp-9' }));
  });
});

describe('The card as a sheet (11/14/2026)', () => {
  it('one next step per stage, in the Next box', async () => {
    for (const stage of ['applied', 'screening', 'interview', 'decision', 'rejected']) {
      const { baseElement, unmount } = render(<CandidateDetailModal {...props} candidate={{ ...base, stage }} />);
      const box = baseElement.querySelector('[data-next-box]');
      expect(box.querySelectorAll('[data-next-action]').length).toBe(1);
      unmount();
    }
  });

  it('Reject asks for the reason, the same as dropping the card on Rejected', async () => {
    promptMock.mockReset().mockResolvedValueOnce('Took another offer');
    const onStage = vi.fn();
    render(<CandidateDetailModal {...props} onStage={onStage} candidate={{ ...base, stage: 'screening' }} />);
    fireEvent.click(screen.getByText('Reject'));
    await waitFor(() => expect(onStage).toHaveBeenCalledWith(expect.objectContaining({ id: 'c1' }), 'rejected', 'Took another offer'));
    expect(promptMock.mock.calls[0][1]).toMatchObject({ title: 'Reject', confirmText: 'Reject' });
  });

  it('a Reject canceled at the reason does nothing', async () => {
    promptMock.mockReset().mockResolvedValueOnce(null);
    const onStage = vi.fn();
    render(<CandidateDetailModal {...props} onStage={onStage} candidate={{ ...base, stage: 'applied' }} />);
    fireEvent.click(screen.getByText('Reject'));
    await waitFor(() => expect(promptMock).toHaveBeenCalled());
    expect(onStage).not.toHaveBeenCalled();
  });

  it('opens as a dialog named for the candidate', () => {
    render(<CandidateDetailModal {...props} candidate={{ ...base, stage: 'applied' }} />);
    expect(screen.getByRole('dialog', { name: 'Jane Doe' })).toBeTruthy();
  });
});

// Already in People, added there some other way (Neil, 12/28/2026).
describe('a candidate who is already in People', () => {
  const here = { ...base, stage: 'decision', inPeople: { id: 'e1', name: 'Jane Doe', employeeCode: 'GG-050', startDate: '2026-12-14' } };

  it('says so, and HR marks them hired onto that record', async () => {
    const onUpdated = vi.fn();
    render(<CandidateDetailModal {...props} onUpdated={onUpdated} candidate={here} />);
    expect(screen.getByText('Jane Doe is already in People')).toBeTruthy();
    expect(screen.getByText(/GG-050, start date 12\/14\/2026/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Make Offer/ })).toBeNull();
    confirmMock.mockResolvedValueOnce(true);
    fireEvent.click(screen.getByRole('button', { name: /Mark Hired/ }));      // no press behind it: the ordinary confirm
    await waitFor(() => expect(hiredAsMock).toHaveBeenCalledWith('c1', 'e1'));
    await waitFor(() => expect(onUpdated).toHaveBeenCalledWith(expect.objectContaining({ stage: 'hired' })));
  });

  it('someone who is not HR for the company reads it, with no button', () => {
    render(<CandidateDetailModal {...props} candidate={{ ...here, canSkip: false }} />);
    expect(screen.getByText(/HR can mark them hired to close this card/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Mark Hired/ })).toBeNull();
  });
});

// The second list of the 12/28/2026 hiring review.
describe('the card says and keeps what is true', () => {
  const type = (text) => fireEvent.change(screen.getByLabelText('Add a note'), { target: { value: text } });

  it('a note stays in the box when the move is refused, and goes when it is not', async () => {
    const onStage = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    render(<CandidateDetailModal {...props} onStage={onStage} candidate={{ ...base, stage: 'applied' }} />);
    type('Strong on ops');
    fireEvent.click(screen.getByRole('button', { name: /Move To Screening/ }));
    await waitFor(() => expect(onStage).toHaveBeenCalledTimes(1));
    expect(screen.getByLabelText('Add a note').value).toBe('Strong on ops');
    fireEvent.click(screen.getByRole('button', { name: /Move To Screening/ }));
    await waitFor(() => expect(screen.getByLabelText('Add a note').value).toBe(''));
    expect(onStage.mock.calls[1].slice(1)).toEqual(['screening', 'Strong on ops']);
  });

  it('a People viewer reads it and adds notes, with nothing the server would refuse', () => {
    render(<CandidateDetailModal {...props} candidate={{ ...base, canSkip: false, canEdit: false, stage: 'decision' }} onMakeOffer={noop} />);
    for (const name of [/Reject/, /Make Offer/, /Another Round/, /^Edit/, /More/, /Skip To/, /Upload/]) expect(screen.queryByRole('button', { name })).toBeNull();
    expect(screen.getByLabelText('Add a note')).toBeTruthy();
  });

  it('a hiring packet that ended is said, with the way to start it again', () => {
    const offer = { kind: 'offer', status: 'completed', parties: [{ isSubject: true, signedAt: '2026-12-17T20:10:00Z' }] };
    const now = (status) => offerSteps([{ kind: 'hire', status, parties: [] }, offer], 'Ann').current.label;
    expect(now('expired')).toBe('The hiring packet expired - click Start Hiring Packet Again');
    expect(now('declined')).toBe('The hiring packet was declined - click Start Hiring Packet Again');
    expect(now('voided')).toBe('The hiring packet was voided - click Start Hiring Packet Again');
    expect(now('sent')).toBe('Waiting for Ann to complete the hiring packet');
  });
});
