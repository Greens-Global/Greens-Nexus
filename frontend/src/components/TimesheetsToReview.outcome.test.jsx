import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

// Time Sheets as an outcome (Neil, 12/13/2026): the sentence over the list,
// Looks Normal / Needs a Look, and Waiting on a Signature with why the
// signature may not reach someone. Words only - no tiles, no pill.

const waiting = vi.fn();
const outcome = vi.fn();
vi.mock('../api', () => ({
  api: {
    timesheetReviewWaiting: (...a) => waiting(...a),
    timesheetReviewOutcome: (...a) => outcome(...a),
    printTimeSheet: vi.fn(),
  },
}));
vi.mock('../tasks/components', () => ({
  Modal: ({ title, children, footer }) => <div role="dialog" aria-label={title}>{children}{footer}</div>,
  Avatar: ({ email, name }) => <span data-testid="avatar" data-email={email} aria-label={name} />,
}));
vi.mock('./ESign', () => ({ SignModal: () => null }));

const TimesheetsToReview = (await import('./TimesheetsToReview')).default;

const row = (over) => ({
  id: 'r1', employeeEmail: 'erin@x.com', name: 'Erin Test', periodStart: '2026-11-15', periodEnd: '2026-11-28',
  payType: 'hourly', workedMin: 4800, submittedAt: '2026-11-29T10:00:00+00:00', resubmitted: false, note: '',
  agreeBlocker: '', reviewFlag: '', notSubmitted: false, ...over,
});
const P = (over) => ({ start: '2026-11-15', end: '2026-11-28', sheets: 22, final: 15,
  sentence: '11/15/2026 - 11/28/2026: 15 of 22 final. 7 waiting - 6 on a signature, 1 with HR. 10 of 22 final on time.', ...over });

beforeEach(() => {
  waiting.mockReset().mockResolvedValue({ reviews: [] });
  outcome.mockReset().mockResolvedValue({ periods: [P(), P({ start: '2026-11-01', end: '2026-11-14', sentence: '11/01/2026 - 11/14/2026: 15 of 22 final.' })] });
});

describe('Time Sheets as an outcome', () => {
  it('says the newest period in one sentence even with nothing to review', async () => {
    render(<TimesheetsToReview onOpen={() => {}} />);
    expect(await screen.findByText(/Time Sheets 11\/15\/2026 - 11\/28\/2026: 15 of 22 final\./)).toBeTruthy();
    expect(screen.queryByText(/11\/01\/2026 - 11\/14\/2026/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Earlier Periods' }));
    expect(screen.getByText('11/01/2026 - 11/14/2026: 15 of 22 final.')).toBeTruthy();
  });

  it('never asks for the outcome on the sign-only list', async () => {
    waiting.mockResolvedValue({ reviews: [], toSign: [] });
    render(<TimesheetsToReview signOnly />);
    await new Promise(r => setTimeout(r, 0));
    expect(outcome).not.toHaveBeenCalled();
  });

  it('shows nothing when the outcome cannot be read', async () => {
    outcome.mockRejectedValue(new Error('403'));
    const { container } = render(<TimesheetsToReview onOpen={() => {}} />);
    await new Promise(r => setTimeout(r, 0));
    expect(container.querySelector('[data-outcome]')).toBeNull();
  });

  it('reads the list as Looks Normal and Needs a Look', async () => {
    waiting.mockResolvedValue({ reviews: [row(), row({ id: 'r2', employeeEmail: 'ana@x.com', name: 'Ana Test',
      reviewFlag: 'Look before approving - worked 52h 10m, scheduled 40h 00m.' })] });
    render(<TimesheetsToReview onOpen={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /Time Sheets to Review/ }));
    const normal = document.querySelector('[data-group="Looks Normal"]');
    const look = document.querySelector('[data-group="Needs a Look"]');
    expect(normal.querySelector('[data-review="erin@x.com"]')).toBeTruthy();
    expect(look.querySelector('[data-review="ana@x.com"]')).toBeTruthy();
    expect(look.textContent).toContain('worked 52h 10m, scheduled 40h 00m');
  });

  it('lists who has not signed, why, and offers the paper copy', async () => {
    waiting.mockResolvedValue({ reviews: [], unsigned: [{ reviewId: 'u1', employeeEmail: 'sam@x.com', name: 'Sam Field',
      periodStart: '2026-11-15', periodEnd: '2026-11-28', payType: 'hourly', days: 12, pastWait: true, isHr: true,
      why: 'Sam Field does not clock in - Maria Lopez enters their time, so the sign question after a clock-in never reaches them. Print it for them to sign on paper.' }] });
    const onOpen = vi.fn();
    render(<TimesheetsToReview onOpen={onOpen} />);
    // One line, closed (Neil, 12/30/2026) - it still says someone is past the wait.
    const head = await screen.findByRole('button', { name: /Waiting on a Signature/ });
    expect(head.getAttribute('aria-expanded')).toBe('false');
    expect(head.textContent).toContain('1 past the wait');
    expect(screen.queryByText(/approved 12 days ago/)).toBeNull();
    fireEvent.click(head);
    expect(screen.getByText(/approved 12 days ago/)).toBeTruthy();
    expect(screen.getByText(/past the wait - you may finalize it/)).toBeTruthy();
    expect(screen.getByText(/Maria Lopez enters their time/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Print to Sign/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Open/ }));
    expect(onOpen).toHaveBeenCalledWith({ employeeEmail: 'sam@x.com', periodStart: '2026-11-15', payType: 'hourly' });
  });
});
