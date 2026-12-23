import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { RecurrenceMenu } from './RecurrenceMenu';

// The Repeat menu opens a step with a day lit or a mode selected; what looks
// picked is picked (12/22/2026: Weekly opened on Monday, clicking Monday did
// nothing, and the task never repeated).

vi.mock('../components/PersonHoverCard', () => ({ default: ({ children }) => children }));

const open = (step, { value = null, seedDate = '2026-12-24' } = {}) => {   // a Thursday
  const onChange = vi.fn();
  render(<RecurrenceMenu value={value} seedDate={seedDate} onChange={onChange} close={() => {}} />);
  fireEvent.click(screen.getByText(step));
  return onChange;
};

describe('opening a step applies what it shows', () => {
  it.each([
    ['Weekly', { freq: 'weekly', daysOfWeek: [4] }],
    ['Monthly', { freq: 'monthly', dayOfMonth: 24 }],
    ['Yearly', { freq: 'yearly' }],
    ['Custom', { freq: 'custom', unit: 'week', interval: 1, daysOfWeek: [4] }],
  ])('%s, from the due date', (step, rule) => {
    expect(open(step).mock.calls).toEqual([[rule]]);
  });

  it('Weekly with no due date is Monday, the day it lights', () => {
    expect(open('Weekly', { seedDate: '' })).toHaveBeenCalledWith({ freq: 'weekly', daysOfWeek: [1] });
  });

  it('keeps the end date when the frequency changes', () => {
    expect(open('Monthly', { value: { freq: 'daily', until: '2027-06-30' } }))
      .toHaveBeenCalledWith({ freq: 'monthly', dayOfMonth: 24, until: '2027-06-30' });
  });

  it('changes nothing when the task already repeats that way', () => {
    expect(open('Weekly', { value: { freq: 'weekly', daysOfWeek: [2] } })).not.toHaveBeenCalled();
  });

  it('Periodically lights nothing, so opening it applies nothing', () => {
    expect(open('Periodically')).not.toHaveBeenCalled();
  });
});
