import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// Make An Offer in three steps (Oct 15): HR says employee or contractor
// (never guessed) and Nexus shows the ONE offer letter for that hire and the
// packet that follows; the offer asks only what the documents print; the
// documents' own HR questions come last; problems show only on Continue.

const letter = { id: 's-offer', name: 'US Employee Offer', documents: ['Offer Of Employment'], problems: [],
  prints: ['work_location'], printsPay: true,
  hrQuestions: [{ token: 'probation_period', label: 'Probation Period', type: 'text', required: true, pay: false, options: [] },
                { token: 'joining_bonus', label: 'Joining Bonus', type: 'text', required: false, pay: true, options: [] }] };
const packet = { id: 's-hire', name: 'Analyst Hiring', documents: ['NDA'], problems: [], prints: [], hrQuestions: [], personQuestions: ['PAN Number'] };
const head = { current: { email: 'ada@x.com', name: 'Ada Lee' } };
const offerOptions = vi.fn((cid, p) => Promise.resolve({
  offerFrom: { hr: { email: 'hana@x.com', name: 'Hana Lee' }, department_head: head.current, department: 'Accounting' },
  country: 'US', companyCountry: 'US', choices: [{ id: 's-offer', name: 'US Employee Offer', workerType: 'employee', country: 'US' }],
  offerLetter: p.worker_type === 'employee' ? letter : null,
  hiringPacket: p.worker_type === 'employee' ? packet : null,
  missing: p.worker_type === 'contractor' ? 'No offer letter is set up for a Contractor in US at Greens yet.' : '',
}));
const startOffer = vi.fn(() => Promise.resolve({ id: 'ev-offer', candidateId: 'c1', kind: 'offer', status: 'review' }));
// Preview before Create (Neil, 11/04/2026) - the PDF comes back as base64.
const previewOffer = vi.fn(() => Promise.resolve({ pdf: btoa('%PDF-1.4'), unfilled: [] }));
URL.createObjectURL = vi.fn(() => 'blob:preview');
URL.revokeObjectURL = vi.fn();
const getDocTemplates = vi.fn(() => Promise.resolve([{ id: 'jd-1', name: 'Job Description', category: 'job_description', publishedVersion: 1 }]));
const plainOptions = { roles: [{ id: 'jr-an', name: 'Analyst', department: 'Accounting', defaultManagerEmail: '', hasDuties: true, jdFile: '' }], departments: ['Accounting'],
  // The company's location library (12/09/2026): one location is ticked by itself.
  locations: [{ id: 'l1', name: 'Irvine Office', address: '1 Main St, Irvine, CA' }] };
const hiringOptions = vi.fn(() => Promise.resolve(plainOptions));
const people = { current: [{ email: 'bea@x.com', name: 'Bea Backup' }] };
// The backup manager is required (Neil, 12/22/2026); its picker is the last one on the form.
const pickBackup = async (name = 'Bea Backup') => {
  fireEvent.change(screen.getAllByPlaceholderText('Type a name or email').pop(), { target: { value: name } });
  fireEvent.mouseDown(await screen.findByText(name));
};
vi.mock('../api', () => ({ api: {
  offerOptions: (...a) => offerOptions(...a),
  startOffer: (...a) => startOffer(...a),
  previewOffer: (...a) => previewOffer(...a),
  hiringOptions: (...a) => hiringOptions(...a),
  getDocTemplates: (...a) => getDocTemplates(...a),
} }));
vi.mock('../lib/queries', () => ({ usePeopleDirectory: () => ({ data: people.current }),
  useEntities: () => ({ data: [{ id: 'co', name: 'Greens', physicalAddress: '1 Main St, Irvine, CA' }] }) }));
const { default: OfferModal } = await import('./OfferModal');

const cand = { id: 'c1', firstName: 'Jane', lastName: 'Doe', email: 'jane@gmail.com', company: 'co', roleId: 'jr-an', expectedStart: '2030-11-02' };
const next = () => fireEvent.click(screen.getByText('Continue'));
// Questions -> Preview -> Create Offer Letter.
const previewThenCreate = async () => {
  next();
  await waitFor(() => expect(screen.getByTitle('Offer letter preview')).toBeTruthy());
  fireEvent.click(screen.getByText('Create Offer Letter'));
};

