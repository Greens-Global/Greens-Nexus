import { useState } from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import DetailsFormFields from './DetailsFormFields';

afterEach(cleanup);

// A packet's own Phone answer formats itself in the one box (Neil, 12/29/2026).
const FORM = [
  { key: 'ref_phone', label: 'Reference Phone', type: 'phone', required: true },
  { key: 'pan', label: 'PAN Number', type: 'text', required: true },
];
function Host({ form = FORM, start = {}, onChange, ...props }) {
  const [v, setV] = useState(start);
  return <DetailsFormFields form={form} values={v} onChange={(next) => { onChange?.(next); setV(next); }} className="form-input" {...props} />;
}

describe('DetailsFormFields, a Phone answer', () => {
  it('is one self-formatting box that keeps its label, its style and what the server checks', () => {
    const onChange = vi.fn();
    render(<Host onChange={onChange} inputStyle={{ fontSize: 16 }} />);
    const box = screen.getByLabelText('Reference Phone');
    expect(box.getAttribute('type')).toBe('tel');
    expect(box.required).toBe(true);
    expect(box.className).toBe('form-input');
    expect(box.style.fontSize).toBe('16px');
    expect(box.getAttribute('autocomplete')).toBe('off');           // never their own number in someone else's box
    fireEvent.change(box, { target: { value: '5125550100' } });
    expect(box.value).toBe('+1 (512) 555-0100');
    expect(onChange).toHaveBeenLastCalledWith({ ref_phone: '+1 (512) 555-0100' });
    expect('+1 (512) 555-0100').toMatch(/^[0-9+()\-. ]{5,30}$/);   // hr_packet_docs.clean_answers
    // The other answers are plain boxes still.
    expect(screen.getByLabelText('PAN Number').getAttribute('type')).toBe('text');
  });

  it('starts at the country given, and opening an answer already there changes nothing', () => {
    const onChange = vi.fn();
    render(<Host onChange={onChange} start={{ ref_phone: '9876543210' }} phoneCountry="IN" />);
    const box = screen.getByLabelText('Reference Phone');
    expect(box.value).toBe('+91 98765 43210');
    fireEvent.focus(box); fireEvent.blur(box);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('a locked answer stays locked, with its words', () => {
    render(<Host form={[{ key: 'ref_phone', label: 'Reference Phone', type: 'phone', required: true, locked: true }]} />);
    const box = screen.getByLabelText('Reference Phone');
    expect(box.disabled).toBe(true);
    expect(box.required).toBe(false);
    expect(box.getAttribute('placeholder')).toBe('Hidden - Pay & Benefits access only');
  });
});
