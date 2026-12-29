import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

// A role's hiring paperwork (Neil, Oct 22), laid out as two ordered lists
// (Pranshu, 12/06/2026, mock https://claude.ai/artifact/D4ZTAXr5HiZyQSWwDQtQqG):
// any template, every change saved at once, the job description one row of
// the offer that Change opens and Remove takes off.
const updateJobRole = vi.fn((id, body) => Promise.resolve({ id, ...body, offer_docs: (body.offer_docs || []).filter(d => d.kind !== 'no_jd') }));
const tpl = (id, name, category, extra = {}) => ({ id, name, category, status: 'active', state: 'published', publishedVersion: 1, publishedAt: '2026-12-04T10:00:00Z', ...extra });
vi.mock('../api', () => ({ api: {
  getDocTemplates: () => Promise.resolve([
    tpl('t-nda', 'Standard Confidentiality Agreement', 'legal'),
    tpl('t-nda-con', 'Confidentiality Agreement - Construction', 'legal'),
    tpl('t-jd-site', 'Site Manager Job description', 'hr'),
    tpl('t-draft', 'Offer of Employment', 'hr', { state: 'draft', publishedVersion: 0 }),
    tpl('t-form', 'Vehicle Check', 'operations', { docType: 'form' }),
  ]),
  updateJobRole: (...a) => updateJobRole(...a),
  uploadRoleJdFile: (...a) => uploadRoleJdFile(...a),
  removeRoleJdFile: (...a) => removeRoleJdFile(...a),
  getJdSources: () => Promise.resolve([
    { id: 'jr-clerk-a', name: 'Clerk', companyName: 'Greens A', file: '', hasDuties: true },
    { id: 'jr-sup-a', name: 'Site Supervisor', companyName: 'Greens A', file: 'Supervisor JD.pdf', hasDuties: true },
  ]),
  copyRoleJd: (...a) => copyRoleJd(...a),
  docTemplatePreviewPdf: () => Promise.resolve({ blob: new Blob(['%PDF']) }),
} }));
vi.mock('../ui/dialog', () => ({ dialog: { confirm: async (_m, o) => { await o?.onConfirm?.(); return true; } } }));
const copyRoleJd = vi.fn((id) => Promise.resolve({ id, job_description: 'Runs the site.', jd_file: { name: 'Supervisor JD.pdf', pages: 1 } }));
const uploadRoleJdFile = vi.fn((id, file) => Promise.resolve({ id, jd_file: { name: file.name, pages: 2, uploadedAt: '2026-11-03T15:00:00Z' } }));
const removeRoleJdFile = vi.fn(id => Promise.resolve({ id, jd_file: {} }));
const { default: RoleHiringDocs } = await import('./RoleHiringDocs');

function Host({ start }) {
  const [role, setRole] = React.useState(start);
  return <RoleHiringDocs role={role} onSaved={saved => setRole(r => ({ ...r, ...saved }))} toastOk={() => {}} toastErr={() => {}} />;
}
const base = { id: 'jr-site', name: 'Site Manager I', job_description: '', hiring_docs: [], offer_docs: [{ kind: 'jd' }] };
const lastBody = () => updateJobRole.mock.calls.at(-1)[1];

beforeEach(() => { updateJobRole.mockClear(); });