const previewBlocked = async () => {
  next();
  expect(screen.getByText('Pick the backup manager - who covers when the manager is out.')).toBeTruthy();
};

describe('OfferModal', () => {
  it('asks employee or contractor first, then only what the chosen letter needs, step by step', async () => {
    const onStarted = vi.fn();
    hiringOptions.mockResolvedValueOnce({ ...plainOptions, locations: [...plainOptions.locations, { id: 'l2', name: 'Poway Yard', address: '' }] });
    render(<OfferModal candidate={cand} canSeePay onClose={() => {}} onStarted={onStarted} toastErr={() => {}} />);
    await waitFor(() => expect(offerOptions).toHaveBeenCalled());
    expect(screen.queryByText(/Offer letter:/)).toBeNull();          // nothing guessed
    expect(screen.queryByText('Choose Employee or Contractor.')).toBeNull();   // nothing nags before you choose
    await waitFor(() => expect(screen.getByText('Continue').closest('button')).not.toBeDisabled());
    next();
    expect(screen.getByText('Choose Employee or Contractor.')).toBeTruthy();

    fireEvent.click(screen.getByRole('radio', { name: 'Contractor' }));
    await waitFor(() => expect(screen.getByText(/No offer letter is set up for a Contractor/)).toBeTruthy());

    fireEvent.click(screen.getByRole('radio', { name: 'Employee' }));
    await waitFor(() => expect(screen.getByText('US Employee Offer')).toBeTruthy());
    expect(screen.getByText(/Analyst Hiring/)).toBeTruthy();
    await waitFor(() => expect(screen.getByText('Continue').closest('button')).not.toBeDisabled());
    next();
    expect(screen.getByLabelText('Offer Comes From')).toBeTruthy();
    // Work Location (Neil, 12/09/2026): Remote, Hybrid, or the company's own
    // locations - one or several. With more than one, nothing is ticked for you.
    expect([...screen.getByLabelText('Work Location(s)').options].map(o => o.textContent)).toEqual(['On-Site', 'Remote', 'Hybrid']);
    next();
    expect(screen.getByText(/Pick where they will work - one location or several/)).toBeTruthy();
    // One list that stays open (Neil, 12/28/2026): both ticked in one go.
    fireEvent.click(screen.getByRole('button', { name: /^Locations:/ }));
    fireEvent.click(screen.getByRole('option', { name: /Irvine Office/ }));
    fireEvent.click(screen.getByRole('option', { name: /Poway Yard/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.getByText('Printed in the letter and shown in their emails as: Irvine Office, Poway Yard')).toBeTruthy();
    await pickBackup();
    fireEvent.change(screen.getByLabelText('Pay'), { target: { value: '85000' } });
    expect(screen.queryByLabelText('Currency')).toBeNull();
    expect(screen.queryByLabelText('Their Address')).toBeNull();
    expect([...screen.getByLabelText('Every').options].map(o => o.textContent)).toEqual(['Bi-Weekly', 'Per Month']);
    // Timings are always asked (Neil, 11/04/2026), whatever the letter prints.
    fireEvent.change(screen.getByLabelText('Or Describe The Timings'), { target: { value: 'Rotating shifts' } });
    next();
    expect(screen.getByLabelText('Probation Period')).toBeTruthy();       // the letter asks HR
    expect(screen.queryByText('Create Offer Letter')).toBeNull();            // only after the Preview
    next();
    expect(screen.getByText('Answer Probation Period.')).toBeTruthy();       // required, said at the field's step
    fireEvent.change(screen.getByLabelText('Probation Period'), { target: { value: '90 days' } });
    fireEvent.change(screen.getByLabelText('Joining Bonus (optional)'), { target: { value: '$2,000' } });
    // The Preview names what prints blank; Back keeps every answer.
    previewOffer.mockResolvedValueOnce({ pdf: btoa('%PDF-1.4'), unfilled: ['Employee Number'] });
    next();
    expect(await screen.findByText(/These print blank: Employee Number/)).toBeTruthy();
    fireEvent.click(screen.getByText('Back'));
    expect(screen.getByLabelText('Probation Period').value).toBe('90 days');
    await previewThenCreate();
    await waitFor(() => expect(onStarted).toHaveBeenCalledWith(expect.objectContaining({ id: 'ev-offer' })));
    const [cid, body] = startOffer.mock.calls[0];
    expect(previewOffer.mock.calls.at(-1)).toEqual([cid, body]);          // the preview is the letter Create makes
    expect(cid).toBe('c1');
    expect(body.inputs).toMatchObject({ worker_type: 'employee', employment_type: 'full_time', country: 'US', role_id: 'jr-an',
      work_location: 'Irvine Office, Poway Yard', merge: { probation_period: '90 days' }, jd_template_id: 'jd-1',
      work_start: '09:00', work_end: '17:00', timings_text: 'Rotating shifts' });
    expect(body.pay_values).toEqual({ joining_bonus: '$2,000' });            // pay never goes in merge
    // Bi-Weekly in the company's own currency, with no currency to pick; their address is never asked (Neil, 12/23/2026).
    expect(body.pay).toEqual({ base: 85000, payBasis: 'salary', frequency: 'biweekly', currency: 'USD' });
    expect(body.details).toEqual({ first_name: 'Jane', last_name: 'Doe' });
  });

  // Neil, Oct 22: Supervisor keeps its name with a Reports To tip; the offer
  // comes from the head of HR unless HR picks the department head.
  it('Manager says Reports To, and the offer comes from Head of HR or the department head', async () => {
    startOffer.mockClear();
    render(<OfferModal candidate={cand} canSeePay={false} onClose={() => {}} onStarted={() => {}} toastErr={() => {}} />);
    fireEvent.click(await screen.findByRole('radio', { name: 'Employee' }));
    await waitFor(() => expect(screen.getByText('US Employee Offer')).toBeTruthy());
    await waitFor(() => expect(screen.getByText('Continue').closest('button')).not.toBeDisabled());
    next();
    expect(screen.getByTitle(/Reports To - the person this hire reports to day to day/).textContent).toContain('Manager');
    const from = screen.getByLabelText('Offer Comes From');
    expect(from.value).toBe('hr');
    expect(screen.getByText('Head of HR - Hana Lee')).toBeTruthy();
    await pickBackup();
    fireEvent.change(from, { target: { value: 'department_head' } });
    next();
    fireEvent.change(screen.getByLabelText('Probation Period'), { target: { value: '90 days' } });
    await previewThenCreate();
    await waitFor(() => expect(startOffer).toHaveBeenCalled());
    expect(startOffer.mock.calls[0][1].inputs.offer_from).toBe('department_head');
  });

  it('no department head: that choice is off and says why', async () => {
    head.current = null;
    render(<OfferModal candidate={cand} canSeePay={false} onClose={() => {}} onStarted={() => {}} toastErr={() => {}} />);
    fireEvent.click(await screen.findByRole('radio', { name: 'Employee' }));
    await waitFor(() => expect(screen.getByText('US Employee Offer')).toBeTruthy());
    await waitFor(() => expect(screen.getByText('Continue').closest('button')).not.toBeDisabled());
    next();
    expect(screen.getByText('Department Head - none set up').disabled).toBe(true);
    expect(screen.getByText(/The Accounting department has no head set up/)).toBeTruthy();
    head.current = { email: 'ada@x.com', name: 'Ada Lee' };
  });

  it('hides pay from someone without Pay & Benefits', async () => {
    render(<OfferModal candidate={cand} canSeePay={false} onClose={() => {}} onStarted={() => {}} toastErr={() => {}} />);
    fireEvent.click(await screen.findByRole('radio', { name: 'Employee' }));
    await waitFor(() => expect(screen.getByText('US Employee Offer')).toBeTruthy());
    await waitFor(() => expect(screen.getByText('Continue').closest('button')).not.toBeDisabled());
    next();
    expect(screen.queryByLabelText('Pay')).toBeNull();
    await pickBackup();
    next();
    expect(screen.getByLabelText('Joining Bonus (optional)').disabled).toBe(true);
  });
});

// Oct 22: HR sees what the packet holds for this hire. Nov 3 2026 (Neil): the
// job description goes out after the offer letter, not in the packet - the
// role's own file when it has one, else its duties; never an offer without one.
describe('OfferModal - the job description after the letter', () => {
  it('lists the packet documents and puts the job description after the letter', async () => {
    render(<OfferModal candidate={cand} canSeePay onClose={() => {}} onStarted={() => {}} toastErr={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: 'Employee' }));
    expect(await screen.findByText(/It holds: NDA\./)).toBeTruthy();
    expect(screen.getByText(/After the letter: the job description, with a box Jane ticks/)).toBeTruthy();
  });

  it("sends the role's own file and asks for no document", async () => {
    startOffer.mockClear();
    hiringOptions.mockResolvedValueOnce({ ...plainOptions, roles: [{ ...plainOptions.roles[0], jdFile: 'Analyst JD.pdf' }] });
    render(<OfferModal candidate={cand} canSeePay={false} onClose={() => {}} onStarted={() => {}} toastErr={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: 'Employee' }));
    expect(await screen.findByText(/After the letter: the job description \(Analyst JD\.pdf\)/)).toBeTruthy();
    await waitFor(() => expect(screen.getByText('Continue').closest('button')).not.toBeDisabled());
    next();
    expect(screen.queryByLabelText('Job Description')).toBeNull();
    expect(screen.getByText('Analyst JD.pdf')).toBeTruthy();
    await pickBackup();
    next();
    fireEvent.change(screen.getByLabelText('Probation Period'), { target: { value: '90 days' } });
    await previewThenCreate();
    await waitFor(() => expect(startOffer).toHaveBeenCalled());
    expect(startOffer.mock.calls[0][1].inputs.jd_template_id).toBe('');
  });

  // Pranshu, 12/21/2026: a document the role keeps for another country or state is not this hire's.
  it('lists only the role documents for where this hire works', async () => {
    hiringOptions.mockResolvedValueOnce({ ...plainOptions, roles: [{ ...plainOptions.roles[0], offerDocs: [{ kind: 'jd' },
      { kind: 'doc', templateId: 't-us', name: 'US NDA', country: 'US', region: '' },
      { kind: 'doc', templateId: 't-in', name: 'India NDA', country: 'IN', region: '' },
      { kind: 'doc', templateId: 't-all', name: 'Code of Conduct', country: '', region: '' }] }] });
    render(<OfferModal candidate={cand} canSeePay onClose={() => {}} onStarted={() => {}} toastErr={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: 'Employee' }));
    expect(await screen.findByText(/After the letter: the job description, then US NDA, then Code of Conduct, with a box/)).toBeTruthy();
    expect(screen.queryByText(/India NDA/)).toBeNull();
    // and the offer form's documents column says the same (Also With the Offer)
    await waitFor(() => expect(screen.getByText('Continue').closest('button')).not.toBeDisabled());
    next();
    expect(await screen.findByText(/Also with the offer, from .*documents: US NDA, Code of Conduct\./)).toBeTruthy();
  });

  // Neil agreed, 12/06/2026: a role may take the job description off its offer.
  it('a role that took the job description off asks for none and sends none', async () => {
    startOffer.mockClear();
    hiringOptions.mockResolvedValueOnce({ ...plainOptions, roles: [{ ...plainOptions.roles[0], hasDuties: false, jdInOffer: false, offerDocs: [] }] });
    render(<OfferModal candidate={cand} canSeePay={false} onClose={() => {}} onStarted={() => {}} toastErr={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: 'Employee' }));
    expect(await screen.findByText(/No job description goes out with this role's offers/)).toBeTruthy();
    await waitFor(() => expect(screen.getByText('Continue').closest('button')).not.toBeDisabled());
    next();
    expect(screen.queryByLabelText('Job Description')).toBeNull();
    expect(screen.queryByText(/has no job description yet/)).toBeNull();
    await pickBackup();
    next();
    fireEvent.change(screen.getByLabelText('Probation Period'), { target: { value: '90 days' } });
    await previewThenCreate();
    await waitFor(() => expect(startOffer).toHaveBeenCalled());
    expect(startOffer.mock.calls[0][1].inputs.jd_template_id).toBe('');
  });

  it('a job description pasted on the role goes out with nothing to pick, not the one document that is not made to print it', async () => {
    hiringOptions.mockResolvedValueOnce({ ...plainOptions, roles: [{ ...plainOptions.roles[0], pastedDuties: true }] });
    render(<OfferModal candidate={cand} canSeePay={false} onClose={() => {}} onStarted={() => {}} toastErr={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: 'Employee' }));
    await waitFor(() => expect(screen.getByText('US Employee Offer')).toBeTruthy());
    await waitFor(() => expect(screen.getByText('Continue').closest('button')).not.toBeDisabled());
    next();
    expect(screen.getByLabelText('Job Description').value).toBe('');
    expect(screen.getByText(/Analyst's job description, on its own pages after the offer letter/)).toBeTruthy();
  });

  it('a JD document already in the role\'s list is the job description, so it never prints beside the pasted text', async () => {
    getDocTemplates.mockResolvedValueOnce([{ id: 'jd-other', name: 'JD - Other', category: 'company' }, { id: 'jd-an', name: 'JD - Analyst II', category: 'company' }]);
    hiringOptions.mockResolvedValueOnce({ ...plainOptions, roles: [{ ...plainOptions.roles[0], pastedDuties: true, offerDocs: [{ kind: 'jd' }, { kind: 'doc', templateId: 'jd-other', country: 'IN' }, { kind: 'doc', templateId: 'jd-an' }] }] });
    render(<OfferModal candidate={cand} canSeePay={false} onClose={() => {}} onStarted={() => {}} toastErr={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: 'Employee' }));
    await waitFor(() => expect(screen.getByText('US Employee Offer')).toBeTruthy());
    await waitFor(() => expect(screen.getByText('Continue').closest('button')).not.toBeDisabled());
    next();
    expect(screen.getByLabelText('Job Description').value).toBe('jd-an');
  });

  it('will not go on for a role with no job description', async () => {
    hiringOptions.mockResolvedValueOnce({ ...plainOptions, roles: [{ ...plainOptions.roles[0], hasDuties: false }] });
    render(<OfferModal candidate={cand} canSeePay={false} onClose={() => {}} onStarted={() => {}} toastErr={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: 'Employee' }));
    await waitFor(() => expect(screen.getByText('US Employee Offer')).toBeTruthy());
    await waitFor(() => expect(screen.getByText('Continue').closest('button')).not.toBeDisabled());
    next();
    next();
    expect(screen.getAllByText(/Analyst has no job description yet/).length).toBeGreaterThan(0);
    expect(screen.getByLabelText('Offer Comes From')).toBeTruthy();                    // still on the offer step
  });
});


