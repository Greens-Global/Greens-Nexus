import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';

// Render-smoke for the candidate's details page (/intake/{token}, Oct 14):
// the form, its required fields, the thank-you after sending, and the states
// a link can be in. Never any pay.

let page = { state: 'open', company: 'Greens Test, LLC', firstName: 'Jen', lastName: 'Doe', phone: '', role: 'Analyst',
  expiresOn: '2030-10-28', fields: Object.entries({ first_name: 'Legal First Name', last_name: 'Legal Last Name', preferred_name: 'Preferred Name',
    dob: 'Date of Birth', gender: 'Gender', phone: 'Phone', street: 'Street Address 1', street2: 'Street Address 2', permanent_address: 'Permanent Address' })
    .map(([key, label]) => ({ key, label, required: ['first_name', 'last_name', 'phone', 'street'].includes(key) })) };
const submit = vi.fn(() => Promise.resolve({ ok: true }));
const hire = vi.hoisted(() => ({ upload: vi.fn(), removeFile: vi.fn(), showAnother: vi.fn(), finish: vi.fn(), editPage: vi.fn(), editSave: vi.fn() }));
vi.mock('../api', () => ({
  fetchPublicIntake: () => Promise.resolve(page),
  submitPublicIntake: (...a) => submit(...a),
  publicIntake: hire,
}));
const { default: PublicIntake, moveQuestion, stepQuestion } = await import('./PublicIntake');

beforeEach(() => sessionStorage.clear());

