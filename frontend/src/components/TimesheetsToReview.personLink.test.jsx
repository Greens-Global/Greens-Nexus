import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

// Neil, 12/15/2026: a name on the review list opens the person in People, on
// Pay - for HR (Pay & Benefits) only; everyone else reads a plain name.
const role = { hrTeam: false, canAccessModule: () => true };
const openPersonProfile = vi.fn();
vi.mock('../contexts/RoleContext', () => ({ useRole: () => role }));
vi.mock('../lib/personNav', () => ({ openPersonProfile: (...a) => openPersonProfile(...a) }));
vi.mock('../api', () => ({
  api: {
    timesheetReviewWaiting: () => Promise.resolve({ reviews: [{ id: 'r1', employeeEmail: 'amanda@x.com', name: 'Amanda Ray',
      periodStart: '2026-12-01', periodEnd: '2026-12-14', payType: 'hourly', workedMin: 4800, note: '', notSubmitted: false }] }),
    timesheetReviewOutcome: () => Promise.resolve({ lines: [] }),
  },
}));
vi.mock('../tasks/components', () => ({
  Modal: ({ children }) => <div>{children}</div>,
  Avatar: () => <span />,
}));
vi.mock('./ESign', () => ({ SignModal: () => null }));

const TimesheetsToReview = (await import('./TimesheetsToReview')).default;
const expand = async () => fireEvent.click(await screen.findByRole('button', { name: /Time Sheets to Review/ }));

beforeEach(() => { openPersonProfile.mockReset(); role.hrTeam = false; role.canAccessModule = () => true; });

describe('TimesheetsToReview names', () => {
  it('HR: the name opens the person on Pay', async () => {
    render(<TimesheetsToReview onOpen={() => {}} toastOk={() => {}} toastErr={() => {}} />);
    await expand();
    fireEvent.click(screen.getByRole('button', { name: 'Amanda Ray' }));
    expect(openPersonProfile).toHaveBeenCalledWith('amanda@x.com', 'pay');
  });

  it('without Pay & Benefits the name is plain text', async () => {
    role.canAccessModule = () => false;
    render(<TimesheetsToReview onOpen={() => {}} toastOk={() => {}} toastErr={() => {}} />);
    await expand();
    expect(screen.getByText('Amanda Ray').tagName).toBe('SPAN');
  });
});
