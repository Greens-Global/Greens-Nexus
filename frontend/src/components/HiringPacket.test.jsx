import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// Render-smoke for the hiring packet (Oct 2026): Hiring > Packets, the send
// form at Offer (review -> confirm -> send), and the packet's status on a
// candidate (HR signs first, then the new hire; filing in Egnyte).

const preview = {
  title: 'Hiring Packet - Jane Doe', company: 'Greens Test Co', templateId: 't1', templateName: 'Offer Packet',
  documents: ['Offer Packet', 'NDA.pdf'], unresolved: ['signing_bonus'], emailMessage: 'Welcome!',
  egnyteSubfolder: 'Hiring Documents', startDate: '2026-11-02', salaryText: '$96,000.00 per year',
  recipients: [{ order: 1, role: 'company', name: 'Hana', email: 'hana@x.com', isSubject: false },
               { order: 2, role: 'employee', name: 'Jane Doe', email: 'jane@gmail.com', isSubject: true }],
};
let packetSettings = [];
const sendPacket = vi.fn(() => Promise.resolve({ id: 'ev1', senderPartyId: 'p1', subjectEmail: 'jane@gmail.com' }));
const previewPacket = vi.fn(() => Promise.resolve(preview));
const events = [{
  id: 'ev1', kind: 'hire', status: 'awaiting_sender', createdAt: '2026-10-08T16:00:00Z', senderPartyId: 'p1',
  filingStatus: '', parties: [{ id: 'p1', order: 1, name: 'Hana', status: 'waiting', isSubject: false },
                              { id: 'p2', order: 2, name: 'Jane Doe', status: 'waiting', isSubject: true }],
}];
const setPacketHired = vi.fn(() => Promise.resolve({ notHired: ['contractor'] }));
vi.mock('../api', () => ({
  api: {
    setPacketHired: (...a) => setPacketHired(...a),
    getPacketCoverage: () => Promise.resolve({ unplaced: [], companies: [{ id: 'e1', name: 'Oversite', country: 'US', region: 'CA', rows: [
      { workerType: 'employee', offer: null, hire: { id: 'h1', name: 'California Employee Hiring Packet' }, promotion: null, separation: null },
      { workerType: 'contractor', offer: null, hire: null, promotion: null, separation: null }] }] }),
    getPackets: () => Promise.resolve({
      settings: packetSettings, workerTypes: ['any', 'employee', 'contractor'],
      templates: [{ id: 't1', name: 'Offer Packet', entityId: '', documents: 2,
                    roles: [{ key: 'company', label: 'Company', order: 1 }, { key: 'employee', label: 'Employee', order: 2 }] }],
      events: [{ key: 'hire', label: 'Hiring Packet', defaultSubfolder: 'Hiring Documents' },
               { key: 'promotion', label: 'Promotion Letter', defaultSubfolder: 'Promotion Documents' }],
    }),
    getEntities: () => Promise.resolve([{ id: 'e1', name: 'Greens Test Co' }]),
    hiringPacketOptions: () => Promise.resolve({ pickedId: 's1', picked: { id: 's1', templateName: 'Offer Packet', why: 'for every role' }, options: [{ id: 's1', templateName: 'Offer Packet', why: 'for every role', companyName: '' }] }),
    getSignTemplates: () => Promise.resolve([{ id: 't1', name: 'Offer Packet', entityId: '', status: 'active', roles: [{ key: 'company', label: 'Company' }, { key: 'employee', label: 'Employee' }], attachments: [{ path: 'p', name: 'Packet.pdf', pages: 3, fields: [{ id: 'm', type: 'merge', merge: 'salary' }] }], body: [] }]),
    previewHiringPacket: (...a) => previewPacket(...a),
    sendHiringPacket: (...a) => sendPacket(...a),
    getLifeEvents: () => Promise.resolve(events),
    getPeopleDirectory: () => Promise.resolve([{ email: 'max@x.com', name: 'Max' }]),
    hiringOptions: () => Promise.resolve({ roles: [{ id: 'jr-an', name: 'Analyst', department: 'Accounting' }], departments: ['Accounting', 'IT'], departmentLeads: { it: ['max@x.com'] } }),
    // Packets built from Documents (Oct 14).
    getDocTemplates: () => Promise.resolve([{ id: 'jd1', name: 'JD - Analyst', publishedVersion: 1 }]),
    packetRoleHolders: () => Promise.resolve({ hr: { email: 'hana@x.com', name: 'Hana' } }),
    getDocLetterheads: () => Promise.resolve([]),
    startHiringPacket: (...a) => startPacket(...a),
  },
}));
const startPacket = vi.fn(() => Promise.resolve({ id: 'ev9', status: 'review' }));
vi.mock('../lib/queries', () => ({ usePeopleDirectory: () => ({ data: [{ email: 'max@x.com', name: 'Max' }] }) }));
vi.mock('./ESign', () => ({ SignModal: ({ partyId }) => <div data-testid="sign-modal">{partyId}</div>, AttachmentPlacer: () => null, MERGE_FIELDS: [['salary', 'Salary']] }));