describe('PublicIntake', () => {
  it('asks for the details and thanks them once sent', async () => {
    render(<PublicIntake token="tok" />);
    await waitFor(() => expect(screen.getByText('Complete Your Details')).toBeTruthy());
    expect(screen.getByText('Analyst')).toBeTruthy();
    expect(screen.getByText(/10\/28\/2030/)).toBeTruthy();
    expect(screen.getByLabelText('Legal First Name').value).toBe('Jen');
    // The one phone box (Neil, 12/29/2026): the number goes out in the standard form.
    expect(screen.getByLabelText('Phone Country Code').value).toBe('+1');
    fireEvent.change(screen.getByLabelText('Phone'), { target: { value: '512-555-0100' } });
    expect(screen.getByLabelText('Phone').required).toBe(true);
    fireEvent.change(screen.getByLabelText('Street Address 1'), { target: { value: '12 Pine St' } });
    fireEvent.click(screen.getByText('Send To HR'));
    await waitFor(() => expect(screen.getByText(/^Thank You/)).toBeTruthy());
    expect(submit.mock.calls[0][1]).toMatchObject({ first_name: 'Jen', phone: '+1 (512) 555-0100', street: '12 Pine St', same_address: true });
  });

  it("asks for the packet's own Details Form and sends the answers", async () => {
    page = { ...page, state: 'open', sections: [{ title: 'Bank Details', keys: ['account_type', 'pan_number', 'aadhaar_number'] },
      { title: 'About You', keys: page.fields.map(f => f.key) }], form: [
      { key: '', label: 'Bank Details', type: 'heading' },
      { key: 'pan_number', label: 'PAN Number', type: 'text', required: true },
      { key: 'aadhaar_number', label: 'Aadhaar Number', type: 'text', last4: true },
      { key: 'account_type', label: 'Account Type', type: 'choice', options: ['Savings', 'Current'] },
    ] };
    submit.mockClear();
    render(<PublicIntake token="tok" />);
    await waitFor(() => expect(screen.getByText('Bank Details')).toBeTruthy());
    expect(screen.getByText('Only the last 4 characters are kept.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Phone'), { target: { value: '555-0100' } });
    fireEvent.change(screen.getByLabelText('Street Address 1'), { target: { value: '12 Pine St' } });
    // the order HR gave the packet, not the order the documents print them in
    expect([...document.querySelectorAll('input, select')].slice(0, 2).map(x => x.id)).toEqual(['a-account_type', 'a-pan_number']);
    fireEvent.change(screen.getByLabelText('PAN Number'), { target: { value: 'ABCDE1234F' } });
    fireEvent.change(screen.getByLabelText('Account Type (optional)'), { target: { value: 'Current' } });
    fireEvent.click(screen.getByText('Send To HR'));
    await waitFor(() => expect(screen.getByText(/^Thank You/)).toBeTruthy());
    expect(submit.mock.calls[0][1].answers).toEqual({ pan_number: 'ABCDE1234F', account_type: 'Current' });
  });

  it('after a signed offer: prefilled, in sections, private questions marked, no login', async () => {
    page = { ...page, state: 'open', afterOffer: true, prefill: { address: '12 Pine St', street: '12 Pine St' }, form: [
      { key: 'pan_number', label: 'PAN Number', type: 'text', required: true, sensitive: true, fromTemplate: 'Onboarding Requirements' },
    ], sections: [{ title: 'About You', keys: page.fields.map(f => f.key) }, { title: 'Tax and ID', keys: ['pan_number'] }] };
    submit.mockClear();
    render(<PublicIntake token="tok" />);
    await waitFor(() => expect(screen.getByText('Your Onboarding Details')).toBeTruthy());
    expect(screen.getByText('About You')).toBeTruthy();
    expect(screen.getByText('Tax and ID')).toBeTruthy();
    expect(screen.queryByText('For Your Documents')).toBeNull();
    expect(screen.getByText(/Private - only the payroll team sees it/)).toBeTruthy();
    expect(screen.getByLabelText('Street Address 1').value).toBe('12 Pine St');
    expect(screen.queryByLabelText(/^Permanent Address/)).toBeNull();          // "the same" is ticked
    fireEvent.change(screen.getByLabelText('Phone'), { target: { value: '555-0100' } });
    fireEvent.change(screen.getByLabelText('PAN Number'), { target: { value: 'ABCDE1234F' } });
    fireEvent.click(screen.getByText('Submit And Continue'));
    await waitFor(() => expect(screen.getByText(/no account or password needed/)).toBeTruthy());   // HR's check, then an email
    expect(submit.mock.calls[0][1]).toMatchObject({ street: '12 Pine St', same_address: true,
      answers: { pan_number: 'ABCDE1234F' } });
  });

  // Pranshu, 11/04/2026: the hiring packet opens in the same flow - no second email.
  it('Submit And Continue goes straight to signing the hiring packet', async () => {
    page = { ...page, state: 'open', afterOffer: true, prefill: { street: '12 Pine St' }, form: [] };
    submit.mockImplementationOnce(() => Promise.resolve({ ok: true, signUrl: 'https://nexus.test/sign/abc' }));
    const assign = vi.fn();
    const real = window.location;
    Object.defineProperty(window, 'location', { configurable: true, value: { ...real, assign } });
    try {
      render(<PublicIntake token="tok" />);
      await waitFor(() => expect(screen.getByText('Submit And Continue')).toBeTruthy());
      fireEvent.change(screen.getByLabelText('Phone'), { target: { value: '555-0100' } });
      fireEvent.click(screen.getByText('Submit And Continue'));
      await waitFor(() => expect(assign).toHaveBeenCalledWith('https://nexus.test/sign/abc'));
    } finally { Object.defineProperty(window, 'location', { configurable: true, value: real }); }
  });

  it('back on the link before signing, it offers Continue To Sign', async () => {
    page = { ...page, state: 'submitted', afterOffer: true, signUrl: 'https://nexus.test/sign/abc' };
    render(<PublicIntake token="tok" />);
    const go = await screen.findByText('Continue To Sign');
    expect(go.closest('a').getAttribute('href')).toBe('https://nexus.test/sign/abc');
    page = { ...page, signUrl: '' };
  });

  it('a promotion or separation page names its own documents', async () => {
    page = { ...page, state: 'open', afterOffer: false, form: [], kind: 'promotion' };
    const { unmount } = render(<PublicIntake token="tok" />);
    await waitFor(() => expect(screen.getByText(/prepare your promotion letter/)).toBeTruthy());
    expect(screen.queryByText(/hiring documents/)).toBeNull();
    unmount();
    page = { ...page, kind: 'separation' };
    render(<PublicIntake token="tok" />);
    await waitFor(() => expect(screen.getByText(/prepare your separation documents/)).toBeTruthy());
  });

  it('says when the link has expired', async () => {
    page = { ...page, state: 'expired' };
    render(<PublicIntake token="tok" />);
    await waitFor(() => expect(screen.getByText('This Link Has Expired')).toBeTruthy());
  });

  // 12/22/2026: the ID and bank papers, between the details and signing.
  it('goes on to Upload Documents and stays locked until every required one is in', async () => {
    const docs = [{ id: 'dl', label: "Driver's License - Front", required: true, swap: true, fileName: '', another: false },
      { id: 'chk', label: 'Voided Check', required: true, swap: false, fileName: '', another: false },
      { id: 'ssc', label: 'Forklift License', required: false, swap: false, fileName: '', another: false }];
    page = { ...page, state: 'open', afterOffer: true, kind: 'hire', form: [], documents: docs, detailsSaved: false,
      fields: page.fields.map(f => (f.key === 'dob' ? { ...f, required: true } : f)),
      prefill: { phone: '555-0100', street: '12 Pine St', dob: '1990-04-12' } };
    submit.mockImplementationOnce(() => { page = { ...page, detailsSaved: true }; return Promise.resolve({ ok: true, signUrl: '' }); });
    render(<PublicIntake token="tok" />);
    expect((await screen.findByRole('group', { name: 'Date of Birth' })).textContent).toBe('04/12/1990');   // picked, never typed (12/30/2026)
    expect(screen.getByLabelText('Preferred Name (optional)')).toBeTruthy();
    fireEvent.click(screen.getByText('Submit And Continue'));
    const go = await screen.findByRole('button', { name: 'Continue To Sign' });
    expect(go.disabled).toBe(true);
    expect(screen.getAllByText('I Will Show HR Another Document')).toHaveLength(1);       // not the voided check
    hire.showAnother.mockResolvedValueOnce({ documents: [{ ...docs[0], another: true }, docs[1], docs[2]] });
    fireEvent.click(screen.getByText('I Will Show HR Another Document'));
    await screen.findByText('You will show HR another document.');
    hire.upload.mockResolvedValueOnce({ documents: [{ ...docs[0], another: true }, { ...docs[1], fileName: 'check.pdf' }, docs[2]] });
    const file = new File(['x'], 'check.png', { type: 'image/png' });
    fireEvent.paste(screen.getByRole('group', { name: 'Voided Check' }), { clipboardData: { items: [{ type: 'image/png', getAsFile: () => file }] } });
    await screen.findByText('check.pdf');
    expect(hire.upload).toHaveBeenCalledWith('tok', 'chk', file);
    expect(go.disabled).toBe(false);
    hire.finish.mockResolvedValueOnce({ ok: true, signUrl: '' });
    fireEvent.click(go);
    await screen.findByText(/^Thank You/);
  });

  it('Edit My Details warns first and never shows a private answer', async () => {
    hire.editPage.mockResolvedValue({ ...page, documents: [], prefill: { first_name: 'Jane', last_name: 'Do', phone: '1', address: 'x', street: 'x', dob: '1990-04-12' },
      fields: page.fields, form: [{ key: 'pan_number', label: 'PAN Number', type: 'text', required: true }], answers: {}, savedPrivate: ['pan_number'] });
    hire.editSave.mockResolvedValueOnce({ ok: true, signUrl: '' });
    render(<PublicIntake token="sig" edit />);
    await screen.findByText(/is cleared and you sign from the start/);
    const pan = screen.getByLabelText('PAN Number');
    expect(pan.placeholder).toBe('Saved - type to change it');
    expect(pan.required).toBe(false);
    fireEvent.change(screen.getByLabelText('Legal Last Name'), { target: { value: 'Doe' } });
    fireEvent.click(screen.getByText('Save And Go Back To Signing'));
    await waitFor(() => expect(hire.editSave.mock.calls[0]).toMatchObject(['sig', { last_name: 'Doe' }]));
    expect(hire.editSave.mock.calls[0][1]).not.toHaveProperty('address');       // the server makes the line from its parts
  });

  // Pranshu, 12/24/2026: "it should look like an editable form".
  it('on the packet page every answer is an open field, and Save appears only on a change', async () => {
    hire.editPage.mockResolvedValue({ ...page, documents: [], prefill: { first_name: 'Jane', last_name: 'Do', phone: '1', street: 'x', dob: '1990-04-12' }, form: [], sections: undefined });
    hire.editSave.mockReset().mockResolvedValueOnce({ ok: true, signUrl: '' });
    const onChanged = vi.fn();
    render(<PublicIntake token="sig" edit inPacket onChanged={onChanged} />);
    const last = await screen.findByLabelText('Legal Last Name');
    expect(last.disabled).toBe(false);
    expect(screen.queryByText('Save My Details')).toBeNull();
    fireEvent.change(last, { target: { value: 'Doe' } });
    expect(onChanged).toHaveBeenLastCalledWith(true);          // Finish waits for Save while it is true
    expect(screen.getByRole('status').textContent).toMatch(/typed or signed below is cleared/);
    fireEvent.click(screen.getByText('Save My Details'));
    await waitFor(() => expect(hire.editSave.mock.calls[0]).toMatchObject(['sig', { last_name: 'Doe' }]));
  });

  it('a question moves where it is dropped, and steps into the next section', () => {
    const s = [{ title: 'A', keys: ['x', 'y', 'z'] }, { title: 'B', keys: ['q'] }];
    const keys = (out) => out.map(r => r.keys.join(''));
    expect(keys(moveQuestion(s, 'z', { onto: 'x' }))).toEqual(['zxy', 'q']);
    expect(keys(moveQuestion(s, 'x', { onto: 'z' }))).toEqual(['yzx', 'q']);
    expect(keys(moveQuestion(s, 'y', { title: 'B' }))).toEqual(['xz', 'qy']);
    expect(keys(stepQuestion(s, 'x', 1))).toEqual(['yxz', 'q']);
    expect(keys(stepQuestion(s, 'z', 1))).toEqual(['xy', 'zq']);
    expect(keys(stepQuestion(s, 'q', -1))).toEqual(['xyzq']);
    expect(stepQuestion(s, 'x', -1)).toBe(s);
  });
});

