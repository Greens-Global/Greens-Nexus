import React, { useState } from 'react';
import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import PhoneField, { formatPhoneRest } from './PhoneField';

// A phone number with its country code, formatted as it is typed (12/18/2026).
function Host({ start = '' }) {
  const [v, setV] = useState(start);
  return <><PhoneField id="ph" value={v} onChange={setV} /><output data-testid="v">{v}</output></>;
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