describe('RoleHiringDocs - the offer', () => {
  it('adds any template from the picker, drafts marked and forms left out, then reorders', async () => {
    render(<Host start={base} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add a Document to the Offer' }));
    const list = await screen.findByRole('list', { name: 'Templates' });
    expect(within(list).getByText('Site Manager Job description')).toBeTruthy();        // an HR template is offered
    expect(within(list).getByText(/draft, publish it before it can go out/)).toBeTruthy();
    expect(within(list).queryByText('Vehicle Check')).toBeNull();                       // never a form
    fireEvent.click(within(list).getByRole('button', { name: 'Add Standard Confidentiality Agreement' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));                        // for every hire, as it starts
    const nda = { kind: 'doc', templateId: 't-nda', country: '', region: '' };
    await waitFor(() => expect(lastBody()).toEqual({ offer_docs: [{ kind: 'jd' }, nda] }));
    fireEvent.click(await screen.findByLabelText('Move Standard Confidentiality Agreement up'));
    await waitFor(() => expect(lastBody()).toEqual({ offer_docs: [nda, { kind: 'jd' }] }));
  });

  // Neil agreed, 12/06/2026: the job description can be taken off the offer.
  it('removes the job description and adds it back', async () => {
    render(<Host start={base} />);
    fireEvent.click(await screen.findByLabelText('Remove Job Description'));
    await waitFor(() => expect(lastBody()).toEqual({ offer_docs: [{ kind: 'no_jd' }] }));
    expect(screen.queryByText(/No job description goes out/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Add a Document to the Offer' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Add Job Description' }));
    await waitFor(() => expect(lastBody()).toEqual({ offer_docs: [{ kind: 'jd' }] }));
  });

  it('says where the job description comes from on its row', async () => {
    render(<Host start={{ ...base, jd_template: { id: 't-jd-site', name: 'Site Manager Job description', publishedVersion: 1, active: true } }} />);
    const row = (await screen.findAllByRole('listitem')).find(li => li.dataset.offerRow === 'jd');
    await waitFor(() => expect(row.textContent).toContain('HR - published 12/04/2026'));
    expect(within(row).getByRole('button', { name: 'Preview' })).toBeTruthy();
  });
});

describe('RoleHiringDocs - the job description sheet', () => {
  it('links any template from Change', async () => {
    render(<Host start={base} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Change' }));
    fireEvent.click(screen.getByRole('radio', { name: /A Template From Documents/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Use Site Manager Job description' }));
    await waitFor(() => expect(updateJobRole).toHaveBeenCalledWith('jr-site', { jd_template_id: 't-jd-site' }));
  });

  it('saves typed duties with the one Save row', async () => {
    render(<Host start={base} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Change' }));
    fireEvent.click(screen.getByRole('radio', { name: /Paste or Type It/ }));
    fireEvent.change(screen.getByLabelText('Job Description (Duties)'), { target: { value: 'Runs the site.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(updateJobRole).toHaveBeenCalledWith('jr-site', { job_description: 'Runs the site.' }));
  });

  it('uploads a file, then removes it', async () => {
    render(<Host start={base} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Change' }));
    fireEvent.click(screen.getByRole('radio', { name: /Upload a File/ }));
    const file = new File(['%PDF-1.4'], 'Site JD.pdf', { type: 'application/pdf' });
    fireEvent.change(screen.getByLabelText('Job description file'), { target: { files: [file] } });
    expect(await screen.findAllByText(/Site JD\.pdf/)).toBeTruthy();
    expect(uploadRoleJdFile).toHaveBeenCalledWith('jr-site', file);
    fireEvent.click(screen.getByLabelText('Remove job description file'));
    await waitFor(() => expect(removeRoleJdFile).toHaveBeenCalledWith('jr-site'));
  });

  it('copies from the same role in another company, listed first', async () => {
    render(<Host start={{ ...base, name: 'Site Supervisor' }} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Change' }));
    const pick = await screen.findByLabelText('Or copy from another role');
    await waitFor(() => expect([...pick.options].map(o => o.textContent).slice(1))
      .toEqual(['Site Supervisor - Greens A (Supervisor JD.pdf)', 'Clerk - Greens A']));
    fireEvent.change(pick, { target: { value: 'jr-sup-a' } });
    await waitFor(() => expect(copyRoleJd).toHaveBeenCalledWith('jr-site', 'jr-sup-a'));
  });
});

describe('RoleHiringDocs - the hiring packet', () => {
  it('adds a document that takes the place of the packet\'s own', async () => {
    render(<Host start={base} />);
    expect(await screen.findByText(/Nothing extra - this role signs exactly/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Add a Document to the Hiring Packet' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Add Confidentiality Agreement - Construction' }));
    fireEvent.change(screen.getByLabelText("The packet's document it takes the place of"), { target: { value: 't-nda' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(lastBody()).toEqual({ hiring_docs: [{ templateId: 't-nda-con', replaces: 't-nda', country: '', region: '' }] }));
  });

  // 12/08/2026: "that NDA only to be applicable for US based employees ... the India should go to them".
  it('keeps a document for one country or state, and the row says who it is for', async () => {
    render(<Host start={base} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add a Document to the Hiring Packet' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Add Confidentiality Agreement - Construction' }));
    expect(screen.queryByLabelText('State')).toBeNull();                      // no state until a country with states is picked
    fireEvent.change(screen.getByLabelText('Country'), { target: { value: 'US' } });
    fireEvent.change(screen.getByLabelText('State'), { target: { value: 'CA' } });
    fireEvent.change(screen.getByLabelText('Country'), { target: { value: 'IN' } });   // another country drops the state
    expect(screen.queryByLabelText('State')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(lastBody()).toEqual({ hiring_docs: [{ templateId: 't-nda-con', replaces: '', country: 'IN', region: '' }] }));
    expect(await screen.findByText(/for hires in India/)).toBeTruthy();
  });

  // Pranshu, 12/21/2026: the offer's documents ask who they are for too - never where they go.
  it('keeps an offer document for one country or state, and Change edits who it is for', async () => {
    render(<Host start={base} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add a Document to the Offer' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Add Standard Confidentiality Agreement' }));
    expect(screen.queryByText('Where It Goes')).toBeNull();                    // an offer document always goes after
    expect(screen.getByText('Who It Is For')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Country'), { target: { value: 'IN' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(lastBody()).toEqual({ offer_docs: [{ kind: 'jd' }, { kind: 'doc', templateId: 't-nda', country: 'IN', region: '' }] }));
    expect(await screen.findByText(/for hires in India/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Change who Standard Confidentiality Agreement is for' }));
    expect(screen.getByLabelText('Country').value).toBe('IN');                 // opens on what was saved
    fireEvent.change(screen.getByLabelText('Country'), { target: { value: 'US' } });
    fireEvent.change(screen.getByLabelText('State'), { target: { value: 'CA' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(lastBody()).toEqual({ offer_docs: [{ kind: 'jd' }, { kind: 'doc', templateId: 't-nda', country: 'US', region: 'CA' }] }));
    expect(await screen.findByText(/for hires in California/)).toBeTruthy();
  });
});

// Neil, 12/10/2026: "please add a duplicate from the role option, so that we
// don't have to start from scratch each time" - only the job description differs.
describe('RoleHiringDocs - Duplicate From Role', () => {
  const clerk = { id: 'jr-clerk', name: 'Clerk', department: 'Operations', job_description: 'Files things.',
    offer_docs: [{ kind: 'jd' }, { kind: 'doc', templateId: 't-nda' }], hiring_docs: [{ templateId: 't-nda-con', replaces: '', country: 'US', region: 'CA' }] };
  const empty = { id: 'jr-empty', name: 'Driver', offer_docs: [{ kind: 'jd' }], hiring_docs: [] };

  it('copies the offer and packet documents in one save and never the job description', async () => {
    render(<RoleHiringDocs role={base} roles={[base, clerk, empty]} onSaved={() => {}} toastOk={() => {}} toastErr={() => {}} />);
    const pick = await screen.findByLabelText('Duplicate From Role');
    expect(within(pick).queryByRole('option', { name: /Driver/ })).toBeNull();      // nothing to copy
    expect(within(pick).queryByRole('option', { name: /Site Manager I/ })).toBeNull(); // never itself
    fireEvent.change(pick, { target: { value: 'jr-clerk' } });
    await waitFor(() => expect(lastBody()).toEqual({
      offer_docs: [{ kind: 'jd' }, { kind: 'doc', templateId: 't-nda', country: '', region: '' }],
      hiring_docs: [{ templateId: 't-nda-con', replaces: '', country: 'US', region: 'CA' }],
    }));
    expect(lastBody().job_description).toBeUndefined();
  });

  it('is not offered when no other role has documents', () => {
    render(<RoleHiringDocs role={base} roles={[base, empty]} onSaved={() => {}} toastOk={() => {}} toastErr={() => {}} />);
    expect(screen.queryByLabelText('Duplicate From Role')).toBeNull();
  });
});
