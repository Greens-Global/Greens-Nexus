import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// Mark Out (Neil, 12/13/2026): one sheet, one call, final at once, and it
// says plainly that nothing is paid.

const apiMock = vi.hoisted(() => ({ timeOffTypes: vi.fn(), timeOffOnBehalf: vi.fn(), timeOffDecide: vi.fn() }));
vi.mock('../api', () => ({ api: apiMock }));

import MarkOutSheet, { markOutSentence, nextHalfHour } from './MarkOutSheet';

beforeEach(() => {
  apiMock.timeOffTypes.mockReset().mockResolvedValue({ builtIn: ['vacation', 'sick', 'personal', 'other'], custom: ['Jury Duty'] });
  apiMock.timeOffOnBehalf.mockReset().mockResolvedValue({ id: 't1', status: 'approved' });
  apiMock.timeOffDecide.mockReset();
});

describe('markOutSentence', () => {
  it('says what happens, the hours when there are some, and that nothing is paid', () => {
    const s = markOutSentence({ name: 'Ana Cruz', type: 'sick', start: '2026-12-14', end: '2026-12-14', partial: true, from: '12:00', to: '17:00' });
    expect(s).toContain('Ana is marked out sick 12/14/2026 from 12:00 PM to 5:00 PM');
    expect(s).toContain('Nothing is paid');
    expect(markOutSentence({ name: 'Tom', type: 'vacation', start: '2026-12-14', end: '2026-12-16' }))
      .toContain('12/14/2026 through 12/16/2026');
  });
  it('the next half hour rounds up', () => {
    expect(nextHalfHour(new Date(2026, 11, 14, 9, 10))).toBe('09:30');
    expect(nextHalfHour(new Date(2026, 11, 14, 9, 30))).toBe('09:30');
  });
});

describe('MarkOutSheet', () => {
  it('marks the person out in ONE call, final, with Sick and today picked', async () => {
    const onDone = vi.fn();
    render(<MarkOutSheet person={{ email: 'tom@x.com', name: 'Tom Ortiz' }} onClose={vi.fn()} onDone={onDone} />);
    expect(await screen.findByText('Mark Tom Out')).toBeTruthy();
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Sick' }).getAttribute('aria-checked')).toBe('true'));
    fireEvent.click(screen.getByRole('button', { name: 'Mark Out' }));
    await waitFor(() => expect(apiMock.timeOffOnBehalf).toHaveBeenCalledTimes(1));
    const body = apiMock.timeOffOnBehalf.mock.calls[0][0];
    expect(body).toMatchObject({ employee_email: 'tom@x.com', type: 'sick', mark_out: true, confidential: true, start_time: '', end_time: '' });
    expect(body.start_date).toBe(body.end_date);
    expect(apiMock.timeOffDecide).not.toHaveBeenCalled();
  });

  it('Did Not Show is the whole day, says attendance counts it, and never a day ahead', async () => {
    render(<MarkOutSheet person={{ email: 'tom@x.com', name: 'Tom Ortiz' }} onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole('radio', { name: 'Did Not Show' }));
    expect(screen.queryByText('How Long')).toBeNull();
    expect(screen.getByText(/attendance counts a no-show/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Mark Out' }));
    await waitFor(() => expect(apiMock.timeOffOnBehalf).toHaveBeenCalledTimes(1));
    expect(apiMock.timeOffOnBehalf.mock.calls[0][0]).toMatchObject({ type: 'Did Not Show', mark_out: true, start_time: '' });
  });
  it('Did Not Show is refused for tomorrow', async () => {
    render(<MarkOutSheet person={{ email: 'tom@x.com', name: 'Tom Ortiz' }} onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole('radio', { name: 'Did Not Show' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Tomorrow' }));
    expect(screen.getByText('Did Not Show is for today or a day that has passed.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Mark Out' }).disabled).toBe(true);
  });

  it('asks who first when opened from the desk', async () => {
    render(<MarkOutSheet people={[{ email: 'a@x.com', name: 'Ana Cruz' }]} onClose={vi.fn()} />);
    expect(await screen.findByText('Pick who is out.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Mark Out' }).disabled).toBe(true);
  });
});
