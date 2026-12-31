import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const calls = vi.hoisted(() => ({ get: vi.fn(), save: vi.fn(), book: vi.fn(), load: vi.fn() }));
vi.mock('../api', () => ({ api: { employeeHandbook: calls.get, employeeHandbookSave: calls.save, kbHandbook: calls.book, kbLoadHandbook: calls.load } }));

import EmployeeHandbookRow, { NexusHandbookRow } from './EmployeeHandbookRow';
import EmployeeHandbookSettings from './EmployeeHandbookSettings';

const LINK = 'https://files.example.com/fl/handbook';

// Employee Handbook (Neil, 12/02/2026): the row in My Documents and its link in Settings.
describe('Employee Handbook', () => {
  beforeEach(() => { Object.values(calls).forEach((c) => c.mockReset()); calls.book.mockResolvedValue({ can_edit: false }); });

  it('My Documents opens the folder in a new tab', () => {
    render(<EmployeeHandbookRow url={LINK} />);
    const a = screen.getByRole('link', { name: /Employee Handbook/ });
    expect(a.getAttribute('href')).toBe(LINK);
    expect(a.getAttribute('target')).toBe('_blank');
    expect(a.getAttribute('rel')).toBe('noopener noreferrer');
    // No line under the name (Pranshu, 12/02/2026).
    expect(a.textContent.replace(/\s+/g, ' ').trim()).toBe('Employee Handbook Open');
  });

  it('shows no row without a link, or with one that is not https', () => {
    const { container, rerender } = render(<EmployeeHandbookRow url="" />);
    expect(container.firstChild).toBeNull();
    rerender(<EmployeeHandbookRow url="javascript:alert(1)" />);
    expect(container.firstChild).toBeNull();
  });

  it('Settings saves the link once it changed', async () => {
    calls.get.mockResolvedValue({ url: '', canEdit: true });
    calls.save.mockResolvedValue({ url: LINK, canEdit: true });
    const toastOk = vi.fn();
    render(<EmployeeHandbookSettings toastOk={toastOk} />);
    const box = await screen.findByLabelText(/Handbook Folder/);
    expect(screen.getByRole('button', { name: 'Save' }).disabled).toBe(true);
    fireEvent.change(box, { target: { value: ` ${LINK} ` } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.save).toHaveBeenCalledWith(LINK));
    await waitFor(() => expect(toastOk).toHaveBeenCalledWith('Employee Handbook folder saved.'));
  });

  it('Settings is read only for someone who may not change it, and says a failed load', async () => {
    calls.get.mockResolvedValueOnce({ url: LINK, canEdit: false });
    const { unmount } = render(<EmployeeHandbookSettings />);
    expect((await screen.findByLabelText(/Handbook Folder/)).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    unmount();
    calls.get.mockRejectedValueOnce(new Error('Server said no'));
    render(<EmployeeHandbookSettings />);
    expect(await screen.findByText('Server said no')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  // The handbook kept in Nexus (Pranshu, 12/31/2026).
  it('My Documents asks the employee to sign, then says when they did', () => {
    const book = { id: 'kb_employee_handbook', available: true, title: 'Employee Handbook', required: true, signed: false, due: '2027-01-15' };
    const went = vi.fn();
    window.addEventListener('nexus:navigate', (e) => went(e.detail));
    const { container, rerender } = render(<NexusHandbookRow book={{ ...book, available: false }} />);
    expect(container.firstChild).toBeNull();
    rerender(<NexusHandbookRow book={book} />);
    expect(screen.getByText('Read it and sign it by 01/15/2027')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Read and Sign' }));
    expect(went).toHaveBeenCalledWith({ view: 'sop', sub: 'page:kb_employee_handbook' });
    rerender(<NexusHandbookRow book={{ ...book, signed: true, signed_on: '2027-01-04' }} />);
    expect(screen.getByText('You signed it on 01/04/2027')).toBeTruthy();
  });

  it('Settings loads the handbook from a file once, and refuses a file that is not one', async () => {
    calls.get.mockResolvedValue({ url: '', canEdit: true });
    calls.book.mockResolvedValue({ id: 'kb_employee_handbook', can_edit: true, exists: false });
    calls.load.mockResolvedValue({ id: 'kb_employee_handbook' });
    const toastErr = vi.fn();
    render(<EmployeeHandbookSettings toastErr={toastErr} />);
    await screen.findByRole('button', { name: 'Load From a File' });
    const box = screen.getByLabelText('Handbook file');
    const file = (words) => ({ target: { files: [Object.assign(new File([words], 'h.json'), { text: async () => words })] } });
    fireEvent.change(box, file('%PDF-1.7'));
    await waitFor(() => expect(toastErr).toHaveBeenCalledWith('That is not a handbook file.'));
    expect(calls.load).not.toHaveBeenCalled();
    const blocks = { type: 'doc', content: [] };
    fireEvent.change(box, file(JSON.stringify({ title: 'T', summary: 'S', blocks })));
    await waitFor(() => expect(calls.load).toHaveBeenCalledWith({ title: 'T', summary: 'S', blocks }));
  });
});
