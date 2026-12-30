import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const api = vi.hoisted(() => Object.fromEntries(['caVacation', 'caVacationSave', 'caVacationReport', 'caWaiverDecide', 'caVacationExempt', 'leaveAdjust', 'timeOffDecide', 'timeOffHrDecide'].map((k) => [k, vi.fn()])));
vi.mock('../api', () => ({ api }));
const { default: CaVacationPanel, CaVacationSettings, DeclineVacationDialog, caLine } = await import('./CaliforniaVacation');
const { APPROVAL_ACTIONS } = await import('../lib/approvalActions');

const REPORT = {
  on: true, asOf: '2027-02-20', summary: '2 people are at or above their warning with no vacation booked.',
  denied: [{ email: 'j@x', name: 'Jordan Lee', from: '2027-02-15', to: '2027-02-15', workNeeds: true, balance: 60, cap: 60, note: 'Audit' }],
  waivers: [{ id: 'w1', email: 'j@x', name: 'Jordan Lee', balance: 60, cap: 60, status: 'open', deniedOn: '2027-02-08' },
    { id: 'w2', email: 'm@x', name: 'Morgan Cruz', balance: 123.08, cap: 120, status: 'active', startsOn: '2027-02-07' }],
  people: [{ email: 'm@x', name: 'Morgan Cruz', balance: 123.08, cap: 120, left: 0 }, { email: 'a@x', name: 'Alex Rivera', balance: 104.5, cap: 120, left: 15.5 }],
  missing: [{ email: 's@x', name: 'Sam Patel', missing: ['exempt'] }],
};

beforeEach(() => { Object.values(api).forEach((f) => f.mockReset().mockResolvedValue({})); });
afterEach(cleanup);

describe('California Vacation', () => {
  it('says what a person has left to earn', () => {
    expect(caLine({ annual: 80, cap: 120, left: 15.5, near: true })).toBe('Earning 80 hours a year. 15.50 more hours until you stop earning at 120. Schedule time off to keep earning.');
    expect(caLine({ annual: 0, startsOn: '2027-06-01' })).toBe('You start earning vacation on 06/01/2027');
    expect(caLine({ annual: 80, cap: 120, left: 0 })).toContain('You reached your 120-hour limit');
    expect(caLine(null)).toBe('');
  });

  it('shows nothing until the policy is saved', async () => {
    api.caVacationReport.mockResolvedValue({ on: false });
    const { container } = render(<CaVacationPanel />);
    await waitFor(() => expect(api.caVacationReport).toHaveBeenCalled());
    expect(container.textContent).toBe('');
  });

  it('lists each person once, and a waiver needs a reason', async () => {
    api.caVacationReport.mockResolvedValue(REPORT);
    render(<CaVacationPanel />);
    const rows = await screen.findAllByRole('row');
    expect(rows.slice(1).map((r) => r.textContent)).toEqual([
      'Jordan Lee60.0060.00Request for 02/15/2027 declined for work needsStart Waiver',
      'Morgan Cruz123.08120.00Waiver active since 02/07/2027, still earningEnd Waiver',
      'Alex Rivera104.50120.0015.50 hours until earning stops, nothing bookedAdjust Balance',
      'Sam Patel--No exempt answerAnswer']);
    fireEvent.click(screen.getByRole('button', { name: 'Start Waiver: Jordan Lee' }));
    const box = within(await screen.findByRole('dialog'));
    expect(box.getByRole('button', { name: 'Start Waiver' }).disabled).toBe(true);
    fireEvent.change(box.getByLabelText('Reason'), { target: { value: 'Audit week' } });
    fireEvent.click(box.getByRole('button', { name: 'Start Waiver' }));
    await waitFor(() => expect(api.caWaiverDecide).toHaveBeenCalledWith('w1', { action: 'start', reason: 'Audit week' }));
  });

  it('a decline says whether it was for work needs', async () => {
    const onDecide = vi.fn().mockResolvedValue(true);
    render(<DeclineVacationDialog request={{ id: 't1', name: 'Alex' }} onDecide={onDecide} onClose={() => {}} />);
    expect(screen.getByRole('button', { name: 'Work Needs' }).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Why (they see this)'), { target: { value: 'Audit' } });
    fireEvent.click(screen.getByRole('button', { name: 'Work Needs' }));
    await waitFor(() => expect(onDecide).toHaveBeenCalledWith('Audit', true));
    await APPROVAL_ACTIONS.time_off.reject_other({ id: 't1' }, 'No');
    expect(api.timeOffDecide).toHaveBeenCalledWith('t1', { status: 'rejected', note: 'No', work_needs: false });
  });

  it('turning it on saves the policy as shown', async () => {
    const template = { effectiveDate: '2027-02-01', capMultiplier: 1.5, levels: [{ fromYears: 1, annualHours: 40, warningHours: 50 }] };
    api.caVacation.mockResolvedValue({ policies: [], template, canEdit: true, people: [{ email: 'a', name: 'Sam Patel', missing: ['exempt'] }] });
    render(<CaVacationSettings />);
    expect(await screen.findByText('Stops earning at 60 hours')).toBeTruthy();
    expect(screen.getByText('1 salaried with no exempt answer')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Turn On' }));
    await waitFor(() => expect(api.caVacationSave).toHaveBeenCalledWith(template));
  });
});
