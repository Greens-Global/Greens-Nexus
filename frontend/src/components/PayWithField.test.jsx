import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';

const { default: PayWithField, chosenPay } = await import('./PayWithField');
afterEach(cleanup);

const o = (key, label, sick, vacation, unpaid) => ({ key, label, split: { sick, vacation, unpaid } });
const SHORT = { needed: 16, year: 2026, sickLeft: 4, vacationLeft: 20, crossesYear: false, suggested: 'sick', options: [
  o('sick', 'My Sick Hours', 4, 0, 12), o('sick_vacation', 'My Sick Hours, Then Vacation', 4, 12, 0),
  o('vacation', 'My Vacation Hours', 0, 16, 0), o('unpaid', 'Unpaid', 0, 0, 16)] };
const NONE = { ...SHORT, sickLeft: 0, suggested: 'unpaid', options: SHORT.options.slice(2) };

describe('PayWithField', () => {
  it('suggests sick, says what is short, and never picks vacation by itself', () => {
    const onChange = vi.fn();
    render(<PayWithField pay={SHORT} value="" personal onChange={onChange} />);
    expect(screen.getByLabelText('Pay With').value).toBe('sick');
    expect(screen.getByText(/You have 4h 00m of sick time left for 2026, and this request is 16h 00m/)).toBeTruthy();
    expect(screen.getByText(/4h 00m sick, 12h 00m unpaid/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Pay With'), { target: { value: 'sick_vacation' } });
    expect(onChange).toHaveBeenCalledWith('sick_vacation');
  });

  it('says there is no sick time left and starts at Unpaid', () => {
    render(<PayWithField pay={NONE} value="sick" onChange={() => {}} />);
    expect(screen.getByLabelText('Pay With').value).toBe('unpaid');
    expect(screen.getByText(/You have no sick time left for 2026/)).toBeTruthy();
    expect(chosenPay(null, 'sick')).toBeUndefined();
  });
});
