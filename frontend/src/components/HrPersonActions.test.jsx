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
let docsPreview = null;
const letter = vi.fn(() => Promise.resolve({ pdf: btoa('%PDF-1.4'), unfilled: ['Site Address'] }));
const send = vi.fn(() => Promise.resolve({ id: 'ev1' }));
const getCompensation = vi.fn(() => Promise.resolve({ compensation: {} }));
const changeRoleNow = vi.fn(() => Promise.resolve({ employeeId: 'e1', roleName: 'IT Dev Associate II', warning: '' }));
vi.mock('../api', () => ({
  api: {
    hiringOptions: () => Promise.resolve({ roles: [{ id: 'jr-2', name: 'IT Dev Associate II', department: 'IT' }] }),
    previewPromotion: () => Promise.resolve(docsPreview || preview),
    previewPromotionLetter: (...a) => letter(...a),
    sendPromotion: (...a) => send(...a),
    changeRoleNow: (...a) => changeRoleNow(...a),
    getCompensation: (...a) => getCompensation(...a),
  },
}));
vi.mock('./ESign', () => ({ SignModal: () => null, AttachmentPlacer: () => null, MERGE_FIELDS: [['salary', 'Salary']] }));

const { PromoteModal, RoleChangeModal } = await import('./HrPersonActions');
const erin = { id: 'e1', firstName: 'Erin', lastName: 'Lee', company: 'c1', jobTitle: 'IT Dev Associate I', workEmail: 'erin@x.com' };

