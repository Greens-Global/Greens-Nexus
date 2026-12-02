import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const calls = vi.hoisted(() => ({ get: vi.fn(), save: vi.fn() }));
vi.mock('../api', () => ({ api: { employeeHandbook: calls.get, employeeHandbookSave: calls.save } }));

import EmployeeHandbookRow from './EmployeeHandbookRow';
import EmployeeHandbookSettings from './EmployeeHandbookSettings';

const LINK = 'https://files.example.com/fl/handbook';

// Employee Handbook (Neil, 12/02/2026): the row in My Documents and its link in Settings.
describe('Employee Handbook', () => {
  beforeEach(() => { calls.get.mockReset(); calls.save.mockReset(); });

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
});