// A phone drops the page it is not showing (phone review, 01/01/2027).
describe('the page loads again before it is sent', () => {
  const own = [
    { key: 'shirt_size', label: 'Shirt Size', type: 'text' },
    { key: 'ssn', label: 'Social Security Number', type: 'text', sensitive: true },
    { key: 'pan_number', label: 'PAN Number', type: 'text' },
    { key: 'other_ref', label: 'Reference', type: 'text' },
  ];
  const fresh = () => ({ state: 'open', company: 'Greens Test, LLC', firstName: 'Jen', lastName: 'Doe', phone: '', form: own,
    fields: page.fields.map((f) => ({ ...f, required: f.key !== 'dob' && f.required })) });
  const fill = (label, value) => fireEvent.change(screen.getByLabelText(new RegExp(`^${label}`)), { target: { value } });

  it('keeps what was typed but never a private answer, and says which to enter again', async () => {
    page = fresh();
    submit.mockClear();
    const first = render(<PublicIntake token="tok-secret-link" />);
    await screen.findByText('Complete Your Details');
    expect(document.querySelector('[data-ask-again]')).toBeNull();
    fill('Street Address 1', '12 Pine St'); fill('Shirt Size', 'Medium');
    fill('Social Security Number', '123-45-6789'); fill('PAN Number', 'ABCDE1234F'); fill('Reference', '000123456789');
    const kept = JSON.stringify({ ...sessionStorage });
    for (const never of ['123-45-6789', '123456789', 'ABCDE1234F', 'tok-secret-link']) expect(kept).not.toContain(never);
    first.unmount();

    render(<PublicIntake token="tok-secret-link" />);
    await screen.findByText('Complete Your Details');
    expect(screen.getByLabelText('Street Address 1').value).toBe('12 Pine St');
    expect(screen.getByLabelText(/^Shirt Size/).value).toBe('Medium');
    expect(screen.getByLabelText(/^Social Security Number/).value).toBe('');
    const line = () => document.querySelector('[data-ask-again]');
    expect(line().textContent).toContain('Social Security Number, PAN Number, Reference');
    fill('Social Security Number', '123-45-6789'); fill('PAN Number', 'ABCDE1234F'); fill('Reference', 'none');
    expect(line()).toBeNull();

    fireEvent.change(screen.getByLabelText('Phone'), { target: { value: '512-555-0100' } });
    fireEvent.click(screen.getByText('Send To HR'));
    await screen.findByText(/^Thank You/);
    expect({ ...sessionStorage }).toEqual({});                       // sent: nothing stays on the phone
  });

  it('keeps one link apart from another', async () => {
    page = fresh();
    const first = render(<PublicIntake token="tok-a" />);
    await screen.findByText('Complete Your Details');
    fill('Shirt Size', 'Medium');
    first.unmount();
    render(<PublicIntake token="tok-b" />);
    await screen.findByText('Complete Your Details');
    expect(screen.getByLabelText(/^Shirt Size/).value).toBe('');
  });
});

