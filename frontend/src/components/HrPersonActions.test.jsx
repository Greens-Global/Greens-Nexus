import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// Render-smoke for Promote / Change Role (Neil, Oct 8): pick the new role,
// see the change and the signing order, and send only once confirmed.

const preview = {
  title: 'Promotion Letter - Erin Lee', templateName: 'Promotion Letter', egnyteSubfolder: 'Promotion Documents',
  recipients: [{ order: 1, role: 'employee', name: 'Erin Lee', email: 'erin@x.com', who: 'employee' },
               { order: 2, role: 'manager', name: 'Max', email: 'max@x.com', who: 'manager' }],
  fromTitle: 'IT Dev Associate I', toTitle: 'IT Dev Associate II', effectiveDate: '2026-09-01',
  salaryText: '$40.00 per hour', unresolved: [], signedPeriods: [{ label: '09/06/2026 - 09/19/2026' }],
};
const send = vi.fn(() => Promise.resolve({ id: 'ev1' }));
const getCompensation = vi.fn(() => Promise.resolve({ compensation: {} }));
const changeRoleNow = vi.fn(() => Promise.resolve({ employeeId: 'e1', roleName: 'IT Dev Associate II', warning: '' }));
vi.mock('../api', () => ({
  api: {
    hiringOptions: () => Promise.resolve({ roles: [{ id: 'jr-2', name: 'IT Dev Associate II', department: 'IT' }] }),
    previewPromotion: () => Promise.resolve(preview),
    sendPromotion: (...a) => send(...a),
    changeRoleNow: (...a) => changeRoleNow(...a),
    getCompensation: (...a) => getCompensation(...a),
  },
}));
vi.mock('./ESign', () => ({ SignModal: () => null, AttachmentPlacer: () => null, MERGE_FIELDS: [['salary', 'Salary']] }));

const { PromoteModal, RoleChangeModal } = await import('./HrPersonActions');
const erin = { id: 'e1', firstName: 'Erin', lastName: 'Lee', company: 'c1', jobTitle: 'IT Dev Associate I' };

describe('PromoteModal', () => {
  it('reviews the letter, flags signed time sheets, and sends once confirmed', async () => {
    const onSent = vi.fn();
    render(<PromoteModal employee={erin} canSeePay onClose={() => {}} onSent={onSent} toastErr={() => {}} />);
    await waitFor(() => expect(screen.getByText(/IT Dev Associate II - IT/)).toBeTruthy());
    fireEvent.change(screen.getByDisplayValue('- pick a role -'), { target: { value: 'jr-2' } });
    expect(screen.getByText('Review Letter').closest('button')).toBeDisabled();   // the reason is required (Neil, Oct 22)
    fireEvent.change(screen.getByPlaceholderText(/Annual review/), { target: { value: 'Exceeded targets' } });
    fireEvent.click(screen.getByText('Review Letter'));
    await waitFor(() => expect(screen.getByText('Promotion Letter - Erin Lee')).toBeTruthy());
    expect(screen.getByText(/2\. Max \(manager\)/)).toBeTruthy();
    expect(screen.getByText(/09\/06\/2026 - 09\/19\/2026/)).toBeTruthy();
    const btn = screen.getByText('Send For Signature').closest('button');
    expect(btn).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(btn);
    await waitFor(() => expect(onSent).toHaveBeenCalled());
    expect(send.mock.calls[0][1].inputs.change_type).toBe('promotion');
  });

  it('without pay access asks for the pay as written', () => {
    render(<PromoteModal employee={erin} canSeePay={false} onClose={() => {}} onSent={() => {}} toastErr={() => {}} />);
    expect(screen.getByText('Promote - Erin Lee')).toBeTruthy();
    expect(screen.getByPlaceholderText(/unchanged/)).toBeTruthy();
  });

  it('Increase By adds to their pay now and New Pay shows the sum (hourly 20 + 10 = 30)', async () => {
    getCompensation.mockResolvedValueOnce({ compensation: { base: 20, payBasis: 'hourly', currency: 'USD' } });
    render(<PromoteModal employee={erin} canSeePay onClose={() => {}} onSent={() => {}} toastErr={() => {}} />);
    await waitFor(() => expect(screen.getByText('Now USD 20 an hour')).toBeTruthy());
    expect(screen.getByDisplayValue('Hourly')).toBeTruthy();          // the new pay starts on their footing
    fireEvent.change(screen.getByLabelText('Increase By'), { target: { value: '10' } });
    expect(screen.getByLabelText('New Pay').value).toBe('30');
    fireEvent.change(screen.getByLabelText('New Pay'), { target: { value: '32.5' } });
    expect(screen.getByLabelText('Increase By').value).toBe('12.5');  // typed the other way, it still adds up
    fireEvent.change(screen.getByDisplayValue('Hourly'), { target: { value: 'salary' } });
    expect(screen.getByLabelText('Increase By')).toBeDisabled();      // salary from hourly is not an increase
  });

  it('offers any currency, not only USD and INR', () => {
    render(<PromoteModal employee={erin} canSeePay onClose={() => {}} onSent={() => {}} toastErr={() => {}} />);
    expect(screen.getByRole('option', { name: /^EUR/ })).toBeTruthy();
    expect(screen.getByRole('option', { name: /^AUD/ })).toBeTruthy();
  });
});

