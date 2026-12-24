import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';

// Render-smoke for the candidate's details page (/intake/{token}, Oct 14):
// the form, its required fields, the thank-you after sending, and the states
// a link can be in. Never any pay.

let page = { state: 'open', company: 'Greens Test, LLC', firstName: 'Jen', lastName: 'Doe', phone: '', role: 'Analyst',
  expiresOn: '2030-10-28', fields: ['first_name', 'last_name', 'preferred_name', 'dob', 'gender', 'phone', 'address', 'permanent_address',
    'emergency_name', 'emergency_relationship', 'emergency_phone'].map(key => ({ key, required: ['first_name', 'last_name', 'phone', 'address'].includes(key) })) };
const submit = vi.fn(() => Promise.resolve({ ok: true }));
const hire = vi.hoisted(() => ({ upload: vi.fn(), removeFile: vi.fn(), showAnother: vi.fn(), finish: vi.fn(), editPage: vi.fn(), editSave: vi.fn() }));
vi.mock('../api', () => ({
  fetchPublicIntake: () => Promise.resolve(page),
  submitPublicIntake: (...a) => submit(...a),
  publicIntake: hire,
}));
const { default: PublicIntake } = await import('./PublicIntake');

describe('PublicIntake', () => {
  it('asks for the details and thanks them once sent', async () => {
    render(<PublicIntake token="tok" />);
    await waitFor(() => expect(screen.getByText('Complete Your Details')).toBeTruthy());
    expect(screen.getByText('Analyst')).toBeTruthy();
    expect(screen.getByText(/10\/28\/2030/)).toBeTruthy();
    expect(screen.getByLabelText('Legal First Name').value).toBe('Jen');
    fireEvent.change(screen.getByLabelText('Phone'), { target: { value: '555-0100' } });
    fireEvent.change(screen.getByLabelText('Current Address'), { target: { value: '12 Pine St' } });
    fireEvent.click(screen.getByText('Send To HR'));
    await waitFor(() => expect(screen.getByText(/^Thank You/)).toBeTruthy());
    expect(submit.mock.calls[0][1]).toMatchObject({ first_name: 'Jen', phone: '555-0100', address: '12 Pine St' });
  });

  it("asks for the packet's own Details Form and sends the answers", async () => {
    page = { ...page, state: 'open', form: [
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
    fireEvent.change(screen.getByLabelText('Current Address'), { target: { value: '12 Pine St' } });
    fireEvent.change(screen.getByLabelText('PAN Number'), { target: { value: 'ABCDE1234F' } });
    fireEvent.change(screen.getByLabelText('Account Type (optional)'), { target: { value: 'Current' } });
    fireEvent.click(screen.getByText('Send To HR'));
    await waitFor(() => expect(screen.getByText(/^Thank You/)).toBeTruthy());
    expect(submit.mock.calls[0][1].answers).toEqual({ pan_number: 'ABCDE1234F', account_type: 'Current' });
  });

  it('after a signed offer: prefilled, in sections, private questions marked, no login', async () => {
    page = { ...page, state: 'open', afterOffer: true, prefill: { address: '12 Pine St' }, form: [
      { key: 'pan_number', label: 'PAN Number', type: 'text', required: true, sensitive: true, fromTemplate: 'Onboarding Requirements' },
    ] };
    submit.mockClear();
    render(<PublicIntake token="tok" />);
    await waitFor(() => expect(screen.getByText('Your Onboarding Details')).toBeTruthy());
    expect(screen.getByText('About You')).toBeTruthy();
    expect(screen.getByText('For Your Documents')).toBeTruthy();
    expect(screen.getByText(/Private - only the payroll team sees it/)).toBeTruthy();
    expect(screen.getByLabelText('Current Address').value).toBe('12 Pine St');
    expect(screen.queryByLabelText(/^Permanent Address/)).toBeNull();          // "the same" is ticked
    fireEvent.change(screen.getByLabelText('Phone'), { target: { value: '555-0100' } });
    fireEvent.change(screen.getByLabelText('PAN Number'), { target: { value: 'ABCDE1234F' } });
    fireEvent.click(screen.getByText('Submit And Continue'));
    await waitFor(() => expect(screen.getByText(/no account or password needed/)).toBeTruthy());   // HR's check, then an email
    expect(submit.mock.calls[0][1]).toMatchObject({ address: '12 Pine St', permanent_address: '12 Pine St',
      answers: { pan_number: 'ABCDE1234F' } });
  });

  // Pranshu, 11/04/2026: the hiring packet opens in the same flow - no second email.
  it('Submit And Continue goes straight to signing the hiring packet', async () => {
    page = { ...page, state: 'open', afterOffer: true, prefill: { address: '12 Pine St' }, form: [] };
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
      prefill: { phone: '555-0100', address: '12 Pine St', dob: '1990-04-12' } };
    submit.mockImplementationOnce(() => { page = { ...page, detailsSaved: true }; return Promise.resolve({ ok: true, signUrl: '' }); });
    render(<PublicIntake token="tok" />);
    expect((await screen.findByLabelText('Date of Birth')).value).toBe('04/12/1990');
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
    hire.editPage.mockResolvedValue({ ...page, documents: [], prefill: { first_name: 'Jane', last_name: 'Do', phone: '1', address: 'x', dob: '1990-04-12' },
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
  });
});
