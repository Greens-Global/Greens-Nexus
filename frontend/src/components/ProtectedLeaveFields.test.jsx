// California protected leave on the request form (12/03/2026,
// backend/bereavement.py): who died only for Bereavement, the date of the
// loss and Pay With always, one plain line saying what the law gives.
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import ProtectedLeaveFields from './ProtectedLeaveFields';

const RELS = [{ key: 'parent', label: 'Parent' }, { key: 'other', label: 'Someone Else' }];

describe('ProtectedLeaveFields', () => {
  it('asks who died for Bereavement and offers the person their own hours', () => {
    const setForm = vi.fn();
    render(<ProtectedLeaveFields kind="bereavement" form={{}} setForm={setForm} relationships={RELS} />);
    expect(screen.getByLabelText('Who Died')).toBeTruthy();
    const pay = screen.getByLabelText('Pay With');
    expect([...pay.options].map(o => o.textContent)).toEqual(['Unpaid', 'My Vacation Hours', 'My Sick Hours']);
    fireEvent.change(screen.getByLabelText('Who Died'), { target: { value: 'parent' } });
    expect(setForm).toHaveBeenCalled();
    expect(screen.getByText(/can't be declined/)).toBeTruthy();
  });

  it('never asks who for Reproductive Loss and names the 20-day year', () => {
    render(<ProtectedLeaveFields kind="reproductive_loss" form={{}} setForm={() => {}} relationships={RELS} />);
    expect(screen.queryByLabelText('Who Died')).toBeNull();
    expect(screen.getByText(/20 in a year/)).toBeTruthy();
  });
});
