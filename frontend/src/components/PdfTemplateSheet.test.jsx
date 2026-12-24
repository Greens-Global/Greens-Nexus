// PDF template fields (12/18/2026): the sheet opens over a PDF, a picked
// field lands where the page is clicked, and Save sends the file with the
// fields - never a blank screen on the way.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

vi.mock('./esign/PdfDoc', () => {
  const PdfDoc = ({ file, renderOverlay }) => (
    <div data-testid="pdf" data-src={file?.name || ''} style={{ position: 'relative' }}>{renderOverlay?.(0)}</div>
  );
  return { PdfDoc, default: PdfDoc };
});
vi.mock('../api', () => ({
  api: {
    getDocVariables: vi.fn(() => Promise.resolve([
      { token: 'full_name', label: 'Full name', group: 'Person' },
      { token: 'job_title', label: 'Job title', group: 'Person' },
      { token: 'template.name', label: 'Template name', group: 'Template' },
    ])),
    createPdfTemplate: vi.fn(() => Promise.resolve({ id: 't1', name: 'Form W-4' })),
    updateDocTemplate: vi.fn(() => Promise.resolve({})),
    publishDocTemplate: vi.fn(() => Promise.resolve({ id: 't1', name: 'Form W-4' })),
    docTemplatePdfFile: vi.fn(() => Promise.resolve({ blob: new Blob(['%PDF'], { type: 'application/pdf' }) })),
  },
}));

const { api } = await import('../api');
const { default: PdfTemplateSheet, kindOf, saveProblem, fieldName } = await import('./PdfTemplateSheet');

const file = new File(['%PDF-1.4'], 'fw4.pdf', { type: 'application/pdf' });
const page = () => screen.getByTestId('pdf').querySelector('[data-ptpage]');
const clickPage = (x, y) => {
  const el = page();
  el.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 1000, right: 1000, bottom: 1000 });
  fireEvent.click(el, { clientX: x, clientY: y });
};

describe('PdfTemplateSheet', () => {
  beforeEach(() => vi.clearAllMocks());

  it('places a picked field where the page is clicked and saves the file with it', async () => {
    const onSaved = vi.fn();
    render(<PdfTemplateSheet file={file} defaultName="fw4" onClose={vi.fn()} onSaved={onSaved} />);
    expect(screen.getByLabelText('Template Name')).toHaveValue('fw4');
    expect(screen.getByText('No fields yet.')).toBeInTheDocument();

    // Nothing in hand: a click on the page places nothing.
    clickPage(300, 400);
    expect(page().querySelectorAll('[data-field]')).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: /^Number/ }));
    clickPage(300, 400);
    expect(page().querySelectorAll('[data-field]')).toHaveLength(1);
    fireEvent.change(screen.getByLabelText('Field Name'), { target: { value: 'Allowances' } });
    const box = screen.getByRole('group', { name: 'Allowances field, selected' });
    // Its own keys only: an arrow nudges it, and a key pressed elsewhere leaves it alone.
    const left = box.style.left;
    fireEvent.keyDown(box, { key: 'ArrowRight' });
    expect(box.style.left).not.toBe(left);
    fireEvent.keyDown(screen.getByRole('button', { name: /^Text/ }), { key: 'Delete' });
    expect(page().querySelectorAll('[data-field]')).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: /^Variable/ }));
    clickPage(300, 500);
    await waitFor(() => expect(screen.getByLabelText('Prints')).toHaveValue('full_name'));
    expect(screen.queryByRole('option', { name: 'Template name' })).toBeNull();
    expect(screen.getByText('1 to fill, 1 printed by Nexus.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Save Template' }));
    await waitFor(() => expect(api.createPdfTemplate).toHaveBeenCalledTimes(1));
    const form = api.createPdfTemplate.mock.calls[0][0];
    expect(form.get('file').name).toBe('fw4.pdf');
    expect(form.get('name')).toBe('fw4');
    const sent = JSON.parse(form.get('fields'));
    expect(sent.map(f => [f.type, f.format || f.merge, f.role || ''])).toEqual([['text', 'number', 'employee'], ['merge', 'full_name', '']]);
    expect(sent[0]).toMatchObject({ label: 'Allowances', page: 0, required: true });
    expect(sent[0].x).toBeCloseTo(0.302, 3);      // placed at 0.3, nudged once
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
  });

  it('a text field takes letters and numbers, and each field is required or optional', async () => {
    render(<PdfTemplateSheet file={file} defaultName="i-9" onClose={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /^Text And Numbers/ }));
    clickPage(300, 200);                                              // required, as a new field starts
    fireEvent.change(screen.getByLabelText('New Fields Are'), { target: { value: 'optional' } });
    clickPage(300, 300);                                              // optional from the start
    clickPage(300, 400);
    fireEvent.change(screen.getByLabelText('Required Or Optional'), { target: { value: 'required' } });   // changed on the field itself
    expect([...page().querySelectorAll('[data-field]')].map(b => b.textContent.includes('*'))).toEqual([true, false, true]);

    fireEvent.click(screen.getByRole('button', { name: 'Save Template' }));
    await waitFor(() => expect(api.createPdfTemplate).toHaveBeenCalledTimes(1));
    const sent = JSON.parse(api.createPdfTemplate.mock.calls[0][0].get('fields'));
    expect(sent.map(f => [f.type, f.format || '', f.required])).toEqual([['text', '', true], ['text', '', false], ['text', '', true]]);
  });

  it('says why it cannot save instead of sending', async () => {
    render(<PdfTemplateSheet file={file} defaultName="" onClose={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Save Template' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Give the template a name.');
    expect(api.createPdfTemplate).not.toHaveBeenCalled();
  });

  it('opens an existing template on its own file and saves its fields as published', async () => {
    const template = { id: 't1', name: 'Form W-4', category: 'hr',
      content: { type: 'nexus-pdf', file: { path: 'esign/templates/x.pdf', name: 'fw4.pdf', pages: 1 },
        fields: [{ id: 'a', type: 'check', page: 0, x: 0.1, y: 0.1, w: 0.02, h: 0.014, label: 'Single', required: false, role: 'employee' }] } };
    render(<PdfTemplateSheet template={template} onClose={vi.fn()} onSaved={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('pdf')).toHaveAttribute('data-src', 'fw4.pdf'));
    expect(api.docTemplatePdfFile).toHaveBeenCalledWith('t1');
    fireEvent.click(screen.getByRole('button', { name: 'Save Fields' }));
    await waitFor(() => expect(api.publishDocTemplate).toHaveBeenCalledWith('t1'));
    expect(api.updateDocTemplate.mock.calls[0][1].content.file.path).toBe('esign/templates/x.pdf');
  });

  it('names what a field is', () => {
    expect(kindOf({ type: 'text', format: 'date_mmddyyyy' })).toBe('date');
    expect(kindOf({ type: 'date' })).toBe('signed');
    expect(fieldName({ type: 'merge', merge: 'shirt_size' })).toBe('Shirt Size');
    expect(saveProblem('W-4', [{ type: 'radio', options: ['Yes', ' '] }])).toMatch(/two choices/);
    expect(saveProblem('W-4', [{ type: 'merge', merge: '' }])).toMatch(/variable/);
  });
});
