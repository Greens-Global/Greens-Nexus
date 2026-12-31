// The handbook in the Documents editor (Pranshu, 12/31/2026). The editor has its
// own tests; here: where it saves, the two Save buttons, and nothing lost.
import { StrictMode } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

const para = (text) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const blocks = { type: 'doc', content: [para('Ten minutes.')] };
const rev = { id: 'rev_1', status: 'draft', title: 'Employee Handbook', summary: '', blocks, updated_at: 'x', page: { status: 'approved', version: '1.0' } };
const named = vi.hoisted(() => ({ kbOpenRevision: vi.fn(), kbSubmitRevision: vi.fn(), kbUpdateRevision: vi.fn() }));
const ask = vi.hoisted(() => ({ prompt: vi.fn(), confirm: vi.fn() }));
const goKb = vi.hoisted(() => vi.fn());
const got = vi.hoisted(() => ({}));
vi.mock('../../api', () => ({ api: named }));
vi.mock('../../ui/dialog', () => ({ dialog: ask }));
vi.mock('../lib', async (orig) => ({ ...(await orig()), goKb }));
vi.mock('./HandbookView', () => ({ HandbookPreview: ({ doc }) => <p>read: {JSON.stringify(doc)}</p> }));
vi.mock('../../components/DocumentBuilder', () => ({ default: ({ kind, kindApi, onClose }) => {
  Object.assign(got, { kind, kindApi });
  return <div>{kindApi.actions.map((a) => <button key={a.label} onClick={a.run}>{a.label}</button>)}<button onClick={onClose}>close</button></div>;
} }));
const { default: HandbookEditor } = await import('./HandbookEditor');
const { ToastProvider } = await import('../components/Toast');

const show = async () => { render(<ToastProvider><HandbookEditor /></ToastProvider>); return screen.findByRole('button', { name: 'Save and Get Acknowledged' }); };
const type = (text) => got.kindApi.update('', { content: { pages: [{ json: { content: [para(text), { type: 'pageBreak' }] } }, { json: { content: [para('End')] } }], header: {} } });
beforeEach(() => {
  vi.clearAllMocks();
  named.kbOpenRevision.mockResolvedValue(rev);
  named.kbUpdateRevision.mockReset().mockResolvedValue({ ...rev, updated_at: 'y' });
  named.kbSubmitRevision.mockResolvedValue({});
  ask.prompt.mockReset();
});
afterEach(cleanup);

describe('editing the handbook', () => {
  it('opens its words in the Documents editor and saves every page as one document', async () => {
    await show();
    expect(got.kind).toBe('handbook');
    expect((await got.kindApi.get()).content.pages[0].json).toBe(blocks);
    await type('Fifteen.');
    expect(named.kbUpdateRevision).toHaveBeenCalledWith('rev_1', { blocks: { type: 'doc', content: [para('Fifteen.'), para('End')] }, rev: 'x' });
  });
  it('sends the kind of save that was pressed, and nothing when it is canceled', async () => {
    const ack = await show();
    ask.prompt.mockResolvedValueOnce(null).mockResolvedValue('New rule');
    fireEvent.click(ack);
    await waitFor(() => expect(ask.prompt).toHaveBeenCalledTimes(1));
    expect(named.kbSubmitRevision).not.toHaveBeenCalled();
    fireEvent.click(ack);
    await waitFor(() => expect(named.kbSubmitRevision).toHaveBeenLastCalledWith('rev_1', { change_kind: 'major', change_note: 'New rule' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(named.kbSubmitRevision).toHaveBeenLastCalledWith('rev_1', { change_kind: 'minor', change_note: 'New rule' }));
  });
  it('takes a Super Administrator to the review screen, and anyone else back to the handbook', async () => {
    ask.prompt.mockResolvedValue('');
    const ack = await show();
    named.kbSubmitRevision.mockResolvedValueOnce({ can_review: true }).mockResolvedValueOnce({ can_review: false });
    fireEvent.click(ack);
    await waitFor(() => expect(goKb).toHaveBeenLastCalledWith('revision', 'rev_1'));
    fireEvent.click(ack);
    await waitFor(() => expect(goKb).toHaveBeenLastCalledWith('page', 'kb_employee_handbook'));
  });
  it('keeps one set of saves when React mounts the screen twice', async () => {
    render(<StrictMode><ToastProvider><HandbookEditor /></ToastProvider></StrictMode>);
    await screen.findByRole('button', { name: 'Save' });
    const first = got.kindApi;
    await waitFor(() => expect(named.kbOpenRevision).toHaveBeenCalledTimes(2));
    await type('One');
    await type('Two');
    expect(got.kindApi).toBe(first);
    expect(named.kbUpdateRevision).toHaveBeenLastCalledWith('rev_1', expect.objectContaining({ rev: 'y' }));
  });
  it('saves one at a time, each with the stamp of the one before', async () => {
    await show();
    let finish;
    named.kbUpdateRevision.mockReset().mockImplementationOnce(() => new Promise((r) => { finish = () => r({ updated_at: 'y' }); })).mockResolvedValue({ updated_at: 'z' });
    type('First');
    await waitFor(() => expect(named.kbUpdateRevision).toHaveBeenCalledTimes(1));
    const second = type('Second');
    expect(named.kbUpdateRevision).toHaveBeenCalledTimes(1);
    finish();
    await second;
    expect(named.kbUpdateRevision).toHaveBeenLastCalledWith('rev_1', { blocks: { type: 'doc', content: [para('Second'), para('End')] }, rev: 'y' });
  });
  it('keeps words whose save failed: Save sends them again, and Close asks first', async () => {
    const ack = await show();
    named.kbUpdateRevision.mockRejectedValue(new Error('No signal'));
    await expect(type('Kept')).rejects.toThrow();
    ask.prompt.mockResolvedValue('');
    fireEvent.click(ack);
    await waitFor(() => expect(named.kbUpdateRevision).toHaveBeenCalledTimes(2));
    expect(named.kbSubmitRevision).not.toHaveBeenCalled();
    const leaving = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(leaving);
    expect(leaving.defaultPrevented).toBe(true);
    ask.confirm.mockResolvedValue(false);
    fireEvent.click(screen.getByText('close'));
    await waitFor(() => expect(ask.confirm).toHaveBeenCalled());
    expect(goKb).not.toHaveBeenCalled();
    named.kbUpdateRevision.mockResolvedValue({ updated_at: 'y' });
    fireEvent.click(ack);
    await waitFor(() => expect(named.kbSubmitRevision).toHaveBeenCalledTimes(1));
    expect(named.kbUpdateRevision).toHaveBeenLastCalledWith('rev_1', expect.objectContaining({ blocks: { type: 'doc', content: [para('Kept'), para('End')] } }));
  });
  it('saves the line under the title each time it changes, back to the first words too', async () => {
    await show();
    const box = screen.getByLabelText('Line Under the Title');
    for (const value of ['March', '']) {
      fireEvent.change(box, { target: { value } });
      fireEvent.blur(box);
      await waitFor(() => expect(named.kbUpdateRevision).toHaveBeenLastCalledWith('rev_1', expect.objectContaining({ summary: value })));
    }
    fireEvent.blur(box);
    expect(named.kbUpdateRevision).toHaveBeenCalledTimes(2);
  });
  it('waits while a change is with the approver', async () => {
    named.kbOpenRevision.mockResolvedValue({ ...rev, status: 'in_review' });
    render(<ToastProvider><HandbookEditor /></ToastProvider>);
    await screen.findByText(/waiting for a Super Administrator/);
  });
});
