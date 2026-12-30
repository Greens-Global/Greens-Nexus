import { describe, it, expect, vi } from 'vitest';
import { render, fireEvent, screen } from '@testing-library/react';
import { DateField, parseTypedDate } from './components';
import { setDateFormat } from '../lib/datetime';

// Typing a date (Charmi, 12/18/2026: "It will be easier if we can have the
// ability to add DOB by typing"). A typed date is read as MM/DD/YYYY and handed
// on as YYYY-MM-DD, the same value the calendar hands on; a date that cannot
// be read is never handed on.
describe('parseTypedDate', () => {
  it('reads the ways people type a date', () => {
    expect(parseTypedDate('09/19/1967')).toBe('1967-09-19');
    expect(parseTypedDate('9/19/1967')).toBe('1967-09-19');
    expect(parseTypedDate('9-19-1967')).toBe('1967-09-19');
    expect(parseTypedDate('09191967')).toBe('1967-09-19');
    expect(parseTypedDate(' 2/29/2024 ')).toBe('2024-02-29');
  });
  it('refuses what it cannot be sure of', () => {
    for (const bad of ['19/09/1967', '02/30/1967', '2/29/2023', '9/19/67', '1967-09-19', 'abc', '', '0919196']) {
      expect(parseTypedDate(bad)).toBeNull();
    }
  });
});

describe('DateField typeable', () => {
  const box = () => screen.getByRole('textbox', { name: 'Date of Birth' });

  it('shows the saved date and hands on a typed one on blur', () => {
    const onChange = vi.fn();
    render(<DateField typeable title="Date of Birth" value="1980-01-02" onChange={onChange} />);
    expect(box().value).toBe('01/02/1980');
    fireEvent.change(box(), { target: { value: '9/19/1967' } });
    fireEvent.blur(box());
    expect(onChange).toHaveBeenCalledWith('1967-09-19');
  });

  // Neil, 12/30/2026: what is typed as MM/DD/YYYY is shown that way to everyone.
  it('shows MM/DD/YYYY whatever date order the person picked', () => {
    setDateFormat('DD/MM/YYYY');
    try {
      render(<DateField typeable title="Date of Birth" value="1980-01-02" onChange={() => {}} />);
      expect(box().value).toBe('01/02/1980');
    } finally { setDateFormat('MM/DD/YYYY'); }
  });

  it('reads digits only on Enter', () => {
    const onChange = vi.fn();
    render(<DateField typeable title="Date of Birth" value="" onChange={onChange} />);
    fireEvent.change(box(), { target: { value: '09191967' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('1967-09-19');
  });

  it('never hands on a date it cannot read, and says how to type it', () => {
    const onChange = vi.fn();
    render(<DateField typeable title="Date of Birth" value="1980-01-02" onChange={onChange} />);
    fireEvent.change(box(), { target: { value: '19/09/1967' } });
    fireEvent.blur(box());
    expect(onChange).not.toHaveBeenCalled();
    expect(box().getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByRole('alert').textContent).toMatch(/MM\/DD\/YYYY/);
    fireEvent.keyDown(box(), { key: 'Escape' });
    expect(box().value).toBe('01/02/1980');
  });

  it('refuses a date past max', () => {
    const onChange = vi.fn();
    render(<DateField typeable title="Date of Birth" value="" max="2026-12-18" onChange={onChange} />);
    fireEvent.change(box(), { target: { value: '01/01/2030' } });
    fireEvent.blur(box());
    expect(onChange).not.toHaveBeenCalled();
  });

  it('emptying the box clears the date', () => {
    const onChange = vi.fn();
    render(<DateField typeable title="Date of Birth" value="1980-01-02" onChange={onChange} />);
    fireEvent.change(box(), { target: { value: '' } });
    fireEvent.blur(box());
    expect(onChange).toHaveBeenCalledWith(null);
  });

  it('the calendar icon still opens the calendar', () => {
    const onChange = vi.fn();
    render(<DateField typeable title="Date of Birth" value="1980-01-02" onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'Pick from a calendar' }));
    fireEvent.click(screen.getByRole('button', { name: '01/15/1980' }));
    expect(onChange).toHaveBeenCalledWith('1980-01-15');
  });
});
