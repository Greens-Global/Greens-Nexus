import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// Pranshu, 12/06/2026: tick several templates and delete them at once; and a
// published template's category can be changed.
const calls = vi.hoisted(() => ({ getDocTemplates: vi.fn(), deleteDocTemplate: vi.fn(), updateDocTemplate: vi.fn() }));
vi.mock('../api', () => ({ api: new Proxy({}, { get: (_t, k) => (...a) => (calls[k] ? calls[k](...a) : Promise.resolve([])) }) }));
vi.mock('./DocumentBuilder', () => ({ default: () => <div>builder</div> }));
vi.mock('./EgnyteBrowser', () => ({ default: () => <div>egnyte</div> }));
vi.mock('./WordTemplateWizard', () => ({ default: () => <div>word wizard</div> }));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ can: () => true }) }));
vi.mock('../ui/dialog', () => ({ dialog: { confirm: async (_m, o) => { await o?.onConfirm?.(); return true; }, prompt: async () => '  onboarding  ' } }));

const { default: DocumentTemplates } = await import('./DocumentTemplates');
const tpl = (id, name, extra = {}) => ({ id, name, category: 'hr', status: 'active', state: 'published', department: '', publishedVersion: 1, ...extra });

beforeEach(() => {
  Object.values(calls).forEach((f) => f.mockReset());
  calls.getDocTemplates.mockResolvedValue([tpl('t1', 'Joining Letter'), tpl('t2', 'Relieving Letter'), tpl('t3', 'Visa NOC')]);
  calls.updateDocTemplate.mockResolvedValue({});
});

async function openHr() {
  render(<DocumentTemplates toastOk={toastOk} toastErr={toastErr} />);
  fireEvent.click(await screen.findByRole('button', { name: 'HR, 3 templates' }));
  await screen.findByRole('table');
}
const toastOk = vi.fn();
const toastErr = vi.fn();

describe('Templates - several at once', () => {
  it('deletes the ticked templates and names one the server keeps', async () => {
    calls.deleteDocTemplate.mockImplementation((id) => (id === 't2'
      ? Promise.reject(new Error('Cannot delete a template that has generated documents - archive it instead')) : Promise.resolve({ ok: true })));
    await openHr();
    expect(screen.queryByRole('status')).toBeNull();                       // nothing ticked, no Delete line
    fireEvent.click(screen.getByLabelText('Select Joining Letter'));
    fireEvent.click(screen.getByLabelText('Select Relieving Letter'));
    expect(screen.getByRole('status').textContent).toContain('2 selected');
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(calls.deleteDocTemplate).toHaveBeenCalledTimes(2));
    expect(calls.deleteDocTemplate.mock.calls.map((c) => c[0]).sort()).toEqual(['t1', 't2']);
    await waitFor(() => expect(toastOk).toHaveBeenCalledWith('Deleted 1 template'));
    expect(toastErr.mock.calls[0][0]).toContain('Relieving Letter: Cannot delete');
  });

  it('the header box ticks every template shown', async () => {
    await openHr();
    fireEvent.click(screen.getByLabelText('Select every template shown'));
    expect(screen.getByRole('status').textContent).toContain('3 selected');
  });

  it('changes a published template\'s category from its panel', async () => {
    await openHr();
    fireEvent.click(screen.getByText('Visa NOC'));
    const pick = await screen.findByLabelText('Category');
    fireEvent.change(pick, { target: { value: 'legal' } });
    await waitFor(() => expect(calls.updateDocTemplate).toHaveBeenCalledWith('t3', { category: 'legal' }));
  });

  it('moves the ticked templates to a category, a new one named on the spot (12/17/2026)', async () => {
    calls.getDocTemplates.mockResolvedValue([tpl('t1', 'Joining Letter'), tpl('t2', 'Relieving Letter'),
      tpl('t3', 'Visa NOC'), tpl('t4', 'Badge Form', { category: 'Onboarding' })]);
    await openHr();
    fireEvent.click(screen.getByLabelText('Select Joining Letter'));
    fireEvent.click(screen.getByLabelText('Select Visa NOC'));
    const move = screen.getByLabelText('Move to category');
    expect([...move.options].map((o) => o.text)).toEqual(expect.arrayContaining(['Legal', 'Onboarding', 'New Category...']));
    fireEvent.change(move, { target: { value: '__new__' } });       // typed "  onboarding  " joins Onboarding
    await waitFor(() => expect(calls.updateDocTemplate).toHaveBeenCalledTimes(2));
    expect(calls.updateDocTemplate.mock.calls).toEqual([['t1', { category: 'Onboarding' }], ['t3', { category: 'Onboarding' }]]);
    await waitFor(() => expect(toastOk).toHaveBeenCalledWith('Moved 2 templates to Onboarding'));
  });
});
