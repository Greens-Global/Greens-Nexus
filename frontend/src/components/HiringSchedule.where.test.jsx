import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// 12/08/2026: "either it be a virtual interview or it is an in-person
// interview" - in person asks for the address and the invite carries it.
const ivSchedule = vi.fn(() => Promise.resolve({ inviteSent: true }));
const ADDR = [{ label: 'Greens', address: '1 Office Way, Austin, TX' }, { label: 'North Yard', address: '9 Yard Rd, Austin, TX' }];
vi.mock('../api', () => ({
  api: { ivTemplates: () => Promise.resolve([]), hiringOptions: () => Promise.resolve({ addresses: ADDR }),
         ivSchedule: (...a) => ivSchedule(...a) },
}));
vi.mock('../ui/dialog', () => ({ dialog: { prompt: vi.fn(), confirm: vi.fn(), alert: vi.fn() } }));
vi.mock('../lib/queries', () => ({ usePeopleDirectory: () => ({ data: [] }) }));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ myEmail: 'hr@x.com' }) }));
vi.mock('../tasks/components', () => ({
  DateField: () => null, TimeField: () => null,
  Modal: ({ header, footer, children, onClose }) => (
    <div>{header?.('t', onClose)}{children}<footer>{typeof footer === 'function' ? footer(onClose) : footer}</footer></div>
  ),
}));
vi.mock('./PersonSearchSelect', () => ({ default: () => null }));

const { ScheduleInterviewModal } = await import('./HiringSchedule');
const cand = { id: 'c1', firstName: 'Jane', lastName: 'Doe', email: 'jane@gmail.com', stage: 'screening', company: 'co' };

describe('Virtual or In Person', () => {
  it('is virtual by default; in person needs an address picked or typed', async () => {
    render(<ScheduleInterviewModal candidate={cand} onClose={() => {}} onScheduled={() => {}} />);
    expect(screen.getByLabelText(/Virtual \(Teams\)/).checked).toBe(true);
    fireEvent.click(screen.getByLabelText(/In Person/));
    expect(screen.getByText(/Still needed: Address/)).toBeTruthy();
    await waitFor(() => expect(screen.getByText('North Yard - 9 Yard Rd, Austin, TX')).toBeTruthy());
    fireEvent.change(screen.getByLabelText('Interview address'), { target: { value: '__another__' } });
    fireEvent.change(screen.getByLabelText('Address'), { target: { value: '22 Elm St, Dallas, TX' } });
    fireEvent.click(screen.getByText(/Schedule And Send Invite/));
    await waitFor(() => expect(ivSchedule).toHaveBeenCalled());
    expect(ivSchedule.mock.calls[0][1]).toMatchObject({ mode: 'in_person', location: '22 Elm St, Dallas, TX', send_invite: true });
  });

  it('a picked address goes with the invite', async () => {
    ivSchedule.mockClear();
    render(<ScheduleInterviewModal candidate={cand} onClose={() => {}} onScheduled={() => {}} />);
    fireEvent.click(screen.getByLabelText(/In Person/));
    await waitFor(() => expect(screen.getByText('Greens - 1 Office Way, Austin, TX')).toBeTruthy());
    fireEvent.change(screen.getByLabelText('Interview address'), { target: { value: '1 Office Way, Austin, TX' } });
    expect(screen.queryByLabelText('Address')).toBeNull();
    fireEvent.click(screen.getByText(/Schedule And Send Invite/));
    await waitFor(() => expect(ivSchedule).toHaveBeenCalled());
    expect(ivSchedule.mock.calls[0][1]).toMatchObject({ mode: 'in_person', location: '1 Office Way, Austin, TX' });
  });
});
