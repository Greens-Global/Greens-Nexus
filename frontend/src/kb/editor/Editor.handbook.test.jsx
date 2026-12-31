// The handbook's two saves (Pranshu, 12/31/2026).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

const blocks = { type: 'doc', content: [{ type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Hours' }] }, { type: 'paragraph', content: [{ type: 'text', text: 'Ten minutes.' }] }] };
const page = { id: 'kb_employee_handbook', title: 'Employee Handbook', summary: '', page_type: 'policy', status: 'approved', version: '1.0', blocks, tags: [], departments: [], collection: [], embeds: {} };
const rev = { id: 'rev_1', status: 'draft', title: page.title, summary: '', blocks, updated_at: 'x' };
const named = vi.hoisted(() => ({ kbPage: vi.fn(), kbOpenRevision: vi.fn(), kbSubmitRevision: vi.fn(), kbUpdateRevision: vi.fn() }));
vi.mock('../../api', () => ({ api: new Proxy({}, { get: (_, k) => named[k] || (() => Promise.resolve([])) }) }));
vi.mock('../../contexts/RoleContext', () => ({ useRole: () => ({}), ROLES: {} }));
const prompt = vi.hoisted(() => vi.fn());
vi.mock('../../ui/dialog', () => ({ dialog: { prompt, confirm: vi.fn() } }));
const { default: Editor } = await import('./Editor');
const { ToastProvider } = await import('../components/Toast');

const show = async () => { render(<ToastProvider><Editor id="kb_employee_handbook" me={{}} /></ToastProvider>); return screen.findByRole('button', { name: 'Save and Get Acknowledged' }); };
beforeEach(() => { named.kbPage.mockResolvedValue(page); named.kbOpenRevision.mockResolvedValue(rev); named.kbUpdateRevision.mockResolvedValue(rev); named.kbSubmitRevision.mockReset().mockResolvedValue({}); prompt.mockReset(); });
afterEach(cleanup);

describe('editing the handbook', () => {
  it('offers Save and Save and Get Acknowledged, and none of the page settings', async () => {
    await show();
    expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy();
    expect(screen.queryByText('Settings')).toBeNull();
    expect(screen.queryByRole('button', { name: /Steps|Add Block|Submit/ })).toBeNull();
  });
  it('sends the kind of save that was pressed, and nothing when it is canceled', async () => {
    const ack = await show();
    prompt.mockResolvedValueOnce(null);
    fireEvent.click(ack);
    await waitFor(() => expect(prompt).toHaveBeenCalledTimes(1));
    expect(named.kbSubmitRevision).not.toHaveBeenCalled();
    prompt.mockResolvedValue('New rule');
    fireEvent.click(ack);
    await waitFor(() => expect(named.kbSubmitRevision).toHaveBeenLastCalledWith('rev_1', { change_kind: 'major', change_note: 'New rule' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(named.kbSubmitRevision).toHaveBeenLastCalledWith('rev_1', { change_kind: 'minor', change_note: 'New rule' }));
  });
  it('sends the newest words even when an earlier save is still on its way', async () => {
    const ack = await show();
    const line = screen.getByLabelText('Summary');
    let finish;
    named.kbUpdateRevision.mockReset()
      .mockImplementationOnce(() => new Promise((r) => { finish = () => r({ ...rev, updated_at: 'y' }); }))
      .mockResolvedValue({ ...rev, updated_at: 'z' });
    prompt.mockResolvedValue('');
    fireEvent.change(line, { target: { value: 'First' } });
    await waitFor(() => expect(named.kbUpdateRevision).toHaveBeenCalledTimes(1), { timeout: 4000 });   // the autosave
    fireEvent.change(line, { target: { value: 'Second' } });
    finish();
    await waitFor(() => expect(ack.disabled).toBe(false));
    fireEvent.click(ack);
    await waitFor(() => expect(named.kbSubmitRevision).toHaveBeenCalledTimes(1));
    expect(named.kbUpdateRevision).toHaveBeenLastCalledWith('rev_1', expect.objectContaining({ summary: 'Second', rev: 'y' }));
  });
  it('does not trip over its own autosave while the question is open', async () => {
    const ack = await show();
    named.kbUpdateRevision.mockReset().mockResolvedValue({ ...rev, updated_at: 'y' });
    let answer;
    prompt.mockImplementation(() => new Promise((r) => { answer = r; }));
    fireEvent.change(screen.getByLabelText('Summary'), { target: { value: 'New' } });
    fireEvent.click(ack);
    await waitFor(() => expect(named.kbUpdateRevision).toHaveBeenCalledTimes(1), { timeout: 4000 });
    answer('');
    await waitFor(() => expect(named.kbSubmitRevision).toHaveBeenCalledTimes(1));
    expect(named.kbUpdateRevision).toHaveBeenCalledTimes(1);   // nothing left to save, so no second save with an old rev
  });
  it('waits while a change is with the approver', async () => {
    named.kbOpenRevision.mockResolvedValue({ ...rev, status: 'in_review' });
    render(<ToastProvider><Editor id="kb_employee_handbook" me={{}} /></ToastProvider>);
    await screen.findByText(/waiting for a Super Administrator/);
  });
});
