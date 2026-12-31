import React, { useState } from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react';
import PhoneField, { PhoneBox, formatPhoneRest } from './PhoneField';

afterEach(cleanup);

// A phone number with its country code, formatted as it is typed (12/18/2026).
function Host({ start = '', onChange, ...props }) {
  const [v, setV] = useState(start);
  return <><PhoneField id="ph" value={v} onChange={(next) => { onChange?.(next); setV(next); }} {...props} /><output data-testid="v">{v}</output></>;
}

describe('PhoneField', () => {
  it('groups a US number as it is typed and keeps the country code with it', () => {
    render(<Host />);
    const box = document.getElementById('ph');
    fireEvent.change(box, { target: { value: '5551234567' } });
    expect(box.value).toBe('(555) 123-4567');
    expect(screen.getByTestId('v').textContent).toBe('+1 (555) 123-4567');
  });

  it('another country: its code, its grouping, and the code survives an empty number', () => {
    render(<Host />);
    fireEvent.change(screen.getByLabelText('Country Code'), { target: { value: '+91' } });
    expect(screen.getByTestId('v').textContent).toBe('');           // nothing typed, nothing stored
    fireEvent.change(document.getElementById('ph'), { target: { value: '98765 43210 99' } });
    expect(screen.getByTestId('v').textContent).toBe('+91 98765 43210');
  });

  it('opens a number saved earlier, with or without a code', () => {
    render(<Host start="+91 98765 43210" />);
    expect(screen.getByLabelText('Country Code').value).toBe('+91');
    expect(document.getElementById('ph').value).toBe('98765 43210');
    expect(formatPhoneRest('+1', '555-123-4567')).toBe('(555) 123-4567');
    expect(formatPhoneRest('+44', '020 7946 0958')).toBe('02079460958');
  });
});

// The box starts at the person's country (Neil, 12/29/2026).
describe('PhoneField, default country', () => {
  const code = (name = 'Country Code') => screen.getByLabelText(name);
  const box = () => document.getElementById('ph');

  it('an empty number starts at the country given, and +1 with none', () => {
    render(<Host defaultCountry="IN" />);
    expect(code().value).toBe('+91');
    expect(box().getAttribute('placeholder')).toBe('98765 43210');
    fireEvent.change(box(), { target: { value: '9876543210' } });
    expect(screen.getByTestId('v').textContent).toBe('+91 98765 43210');
    cleanup();
    render(<Host />);
    expect(code().value).toBe('+1');
    cleanup();
    render(<Host defaultCountry="ZZ" />);   // a country this list does not carry
    expect(code().value).toBe('+1');
  });

  it('ten bare digits open with their digits in the box and that code picked - and opening changes nothing', () => {
    const onChange = vi.fn();
    render(<Host start="9876543210" defaultCountry="IN" onChange={onChange} />);
    expect(code().value).toBe('+91');
    expect(box().value).toBe('98765 43210');
    fireEvent.focus(box()); fireEvent.blur(box());
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByTestId('v').textContent).toBe('9876543210');   // as stored
    // Typing is what rewrites it, in the standard form.
    fireEvent.change(box(), { target: { value: '98765 43211' } });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('v').textContent).toBe('+91 98765 43211');
  });

  it('with no country, ten bare digits open as a US number, unchanged until typed or a code is picked', () => {
    const onChange = vi.fn();
    render(<Host start="5551234567" onChange={onChange} />);
    expect(code().value).toBe('+1');
    expect(box().value).toBe('(555) 123-4567');
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.change(code(), { target: { value: '+91' } });
    expect(screen.getByTestId('v').textContent).toBe('+91 55512 34567');
  });

  it('a number that carries its own code keeps it, whatever the country given', () => {
    const onChange = vi.fn();
    render(<Host start="+19494003330" defaultCountry="IN" onChange={onChange} />);
    expect(code().value).toBe('+1');
    expect(box().value).toBe('(949) 400-3330');
    expect(onChange).not.toHaveBeenCalled();
    cleanup();
    // Eleven bare digits that start with 1 are a US number written with its 1.
    render(<Host start="19494003330" defaultCountry="IN" />);
    expect(code().value).toBe('+1');
    expect(box().value).toBe('(949) 400-3330');
  });

  it('a country that arrives later moves an empty number\'s code, never a number already there', () => {
    const onChange = vi.fn();
    const { rerender } = render(<Host onChange={onChange} />);
    expect(code().value).toBe('+1');
    rerender(<Host onChange={onChange} defaultCountry="IN" />);
    expect(code().value).toBe('+91');
    expect(onChange).not.toHaveBeenCalled();
    cleanup();
    const two = render(<Host start="+1 (555) 123-4567" />);
    two.rerender(<Host start="+1 (555) 123-4567" defaultCountry="IN" />);
    expect(code().value).toBe('+1');
    expect(screen.getByTestId('v').textContent).toBe('+1 (555) 123-4567');
  });

  it('takes a name for the number box, which also tells its code box apart', () => {
    render(<><label htmlFor="ph">Mobile Phone</label><Host ariaLabel="Mobile Phone" /></>);
    expect(screen.getByLabelText('Mobile Phone')).toBe(box());
    expect(code('Mobile Phone Country Code').value).toBe('+1');
    expect(screen.queryByLabelText('Country Code')).toBeNull();
  });

  // Neil, 12/31/2026: "it shouldn't say the whole United States (+1) it should just say US and then India
  // should always be the second option on the list and should say IN".
  it('says US and IN, India always second, and any other country by name until it is picked', () => {
    render(<Host />);
    const names = () => [...code().options].map((o) => o.textContent);
    expect(names().slice(0, 3)).toEqual(['US', 'IN', 'Afghanistan (+93)']);
    expect(names().filter((n) => /India|United States/.test(n))).toEqual([]);
    expect(code().selectedOptions[0].textContent).toBe('US');
    expect(code().title).toBe('United States (+1)');
    fireEvent.change(code(), { target: { value: '+44' } });
    expect(code().selectedOptions[0].textContent).toBe('GB');
    expect(names().slice(0, 2)).toEqual(['US', 'IN']);
    cleanup();
    render(<Host compact start="+91 98765 43210" />);
    expect(code().selectedOptions[0].textContent).toBe('IN');
  });
});