describe('PromoteModal', () => {
  // 12/18/2026 call: the missing work email is said when the form opens, and a manager may start one.
  it('says a missing work email up front and will not go on', async () => {
    render(<PromoteModal employee={{ ...erin, workEmail: '' }} canSeePay onClose={() => {}} onSent={() => {}} toastErr={() => {}} />);
    expect(screen.getByText(/Erin Lee has no work email yet - the letter is signed in Nexus/)).toBeTruthy();
    expect(screen.getByText('Review Letter').closest('button')).toBeDisabled();
  });

  it('a manager is told HR checks and sends it', async () => {
    render(<PromoteModal employee={erin} asManager canSeePay={false} onClose={() => {}} onSent={() => {}} toastErr={() => {}} />);
    expect(screen.getByText(/You are starting this as Erin Lee's manager\. HR checks the letter and sends it/)).toBeTruthy();
    expect(screen.queryByLabelText('Existing Pay')).toBeNull();          // no pay on a manager's form
  });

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

  it('shows the finished letter and the address it goes to before Generate Letter (Charmi, 12/23/2026)', async () => {
    URL.createObjectURL = () => 'blob:letter'; URL.revokeObjectURL = () => {};
    docsPreview = { ...preview, engine: 'documents', documents: ['Promotion Letter'], problems: [], verifier: { name: 'Hana', roleLabel: 'HR' },
      recipients: [{ order: 1, name: 'Erin Lee', email: 'erin@x.com', isSubject: true, actionLabel: 'Signs' }] };
    render(<PromoteModal employee={erin} asManager canSeePay={false} onClose={() => {}} onSent={() => {}} toastErr={() => {}} />);
    await waitFor(() => expect(screen.getByText(/IT Dev Associate II - IT/)).toBeTruthy());
    fireEvent.change(screen.getByDisplayValue('- pick a role -'), { target: { value: 'jr-2' } });
    fireEvent.change(screen.getByPlaceholderText(/Annual review/), { target: { value: 'Exceeded targets' } });
    fireEvent.click(screen.getByText('Review Letter'));
    expect((await screen.findByTitle('Letter preview')).getAttribute('src')).toContain('blob:letter');
    expect(screen.getByText(/The letter goes to erin@x\.com/)).toBeTruthy();
    expect(screen.getByText(/These print blank: Site Address/)).toBeTruthy();
    expect(letter.mock.calls[0][1].inputs.role_id).toBe('jr-2');
    docsPreview = null;
  });

  it('Change Pay: no role to pick, the new pay required, sent as a pay change (Neil, 12/15/2026)', async () => {
    send.mockClear();
    const onSent = vi.fn();
    render(<PromoteModal employee={erin} mode="pay_change" canSeePay onClose={() => {}} onSent={onSent} toastErr={() => {}} />);
    expect(screen.getByText('Change Pay - Erin Lee')).toBeTruthy();
    expect(screen.queryByDisplayValue('- pick a role -')).toBeNull();
    expect(screen.getByText(/Their role stays/)).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText(/Annual review/), { target: { value: 'Half time from January' } });
    expect(screen.getByText('Review Letter').closest('button')).toBeDisabled();   // no new pay yet
    fireEvent.change(screen.getByLabelText('New Pay'), { target: { value: '20' } });
    fireEvent.click(screen.getByText('Review Letter'));
    await waitFor(() => expect(screen.getByText('Send For Signature')).toBeTruthy());
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByText('Send For Signature').closest('button'));
    await waitFor(() => expect(onSent).toHaveBeenCalled());
    const body = send.mock.calls[0][1];
    expect([body.inputs.change_type, body.inputs.role_id, body.pay.base]).toEqual(['pay_change', '', 20]);
  });

  it('without pay access asks for the pay as written', () => {
    render(<PromoteModal employee={erin} canSeePay={false} onClose={() => {}} onSent={() => {}} toastErr={() => {}} />);
    expect(screen.getByText('Promote - Erin Lee')).toBeTruthy();
    expect(screen.getByPlaceholderText(/unchanged/)).toBeTruthy();
  });

  it('shows their existing pay read only beside New Pay - no Increase By, no title or responsibilities to type', async () => {
    getCompensation.mockResolvedValueOnce({ compensation: { base: 20, payBasis: 'hourly', currency: 'USD' } });
    render(<PromoteModal employee={erin} canSeePay onClose={() => {}} onSent={() => {}} toastErr={() => {}} />);
    await waitFor(() => expect(screen.getByLabelText('Existing Pay').textContent).toBe('USD 20 an hour'));
    expect(screen.getByLabelText('Existing Pay').tagName).toBe('DIV');        // text, not a box (Neil, 12/18/2026)
    expect(screen.getByLabelText('Pay Type').value).toBe('hourly');   // the new pay starts on their footing
    expect(screen.queryByLabelText('Increase By')).toBeNull();
    expect(screen.queryByText('Title In The Letter')).toBeNull();
    expect(screen.queryByText('New Responsibilities')).toBeNull();
    fireEvent.change(screen.getByLabelText('New Pay'), { target: { value: '30' } });
    expect(screen.getByLabelText('New Pay').value).toBe('30');
  });

  // Pranshu, 12/15/2026: the raise shows beside New Pay, worked out, never typed.
  it('works out Increased By from the existing and the new pay, by the letter\'s rule', async () => {
    getCompensation.mockResolvedValueOnce({ compensation: { base: 200, payBasis: 'salary', frequency: 'monthly', currency: 'USD' } });
    render(<PromoteModal employee={erin} canSeePay onClose={() => {}} onSent={() => {}} toastErr={() => {}} />);
    await waitFor(() => expect(screen.getByLabelText('Existing Pay').textContent).toBe('USD 200 per month'));
    expect(screen.queryByLabelText('Increased By')).toBeNull();              // nothing typed, nothing shown
    fireEvent.change(screen.getByLabelText('New Pay'), { target: { value: '300' } });
    expect(screen.getByLabelText('Increased By').textContent).toBe('USD 100 per month');
    expect(screen.getByLabelText('Increased By').tagName).toBe('DIV');
    fireEvent.change(screen.getByLabelText('New Pay'), { target: { value: '150' } });
    expect(screen.getByLabelText('Increased By').textContent).toBe('No increase');
    fireEvent.change(screen.getByLabelText('New Pay'), { target: { value: '300' } });
    fireEvent.change(screen.getByLabelText('Pay Type'), { target: { value: 'hourly' } });
    expect(screen.getByLabelText('Increased By').textContent).toBe('Not the same pay type');   // the letter prints no increase either
  });

  it('Change Pay shows a cut as plainly as a raise (Neil, 12/15/2026)', async () => {
    getCompensation.mockResolvedValueOnce({ compensation: { base: 40, payBasis: 'hourly', currency: 'USD' } });
    render(<PromoteModal employee={erin} mode="pay_change" canSeePay onClose={() => {}} onSent={() => {}} toastErr={() => {}} />);
    await waitFor(() => expect(screen.getByLabelText('Existing Pay').textContent).toMatch(/^USD 40/));
    fireEvent.change(screen.getByLabelText('New Pay'), { target: { value: '20' } });
    expect(screen.getByLabelText('Change').textContent).toMatch(/^Down USD 20/);
    fireEvent.change(screen.getByLabelText('New Pay'), { target: { value: '45' } });
    expect(screen.getByLabelText('Change').textContent).toMatch(/^USD 5/);
  });

  it('says Increased By needs their existing pay when none is on file', async () => {
    getCompensation.mockResolvedValueOnce({ compensation: {} });
    render(<PromoteModal employee={erin} canSeePay onClose={() => {}} onSent={() => {}} toastErr={() => {}} />);
    await waitFor(() => expect(screen.getByLabelText('Existing Pay').textContent).toBe('Not on file'));
    fireEvent.change(screen.getByLabelText('New Pay'), { target: { value: '300' } });
    expect(screen.getByLabelText('Increased By').textContent).toBe('Needs their existing pay');
  });

  it('starts the currency from their pay on file, never USD for someone paid in rupees', async () => {
    getCompensation.mockResolvedValueOnce({ compensation: {}, payroll: { country: 'IN' } });
    render(<PromoteModal employee={erin} canSeePay onClose={() => {}} onSent={() => {}} toastErr={() => {}} />);
    await waitFor(() => expect(screen.getByLabelText('Currency').value).toBe('INR'));
    expect(screen.getByLabelText('Existing Pay').textContent).toBe('Not on file');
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
    render(<RoleChangeModal employee={{ ...erin, workEmail: '' }} onClose={() => {}} onPromote={() => {}} onChanged={() => {}} toastErr={() => {}} />);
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
