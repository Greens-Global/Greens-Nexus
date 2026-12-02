import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';

// The approval deadline directly under the review panel's approval buttons
// (Neil, 12/02/2026): one quiet line, the approver's only (Neil: "Managers
// only"), in three wordings; the sticky approve bar and Timesheets to Review
// carry the short form. Never a pill, a box or a colored bar (11/17 rule).

vi.mock('../../api', () => ({ api: {} }));
vi.mock('../ESign', () => ({ SignModal: () => null }));

const ApproveDue = (await import('./ApproveDue')).default;
const TimesheetReviewPanel = (await import('../TimesheetReviewPanel')).default;
const ApproveBar = (await import('./ApproveBar')).default;

const due = { dueAt: new Date(2026, 10, 30, 17, 0).toISOString(), dueDay: '2026-11-30' };   // Monday 5:00 PM local
const nameFor = (e) => ({ 'mgr@x.com': 'Max', 'emp@x.com': 'Erin' }[e] || e);
const review = { id: 'r1', status: 'with_manager', managerEmail: 'mgr@x.com', employeeEmail: 'emp@x.com',
  rounds: [], parties: [], canApprove: true, canAgree: true, canSendBack: true, agreeBlocker: '', approveDue: due };
const props = { anchor: '2026-11-15', periodLabel: '11/15/2026 - 11/28/2026', nameFor, onChanged: () => {} };
const text = (el) => el.textContent.replace(/\s+/g, ' ').trim();

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
afterEach(() => { vi.useRealTimers(); });

describe('ApproveDue', () => {
  it('words the time left in muted ink', () => {
    vi.setSystemTime(new Date(2026, 10, 27, 9));
    const { container } = render(<ApproveDue due={due} />);
    const line = container.querySelector('[data-approve-due="ahead"]');
    expect(text(line)).toBe('Approve by Monday, 11/30/2026 at 5:00 PM - 3 days left');
    expect(line.style.color).toBe('var(--muted)');
  });

  it('says due today in the warning amber', () => {
    vi.setSystemTime(new Date(2026, 10, 30, 8));
    const { container } = render(<ApproveDue due={due} />);
    expect(text(container.querySelector('[data-approve-due="today"]')))
      .toBe('Due today - approve by 5:00 PM so payroll has the approved hours');
  });

  it('puts only the overdue part in red', () => {
    vi.setSystemTime(new Date(2026, 11, 2, 9));
    const { container } = render(<ApproveDue due={due} />);
    const line = container.querySelector('[data-approve-due="overdue"]');
    expect(text(line)).toBe('Approve by Monday, 11/30/2026 at 5:00 PM - 2 days overdue');
    const red = [...line.querySelectorAll('span')].find((s) => s.textContent === ' - 2 days overdue');
    expect(red.style.color).toBe('hsl(var(--color-red))');
    // Words, never a box, a pill or a colored side bar.
    expect(line.style.border || '').toBe('');
    expect(line.style.borderLeft || '').toBe('');
    expect(line.style.background || '').toBe('');
  });

  it('draws nothing without a deadline', () => {
    const { container } = render(<ApproveDue due={null} />);
    expect(container.innerHTML).toBe('');
  });
});

describe('the review panel', () => {
  it('shows the deadline directly under the approval buttons', () => {
    vi.setSystemTime(new Date(2026, 10, 27, 9));
    const { container } = render(<TimesheetReviewPanel {...props} self={false} review={review} />);
    const line = container.querySelector('[data-approve-due]');
    expect(line).toBeTruthy();
    const approve = screen.getByText('Review & Approve').closest('button');
    const row = approve.parentElement.parentElement;   // the actions row (the button sits in a display: contents span)
    expect(row.nextElementSibling).toBe(line);
  });

  it('shows it on a period nobody submitted too', () => {
    vi.setSystemTime(new Date(2026, 10, 27, 9));
    const { container } = render(<TimesheetReviewPanel {...props} self={false}
      review={{ ...review, id: '', status: 'not_submitted', canSendBack: false }} />);
    expect(container.querySelector('[data-approve-due]')).toBeTruthy();
  });

  it('never shows the employee a deadline', () => {
    vi.setSystemTime(new Date(2026, 10, 27, 9));
    const { container } = render(<TimesheetReviewPanel {...props} self
      review={{ ...review, canApprove: false, canAgree: false, canSendBack: false }} />);
    expect(container.querySelector('[data-approve-due]')).toBeNull();
  });
});

describe('the sticky approve bar', () => {
  it('adds the short deadline after its sentence', () => {
    vi.setSystemTime(new Date(2026, 10, 30, 8));
    const { container } = render(<ApproveBar review={review} anchor="2026-11-15" empName="Erin" panelRef={{ current: null }} />);
    expect(text(container.querySelector('.ts-ab-text')))
      .toBe('Hours look right? Approve them and Erin is asked to sign. Due today at 5:00 PM.');
  });

  it('keeps only the reason when approving is blocked', () => {
    vi.setSystemTime(new Date(2026, 10, 30, 8));
    const { container } = render(<ApproveBar review={{ ...review, agreeBlocker: 'Fix the missing clock-out first.' }}
      anchor="2026-11-15" empName="Erin" panelRef={{ current: null }} />);
    expect(text(container.querySelector('.ts-ab-text'))).toBe('Fix the missing clock-out first.');
  });
});
