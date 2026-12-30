// The property's Vendors shows the subs from its jobs, read only (12/04/2026).
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

vi.mock('../api', () => ({ api: { getPropertySubs: vi.fn() } }));
const { api } = await import('../api');
const { default: PropertySubs } = await import('./PropertySubs');

describe('PropertySubs', () => {
  it('lists each sub with its trades, jobs and papers as words, and opens a job', async () => {
    api.getPropertySubs.mockResolvedValue({ subs: [
      { vendorId: 'V100', name: 'Bright Electric', trades: ['Electrical'], jobs: [{ id: 'pa', name: 'Austin Phase 2', onJob: true }],
        compliance: { state: 'expired', issues: ['Insurance Certificate expired 01/01/2020.'] } },
      { vendorId: 'V200', name: 'Lone Star Paving', trades: [], jobs: [{ id: 'pa', name: 'Austin Phase 2', onJob: false }],
        compliance: { state: 'ok', issues: [] } },
    ] });
    const go = vi.fn();
    window.addEventListener('nexus:navigate', go);
    render(<PropertySubs propertyId="austin" />);
    expect(await screen.findByText('Bright Electric')).toBeTruthy();
    expect(screen.getByText('Expired')).toBeTruthy();   // Construction's own words for the four states (12/29/2026)
    expect(screen.getByText('Insurance Certificate expired 01/01/2020.')).toBeTruthy();
    expect(screen.getByText('Papers Current')).toBeTruthy();
    expect(screen.getByText(/Was on/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Save|Edit/ })).toBeNull();
    fireEvent.click(screen.getAllByRole('button', { name: 'Austin Phase 2' })[0]);
    expect(go.mock.calls[0][0].detail).toEqual({ view: 'ops', sub: 'project:pa' });
    window.removeEventListener('nexus:navigate', go);
  });

  it('shows nothing when there are no subs or the read fails', async () => {
    api.getPropertySubs.mockRejectedValue(new Error('404'));
    const { container } = render(<PropertySubs propertyId="secret" />);
    await Promise.resolve();
    expect(container.innerHTML).toBe('');
  });
});