// Neil, Oct 22: never an offer with nothing after it, and the state is part
// of where they work (California and Texas get different paperwork).
describe('OfferModal - place and the packet that follows', () => {
  it('Works In is one of three places, United States - CA first, and will not go on when no hiring packet follows', async () => {
    offerOptions.mockImplementation((cid, p) => Promise.resolve({
      country: 'US', companyCountry: 'US', region: 'CA', companyRegion: 'CA', choices: [],
      offerLetter: p.worker_type ? letter : null, hiringPacket: null, missing: '',
      missingPacket: p.worker_type ? 'No hiring packet is set up for an Employee in TX, US at Greens - set one up before sending the offer.' : '',
    }));
    render(<OfferModal candidate={cand} canSeePay onClose={() => {}} onStarted={() => {}} toastErr={() => {}} />);
    const where = screen.getByLabelText('Works In');
    // Three places, United States - CA the default (Neil, 11/04/2026).
    expect([...where.options].map(o => o.textContent)).toEqual(['United States - CA', 'United States - TX', 'India']);
    await waitFor(() => expect(where.value).toBe('US-CA'));
    fireEvent.change(where, { target: { value: 'US-TX' } });
    await waitFor(() => expect(offerOptions).toHaveBeenLastCalledWith('c1', expect.objectContaining({ region: 'TX' })));
    fireEvent.click(screen.getByRole('radio', { name: 'Employee' }));
    expect(await screen.findByText(/No hiring packet is set up for an Employee in TX/)).toBeTruthy();
    await waitFor(() => expect(screen.getByText('Continue').closest('button')).not.toBeDisabled());
    next();
    expect(screen.getByText(/Set up the hiring packet for this place first/)).toBeTruthy();
    expect(screen.queryByLabelText('Offer Comes From')).toBeNull();
  });
});

