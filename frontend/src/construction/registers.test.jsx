// RFIs and submittals, the 12/29/2026 build: the add form is a sheet whose
// Number comes last; Save waits for a file that is still going up; several
// files make one RFI each; the rows on screen are the open job's; the people
// to pick from are the job's own first.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup, act, within } from '@testing-library/react';

vi.mock('../api', () => ({ api: {
  getConstructionRegister: vi.fn(), createConstructionRegisterItem: vi.fn(), updateConstructionRegisterItem: vi.fn(),
  deleteConstructionRegisterItem: vi.fn(), getPeopleDirectory: vi.fn(),
} }));
let finishUpload;
vi.mock('./lib/upload', () => ({
  DOC_MIME: ['application/pdf', 'image/jpeg', 'image/png'],
  filesFromPaste: () => [],
  uploadJobDocument: vi.fn(),
}));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ can: () => true, myEmail: 'pm@greensglobal.com' }) }));

const { api } = await import('../api');
const { uploadJobDocument } = await import('./lib/upload');
const { default: Registers } = await import('./Registers');
const { subjectFromFile } = await import('./lib/registers');

const project = { id: 'j1', name: 'Gate Motor Repair', today: '2026-12-29', canEdit: true, managerEmails: ['pm@greensglobal.com'], workerEmails: ['crew@greensglobal.com'] };
const pdf = (name) => new File(['%PDF'], name, { type: 'application/pdf' });

beforeEach(() => {
  vi.clearAllMocks();
  api.getConstructionRegister.mockResolvedValue([]);
  api.getPeopleDirectory.mockResolvedValue([
    { email: 'zed@greensglobal.com', name: 'Zed Other' }, { email: 'crew@greensglobal.com', name: 'Cory Crew' }, { email: 'pm@greensglobal.com', name: 'Pat Manager' },
  ]);
  api.createConstructionRegisterItem.mockImplementation(async (pid, kind, form) => ({ id: 'r1', ...form }));
  uploadJobDocument.mockImplementation((f) => new Promise((res) => { finishUpload = () => res({ url: `https://s/construction-media/construction/j1/${f.name}`, name: f.name, error: null }); }));
});
afterEach(cleanup);

const openAdd = async () => {
  render(<Registers project={project} canReview kinds={['rfis']} />);
  await waitFor(() => expect(api.getConstructionRegister).toHaveBeenCalled());
  fireEvent.click(await screen.findByRole('button', { name: /New/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: /^RFI$/ }).catch(() => screen.getByText('RFI')));
  return screen.findByRole('dialog', { name: 'New RFI' });
};

describe('the add form', () => {
  it('is a sheet; typing starts in Subject and Number comes last, left empty to be numbered', async () => {
    const sheet = await openAdd();
    const labels = [...sheet.querySelectorAll('[data-register-add] .form-label')].map((l) => l.textContent);
    expect(labels[0]).toBe('Subject');
    expect(labels[labels.length - 1]).toBe('Number (Optional)');
    expect(within(sheet).getByText(/takes the next number on the job/)).toBeInTheDocument();
    expect(within(sheet).getByPlaceholderText('What is being asked about')).toHaveFocus();
  });

  it('Save waits while the file is still going up, then files the RFI with it', async () => {
    const sheet = await openAdd();
    fireEvent.change(within(sheet).getByPlaceholderText('What is being asked about'), { target: { value: 'Slab thickness at grid C' } });
    fireEvent.change(sheet.querySelector('input[type="file"]'), { target: { files: [pdf('rfi-3.pdf')] } });
    await within(sheet).findByText(/Save waits for it/);
    expect(within(sheet).getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(api.createConstructionRegisterItem).not.toHaveBeenCalled();
    await act(async () => { finishUpload(); });
    await waitFor(() => expect(within(sheet).getByRole('button', { name: 'Save' })).not.toBeDisabled());
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.createConstructionRegisterItem).toHaveBeenCalledTimes(1));
    expect(api.createConstructionRegisterItem.mock.calls[0][2]).toEqual({
      subject: 'Slab thickness at grid C', document_urls: ['https://s/construction-media/construction/j1/rfi-3.pdf'] });
  });

  it("lists the job's own people first", async () => {
    const sheet = await openAdd();
    const groups = [...within(sheet).getByLabelText('Who Answers').querySelectorAll('optgroup')];
    expect(groups.map((g) => g.label)).toEqual(['On This Job', 'Everyone Else (Add Them to the Job First)']);
    expect([...groups[0].querySelectorAll('option')].map((o) => o.textContent)).toEqual(['Cory Crew', 'Pat Manager']);
    expect([...groups[1].querySelectorAll('option')].map((o) => o.textContent)).toEqual(['Zed Other']);
  });
});

describe('several files at once', () => {
  it('make one RFI each, named from the file, and a file that is no PDF or photo is left out in words', async () => {
    uploadJobDocument.mockImplementation(async (f) => ({ url: `https://s/construction-media/construction/j1/${f.name}`, name: f.name, error: null }));
    const { container } = render(<Registers project={project} canReview kinds={['rfis']} />);
    await waitFor(() => expect(api.getConstructionRegister).toHaveBeenCalled());
    fireEvent.change(container.querySelector('input[aria-label="Files to make RFIs from"]'),
      { target: { files: [pdf('RFI 003 - Slab_thickness.pdf'), pdf('RFI 004 - Door hardware.pdf'), new File(['x'], 'notes.docx', { type: 'application/msword' })] } });
    await waitFor(() => expect(api.createConstructionRegisterItem).toHaveBeenCalledTimes(2));
    expect(api.createConstructionRegisterItem.mock.calls.map((c) => [c[1], c[2].subject, c[2].document_urls])).toEqual([
      ['rfis', 'RFI 003 - Slab thickness', ['https://s/construction-media/construction/j1/RFI 003 - Slab_thickness.pdf']],
      ['rfis', 'RFI 004 - Door hardware', ['https://s/construction-media/construction/j1/RFI 004 - Door hardware.pdf']],
    ]);
    const said = await waitFor(() => { const el = container.querySelector('[data-rfi-filing]'); expect(el.textContent).toMatch(/2 RFIs filed from 2 files/); return el; });
    expect(said.textContent).toMatch(/1 file left out - an RFI takes a PDF or a photo/);
  });

  it('reads a subject from a file name', () => {
    expect(subjectFromFile('RFI 003 - Slab_thickness.pdf')).toBe('RFI 003 - Slab thickness');
    expect(subjectFromFile('.pdf')).toBe('Untitled RFI');
  });
});

describe('one job straight after another', () => {
  it("reads the second job's rows - never the first job's under its name", async () => {
    api.getConstructionRegister.mockImplementation(async (pid) => [{ id: `${pid}-1`, number: 'RFI-001', subject: `Question on ${pid}`, status: 'open' }]);
    const { rerender } = render(<Registers project={{ ...project, id: 'A' }} canReview kinds={['rfis']} />);
    await screen.findByText(/Question on A/);
    rerender(<Registers project={{ ...project, id: 'B' }} canReview kinds={['rfis']} />);
    expect(await screen.findByText(/Question on B/)).toBeInTheDocument();
    expect(screen.queryByText(/Question on A/)).toBeNull();
  });
});