describe('isPrivateAnswer', () => {
  it('a date of birth is asked for again, never kept', async () => {
    const { keepIntake, keptIntake } = await import('../lib/intakeDraft');
    keepIntake('tok', { first_name: 'Jen', dob: '02/03/1990', address: 'made by the server', answers: {} }, true, []);
    expect(JSON.stringify({ ...sessionStorage })).not.toContain('1990');
    expect(keptIntake('tok')).toEqual({ plain: { first_name: 'Jen' }, answers: {}, again: ['dob'], sameAddress: true });
  });

  it('never keeps an ID, bank or birth answer, however the packet named it', async () => {
    const { isPrivateAnswer } = await import('../lib/intakeDraft');
    for (const label of ['SSN', 'Bank Name', 'Account Type', 'IFSC Code', 'Passport No.', "Driver's License", 'Date of Birth', 'Aadhaar', 'UAN', 'Tax Filing Status', 'National ID', 'Blood Group'])
      expect(isPrivateAnswer({ key: 'q', label, type: 'text' }), label).toBe(true);
    expect(isPrivateAnswer({ key: 'q', label: 'Anything', type: 'text', last4: true })).toBe(true);
    for (const label of ['Shirt Size', 'Emergency Contact Name', 'Company Name']) expect(isPrivateAnswer({ key: 'q', label, type: 'text' }), label).toBe(false);
    expect(isPrivateAnswer({ key: 'emergency_phone', label: 'Emergency Phone', type: 'phone' }, '+1 (512) 555-0100')).toBe(false);
  });
});
