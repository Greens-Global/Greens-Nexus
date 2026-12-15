// Edit a permit (feedback 12/14/2026: "once a permit is added, it can't be
// edited ... like an extension"): Edit opens the same form, filled in, and
// sends only what changed.
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

vi.mock('../../api', () => ({ api: {
  getJobCloseout: vi.fn(),
  updateCloseoutRecord: vi.fn(),
  addCloseoutRecord: vi.fn(),
  removeCloseoutRecord: vi.fn(),
} }));

const { api } = await import('../../api');
const { default: PermitsTab } = await import('./PermitsTab');

const permit = { id: 'rec-p1', kind: 'permit', title: 'New office building', number: 'BRP1', ahj: 'County of Riverside',
  dateOn: '2026-11-02', endOn: '2027-05-01', result: 'pending', notes: '', written: {} };
const project = { id: 'pa', name: 'GS Temecula', today: '2026-12-14' };

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('Permits And Inspections', () => {
  it('edits a permit with its saved values and sends only the change', async () => {
    api.getJobCloseout.mockResolvedValue({ records: [permit], canAdd: true });
    api.updateCloseoutRecord.mockResolvedValue({});
    render(<PermitsTab project={project} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit New office building' }));
    const form = screen.getByRole('form', { name: 'Edit Permit' });
    expect(form.querySelector('input').value).toBe('BRP1');
    fireEvent.change(screen.getAllByLabelText('Notes').at(0), { target: { value: 'Extended to 06/30/2027' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(api.updateCloseoutRecord).toHaveBeenCalledWith('rec-p1', { notes: 'Extended to 06/30/2027' }));
    await waitFor(() => expect(screen.queryByRole('form', { name: 'Edit Permit' })).toBeNull());
    expect(api.getJobCloseout).toHaveBeenCalledTimes(2);
  });

  it('shows no Edit once the permit is in Asset Management', async () => {
    api.getJobCloseout.mockResolvedValue({ records: [{ ...permit, written: { asset: { id: 'x' } } }], canAdd: true });
    render(<PermitsTab project={project} />);
    await screen.findByText(/BRP1/);
    expect(screen.queryByRole('button', { name: /^Edit / })).toBeNull();
  });
});