const { PacketsModal, SendHiringPacketModal, HiringPacketStatus } = await import('./HiringPacket');
const noop = () => {};

describe('PacketsModal', () => {
  it('sets up the hiring packet and the promotion letter, starting empty', async () => {
    render(<PacketsModal onClose={noop} toastOk={noop} toastErr={noop} />);
    await waitFor(() => expect(screen.getByRole('button', { name: /^Hiring Packet/ })).toBeTruthy());
    // What Each Hire Gets opens first (Neil, Oct 22): the company's place, what goes out, the gaps.
    expect(await screen.findByText('California Employee Hiring Packet')).toBeTruthy();
    expect(screen.getAllByText('Not Set Up').length).toBe(7);
    // A company that never hires contractors says so once; the row stops showing gaps.
    fireEvent.click(screen.getAllByText('Not Hired Here')[1]);
    expect(await screen.findByText('Oversite does not hire contractors - nothing to set up.')).toBeTruthy();
    expect(setPacketHired).toHaveBeenCalledWith('e1', 'contractor', false);
    expect(screen.getAllByText('Not Set Up').length).toBe(3);
    fireEvent.click(screen.getByRole('button', { name: /^Hiring Packet/ }));
    expect(screen.getByRole('button', { name: /^Promotion Letter/ })).toBeTruthy();
    expect(screen.getByText('No hiring packet for Every company yet')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Promotion Letter/ }));
    expect(screen.getByText('No promotion letter for Every company yet')).toBeTruthy();
    fireEvent.click(screen.getAllByText('Add Packet')[0]);
    await waitFor(() => expect(screen.getByLabelText('Works In')).toBeTruthy());
    // The role list loads after the form (a spinner first) - under CI load it can land a beat later.
    expect(await screen.findByLabelText('Only for this role', {}, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByLabelText('Name')).toBeTruthy();
  });

  it('Duplicate opens a new packet that starts as a copy, in the same company', async () => {
    packetSettings = [{ id: 's1', engine: 'documents', entityId: 'e1', event: 'hire', name: 'CA Employee', templateName: 'CA Employee',
      roleIds: [], roleNames: [], workerType: 'employee', country: 'US', docTemplateIds: [], documents: ['Offer'], signers: [],
      flow: [{ key: 'employee', role: 'employee', action: 'sign' }], readiness: [], signOnce: [] }];
    render(<PacketsModal onClose={noop} toastOk={noop} toastErr={noop} />);
    fireEvent.click(await screen.findByRole('button', { name: /^Hiring Packet/ }));     // the overview opens first
    await waitFor(() => expect(screen.getByText('CA Employee')).toBeTruthy());
    fireEvent.click(screen.getByTitle('Duplicate'));
    await waitFor(() => expect(screen.getByLabelText('Name').value).toBe('CA Employee (Copy)'));
    expect(screen.getByText('New Hiring Packet')).toBeTruthy();
    expect(document.getElementById('pk-company').value).toBe('e1');                // the editor's own Company box
    expect(screen.getByLabelText('Hired As').value).toBe('employee');
    packetSettings = [];
  });
});