// The one-box form, for a table cell or an inline row (Neil, 12/29/2026).
function BoxHost({ start = '', onChange, ...props }) {
  const [v, setV] = useState(start);
  return <><PhoneBox id="pb" value={v} onChange={(next) => { onChange?.(next); setV(next); }} {...props} /><output data-testid="v">{v}</output></>;
}

describe('PhoneBox, the single phone box', () => {
  const box = () => document.getElementById('pb');
  const stored = () => screen.getByTestId('v').textContent;
  // One key at a time at the end of the box, the way a person types.
  const type = (keys) => { for (const k of keys) fireEvent.change(box(), { target: { value: box().value + k } }); };
  // Backspace with the caret at `at`: the character before it goes.
  const backspace = (at = box().value.length) => {
    const v = box().value;
    fireEvent.change(box(), { target: { value: v.slice(0, at - 1) + v.slice(at), selectionStart: at - 1, selectionEnd: at - 1 } });
  };

  it('is one box with no country picker, and groups a number as it is typed', () => {
    render(<BoxHost ariaLabel="Phone" />);
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getByLabelText('Phone')).toBe(box());
    expect(box().getAttribute('type')).toBe('tel');
    type('555');
    expect(box().value).toBe('+1 555');
    type('1234567');
    expect(box().value).toBe('+1 (555) 123-4567');
    expect(stored()).toBe('+1 (555) 123-4567');
    type('89');   // never past ten digits
    expect(stored()).toBe('+1 (555) 123-4567');
  });

  it('takes the country from what is typed, else the one given', () => {
    render(<BoxHost />);
    type('+919876543210');
    expect(stored()).toBe('+91 98765 43210');
    cleanup();
    render(<BoxHost defaultCountry="IN" />);
    expect(box().getAttribute('placeholder')).toBe('+91 98765 43210');
    type('9876543210');
    expect(stored()).toBe('+91 98765 43210');
    cleanup();
    // A code typed wins over the country given, and any other country is +1.
    render(<BoxHost defaultCountry="IN" />);
    type('+15551234567');
    expect(stored()).toBe('+1 (555) 123-4567');
    cleanup();
    render(<BoxHost defaultCountry="GB" />);
    type('15551234567');   // written with its 1
    expect(stored()).toBe('+1 (555) 123-4567');
  });

  it('a pasted number lands in the standard form', () => {
    for (const [pasted, country, want] of [
      ['5551234567', '', '+1 (555) 123-4567'], ['+919876543210', '', '+91 98765 43210'],
      ['(555) 123-4567', '', '+1 (555) 123-4567'], ['+1 555.123.4567', 'IN', '+1 (555) 123-4567'],
      ['98765 43210', 'IN', '+91 98765 43210'], ['+442079460000', '', '+44 2079460000'],
    ]) {
      render(<BoxHost defaultCountry={country} />);
      fireEvent.change(box(), { target: { value: pasted } });
      expect(box().value).toBe(want);
      expect(stored()).toBe(want);
      cleanup();
    }
  });

  it('an empty box stores nothing, and a country code alone is no number yet', () => {
    const onChange = vi.fn();
    render(<BoxHost onChange={onChange} />);
    expect(box().value).toBe('');
    expect(box().getAttribute('placeholder')).toBe('(555) 123-4567');
    type('+91');
    expect(box().value).toBe('+91');           // kept in the box while it is typed
    expect(onChange).not.toHaveBeenCalled();
    expect(stored()).toBe('');
    fireEvent.blur(box());
    expect(box().value).toBe('');               // left alone, it goes
    // Emptying a number stores nothing.
    type('555');
    expect(stored()).toBe('+1 555');
    fireEvent.change(box(), { target: { value: '' } });
    expect(stored()).toBe('');
  });

  it('a number already there is shown the standard way, and opening it changes nothing', () => {
    const onChange = vi.fn();
    render(<BoxHost start="5551234567" onChange={onChange} />);
    expect(box().value).toBe('+1 (555) 123-4567');
    fireEvent.focus(box()); fireEvent.blur(box());
    expect(onChange).not.toHaveBeenCalled();
    expect(stored()).toBe('5551234567');        // as stored
    backspace();                                 // typing is what rewrites it
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(stored()).toBe('+1 (555) 123-456');
    cleanup();
    render(<BoxHost start="9876543210" defaultCountry="IN" />);
    expect(box().value).toBe('+91 98765 43210');
    expect(stored()).toBe('9876543210');
  });

  it('a number it does not understand is left as it is, in the box and when typed', () => {
    const onChange = vi.fn();
    render(<BoxHost start="949-400-3330 x12" onChange={onChange} />);
    expect(box().value).toBe('949-400-3330 x12');
    type('3');
    expect(stored()).toBe('949-400-3330 x123');
    cleanup();
    render(<BoxHost />);
    type('N/A');
    expect(stored()).toBe('N/A');
  });

  it('Backspace walks back through the grouping and never sticks on a mark', () => {
    render(<BoxHost start="+1 (555) 123-4567" />);
    const seen = [];
    for (let i = 0; i < 13 && box().value; i += 1) { backspace(); seen.push(box().value); }
    expect(seen).toEqual(['+1 (555) 123-456', '+1 (555) 123-45', '+1 (555) 123-4', '+1 (555) 123', '+1 (555) 12', '+1 (555) 1',
      '+1 555', '+1 55', '+1 5', '+1', '+', '']);
    expect(stored()).toBe('');
  });

  it('deleting a ")" , a space or a "-" takes the digit before it, and the caret stays there', () => {
    render(<BoxHost start="+1 (555) 123-4567" />);
    box().focus();
    backspace(9);                    // the space after ")": "+1 (555) |123-4567"
    expect(box().value).toBe('+1 (551) 234-567');
    expect(box().selectionStart).toBe(6);       // "+1 (55|1) 234-567"
    cleanup();
    render(<BoxHost start="+1 (555) 123-4567" />);
    box().focus();
    backspace(8);                    // the ")" itself
    expect(box().value).toBe('+1 (551) 234-567');
    cleanup();
    render(<BoxHost start="+1 (555) 123-4567" />);
    box().focus();
    backspace(13);                   // the "-"
    expect(box().value).toBe('+1 (555) 124-567');
    expect(box().selectionStart).toBe(11);      // "+1 (555) 12|4-567"
    cleanup();
    // India's one space.
    render(<BoxHost start="+91 98765 43210" />);
    box().focus();
    backspace(10);
    expect(box().value).toBe('+91 98764 3210');
    expect(screen.getByTestId('v').textContent).toBe('+91 98764 3210');
  });

  it('a digit typed in the middle keeps the caret beside it', () => {
    render(<BoxHost start="+1 (555) 123" />);
    box().focus();
    // "9" typed after "(5".
    fireEvent.change(box(), { target: { value: '+1 (5955) 123', selectionStart: 6, selectionEnd: 6 } });
    expect(box().value).toBe('+1 (595) 512-3');
    expect(box().selectionStart).toBe(6);
  });

  it('the country code can be deleted and typed again', () => {
    render(<BoxHost start="+1 (555) 123-4567" />);
    box().focus();
    backspace(2);                    // the "1" of "+1"
    expect(box().value).toBe('+ (555) 123-4567');
    expect(box().selectionStart).toBe(1);
    fireEvent.change(box(), { target: { value: '+9 (555) 123-4567', selectionStart: 2, selectionEnd: 2 } });
    fireEvent.change(box(), { target: { value: '+91 (555) 123-4567', selectionStart: 3, selectionEnd: 3 } });
    expect(box().value).toBe('+91 55512 34567');
    expect(screen.getByTestId('v').textContent).toBe('+91 55512 34567');
  });

  it('follows the form when it holds another number, and passes its own props to the box', () => {
    const { rerender } = render(<PhoneBox id="pb" value="5551234567" onChange={() => {}} className="cell" fieldStyle={{ width: 90 }} maxLength={40} placeholder="Phone number" />);
    expect(box().value).toBe('+1 (555) 123-4567');
    expect(box().className).toBe('cell');
    expect(box().style.width).toBe('90px');
    expect(box().getAttribute('maxlength')).toBe('40');
    expect(box().getAttribute('placeholder')).toBe('Phone number');
    rerender(<PhoneBox id="pb" value="" onChange={() => {}} />);
    expect(box().value).toBe('');
    expect(box().className).toBe('form-input');
  });
});
