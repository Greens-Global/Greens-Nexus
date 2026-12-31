// The Employee Handbook's reader: one place to sign, the signer's own date,
// and nothing to sign for the people it does not ask. Made-up wording only.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import { LOCAL_TZ } from '../../lib/worldClockZones';

const h = (level, text) => ({ type: 'heading', attrs: { level }, content: [{ type: 'text', text }] });
const p = (text) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const cell = (type, text) => ({ type, content: [p(text)] });
const BLOCKS = { type: 'doc', content: [
  h(1, 'Introduction'), p('Hello there.'),
  h(1, 'Section 1: Hours'), h(2, 'Rest Breaks'), p('Ten minutes each.'), h(3, 'When'), p('Near the middle.'),
  { type: 'table', content: [{ type: 'tableRow', content: [cell('tableHeader', 'Hours'), cell('tableHeader', 'Breaks')] }, { type: 'tableRow', content: [cell('tableCell', 'Six'), cell('tableCell', 'One')] }] },
  h(1, 'Acknowledgment'), p('I have read it.'), { type: 'horizontalRule' }, p('All rights reserved.'),
] };
const ask = { required: true, signed: false, signed_at: '', signed_on: '', due: '2027-01-15', overdue_days: 0 };
const page = (over = {}) => ({ id: 'kb_employee_handbook', title: 'Employee Handbook', summary: 'Revised January 2027', status: 'approved', version: '1.0', require_ack: true, can_edit: false, open_revision: null, blocks: BLOCKS, signoff: ask, ...over });
const api = vi.hoisted(() => ({ kbPage: vi.fn(), kbSign: vi.fn(), kbPrintUrl: () => '#print' }));
vi.mock('../../api', () => ({ api }));
const { default: HandbookView } = await import('./HandbookView');
const { ToastProvider } = await import('../components/Toast');

const show = async (over) => {
  api.kbPage.mockResolvedValue(page(over));
  render(<ToastProvider><HandbookView me={{ name: 'Ann Test' }} /></ToastProvider>);
  await screen.findByRole('heading', { level: 1, name: 'Employee Handbook' });
};
beforeEach(() => { api.kbPage.mockReset(); api.kbSign.mockReset(); });
afterEach(() => { cleanup(); window.location.hash = ''; });

describe('Employee Handbook', () => {
  it('shows the whole text with headings one under the other and one signing place, after the acknowledgment', async () => {
    await show();
    expect(screen.getByRole('heading', { level: 2, name: 'Hours' })).toBeTruthy();
    expect(screen.getByRole('heading', { level: 3, name: 'Rest Breaks' })).toBeTruthy();
    expect(screen.getByRole('heading', { level: 4, name: 'When' })).toBeTruthy();
    expect(screen.getAllByLabelText('Employee signature')).toHaveLength(1);
    const order = document.querySelector('.hb-main').textContent;
    expect(order.indexOf('I have read it.')).toBeLessThan(order.indexOf('Employee signature'));
    expect(order.indexOf('Employee signature')).toBeLessThan(order.indexOf('All rights reserved.'));
    expect(order).toContain('by 01/15/2027');
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
  });

  it('signs with the version on the screen and the person\'s own time zone, then says when', async () => {
    api.kbSign.mockResolvedValue({ ...ask, signed: true, signed_at: '2027-01-05T02:30:00Z', signed_on: '2027-01-04' });
    await show();
    const form = document.getElementById('hb-sign');
    fireEvent.change(screen.getByLabelText('Employee signature'), { target: { value: 'Ann' } });
    fireEvent.submit(form);
    expect(screen.getByRole('alert').textContent).toBe('Type your full name to sign.');
    expect(api.kbSign).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Employee signature'), { target: { value: 'Ann Test' } });
    fireEvent.submit(form);
    await screen.findByText('Signed by Ann Test on 01/04/2027.');
    expect(api.kbSign).toHaveBeenCalledWith('kb_employee_handbook', 'Ann Test', { time_zone: LOCAL_TZ, version: '1.0' });
    expect(screen.getByText('You signed this handbook on 01/04/2027.')).toBeTruthy();
    expect(screen.queryByText('You have not signed the handbook yet.')).toBeNull();
  });

  it('keeps the name and says why when the server refuses, and reloads a handbook that changed', async () => {
    api.kbSign.mockRejectedValue(Object.assign(new Error('This page changed while you were reading it.'), { status: 409 }));
    await show();
    fireEvent.change(screen.getByLabelText('Employee signature'), { target: { value: 'Ann Test' } });
    fireEvent.submit(document.getElementById('hb-sign'));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/changed while you were reading/));
    expect(api.kbPage).toHaveBeenCalledTimes(2);
  });

  it('asks nothing of a reader who does not sign, and gives HR its buttons', async () => {
    await show({ signoff: { ...ask, required: false }, can_edit: true, open_revision: { id: 'rev_1', status: 'in_review' } });
    expect(screen.queryByRole('button', { name: /Sign the Handbook/ })).toBeNull();
    expect(screen.queryByLabelText('Employee signature')).toBeNull();
    expect(screen.getByRole('button', { name: 'Who Signed' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Review It' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();   // it waits for approval
  });

  it('finds a policy by what it says', async () => {
    await show();
    const box = screen.getByRole('combobox');
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: 'six' } });
    const hit = within(screen.getByRole('listbox')).getByRole('option');
    expect(hit.textContent).toContain('Rest Breaks');
    expect(hit.textContent).toContain('Six - One');
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(window.location.hash).toBe('#rest-breaks');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('says who it is for when it is not theirs', async () => {
    api.kbPage.mockRejectedValue(Object.assign(new Error('no'), { status: 404 }));
    render(<ToastProvider><HandbookView me={null} /></ToastProvider>);
    await screen.findByText(/for California employees/);
  });
});