// Neil, Oct 22 (34:45): "Supervisor should be the department head ... once you
// get the department wiring set up correctly one time in company, it should be
// applicable everywhere." The default follows the role; HR's own pick stays.
describe('OfferModal - the supervisor follows the role', () => {
  const wired = {
    roles: [{ id: 'jr-an', name: 'Analyst', department: 'Accounting', defaultManagerEmail: 'amy@x.com' },
            { id: 'jr-ops', name: 'Coordinator', department: 'Operations', defaultManagerEmail: 'bo@x.com' }],
    departments: ['Accounting', 'Operations', 'Leasing'], departmentLeads: { ' leasing': ['dee@x.com'] },
  };
  const toOffer = async () => {
    await waitFor(() => expect(screen.getByText('Continue').closest('button')).not.toBeDisabled());
    next();
  };
  const start = async () => {
    offerOptions.mockImplementation((cid, p) => Promise.resolve({ country: 'US', companyCountry: 'US', region: 'CA', choices: [],
      offerLetter: p.worker_type ? letter : null, hiringPacket: p.worker_type ? packet : null, offerFrom: {} }));
    hiringOptions.mockResolvedValue(wired);
    people.current = [{ email: 'amy@x.com', name: 'Amy Fox' }, { email: 'bo@x.com', name: 'Bo Chen' },
                      { email: 'cy@x.com', name: 'Cy Park' }, { email: 'dee@x.com', name: 'Dee Wu' }];
    render(<OfferModal candidate={cand} canSeePay={false} onClose={() => {}} onStarted={() => {}} toastErr={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: 'Employee' }));
    await waitFor(() => expect(screen.getByText('US Employee Offer')).toBeTruthy());
    await waitFor(() => expect(screen.getByLabelText('Role').value).toBe('jr-an'));
  };

  it('switching the role replaces the old role default supervisor', async () => {
    await start();
    fireEvent.change(screen.getByLabelText('Role'), { target: { value: 'jr-ops' } });
    await toOffer();
    expect(screen.getByText('Bo Chen')).toBeTruthy();
    expect(screen.queryByText('Amy Fox')).toBeNull();
  });

  it('keeps a supervisor HR picked by hand when the role changes', async () => {
    await start();
    await toOffer();
    expect(screen.getByText('Amy Fox')).toBeTruthy();                       // the role's default
    fireEvent.click(screen.getByText('Change'));
    fireEvent.change(screen.getAllByPlaceholderText('Type a name or email')[0], { target: { value: 'Cy' } });
    fireEvent.mouseDown(await screen.findByRole('option', { name: /Cy Park/ }));
    fireEvent.click(screen.getByText('Back'));
    fireEvent.change(screen.getByLabelText('Role'), { target: { value: 'jr-ops' } });
    await toOffer();
    expect(screen.getByText('Cy Park')).toBeTruthy();
  });

  it('a new role defaults to the department head, however the name is spelled', async () => {
    await start();
    fireEvent.change(screen.getByLabelText('Role'), { target: { value: '__other__' } });
    fireEvent.change(screen.getByLabelText('New Role Name'), { target: { value: 'Leasing Agent' } });
    fireEvent.change(screen.getByLabelText('Department'), { target: { value: 'Leasing' } });
    await toOffer();
    expect(screen.getByText('Dee Wu')).toBeTruthy();
    people.current = [{ email: 'bea@x.com', name: 'Bea Backup' }];
    hiringOptions.mockResolvedValue(plainOptions);
  });
});

