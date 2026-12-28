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
const { default: PermitsTab, permitState, permitSummary } = await import('./PermitsTab');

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

  it('reads a permit in its own words, and leads with what lapses next (12/27/2026)', () => {
    const today = '2026-12-27';
    expect(permitState({ dateOn: '2021-12-14', endOn: '2027-02-02' }, today).word).toBe('Issued');
    expect(permitState({ dateOn: '2021-12-14', endOn: '2026-06-22' }, today)).toEqual({ word: 'Expired', tone: 'bad' });
    expect(permitState({ result: 'passed', endOn: '2026-06-22' }, today).word).toBe('Finaled');
    expect(permitState({}, today).word).toBe('Not Issued Yet');
    const p = (endOn, extra = {}) => ({ kind: 'permit', endOn, ...extra });
    expect(permitSummary([p('2027-02-02'), p('2027-02-02'), p('2027-05-04'), p('2026-06-22'), p('2027-01-01', { result: 'passed' })], today))
      .toMatchObject({ total: 5, gone: 1, first: '2027-02-02', same: 2 });
  });

  it('lists the soonest to expire first with its note, and adds the property\'s own permits with nothing to type', async () => {
    api.getJobCloseout.mockResolvedValue({ canAdd: true, property: { id: 'gst', name: 'Greens Storage, Temecula' },
      records: [{ ...permit, id: 'late', title: 'Propane Tank', endOn: '2027-05-04', notes: 'Issued', result: '' },
        { ...permit, id: 'soon', title: 'South Patio', endOn: '2027-02-02', notes: 'Footing corrections need to be submitted', result: '' }],
      propertyPermits: [{ number: 'BPT1900679', title: 'North Patio', ahj: 'County of Riverside', dateOn: '2021-12-14', endOn: '2026-06-22', status: 'Issued', notes: 'Applied for extension' }] });
    api.addCloseoutRecord.mockResolvedValue({});
    const { container } = render(<PermitsTab project={{ ...project, today: '2026-12-27' }} />);
    await screen.findByText('South Patio');
    expect([...container.querySelectorAll('[data-closeout-record]')].map((x) => x.dataset.closeoutRecord)).toEqual(['soon', 'late']);
    expect(screen.getByText('Footing corrections need to be submitted')).toBeInTheDocument();
    // A note that only repeats the state is not said twice.
    expect(container.querySelector('[data-closeout-record="late"]').textContent.match(/Issued/g)).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Add to This Job' }));
    await waitFor(() => expect(api.addCloseoutRecord).toHaveBeenCalledWith('pa', expect.objectContaining({
      kind: 'permit', number: 'BPT1900679', title: 'North Patio', ahj: 'County of Riverside', date_on: '2021-12-14', end_on: '2026-06-22', notes: 'Applied for extension' })));
  });
});
