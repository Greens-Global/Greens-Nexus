import { useState } from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';

vi.mock('../../lib/upload.js', () => ({ storeAssetDocument: vi.fn() }));
vi.mock('../../../components/VendorPick.jsx', () => ({ default: () => null }));

const { FieldInput } = await import('./FieldInput.jsx');
const { formatFieldValue } = await import('../../lib/format.js');
const { RECORD_TYPES } = await import('../../lib/recordTypes.jsx');

afterEach(cleanup);

// A phone on an asset record is the one phone box, and reads the one way (Neil, 12/29/2026).
function Host({ f, start = '', onChange }) {
  const [v, setV] = useState(start);
  return <FieldInput f={f} value={v} onChange={(k, next) => { onChange?.(k, next); setV(next); }} />;
}

describe('asset record phone fields', () => {
  it('a phone field is the phone box: it keeps its label and changes nothing until typed in', () => {
    const onChange = vi.fn();
    render(<Host f={{ k: 'vendorPhone', label: 'Vendor Phone', type: 'phone' }} start="7605550101" onChange={onChange} />);
    const box = screen.getByLabelText('Vendor Phone');
    expect(box.value).toBe('(760) 555-0101');
    expect(box.getAttribute('data-field')).toBe('vendorPhone');     // where a missing required field is focused
    expect(screen.getByLabelText('Vendor Phone Country Code').value).toBe('+1');
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.change(box, { target: { value: '7605550102' } });
    expect(onChange).toHaveBeenLastCalledWith('vendorPhone', '+1 (760) 555-0102');
  });

  it('every phone on a record form is marked, and the tables show it the standard way', () => {
    const phones = Object.values(RECORD_TYPES).flatMap((t) => t.fields.filter((f) => /phone/i.test(f.k)));
    expect(phones.length).toBeGreaterThanOrEqual(5);
    expect(phones.every((f) => f.type === 'phone')).toBe(true);
    const utility = RECORD_TYPES.utilities.cols.find((c) => c.label === 'Phone');
    expect(utility.mono({ contactPhone: '7605550101' })).toBe('+1 (760) 555-0101');
    expect(utility.mono({ contactPhone: '' })).toBe('-');
    expect(formatFieldValue('(760) 555-0101', 'phone')).toBe('+1 (760) 555-0101');
    expect(formatFieldValue('760-555-0101 x4', 'phone')).toBe('760-555-0101 x4');   // not understood: as stored
  });
});
