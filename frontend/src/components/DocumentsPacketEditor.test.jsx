import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';

// The packet editor as four short steps (Oct 15): Who It's For -> Documents
// -> Who Signs -> Ready To Send. Problems show only when Continue is pressed,
// on the step they belong to; a saved packet opens on its checklist.

const save = vi.fn((d) => Promise.resolve({ id: 's1', ...d }));
vi.mock('../api', () => ({
  api: {
    hiringOptions: () => Promise.resolve({ roles: [], departments: ['Administration', 'IT'] }),
    packetRoleHolders: () => Promise.resolve({ hr: { email: 'charmi@x.com', name: 'Charmi Shah' } }),
    getDocLetterheads: () => Promise.resolve([]),
    saveDocumentsPacket: (...a) => save(...a),
    packetReadiness: () => Promise.resolve({ readiness: [] }),
    packetIntakePreview: () => Promise.resolve({ standard: [], form: [], hrAtOffer: [], problems: [],
      fields: [{ token: 'pan_number', label: 'PAN Number', documents: ['NDA'], fill: 'signing', editable: true }] }),
    getPeopleDirectory: () => Promise.resolve([]),
    signOnceStatus: () => Promise.resolve([{ key: 'company', roleLabel: 'HR', name: 'Charmi Shah', email: 'charmi@x.com', signed: false, isMe: true }]),
  },
}));
vi.mock('./ESign', () => ({ SignaturePad: () => null }));
const { DocumentsPacketEditor, packetCopy } = await import('./DocumentsPacketEditor');

const catalog = {
  docTemplates: [{ id: 't1', name: 'Contractor Agreement', publishedVersion: 1, signs: ['company', 'employee'],
                   variables: [{ token: 'pan_number', label: 'PAN Number', type: 'text' }] },
                 { id: 't-ca', name: 'Administration CA', publishedVersion: 1, signs: ['employee'], variables: [],
                   personQuestions: ['Bank Name'], hrQuestions: [] }],
  flowRoles: [{ key: 'hr', label: 'HR' }, { key: 'employee', label: 'The Person' }],
  verifyRoles: [{ key: 'hr', label: 'HR' }],
  actions: [{ key: 'sign', label: 'Signs' }, { key: 'copy', label: 'Gets A Copy' }],
  countries: ['US', 'IN'],
};
const packet = { id: 's1', engine: 'documents', name: 'Admin Associate - India', docTemplateIds: ['t1'], country: 'IN', workerType: 'contractor',
  flow: [{ key: 'company', role: 'hr', action: 'sign', once: true }, { key: 'employee', role: 'employee', action: 'sign' }],
  verifyRole: 'hr', detailsForm: [],
  readiness: [{ key: 'payPrints', ok: false, severity: 'warn', label: 'Pay Shows In A Document', detail: 'Not printed anywhere.',
                fix: { kind: 'template', templateId: 't1' } }] };
const props = { event: 'hire', eventLabel: 'Hiring Packet', companyId: 'co', companyName: 'Greens India', catalog, onClose: () => {}, onSaved: () => {}, toastErr: () => {} };

