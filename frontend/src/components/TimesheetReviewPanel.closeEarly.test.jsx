import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// Close & Finalize Early (Neil, 12/16/2026): a real button beside Review &
// Approve while the period runs, for the manager side and HR; the sheet asks
// why, the last day worked and how it is signed (HR also gets Finalize Now
// Without a Signature); a hold confirms it.

const closeEarly = vi.fn(() => Promise.resolve({}));
vi.mock('../api', () => ({
  api: { timesheetReviewCloseEarly: (...a) => closeEarly(...a), timesheetReviewApprovePeriod: vi.fn() },
}));
vi.mock('./ESign', () => ({ SignModal: () => null }));
const confirm = vi.fn((opts) => opts.onConfirm());
vi.mock('../ui/dialog', async (orig) => ({ ...(await orig()), dialog: { confirm: (...a) => confirm(...a) } }));

const TimesheetReviewPanel = (await import('./TimesheetReviewPanel')).default;
const nameFor = (e) => ({ 'mgr@x.com': 'Max Test', 'emp@x.com': 'Erin Avery', 'hr@x.com': 'Hana Test' }[e] || e);
const open = {
  status: 'not_submitted', employeeEmail: 'emp@x.com', managerEmail: 'mgr@x.com', periodStart: '2026-12-13',
  periodEnd: '2026-12-26', rounds: [], parties: [], canApprove: true,
  agreeBlocker: 'This period runs to 12/26/2026. You can approve it after that day, once every day is in.',
  closeEarly: { today: '2026-12-16', lastWorked: '2026-12-15', workedThrough: { '2026-12-14': 480, '2026-12-15': 240 },
    workEmail: 'emp@x.com', personalEmail: 'erin@home.com', left: true },
};
const props = { self: false, anchor: '2026-12-16', periodLabel: '12/13/2026 - 12/26/2026', nameFor, onChanged: () => {} };

describe('Close & Finalize Early', () => {
  it('is a button beside Review & Approve while the period runs', () => {
    render(<TimesheetReviewPanel {...props} review={open} />);
    expect(screen.getByRole('button', { name: /Close & Finalize Early/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Review & Approve/ })).toBeTruthy();
  });

  it('is not there without the server saying so', () => {
    render(<TimesheetReviewPanel {...props} review={{ ...open, closeEarly: null }} />);
    expect(screen.queryByRole('button', { name: /Close & Finalize Early/ })).toBeNull();
  });

  it('closes it to print and sign, after a hold', async () => {
    render(<TimesheetReviewPanel {...props} review={open} />);
    fireEvent.click(screen.getByRole('button', { name: /Close & Finalize Early/ }));
    expect(screen.queryByText(/Finalize Now Without a Signature/)).toBeNull();   // HR only
    expect(screen.getByText(/12h 00m worked 12\/13\/2026 - 12\/15\/2026/)).toBeTruthy();
    // Neil, 12/16/2026: "Warning: Pay Period has not yet ended" on the sheet ...
    expect(screen.getByRole('alert').textContent).toMatch(/^Warning: Pay Period has not yet ended - it runs to 12\/26\/2026$/);
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(closeEarly).toHaveBeenCalled());
    expect(confirm.mock.calls[0][0].hold).toBe(true);
    expect(confirm.mock.calls[0][0].title).toBe("Close Erin Avery's Time Sheet Early?");
    // ... and on the "Are you sure?"
    const { container } = render(<>{confirm.mock.calls[0][0].message}</>);
    expect(container.textContent).toMatch(/^Warning: Pay Period has not yet ended - it runs to 12\/26\/2026This approves .* through 12\/15\/2026/);
    expect(closeEarly).toHaveBeenCalledWith('emp@x.com', '2026-12-13',
      { reason: 'leaving', through: '2026-12-15', how: 'paper', to: '', note: '' });
  });

  it('gives HR Finalize Now Without a Signature, and a typed reason', async () => {
    closeEarly.mockClear();
    render(<TimesheetReviewPanel {...props} review={{ ...open, isHr: true }} />);
    fireEvent.click(screen.getByRole('button', { name: /Close & Finalize Early/ }));
    fireEvent.click(screen.getByLabelText(/Something Else/));
    fireEvent.change(screen.getByPlaceholderText('Say why (required)'), { target: { value: 'Moved to a contractor role' } });
    fireEvent.click(screen.getByLabelText(/Finalize Now Without a Signature/));
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(closeEarly).toHaveBeenCalledWith('emp@x.com', '2026-12-13',
      expect.objectContaining({ reason: 'Moved to a contractor role', how: 'none' })));
  });

  it('says what happened once it is closed', () => {
    render(<TimesheetReviewPanel {...props} review={{ ...open, status: 'signing', closeEarly: null, agreedBy: 'mgr@x.com',
      closedEarly: { by: 'mgr@x.com', at: '2026-12-16T18:00:00Z', reason: 'Leaving the company', through: '2026-12-15', how: 'paper' } }} />);
    expect(screen.getByText(/Closed early/)).toBeTruthy();
    expect(screen.getByText(/Waiting for the signed paper copy/)).toBeTruthy();
    expect(screen.getByText(/12\/16\/2026 - 12\/26\/2026 stays empty/)).toBeTruthy();
  });
});
