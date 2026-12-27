import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { SimpleRowModal } from './SimpleRowModal.jsx';
import { permitOnFile, permitWords } from '../../lib/permits.js';

afterEach(cleanup);
const PERMITS = [
  { 'Permit No': 'BPT1900678', 'Permit / Approval Type': 'South Patio', 'Permit Status': 'Issued', 'Permit Expiration Date': '2027-02-02 00:00:00' },
  { 'Permit No': 'N/A', 'Permit / Approval Type': 'Old' },
];

describe('a permit already on file', () => {
  it('is found however its number is typed; its own row and "N/A" never are', () => {
    expect(permitOnFile(PERMITS, 'bpt 1900678').index).toBe(0);
    expect(permitWords(PERMITS[0])).toBe('South Patio, Issued, expires 02/02/2027');
    expect(permitOnFile(PERMITS, 'BPT1900678', 0)).toBeNull();
    expect(permitOnFile(PERMITS, 'BPT1900678', 1).index).toBe(0);
    expect(permitOnFile(PERMITS, 'N/A')).toBeNull();
  });
  it('is said under the number and holds Save until it is a new one', () => {
    const onSave = vi.fn();
    const onAction = vi.fn();
    const check = (v) => (permitOnFile(PERMITS, v['Permit No']) ? { field: 'Permit No', text: 'This permit already exists: South Patio.', action: 'Open It', onAction } : null);
    const { baseElement } = render(<SimpleRowModal title="Permit" fields={[['Permit No', 'Permit No']]} check={check} onSave={onSave} onClose={vi.fn()} />);
    const box = baseElement.querySelector('input.form-input');
    fireEvent.change(box, { target: { value: 'BPT1900678' } });
    expect(screen.getByRole('alert').textContent).toContain('This permit already exists');
    expect(screen.getByRole('button', { name: 'Save' }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Open It' }));
    expect(onAction).toHaveBeenCalled();
    fireEvent.change(box, { target: { value: 'BPT1900999' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledWith({ 'Permit No': 'BPT1900999' });
  });
});