describe('Set Up from What Each Hire Gets (Pranshu, 12/15/2026)', () => {
  it('is for the company of the row, and Copy From lists only hiring packets, by company', async () => {
    packetSettings = [
      { id: 's-hire', engine: 'documents', entityId: 'e1', event: 'hire', name: 'California Employee Hiring Packet', roleIds: [], roleNames: [],
        workerType: 'employee', country: 'US', region: 'CA', docTemplateIds: [], documents: [], signers: [], flow: [], readiness: [], signOnce: [] },
      { id: 's-promo', engine: 'documents', entityId: 'e1', event: 'promotion', name: 'Raise Letter', roleIds: [], roleNames: [],
        workerType: 'any', country: '', docTemplateIds: [], documents: [], signers: [], flow: [], readiness: [], signOnce: [] }];
    render(<PacketsModal onClose={noop} toastOk={noop} toastErr={noop} />);
    await screen.findByText('California Employee Hiring Packet');
    fireEvent.click(screen.getAllByText('Set Up')[4]);                 // Oversite - Contractors - Hiring Packet
    await waitFor(() => expect(screen.getByLabelText('Copy From')).toBeTruthy());
    expect(document.getElementById('pk-company').value).toBe('e1');    // not Every Company
    expect(screen.getByLabelText('Hired As').value).toBe('contractor');
    const pick = screen.getByLabelText('Copy From');
    expect([...pick.querySelectorAll('optgroup')].map(g => g.label)).toEqual(['Greens Test Co']);
    expect([...pick.options].map(o => o.value)).toEqual(['', 's-hire']);   // no promotion letter to copy into a hiring packet
    packetSettings = [];
  });
});

