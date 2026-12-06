import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// Settings > Hiring & Onboarding > Offboarding Handover (12/05/2026).
const offboardHandover = vi.fn();
const offboardHandoverSave = vi.fn();
vi.mock('../api', () => ({ api: { offboardHandover: (...a) => offboardHandover(...a), offboardHandoverSave: (...a) => offboardHandoverSave(...a) } }));
vi.mock('../tasks/components', () => ({
  usePeople: () => [{ email: 'ana@greensglobal.com', name: 'Ana Lopez' }],
  PersonSelect: ({ people, value, onChange, ariaLabel, disabled, noneLabel }) => (
    <select aria-label={ariaLabel} value={value || ''} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
      <option value="">{noneLabel}</option>
      {people.map((p) => <option key={p.email} value={p.email}>{p.name}</option>)}
    </select>
  ),
}));

const Panel = (await import('./OffboardHandoverSettings')).default;
const DEFAULT = { email: '', effective: 'owner@greensglobal.com', effectiveName: 'Owner Person', isDefault: true, canEdit: true };

beforeEach(() => { offboardHandover.mockReset().mockResolvedValue(DEFAULT); offboardHandoverSave.mockReset(); });

describe('Offboarding Handover', () => {
  it('names the default, and a pick saves at once with a toast', async () => {
    offboardHandoverSave.mockResolvedValue({ email: 'ana@greensglobal.com', effective: 'ana@greensglobal.com', effectiveName: 'Ana Lopez', isDefault: false, canEdit: true });
    const toastOk = vi.fn();
    render(<Panel toastOk={toastOk} />);
    const box = await screen.findByLabelText("Who takes over a leaver's work");
    expect(screen.getByText('The Default (Owner Person)')).toBeTruthy();
    fireEvent.change(box, { target: { value: 'ana@greensglobal.com' } });
    await waitFor(() => expect(offboardHandoverSave).toHaveBeenCalledWith('ana@greensglobal.com'));
    await waitFor(() => expect(toastOk).toHaveBeenCalledWith("Ana Lopez now takes over a leaver's work when nobody else is named."));
    expect(box.value).toBe('ana@greensglobal.com');
  });

  it('someone who may not change it sees who it is and a locked box', async () => {
    offboardHandover.mockResolvedValue({ ...DEFAULT, canEdit: false });
    render(<Panel />);
    expect((await screen.findByLabelText("Who takes over a leaver's work")).disabled).toBe(true);
    expect(screen.getByText('HR for every company changes this.')).toBeTruthy();
  });

  it('a failed load says so and offers Retry', async () => {
    offboardHandover.mockRejectedValueOnce(new Error('Server error'));
    render(<Panel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(await screen.findByLabelText("Who takes over a leaver's work")).toBeTruthy();
  });
});