describe('DocumentsPacketEditor', () => {
  it('a saved packet opens on Ready To Send; the form builds from what the documents need; Signs Once stays', async () => {
    render(<DocumentsPacketEditor {...props} packet={packet} />);
    expect(screen.getByText('Ready To Send?')).toBeTruthy();                   // the checklist, first thing
    expect(screen.getByText('1 Warning')).toBeTruthy();
    expect(screen.getByText('Pay Shows In A Document')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: /Documents/ }));
    // Every field the documents print, and who fills it - picked here, for this packet (Nov 3 2026).
    await waitFor(() => expect(screen.getByLabelText('PAN Number: Intake Form')).toBeTruthy());
    fireEvent.click(screen.getByLabelText('PAN Number: Intake Form'));            // ticked: asked on the intake form
    fireEvent.click(screen.getByText('Add Field'));
    fireEvent.change(screen.getAllByLabelText('Field label')[0], { target: { value: 'IFSC Code' } });
    expect(screen.getByText('{{ifsc_code}}')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: /Who Signs/ }));
    expect(screen.getAllByRole('checkbox').some(c => c.checked)).toBe(true);           // Signs Once ticked
    await waitFor(() => expect(screen.getByText('Sign Once', { selector: 'button' })).toBeTruthy());
    fireEvent.click(screen.getByText('Save Packet'));
    await waitFor(() => expect(save).toHaveBeenCalled());
    const body = save.mock.calls[0][0];
    expect(body.flow[0]).toEqual({ key: 'company', role: 'hr', action: 'sign', once: true });
    expect(body.details_form.map(f => [f.key, f.label])).toEqual([['', 'IFSC Code']]);
    expect(body.field_sources).toMatchObject({ pan_number: { source: 'person' } });
    expect(screen.getByText('Ready To Send?')).toBeTruthy();                   // back on the checklist after saving
  });

  it('a refused save says why beside Save, outside the scrolling list', async () => {
    save.mockRejectedValueOnce(new Error('HR is set to sign, but nothing needs it.'));
    render(<DocumentsPacketEditor {...props} packet={packet} />);
    fireEvent.click(screen.getByRole('tab', { name: /Documents/ }));
    fireEvent.click(screen.getByText('Save Packet'));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('HR is set to sign');
    expect(alert.nextElementSibling.textContent).toContain('Save Packet');
    fireEvent.click(screen.getByText('Save Packet'));                         // saved this time: the reason goes
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('a signing step is named by the role picked for it', async () => {
    save.mockClear();
    const cat = { ...catalog, flowRoles: [...catalog.flowRoles, { key: 'it', label: 'IT' }] };
    const flow = [{ key: 'employee', role: 'employee', action: 'sign' }, { key: 'copy', role: 'hr', action: 'sign' }];
    render(<DocumentsPacketEditor {...props} catalog={cat} packet={{ ...packet, docTemplateIds: ['t-ca'], flow }} />);
    fireEvent.click(screen.getByRole('tab', { name: /Who Signs/ }));
    expect(screen.queryByText('Copy')).toBeNull();                             // an old "copy" step reads HR too
    expect(screen.getByText('HR', { selector: 'div' })).toBeTruthy();
    fireEvent.change(screen.getAllByLabelText('Role')[1], { target: { value: 'it' } });
    expect(screen.getByText('IT', { selector: 'div' })).toBeTruthy();
    fireEvent.click(screen.getByText(/Add Someone/));
    fireEvent.click(screen.getByText('Save Packet'));
    await waitFor(() => expect(save).toHaveBeenCalled());
    expect(save.mock.calls[0][0].flow.map(s => s.key).sort()).toEqual(['employee', 'hr', 'it']);
  });

  it('a new packet walks the steps, says what is missing only on Continue, and saves the team document', async () => {
    save.mockClear();
    render(<DocumentsPacketEditor {...props} packet={null} />);
    expect(screen.queryByText('Give the packet a name.')).toBeNull();          // nothing nags before you type
    expect(screen.queryByText('Ready To Send?')).toBeNull();
    fireEvent.click(screen.getByText('Continue'));
    expect(screen.getByText('Give the packet a name.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'India Contractor Hire' } });
    fireEvent.change(screen.getByLabelText('Hired As'), { target: { value: 'contractor' } });
    fireEvent.change(screen.getByLabelText('Works In'), { target: { value: 'IN' } });
    fireEvent.click(screen.getByText('Continue'));
    expect(screen.getByText('Which documents go out?')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Pick a template to add'), { target: { value: 't1' } });
    fireEvent.click(screen.getByText('Add Document'));
    fireEvent.click(screen.getByText('Add For A Team Or Role'));
    fireEvent.change(screen.getByLabelText('Which team'), { target: { value: 'Administration' } });
    fireEvent.change(screen.getByLabelText('Add a document for this team or role'), { target: { value: 't-ca' } });
    expect(screen.getAllByText('Administration CA').length).toBeGreaterThan(0);
    fireEvent.click(screen.getByText('Continue'));
    expect(screen.getByText('Who signs, and who checks?')).toBeTruthy();
    expect(screen.getByText('HR', { selector: 'div' })).toBeTruthy();          // a step per signature spot, named by its role
    fireEvent.click(screen.getByText('Save Packet'));
    await waitFor(() => expect(save).toHaveBeenCalled());
    expect(save.mock.calls[0][0]).toMatchObject({ name: 'India Contractor Hire', worker_type: 'contractor', country: 'IN',
      doc_template_ids: ['t1'], extra_docs: [{ match: 'department', value: 'Administration', templateIds: ['t-ca'] }] });
  });

  it('Copy From starts a new packet as a copy of another; the company and role can change before saving', async () => {
    save.mockClear();
    const src = { ...packet, id: 's-ca', event: 'hire', entityId: 'co-ca', name: 'CA Employee', roleIds: ['jr-ca'], roleNames: ['Analyst'],
      workerType: 'employee', country: 'US', egnyteSubfolder: 'Hiring', detailsForm: [{ key: 'bank', label: 'Bank Name', type: 'text' }],
      signOnce: [{ key: 'company', signed: true }] };
    const companies = [{ id: 'co', name: 'Greens India' }, { id: 'co-ca', name: 'Greens California' }];
    render(<DocumentsPacketEditor {...props} packet={null} companies={companies}
      catalog={{ ...catalog, settings: [src], events: [{ key: 'hire', label: 'Hiring Packet' }] }} />);
    await waitFor(() => expect(screen.getByLabelText('Only for this role')).toBeTruthy());
    const pick = screen.getByLabelText('Copy From');
    expect(screen.getByText('CA Employee - Analyst - Employees - United States')).toBeTruthy();
    expect(pick.querySelector('optgroup').label).toBe('Greens California');      // grouped by company (12/15/2026)
    fireEvent.change(pick, { target: { value: 's-ca' } });
    expect(screen.getByLabelText('Name').value).toBe('CA Employee (Copy)');
    expect(screen.getByLabelText('Only for this role').value).toBe('');        // Greens India has no Analyst role
    fireEvent.change(screen.getByLabelText('Hired As'), { target: { value: 'contractor' } });
    fireEvent.change(screen.getByLabelText('Company'), { target: { value: 'co-ca' } });
    fireEvent.click(screen.getByText('Continue'));
    expect(screen.getByText('Contractor Agreement')).toBeTruthy();             // the documents came along
    fireEvent.click(screen.getByText('Continue'));
    fireEvent.click(screen.getByText('Save Packet'));
    await waitFor(() => expect(save).toHaveBeenCalled());
    // Switching who it is for renames the copy from its place - never a stale "CA Employee (Copy)" on a contractor packet.
    expect(save.mock.calls[0][0]).toMatchObject({ id: '', entity_id: 'co-ca', name: 'United States Contractor Hiring Packet', worker_type: 'contractor',
      country: 'US', doc_template_ids: ['t1'], verify_role: 'hr', egnyte_subfolder: 'Hiring',
      flow: [{ key: 'company', role: 'hr', action: 'sign', once: true }, { key: 'employee', role: 'employee', action: 'sign' }],
      details_form: [{ key: 'bank', label: 'Bank Name', type: 'text' }] });
  });

  // Pranshu, 12/15/2026: Set Up on a United States company's row, Copy From the
  // California packet - the copy is that row's paperwork, not California again.
  it('Copy From inside a Set Up keeps the row\'s place and kind of hire', async () => {
    save.mockClear();
    const src = { ...packet, id: 's-ca', event: 'hire', entityId: '', name: 'California Employee Hiring Packet', roleIds: [],
      workerType: 'employee', country: 'US', region: 'CA', detailsForm: [{ key: 'bank', label: 'Bank Name', type: 'text' }] };
    render(<DocumentsPacketEditor {...props} companyId="" packet={{ workerType: 'employee', country: 'US', region: '' }}
      catalog={{ ...catalog, settings: [src], events: [{ key: 'hire', label: 'Hiring Packet' }] }} />);
    fireEvent.change(await screen.findByLabelText('Copy From'), { target: { value: 's-ca' } });
    expect(screen.getByText(/settings, for United States\./)).toBeTruthy();
    expect(screen.getByLabelText('Name').value).toBe('United States Employee Hiring Packet');
    fireEvent.click(screen.getByText('Continue'));
    expect(screen.getByText('Contractor Agreement')).toBeTruthy();             // the documents came along
    fireEvent.click(screen.getByText('Continue'));
    fireEvent.click(screen.getByText('Save Packet'));
    await waitFor(() => expect(save).toHaveBeenCalled());
    expect(save.mock.calls[0][0]).toMatchObject({ id: '', entity_id: '', name: 'United States Employee Hiring Packet', worker_type: 'employee',
      country: 'US', region: '', doc_template_ids: ['t1'], details_form: [{ key: 'bank', label: 'Bank Name', type: 'text' }] });
  });

  it('packetCopy drops the id and the Sign Once signatures', () => {
    expect(packetCopy({ ...packet, signOnce: [{ signed: true }] })).toMatchObject({ id: '', engine: '', name: 'Admin Associate - India (Copy)', signOnce: [], docTemplateIds: ['t1'] });
  });
});

// Neil, Oct 22: a hiring packet is a place's paperwork, never "any country",
// and its name says the place until HR types one.
describe('DocumentsPacketEditor - place first', () => {
  it('a new hiring packet asks where and who before anything, and names itself from that', async () => {
    render(<DocumentsPacketEditor {...props} packet={null} />);
    fireEvent.click(screen.getByText(/Continue/));
    expect(await screen.findByText(/Pick where these hires work/)).toBeTruthy();
    expect(screen.getByText('Pick employees or contractors.')).toBeTruthy();
    const where = screen.getByLabelText('Works In');
    expect([...where.options].map(o => o.textContent)).toEqual(['Pick a place', 'United States - CA', 'United States - TX', 'India']);
    fireEvent.change(where, { target: { value: 'US-CA' } });
    fireEvent.change(screen.getByLabelText('Hired As'), { target: { value: 'employee' } });
    expect(screen.getByLabelText('Name').value).toBe('California Employee Hiring Packet');
    // The role is tucked away and off by default.
    expect(screen.getByLabelText('Only for this role').value).toBe('');
  });
});


// Federal forms (Neil, 11/02/2026): a US employee packet can carry the W-4,
// the I-9 and the Direct Deposit Authorization - one edition of each built
// into Nexus, never a template - and nothing else sees the block.
describe('DocumentsPacketEditor - federal forms', () => {
  it('a US employee packet offers the three forms and saves the ticked ones in form order', async () => {
    save.mockClear();
    const us = { ...packet, id: 's-us', name: 'CA Employee', country: 'US', region: 'CA', workerType: 'employee', federalForms: ['i9'] };
    render(<DocumentsPacketEditor {...props} packet={us} />);
    fireEvent.click(screen.getByRole('tab', { name: /Documents/ }));
    expect(screen.getByText('Federal Forms')).toBeTruthy();
    const w4 = screen.getByLabelText(/Form W-4 \(2026\)/);
    const i9 = screen.getByLabelText(/Form I-9 \(01\/20\/25\)/);
    const dd = screen.getByLabelText(/Direct Deposit Authorization/);
    expect(i9.checked).toBe(true);
    expect(w4.checked).toBe(false);
    fireEvent.click(dd);
    fireEvent.click(w4);
    fireEvent.click(screen.getByText('Save Packet'));
    await waitFor(() => expect(save).toHaveBeenCalled());
    expect(save.mock.calls[0][0].federal_forms).toEqual(['w4', 'i9', 'direct_deposit']);
  });
  it('an India contractor packet has no federal forms block', async () => {
    render(<DocumentsPacketEditor {...props} packet={packet} />);
    fireEvent.click(screen.getByRole('tab', { name: /Documents/ }));
    expect(screen.getByText('Which documents go out?')).toBeTruthy();
    expect(screen.queryByText('Federal Forms')).toBeNull();
  });
});
