// One permit, one row (Neil, 12/27/2026: "if it's the same it should say this already exists").
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

vi.mock('../../api', () => ({ api: { addCloseoutRecord: vi.fn(() => Promise.resolve({})), updateCloseoutRecord: vi.fn(() => Promise.resolve({})) } }));
const { api } = await import('../../api');
const { RecordForm, permitKnown } = await import('./HandoverRecords');

const data = {
  records: [{ id: 'r1', kind: 'permit', number: 'BPT1900678', title: 'South Patio', endOn: '2027-02-02' }],
  propertyPermits: [{ number: 'BPT1900679', title: 'North Patio', ahj: 'County of Riverside', status: 'Issued', dateOn: '2021-12-14', endOn: '2026-06-22', notes: '' }],
};
const type = (v) => fireEvent.change(screen.getByLabelText('Permit Number'), { target: { value: v } });
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('a permit that already exists', () => {
  it('on this job: says which one, will not add it, and opens it', () => {
    const onOpenRecord = vi.fn();
    render(<RecordForm project={{ id: 'p' }} kinds={['permit']} data={data} onSaved={vi.fn()} onOpenRecord={onOpenRecord} />);
    type('bpt-1900678');
    expect(screen.getByRole('alert').textContent).toContain('already on this job: South Patio, expires 02/02/2027');
    expect(screen.getByRole('button', { name: /Add Permit/ })).toBeDisabled();
    fireEvent.submit(screen.getByRole('form'));
    expect(api.addCloseoutRecord).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Open It' }));
    expect(onOpenRecord).toHaveBeenCalledWith(data.records[0]);
  });
  it('on the property: says it is used, and fills in what is blank', async () => {
    render(<RecordForm project={{ id: 'p' }} kinds={['permit']} data={data} onSaved={vi.fn()} />);
    type('BPT1900679');
    expect(screen.getByRole('alert').textContent).toContain('already exists on the property: North Patio');
    fireEvent.change(screen.getByLabelText('What It Covers'), { target: { value: 'Patio, north side' } });
    fireEvent.click(screen.getByRole('button', { name: 'Fill In Its Details' }));
    fireEvent.click(screen.getByRole('button', { name: /Add Permit/ }));
    await waitFor(() => expect(api.addCloseoutRecord).toHaveBeenCalledWith('p', expect.objectContaining({
      number: 'BPT1900679', title: 'Patio, north side', ahj: 'County of Riverside', end_on: '2026-06-22' })));
  });
  it('its own number is never "another" one, and words are not a number', () => {
    expect(permitKnown(data, 'BPT1900678', data.records[0])).toBeNull();
    expect(permitKnown(data, 'BPT1900679', data.records[0]).on).toBe('property');
    expect(permitKnown({ records: [{ id: 'x', kind: 'permit', number: 'N/A' }] }, 'N/A')).toBeNull();
  });
});
