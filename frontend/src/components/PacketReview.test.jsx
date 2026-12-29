import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';

// Render-smoke for the review of an HR packet built from Documents (Oct 14):
// the verifier sees Verify And Send behind two confirmations; everyone else
// sees who they are waiting for, and pay stays hidden without access.

const base = {
  event: { id: 'ev1', kind: 'hire', status: 'review', title: 'Hiring Packet', subjectName: 'Jane Doe' },
  packetName: 'Analyst Hiring',
  offer: { jobTitle: 'Analyst', department: 'Accounting', startDate: '2026-11-02', offerExpires: '2026-10-28',
           managerName: 'Max Mgr', schedule: '9:00 AM - 5:00 PM, Monday - Friday', jdName: 'JD - Analyst' },
  details: { first_name: 'Jane', last_name: 'Doe', phone: '555-0100', address: '12 Pine St' },
  documents: [{ documentId: 'd1', title: 'Offer Letter - Jane Doe', templateName: 'Offer Letter', templateVersion: 3,
                version: 1, publishedAt: '2026-10-14T15:12:00Z', publishedBy: 'charmi@x.com', printsPay: true,
                canOpen: true, outdated: false, unresolved: [] }],
  recipients: [{ order: 1, name: 'Jane Doe', email: 'jane@gmail.com', roleLabel: 'The Person', actionLabel: 'Signs', isSubject: true },
               { order: 2, name: 'Charmi Shah', email: 'charmi@x.com', roleLabel: 'HR', actionLabel: 'Signs', isSubject: false }],
  verifier: { role: 'hr', roleLabel: 'HR', email: 'charmi@x.com', name: 'Charmi Shah' },
  problems: [], outdated: false, seen: { d1: 1 },
};
let review = base;
const printInPerson = vi.fn(() => Promise.resolve({ blob: new Blob(['%PDF']), filename: 'Jane Doe - To Sign.pdf' }));
const verify = vi.fn(() => Promise.resolve({ id: 'ev1', status: 'sent', senderPartyId: '' }));
const patchValues = vi.fn(() => Promise.resolve(review));
const uploadAdded = vi.fn();
vi.mock('../api', () => ({
  api: {
    uploadAddedDocument: (...a) => uploadAdded(...a),
    getPacketReview: () => Promise.resolve(review),
    regeneratePacket: () => Promise.resolve(review),
    verifyAndSendPacket: (...a) => verify(...a),
    voidLifeEvent: () => Promise.resolve({}),
    patchPacketValues: (...a) => patchValues(...a),
    getDocTemplates: () => Promise.resolve([{ id: 't-add', name: 'Accommodation Addendum', category: 'hr', publishedVersion: 1 },
      { id: 't-nda', name: 'NDA', category: 'hr', publishedVersion: 1 }, { id: 't-letter', name: 'Offer Letter', category: 'offer_letter', publishedVersion: 1 }]),
    packetDocumentPdf: () => Promise.resolve({ blob: new Blob(['%PDF']) }),
    printInPerson: (...a) => printInPerson(...a),
  },
}));
vi.mock('./ESign', () => ({ SignaturePad: () => null }));
const { default: PacketReview } = await import('./PacketReview');
const noop = () => {};

