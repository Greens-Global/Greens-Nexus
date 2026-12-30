// The viewer is in California for this file: after 4 PM there the UTC day is
// already tomorrow, which is what the file name used to carry.
process.env.TZ = 'America/Los_Angeles';

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

const downloadCsv = vi.fn();
vi.mock('../operations/csv', async (orig) => ({ ...(await orig()), downloadCsv: (...a) => downloadCsv(...a) }));

const { default: PeopleReports } = await import('./PeopleReports');

afterEach(() => { vi.useRealTimers(); });

describe('People Reports - Download CSV (People review, 12/29/2026)', () => {
  it('names the file with the viewer\'s own day, not the UTC day', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-30T01:30:00Z'));           // 12/29/2026, 5:30 PM Pacific
    render(<PeopleReports employees={[{ id: 'e1', firstName: 'Amy', lastName: 'Lee', company: 'co-1', status: 'active', identityType: 'internal' }]}
      externals={[]} entities={[{ id: 'co-1', name: 'Greens Storage' }]} />);
    fireEvent.click(screen.getByText('Download CSV'));
    expect(downloadCsv).toHaveBeenCalledTimes(1);
    expect(downloadCsv.mock.calls[0][0]).toBe('Company Directory - 12-29-2026.csv');
  });
});