// Change Role (Neil, Oct 22): only HR, Administrators and Super Administrators see it,
// and they change the role directly - never without a reason. In People it
// asks first (Promotion hands over to the letter); Settings > Access passes no
// onPromote and knows the person by work email.
describe('RoleChangeModal', () => {
  it('in People changes the role directly, the reason required', async () => {
    const onChanged = vi.fn();
    render(<RoleChangeModal employee={{ ...erin, workEmail: 'erin@x.com' }} onClose={() => {}} onPromote={() => {}} onChanged={onChanged} toastErr={() => {}} />);
    fireEvent.click(screen.getByText('Role Change Without Promotion'));
    await waitFor(() => expect(screen.getByText(/IT Dev Associate II - IT/)).toBeTruthy());
    fireEvent.change(screen.getByDisplayValue('- pick a role -'), { target: { value: 'jr-2' } });
    const btn = screen.getByRole('button', { name: /Change Role/ });
    expect(btn).toBeDisabled();                                       // the reason is required
    fireEvent.change(screen.getByPlaceholderText(/Accounting team/), { target: { value: 'Team move' } });
    fireEvent.click(btn);
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(changeRoleNow).toHaveBeenCalledWith('e1', { role_id: 'jr-2', reason: 'Team move' });
  });

  it('with no work email the plain change is off up front, promotion still open', () => {
    render(<RoleChangeModal employee={erin} onClose={() => {}} onPromote={() => {}} onChanged={() => {}} toastErr={() => {}} />);
    expect(screen.getByText('They need a work email first.')).toBeTruthy();
    expect(screen.getByText('Role Change Without Promotion').closest('button')).toBeDisabled();
    fireEvent.click(screen.getByText('Role Change Without Promotion'));
    expect(screen.queryByText('New Role *')).toBeNull();
    expect(screen.getByText('Promotion').closest('button')).not.toBeDisabled();
  });

  it('from Settings changes it directly by work email and offers no promotion', async () => {
    const onChanged = vi.fn();
    render(<RoleChangeModal employee={{ workEmail: 'erin@x.com', firstName: 'Erin', company: 'c1' }} onClose={() => {}} onChanged={onChanged} toastErr={() => {}} />);
    expect(screen.queryByText('Promotion')).toBeNull();
    expect(screen.queryByText(/Approval/)).toBeNull();
    await waitFor(() => expect(screen.getByText(/IT Dev Associate II - IT/)).toBeTruthy());
    fireEvent.change(screen.getByDisplayValue('- pick a role -'), { target: { value: 'jr-2' } });
    fireEvent.change(screen.getByPlaceholderText(/Accounting team/), { target: { value: 'Covers month-end' } });
    fireEvent.click(screen.getByRole('button', { name: /Change Role/ }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(changeRoleNow).toHaveBeenCalledWith('erin@x.com', { role_id: 'jr-2', reason: 'Covers month-end' });
  });

  it('Promotion goes to the promotion letter', () => {
    const onPromote = vi.fn();
    render(<RoleChangeModal employee={erin} onClose={() => {}} onPromote={onPromote} onChanged={() => {}} toastErr={() => {}} />);
    fireEvent.click(screen.getByText('Promotion'));
    expect(onPromote).toHaveBeenCalled();
  });
});