describe('PacketReview', () => {
  it('the verifier checks, confirms and sends; the person signs first, nobody signs at send', async () => {
    review = { ...base, canVerify: true, isVerifier: true, pay: { base: 85000 }, payText: '$85,000.00 per year' };
    const onSignNow = vi.fn();
    const ok = vi.fn();
    render(<PacketReview eventId="ev1" onClose={noop} onChanged={noop} onSignNow={onSignNow} toastOk={ok} toastErr={noop} />);
    await waitFor(() => expect(screen.getByText('Offer Letter - Jane Doe')).toBeTruthy());
    expect(screen.getByText('$85,000.00 per year')).toBeTruthy();
    expect(screen.getByText('11/02/2026')).toBeTruthy();
    const send = screen.getByText('Verify And Send').closest('button');
    expect(send.disabled).toBe(true);
    expect(screen.queryByText(/not a record that cannot be signed/)).toBeNull();   // the double negative is gone
    fireEvent.click(screen.getByText(/I checked every document/));
    expect(send.disabled).toBe(false);                                 // the in-person box is optional
    fireEvent.click(send);
    await waitFor(() => expect(ok).toHaveBeenCalledWith('Sent - Jane Doe has been emailed the documents to sign.'));
    expect(onSignNow).not.toHaveBeenCalled();
    expect(verify.mock.calls[0][1]).toEqual({ excluded_ack: true, seen: { d1: 1 } });
  });

  it('signed in person: the button says Print And Send, nobody is emailed, the print copy downloads (11/04/2026)', async () => {
    review = { ...base, canVerify: true, isVerifier: true };
    verify.mockClear();
    const ok = vi.fn();
    URL.createObjectURL = vi.fn(() => 'blob:print');
    URL.revokeObjectURL = vi.fn();
    render(<PacketReview eventId="ev1" onClose={noop} onChanged={noop} toastOk={ok} toastErr={noop} />);
    await waitFor(() => expect(screen.getByText('Verify And Send')).toBeTruthy());
    fireEvent.click(screen.getByText(/I checked every document/));
    fireEvent.click(screen.getByText(/Sign in person, not electronically/));
    const send = screen.getByText('Print And Send').closest('button');
    fireEvent.click(send);
    await waitFor(() => expect(ok).toHaveBeenCalledWith(expect.stringContaining('have Jane Doe sign it in person')));
    expect(verify.mock.calls[0][1]).toEqual({ excluded_ack: true, seen: { d1: 1 }, in_person: true });
    expect(printInPerson).toHaveBeenCalledWith('ev1');
  });

  it('an unfilled detail is sent only once ticked, for the new hire to fill while signing (12/07/2026)', async () => {
    review = { ...base, canVerify: true, isVerifier: true, leftForThem: [{ title: 'NDA - Jane Doe', details: ['freelancer phone'] }] };
    verify.mockClear();
    render(<PacketReview eventId="ev1" onClose={noop} onChanged={noop} toastOk={noop} toastErr={noop} />);
    await waitFor(() => expect(screen.getByText(/still has unfilled details: freelancer phone/)).toBeTruthy());
    fireEvent.click(screen.getByText(/I checked every document/));
    const send = screen.getByText('Verify And Send').closest('button');
    expect(send.disabled).toBe(true);                                  // not without the tick
    fireEvent.click(screen.getByText(/Reviewed - send it with the unfilled details/));
    expect(screen.getByText(/Jane fills freelancer phone while signing/)).toBeTruthy();
    expect(send.disabled).toBe(false);
    fireEvent.click(send);
    await waitFor(() => expect(verify).toHaveBeenCalled());
    expect(verify.mock.calls[0][1]).toEqual({ excluded_ack: true, seen: { d1: 1 }, any_left: true });
  });

  it('shows dates as printed (MM/DD/YYYY) even when the reader picked day-first (Neil, 11/04/2026)', async () => {
    const { setDateFormat } = await import('../lib/datetime');
    setDateFormat('DD/MM/YYYY');
    try {
      review = { ...base, canVerify: true, isVerifier: true };
      render(<PacketReview eventId="ev1" onClose={noop} onChanged={noop} toastOk={noop} toastErr={noop} />);
      await waitFor(() => expect(screen.getByText('11/02/2026')).toBeTruthy());
      expect(screen.getByText('10/28/2026')).toBeTruthy();
      expect(screen.queryByText('02/11/2026')).toBeNull();
    } finally { setDateFormat('MM/DD/YYYY'); }
  });

  // 12/09/2026: whoever made an offer checks and sends it - the line names them, not HR.
  it('the maker of an offer sends it, and the screen says so', async () => {
    review = { ...base, canVerify: true, isVerifier: true, sendsAs: { name: 'Valinda Cruz', roleLabel: 'made this offer' } };
    render(<PacketReview eventId="ev1" onClose={noop} onChanged={noop} toastOk={noop} toastErr={noop} />);
    await waitFor(() => expect(screen.getByText('Valinda Cruz')).toBeTruthy());
    expect(screen.getByText(/who made this offer/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Verify And Send/ })).toBeTruthy();
  });

  // Neil, 12/09/2026: an offer's document may be reworded for this candidate (the server says which).
  it('offers Edit only where the server allows it, and says when it was reworded', async () => {
    review = { ...base, canVerify: true, isVerifier: true, documents: [
      { ...base.documents[0], canReword: false },
      { ...base.documents[0], documentId: 'd2', title: 'Job Description - Jane Doe', templateName: 'Job Description', canReword: true, reworded: true }] };
    render(<PacketReview eventId="ev1" onClose={noop} onChanged={noop} toastOk={noop} toastErr={noop} />);
    await waitFor(() => expect(screen.getByText('Job Description - Jane Doe')).toBeTruthy());
    expect(screen.getAllByRole('button', { name: /Edit For Jane/ })).toHaveLength(1);
    expect(screen.getByText(/Reworded for Jane only/)).toBeTruthy();
  });

  it('names what the new hire fills while signing, without calling it unfilled', async () => {
    review = { ...base, canVerify: true, isVerifier: true,
               documents: [{ ...base.documents[0], atSigning: ['Nationality', 'WhatsApp Number'] }] };
    render(<PacketReview eventId="ev1" onClose={noop} onChanged={noop} toastOk={noop} toastErr={noop} />);
    await waitFor(() => expect(screen.getByTestId('at-signing-d1')).toBeTruthy());
    expect(screen.getByTestId('at-signing-d1').textContent).toBe('Filled by them while signing: Nationality, WhatsApp Number');
    expect(screen.queryByText(/Unfilled/)).toBeNull();
  });

  it("shows the Details Form answers (Sensitive locked) and asks the new HR to sign once", async () => {
    review = { ...base, canVerify: true, isVerifier: true, packetId: 's1', entityId: 'co', companyName: 'Greens India',
      answers: [{ key: '', label: 'Bank Details', type: 'heading' },
                { key: 'ifsc_code', label: 'IFSC Code', type: 'text', value: 'HDFC0001234', locked: false },
                { key: 'pan_number', label: 'PAN Number', type: 'text', sensitive: true, value: '', locked: true }],
      signOnce: [{ key: 'company', roleLabel: 'HR', name: 'Charmi Shah', email: 'charmi@x.com', signed: false, isMe: true }],
      problems: [] };      // a signature not saved yet is never a problem (Neil, 12/18/2026)
    render(<PacketReview eventId="ev1" onClose={noop} onChanged={noop} onSignNow={noop} toastOk={noop} toastErr={noop} />);
    await waitFor(() => expect(screen.getByText('HDFC0001234')).toBeTruthy());
    expect(screen.getByText('Bank Details')).toBeTruthy();
    expect(screen.getAllByText('Pay & Benefits access needed').length).toBeGreaterThan(0);
    expect(screen.getByText('Company Signature')).toBeTruthy();
    expect(screen.getByText(/Charmi Shah \(HR\) signs this one after Jane - nothing waits on it\./)).toBeTruthy();
    fireEvent.click(screen.getByText('Sign Once', { selector: 'button' }));
    await waitFor(() => expect(screen.getByText('Sign Once - Analyst Hiring')).toBeTruthy());
  });

  it('anyone else sees who it is waiting for, and no pay', async () => {
    review = { ...base, canVerify: false, isVerifier: false };
    render(<PacketReview eventId="ev1" onClose={noop} onChanged={noop} onSignNow={noop} toastOk={noop} toastErr={noop} />);
    await waitFor(() => expect(screen.getByText('Waiting For Charmi Shah (HR) To Verify')).toBeTruthy());
    expect(screen.queryByText('Verify And Send')).toBeNull();
    expect(screen.getByText('Pay & Benefits access needed')).toBeTruthy();
  });

  it('shows the problems that stop it', async () => {
    review = { ...base, canVerify: false, isVerifier: true, problems: ['Nobody holds HR to verify this packet.'] };
    render(<PacketReview eventId="ev1" onClose={noop} onChanged={noop} onSignNow={noop} toastOk={noop} toastErr={noop} />);
    await waitFor(() => expect(screen.getByText('Nobody holds HR to verify this packet.')).toBeTruthy());
  });

  // Neil, 12/22/2026: a file of HR's own, for this hire only.
  it('uploads a PDF for this hire, listed without Edit because a PDF has no wording', async () => {
    const offer = { ...base, event: { ...base.event, kind: 'offer', title: 'Offer Letter' }, canVerify: true, isVerifier: true,
      offer: { ...base.offer, addedDocs: [], packetName: 'Analyst Hiring', packetDocIds: [] } };
    review = offer;
    uploadAdded.mockResolvedValueOnce({ ...offer, offer: { ...offer.offer, addedDocs: [{ id: 't-up', name: 'Parking Agreement', isPdf: true }] } });
    render(<PacketReview eventId="ev1" onClose={noop} onChanged={noop} onSignNow={noop} toastOk={noop} toastErr={noop} />);
    const file = new File(['%PDF'], 'Parking Agreement.pdf', { type: 'application/pdf' });
    fireEvent.change(await screen.findByLabelText('Upload a PDF for this hire'), { target: { files: [file] } });
    const list = await screen.findByRole('list', { name: 'Additional documents' });
    expect(uploadAdded).toHaveBeenCalledWith('ev1', file);
    expect(list.textContent).toContain('Parking Agreement');
    expect(within(list).queryByRole('button', { name: /Edit For Jane/ })).toBeNull();
    expect(within(list).getByRole('button', { name: 'Remove Parking Agreement' })).toBeTruthy();
    review = base;
  });

  // Additional Documents (Pranshu, 12/18/2026): on an offer's review, a section like Read The
  // Documents - add as many as this hire needs, then Verify And Send. They go with the hiring packet.
  it('an offer in review adds documents for this hire, numbered after its own, and takes them off', async () => {
    const offer = { ...base, event: { ...base.event, kind: 'offer', title: 'Offer Letter' }, canVerify: true, isVerifier: true,
      documents: [{ ...base.documents[0], templateId: 't-letter' }],
      offer: { ...base.offer, addedDocs: [], packetName: 'Analyst Hiring', packetDocIds: ['t-nda'] } };
    review = offer;
    const ok = vi.fn();
    render(<PacketReview eventId="ev1" onClose={noop} onChanged={noop} onSignNow={noop} toastOk={ok} toastErr={noop} />);
    await waitFor(() => expect(screen.getByText(/^None\. Add one when Jane needs something outside the role's usual documents/)).toBeTruthy());
    // The sections are 1 Read, 2 Additional, 3 Check, 4 Confirm.
    expect(screen.getByText(/Check what is printed/).textContent).toMatch(/^3/);
    expect(screen.getByText(/Confirm and send/).textContent).toMatch(/^4/);

    fireEvent.click(screen.getByRole('button', { name: /Add a Document/ }));
    const add = await screen.findByLabelText('Add Accommodation Addendum');
    expect(screen.queryByLabelText('Add NDA')).toBeNull();                  // already in the hiring packet
    expect(screen.queryByLabelText('Add Offer Letter')).toBeNull();         // already goes with the offer
    expect(screen.getByText('HR - already in the hiring packet')).toBeTruthy();
    fireEvent.click(add);
    patchValues.mockResolvedValueOnce({ ...offer, offer: { ...offer.offer, addedDocs: [{ id: 't-add', name: 'Accommodation Addendum' }] } });
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(patchValues).toHaveBeenCalledWith('ev1', { inputs: { extra_docs: ['t-add'] } }));
    const list = await screen.findByRole('list', { name: 'Additional documents' });
    await waitFor(() => expect(list.textContent).toContain('Accommodation Addendum'));
    expect(list.textContent).toContain('2');                                // numbered on from the offer's own document
    expect(list.textContent).toContain('For Jane only - goes out with Analyst Hiring, once the offer is signed');
    expect(ok).toHaveBeenCalledWith('Added for Jane - it goes out with the hiring packet.');
    // The same Edit as the offer's own documents (Pranshu, 12/18/2026).
    expect(within(list).getByRole('button', { name: /Edit For Jane/ })).toBeTruthy();

    patchValues.mockResolvedValueOnce(offer);
    fireEvent.click(screen.getByRole('button', { name: 'Remove Accommodation Addendum' }));
    await waitFor(() => expect(patchValues).toHaveBeenLastCalledWith('ev1', { inputs: { extra_docs: [] } }));
    review = base;
  });

  it('a hiring packet has no Additional Documents section, and its sections keep their numbers', async () => {
    review = { ...base, canVerify: true, isVerifier: true };
    render(<PacketReview eventId="ev1" onClose={noop} onChanged={noop} onSignNow={noop} toastOk={noop} toastErr={noop} />);
    await waitFor(() => expect(screen.getByText('Offer Letter - Jane Doe')).toBeTruthy());
    expect(screen.queryByText(/Additional documents/)).toBeNull();
    expect(screen.getByText(/Check what is printed/).textContent).toMatch(/^2/);
    expect(screen.getByText(/Confirm and send/).textContent).toMatch(/^3/);
  });
});

// The pay itself is corrected here, not only its words (12/28/2026): words
// alone printed the new pay and recorded the old one in People.
describe('PacketReview pay', () => {
  const paid = { ...base, event: { ...base.event, kind: 'offer' }, canVerify: true, isVerifier: true, payValues: {},
    pay: { base: 85000, payBasis: 'salary', frequency: 'annual', currency: 'USD' }, payText: '$85,000.00 per year' };
  const edit = async (over) => {
    review = { ...paid, ...over };
    patchValues.mockClear();
    render(<PacketReview eventId="ev1" onClose={noop} onChanged={noop} toastOk={noop} toastErr={noop} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
  };

  it('sends the corrected amount, and nothing about pay when it was not touched', async () => {
    await edit();
    expect(screen.getByLabelText('Every').value).toBe('annual');          // someone paid by the year keeps it
    fireEvent.change(screen.getByLabelText('Pay'), { target: { value: '95000' } });
    fireEvent.click(screen.getByText('Save And Regenerate'));
    await waitFor(() => expect(patchValues).toHaveBeenCalled());
    expect(patchValues.mock.calls[0][1].pay).toEqual({ base: 95000, payBasis: 'salary', frequency: 'annual' });
    expect('pay_values' in patchValues.mock.calls[0][1]).toBe(false);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    fireEvent.click(screen.getByText('Save And Regenerate'));
    await waitFor(() => expect(patchValues).toHaveBeenCalledTimes(2));
    expect('pay' in patchValues.mock.calls[1][1]).toBe(false);
    expect(Object.keys(patchValues.mock.calls[1][1].details).filter(k => k.startsWith('pay'))).toEqual([]);
  });

  it('is not there without Pay & Benefits access', async () => {
    await edit({ pay: undefined, payValues: undefined, payText: undefined });
    expect(screen.queryByLabelText('Pay')).toBeNull();
    fireEvent.click(screen.getByText('Save And Regenerate'));
    await waitFor(() => expect(patchValues).toHaveBeenCalled());
    expect('pay' in patchValues.mock.calls[0][1]).toBe(false);
  });
});
