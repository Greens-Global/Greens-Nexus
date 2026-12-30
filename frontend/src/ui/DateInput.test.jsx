import { describe, it, expect, vi } from 'vitest';
import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { DateInput, DateTimeInput } from './DateInput';

// Neil, 12/30/2026: "make sure it uses the date picker so they can't mess up the
// date". Picked, never typed; always MM/DD/YYYY, whatever the computer's region.
describe('DateInput', () => {
  it('shows MM/DD/YYYY, has nothing to type in, and hands on the day picked', () => {
    const onChange = vi.fn();
    const { container } = render(<DateInput ariaLabel="Due Date" value="2027-06-05" onChange={onChange} />);
    expect(screen.getByText('06/05/2027')).toBeTruthy();
    expect(container.querySelector('input')).toBeNull();
    fireEvent.click(screen.getByText('06/05/2027'));
    fireEvent.click(document.querySelector('[data-day="2027-06-18"]'));
    expect(onChange).toHaveBeenCalledWith('2027-06-18');
  });

  it('cannot pick outside min and max', () => {
    render(<DateInput ariaLabel="Day" value="2027-06-10" min="2027-06-05" max="2027-06-20" onChange={() => {}} />);
    fireEvent.click(screen.getByText('06/10/2027'));
    expect(document.querySelector('[data-day="2027-06-04"]').disabled).toBe(true);
    expect(document.querySelector('[data-day="2027-06-21"]').disabled).toBe(true);
    expect(document.querySelector('[data-day="2027-06-05"]').disabled).toBe(false);
  });

  it('Clear empties it, unless the screen always needs a day', () => {
    const onChange = vi.fn();
    const { rerender } = render(<DateInput ariaLabel="Day" value="2027-06-10" onChange={onChange} />);
    fireEvent.click(screen.getByText('06/10/2027'));
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(onChange).toHaveBeenLastCalledWith('');
    onChange.mockClear();
    rerender(<DateInput ariaLabel="Day" value="2027-06-10" keep onChange={onChange} />);
    fireEvent.click(screen.getByText('06/10/2027'));
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(onChange).not.toHaveBeenCalled();
  });

  // Neil, 12/30/2026: "Make date of birth picker only too".
  it('a Date of Birth opens on the years, then the month, then the day', () => {
    const onChange = vi.fn();
    const { container } = render(<DateInput ariaLabel="Date of Birth" birth value="" max="2026-12-30" onChange={onChange} />);
    expect(container.querySelector('input')).toBeNull();
    fireEvent.click(screen.getByText('Pick a date'));
    expect(document.querySelector('[data-day]')).toBeNull();
    const cal = document.querySelector('[data-nx-calendar]');
    const year = String(new Date().getFullYear() - 35);
    fireEvent.click([...cal.querySelectorAll('button')].find((b) => b.textContent === year));
    fireEvent.click([...cal.querySelectorAll('button')].find((b) => b.textContent === 'Sep'));
    fireEvent.click(document.querySelector(`[data-day="${year}-09-19"]`));
    expect(onChange).toHaveBeenCalledWith(`${year}-09-19`);
  });

  it('a required one holds the form until a day is picked', () => {
    const { container, rerender } = render(<form><DateInput required value="" onChange={() => {}} /></form>);
    expect(container.querySelector('form').checkValidity()).toBe(false);
    rerender(<form><DateInput required value="2027-06-05" onChange={() => {}} /></form>);
    expect(container.querySelector('form').checkValidity()).toBe(true);
  });
});

describe('DateTimeInput', () => {
  function Held({ start = '', seen }) {
    const [v, setV] = useState(start);
    return <DateTimeInput ariaLabel="Starts" value={v} onChange={(x) => { seen(x); setV(x); }} />;
  }
  const part = (name) => screen.getByRole('combobox', { name: `Starts, ${name}` });

  it('reads 12-hour with AM / PM and changes to the minute', () => {
    const seen = vi.fn();
    render(<Held start="2027-06-05T14:07" seen={seen} />);
    expect([part('hour').value, part('minute').value, part('AM or PM').value]).toEqual(['2', '07', 'PM']);
    fireEvent.change(part('minute'), { target: { value: '42' } });
    expect(seen).toHaveBeenLastCalledWith('2027-06-05T14:42');
    fireEvent.change(part('AM or PM'), { target: { value: 'AM' } });
    expect(seen).toHaveBeenLastCalledWith('2027-06-05T02:42');
  });

  it('12 AM is midnight and 12 PM is noon', () => {
    const seen = vi.fn();
    render(<Held start="2027-06-05T00:30" seen={seen} />);
    expect([part('hour').value, part('AM or PM').value]).toEqual(['12', 'AM']);
    fireEvent.change(part('AM or PM'), { target: { value: 'PM' } });
    expect(seen).toHaveBeenLastCalledWith('2027-06-05T12:30');
    fireEvent.change(part('hour'), { target: { value: '1' } });
    expect(seen).toHaveBeenLastCalledWith('2027-06-05T13:30');
  });

  it('hands nothing on until both the day and the time are picked', () => {
    const seen = vi.fn();
    render(<Held seen={seen} />);
    fireEvent.change(part('hour'), { target: { value: '9' } });
    expect(seen).toHaveBeenLastCalledWith('');
    fireEvent.click(screen.getByText('Pick a date'));
    fireEvent.click(screen.getByRole('button', { name: 'Today' }));
    expect(seen.mock.calls.at(-1)[0]).toMatch(/^\d{4}-\d{2}-\d{2}T09:00$/);
  });
});