describe('PacketsModal inline', () => {
  it('is the page under Documents > Hiring Documents: the same setup, no Close, nothing fixed over the page', async () => {
    const onClose = vi.fn();
    render(<PacketsModal inline onClose={onClose} toastOk={noop} toastErr={noop} />);
    await waitFor(() => expect(screen.getByRole('button', { name: /^Hiring Packet/ })).toBeTruthy());
    // No heading on the page (Pranshu, 11/13/2026); the company picker sits in the tab row.
    expect(screen.queryByText('Hiring Documents')).toBeNull();
    expect(screen.getByLabelText('Company')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
    expect(document.querySelector('.nx-hd')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('SendHiringPacketModal', () => {
  const cand = { id: 'c1', firstName: 'Jane', lastName: 'Doe', email: 'jane@gmail.com', roleTitle: 'Analyst', roleId: 'jr-an', company: 'e1', expectedStart: '2026-11-02' };

  it('the job title is a company role; Other asks for the new role and warns it has no access yet', async () => {
    render(<SendHiringPacketModal candidate={cand} canSeePay onClose={noop} onSent={noop} toastErr={noop} />);
    await waitFor(() => expect(screen.getByText('Analyst - Accounting')).toBeTruthy());
    expect(screen.getByText('Accounting')).toBeTruthy();                       // department follows the role
    fireEvent.change(screen.getByDisplayValue('Analyst - Accounting'), { target: { value: '__other__' } });
    expect(screen.getByPlaceholderText('e.g. Leasing Coordinator')).toBeTruthy();
    expect(screen.getByText(/NO access/)).toBeTruthy();
    expect(screen.getByText('Review Packet').closest('button')).toBeDisabled();  // name + department first
  });

  // Neil, Oct 22: the supervisor is the department head, and the label says Reports To.
  it('a new role in a department defaults the supervisor to its head', async () => {
    render(<SendHiringPacketModal candidate={cand} canSeePay onClose={noop} onSent={noop} toastErr={noop} />);
    await waitFor(() => expect(screen.getByText('Analyst - Accounting')).toBeTruthy());
    expect(screen.getByText(/Reports To - the person this hire reports to/)).toBeTruthy();
    fireEvent.change(screen.getByDisplayValue('Analyst - Accounting'), { target: { value: '__other__' } });
    fireEvent.change(screen.getByDisplayValue('- pick a department -'), { target: { value: 'IT' } });
    expect(screen.getByText('Max')).toBeTruthy();
  });

  it('reviews, asks for what the template still needs, and sends only once confirmed', async () => {
    const onSent = vi.fn();
    render(<SendHiringPacketModal candidate={cand} canSeePay onClose={noop} onSent={onSent} toastErr={noop} />);
    fireEvent.click(screen.getByText('Review Packet'));
    await waitFor(() => expect(screen.getByText('Hiring Packet - Jane Doe')).toBeTruthy());
    expect(screen.getAllByText(/11\/02\/2026/).length).toBeGreaterThan(0);                       // US date, no timezone shift
    expect(screen.getByText(/Human Resources > Employees > Jane Doe > Hiring Documents/)).toBeTruthy();
    const send = screen.getByText('Send Packet').closest('button');
    expect(send).toBeDisabled();                                                  // missing field + no confirmation
    fireEvent.change(screen.getByText('signing bonus').parentElement.querySelector('input'), { target: { value: '$2,000' } });
    fireEvent.click(screen.getByRole('checkbox'));
    expect(send).not.toBeDisabled();
    fireEvent.click(send);
    await waitFor(() => expect(onSent).toHaveBeenCalled());
    expect(sendPacket.mock.calls[0][1].inputs.merge).toEqual({ signing_bonus: '$2,000' });
  });

  it('asks for pay as text without Pay & Benefits access', () => {
    render(<SendHiringPacketModal candidate={cand} canSeePay={false} onClose={noop} onSent={noop} toastErr={noop} />);
    expect(screen.getByPlaceholderText('e.g. $85,000 per year')).toBeTruthy();
  });
});

describe('HiringPacketStatus', () => {
  it('offers HR their signature first', async () => {
    const onSignNow = vi.fn();
    render(<HiringPacketStatus candidateId="c1" onSignNow={onSignNow} toastOk={noop} toastErr={noop} />);
    await waitFor(() => expect(screen.getByText('Awaiting Your Signature')).toBeTruthy());
    fireEvent.click(screen.getByText('Sign Now'));
    expect(onSignNow).toHaveBeenCalledWith('p1');
  });
});

describe('SendHiringPacketModal with a packet built from Documents', () => {
  it('asks for the four options and the details, then generates the documents', async () => {
    const { api } = await import('../api');
    const prev = api.hiringPacketOptions;
    api.hiringPacketOptions = () => Promise.resolve({ pickedId: 'sd', picked: { id: 'sd', engine: 'documents', templateName: 'Analyst Hiring', why: 'for Analyst' },
      options: [{ id: 'sd', engine: 'documents', templateName: 'Analyst Hiring', why: 'for Analyst', companyName: '' }] });
    const onSent = vi.fn();
    const cand = { id: 'c1', firstName: 'Jane', lastName: 'Doe', email: 'jane@gmail.com', company: 'e1', roleId: 'jr-an', expectedStart: '2026-11-02' };
    render(<SendHiringPacketModal candidate={cand} canSeePay onClose={noop} onSent={onSent} toastErr={noop} />);
    await waitFor(() => expect(screen.getByText('Generate Documents')).toBeTruthy());
    expect(screen.getByText('Start Hiring Packet - Jane Doe')).toBeTruthy();
    expect(screen.getByText('Work Days')).toBeTruthy();
    expect(screen.getByText('Job Description')).toBeTruthy();
    expect(screen.getByText('Legal First Name')).toBeTruthy();
    expect(screen.queryByText('Review Packet')).toBeNull();
    await waitFor(() => expect(screen.getByText('Generate Documents').closest('button').disabled).toBe(false));
    fireEvent.click(screen.getByText('Generate Documents'));
    await waitFor(() => expect(onSent).toHaveBeenCalled());
    expect(onSent.mock.calls[0][0].openReview).toBe(true);
    const body = startPacket.mock.calls[0][1];
    expect(body.details.first_name).toBe('Jane');
    expect(body.inputs.work_days).toEqual(['mon', 'tue', 'wed', 'thu', 'fri']);
    api.hiringPacketOptions = prev;
  });
});

describe('paperworkState', () => {
  it('says whether the hiring packet that follows the offer is done, and what it waits on', async () => {
    const { paperworkState } = await import('./HiringPacket');
    expect(paperworkState([])).toBeNull();
    expect(paperworkState([{ kind: 'hire', status: 'intake' }])).toMatchObject({ done: false, why: expect.stringMatching(/fill in their details/) });
    expect(paperworkState([{ kind: 'hire', status: 'voided' }, { kind: 'hire', status: 'completed' }])).toMatchObject({ done: true });
    expect(paperworkState([{ kind: 'offer', status: 'completed', flags: [{ code: 'packet_not_started', message: 'No hiring packet is set up' }] }]))
      .toMatchObject({ done: false, why: expect.stringMatching(/has not started/) });
  });
});