// The offer screen, simpler (Neil, Charmi and Pranshu, 12/18/2026): the offer
// comes from whoever is hiring, the hours say which clock, a one-off document
// can ride along, and a step with nothing to ask is not shown.
describe('OfferModal - the 12/18/2026 cleanup', () => {
  const noQuestions = { ...letter, hrQuestions: [] };
  const opts = (extra = {}) => (cid, p) => Promise.resolve({
    offerFrom: { hr: { email: 'hana@x.com', name: 'Hana Lee' }, department_head: head.current, department: 'Accounting',
      me: { email: 'val@x.com', name: 'Valinda Cruz' } },
    country: 'US', companyCountry: 'US', choices: [{ id: 's-offer', name: 'US Employee Offer', workerType: 'employee', country: 'US' },
      { id: 's-other', name: 'Another Offer', workerType: 'employee', country: 'US' }],
    offerLetter: p.worker_type ? noQuestions : null, hiringPacket: p.worker_type ? packet : null, missing: '', ...extra });
  const toOffer = async () => {
    fireEvent.click(await screen.findByRole('radio', { name: 'Employee' }));
    await waitFor(() => expect(screen.getByText('US Employee Offer')).toBeTruthy());
    await waitFor(() => expect(screen.getByText('Continue').closest('button')).not.toBeDisabled());
    next();
  };

  it('comes from the person sending it unless another is picked, and the letter is not picked by hand', async () => {
    offerOptions.mockImplementation(opts());
    startOffer.mockClear();
    render(<OfferModal candidate={cand} canSeePay={false} onClose={() => {}} onStarted={() => {}} toastErr={() => {}} />);
    fireEvent.click(await screen.findByRole('radio', { name: 'Employee' }));
    await waitFor(() => expect(screen.getByText('US Employee Offer')).toBeTruthy());
    expect(screen.queryByLabelText('Use A Different Offer Letter')).toBeNull();      // two letters exist; the role's one is used
    expect(screen.queryByLabelText('Pick An Offer Letter')).toBeNull();
    await waitFor(() => expect(screen.getByText('Continue').closest('button')).not.toBeDisabled());
    next();
    // The name is the card's, shown, not typed again; the start date can still change.
    expect(screen.queryByLabelText('Legal First Name')).toBeNull();
    expect(screen.getByText('Legal Name').nextSibling.textContent).toBe('Jane Doe');
    expect(screen.getByTitle('Start date')).toBeTruthy();
    expect(screen.getByLabelText('Offer Comes From').value).toBe('me');
    expect(screen.getByText('Me - Valinda Cruz')).toBeTruthy();
    await pickBackup();
    // Nothing to ask: Continue goes straight to the preview - no empty Questions step.
    expect(screen.queryByRole('tab', { name: /Questions/ })).toBeNull();
    await previewThenCreate();
    await waitFor(() => expect(startOffer).toHaveBeenCalled());
    expect(startOffer.mock.calls[0][1].inputs).toMatchObject({ offer_from: 'person', offer_from_email: 'val@x.com' });
    expect(startOffer.mock.calls[0][1].details).toMatchObject({ first_name: 'Jane', last_name: 'Doe' });
    // The preview no longer opens the templates for editing.
    expect(screen.queryByText(/Edit Offer Letter In Documents/)).toBeNull();
  });

  it('says which clock the hours are on; a one-off document is added on the next screen, not here', async () => {
    offerOptions.mockImplementation(opts({ zones: { company: { zone: 'America/Los_Angeles', name: 'PT' }, local: { zone: 'Asia/Kolkata', name: 'IST' } } }));
    getDocTemplates.mockResolvedValueOnce([{ id: 'jd-1', name: 'Job Description', category: 'job_description', publishedVersion: 1 },
      { id: 't-add', name: 'Accommodation Addendum', category: 'hr', publishedVersion: 1 }]);
    startOffer.mockClear();
    render(<OfferModal candidate={cand} canSeePay={false} onClose={() => {}} onStarted={() => {}} toastErr={() => {}} />);
    await toOffer();
    const zone = screen.getByLabelText('These Hours Are In');
    expect(zone.value).toBe('company');
    expect(screen.getByText(/local time \(IST\), with company time \(PDT\) beside them/)).toBeTruthy();
    // Both clocks as typed, named for the start date - 11/02/2030 is still daylight time.
    expect(screen.getByText(/Jane's hours:/).textContent).toBe("Jane's hours: 9:30 PM - 5:30 AM IST (9:00 AM - 5:00 PM PDT)");
    fireEvent.change(zone, { target: { value: 'local' } });
    expect(screen.getByText(/Jane's hours:/).textContent).toBe("Jane's hours: 9:00 AM - 5:00 PM IST (8:30 PM - 4:30 AM PDT)");
    await pickBackup();
    // Additional Documents moved to the offer's review (Pranshu, 12/18/2026): the form only says so.
    expect(screen.queryByRole('button', { name: /Add a Document/ })).toBeNull();
    expect(screen.getByText(/Anything else Jane needs - an addendum, for example - is added on the next screen/)).toBeTruthy();
    await previewThenCreate();
    await waitFor(() => expect(startOffer).toHaveBeenCalled());
    expect(startOffer.mock.calls[0][1].inputs).toMatchObject({ hours_in: 'local' });
    expect(startOffer.mock.calls[0][1].inputs.extra_docs).toBeUndefined();
  });

  it('one clock: no choice to make', async () => {
    offerOptions.mockImplementation(opts({ zones: { company: { zone: 'America/Los_Angeles', name: 'PT' }, local: { zone: 'America/Los_Angeles', name: 'PT' } } }));
    render(<OfferModal candidate={cand} canSeePay={false} onClose={() => {}} onStarted={() => {}} toastErr={() => {}} />);
    await toOffer();
    expect(screen.queryByLabelText('These Hours Are In')).toBeNull();
    expect(screen.getByText(/print these hours as PDT/)).toBeTruthy();
  });

  it('the documents stand beside the form: the role\'s job description by itself, Manager and a Backup Manager', async () => {
    offerOptions.mockImplementation(opts());
    people.current = [{ email: 'max@x.com', name: 'Max Manager' }, { email: 'bea@x.com', name: 'Bea Backup' }];
    hiringOptions.mockResolvedValueOnce({ ...plainOptions, roles: [{ ...plainOptions.roles[0], defaultManagerEmail: 'max@x.com' }] });
    // Two job description documents: the one named for the role is taken, never asked.
    getDocTemplates.mockResolvedValueOnce([{ id: 'jd-gen', name: 'Job Description', category: 'job_description', publishedVersion: 1 },
      { id: 'jd-an', name: 'Analyst - Job Description', category: 'job_description', publishedVersion: 1 }]);
    startOffer.mockClear();
    render(<OfferModal candidate={cand} canSeePay={false} onClose={() => {}} onStarted={() => {}} toastErr={() => {}} />);
    await toOffer();
    // The Job Description field is filled in already, beside the form - and can still be changed.
    await waitFor(() => expect(screen.getByLabelText('Job Description').value).toBe('jd-an'));
    expect(screen.getByText(/^Filled in for Analyst\./)).toBeTruthy();
    expect(screen.queryByText('The offer')).toBeNull();                           // no title: the tab says it
    expect(screen.getByTitle(/^Reports To/).textContent).toContain('Manager');     // was Supervisor
    expect(screen.getByText(/^Backup Manager/)).toBeTruthy();
    expect(screen.queryByText(/^Supervisor/)).toBeNull();
    // Hybrid names the locations ticked (the one location is ticked by itself).
    fireEvent.change(screen.getByLabelText('Work Location(s)'), { target: { value: 'hybrid' } });
    expect(screen.getByText(/shown in their emails as: Hybrid - Irvine Office/)).toBeTruthy();
    await previewBlocked();
    await pickBackup();
    people.current = [{ email: 'bea@x.com', name: 'Bea Backup' }];
    await previewThenCreate();
    await waitFor(() => expect(startOffer).toHaveBeenCalled());
    expect(startOffer.mock.calls[0][1].inputs).toMatchObject({ jd_template_id: 'jd-an', manager_email: 'max@x.com',
      backup_manager_email: 'bea@x.com', work_location: 'Hybrid - Irvine Office' });
  });

  it('a contractor for the India company starts at Per Month, in rupees', async () => {
    offerOptions.mockImplementation((...a) => opts()(...a).then(o => ({ ...o, country: 'IN', companyCountry: 'IN', offerLetter: letter, hiringPacket: packet, missing: '' })));
    people.current = [{ email: 'bea@x.com', name: 'Bea Backup' }];
    startOffer.mockClear();
    render(<OfferModal candidate={cand} canSeePay onClose={() => {}} onStarted={() => {}} toastErr={() => {}} />);
    fireEvent.click(await screen.findByRole('radio', { name: 'Contractor' }));
    fireEvent.change(screen.getByLabelText('Works In'), { target: { value: 'IN' } });
    await waitFor(() => expect(screen.getByText('US Employee Offer')).toBeTruthy());
    await waitFor(() => expect(screen.getByText('Continue').closest('button')).not.toBeDisabled());
    next();
    expect(screen.getByLabelText('Every').value).toBe('monthly');
    expect(screen.getByText('INR - Indian Rupee')).toBeTruthy();
  });
});
