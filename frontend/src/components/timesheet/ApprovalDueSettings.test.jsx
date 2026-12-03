import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// Settings > Time & Pay > Time Sheet Approval Due (Neil, 12/02/2026): the
// time saves as it is picked, the typed days through the group's one Save
// row, and a company's own setting can go back to the default.

const get = vi.fn();
const set = vi.fn();
vi.mock('../../api', () => ({
  api: { timeApprovalDueGet: (...a) => get(...a), timeApprovalDueSet: (...a) => set(...a) },
}));

const ApprovalDueSettings = (await import('./ApprovalDueSettings')).default;

beforeEach(() => {
  get.mockReset(); set.mockReset();
  get.mockResolvedValue({ days: 2, time: '17:00', company: '', hasOverride: false });
  set.mockImplementation((body) => Promise.resolve({ days: 2, time: '17:00', ...body, hasOverride: !body.reset }));
});

describe('ApprovalDueSettings', () => {
  it('shows the default and what it means for a period ending Saturday', async () => {
    render(<ApprovalDueSettings />);
    await screen.findByText('Days After the Period Ends');
    expect(screen.getByLabelText('Days after the period ends').value).toBe('2');
    expect(screen.getByLabelText('Approve by').value).toBe('17:00');
    expect(screen.getByText(/A bi-weekly period ending Saturday is due Monday at 5:00 PM/)).toBeTruthy();
  });

  it('saves the time as it is picked', async () => {
    const toastOk = vi.fn();
    render(<ApprovalDueSettings toastOk={toastOk} />);
    fireEvent.change(await screen.findByLabelText('Approve by'), { target: { value: '12:00' } });
    await waitFor(() => expect(set).toHaveBeenCalledWith({ days: 2, time: '12:00' }, ''));
    expect(toastOk).toHaveBeenCalledWith('Time sheets are now due by 12:00 PM.');
  });

  it('saves the typed days through Save', async () => {
    render(<ApprovalDueSettings />);
    fireEvent.change(await screen.findByLabelText('Days after the period ends'), { target: { value: '3' } });
    expect(screen.getByText(/due Tuesday at 5:00 PM/)).toBeTruthy();
    expect(set).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(set).toHaveBeenCalledWith({ days: 3, time: '17:00' }, ''));
  });

  it('refuses days out of range without saving', async () => {
    const toastErr = vi.fn();
    render(<ApprovalDueSettings toastErr={toastErr} />);
    fireEvent.change(await screen.findByLabelText('Days after the period ends'), { target: { value: '30' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(toastErr).toHaveBeenCalledWith('Choose 0 to 14 days.');
    expect(set).not.toHaveBeenCalled();
  });

  it('lets a company with its own go back to the default', async () => {
    get.mockResolvedValue({ days: 4, time: '09:00', company: 'c1', hasOverride: true });
    const onOverride = vi.fn();
    render(<ApprovalDueSettings company="c1" onOverride={onOverride} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Use the Default' }));
    await waitFor(() => expect(set).toHaveBeenCalledWith({ reset: true }, 'c1'));
    expect(onOverride).toHaveBeenCalledWith(true);
  });
});
