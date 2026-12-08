import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

// Workday > My Activity (Neil, 12/07/2026): a person's own monitoring data,
// read-only; no tile for someone the agent never recorded.

const DATA = {
  totalSec: 7200, activePct: 82, exempt: false,
  topApps: [{ name: 'Excel', seconds: 3600, rating: 'productive' }],
  topSites: [{ name: 'youtube.com', seconds: 600, rating: 'unproductive' }],
  stretches: [{ kind: 'idle', startedAt: '2026-12-07T18:00:00+00:00', endedAt: '2026-12-07T18:14:00+00:00', seconds: 840, open: false, localDate: '2026-12-07' }],
  shots: [{ id: 's1', at: '2026-12-07T18:05:00+00:00', idleSec: 0, url: 'https://x/s1.jpg' }],
};
vi.mock('../api', () => ({ api: { timeMyActivity: vi.fn(async () => DATA) } }));

import MyActivityTile from './MyActivity';
import { api } from '../api';

beforeEach(() => { api.timeMyActivity.mockResolvedValue(DATA); });

describe('My Activity', () => {
  it('opens a sheet with my apps, sites, stretches and screenshots', async () => {
    render(<MyActivityTile />);
    fireEvent.click(await screen.findByRole('button', { name: 'My Activity' }));
    expect(await screen.findByText('Excel')).toBeTruthy();
    expect(screen.getByText('youtube.com')).toBeTruthy();
    expect(screen.getByText(/No activity, 2026-12-07/)).toBeTruthy();
    expect(screen.getByText(/Idle time never changes your hours/)).toBeTruthy();
    expect(screen.getAllByRole('img').length).toBe(1);
  });

  it('draws no tile when the agent never recorded me', async () => {
    api.timeMyActivity.mockResolvedValue({ totalSec: 0, shots: [] });
    const { container } = render(<MyActivityTile />);
    await Promise.resolve(); await Promise.resolve();
    expect(container.textContent).toBe('');
  });
});
