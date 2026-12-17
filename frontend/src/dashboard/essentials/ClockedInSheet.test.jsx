// Clocked In Now (Neil, 12/16/2026): the Dashboard's count opens the list of
// who is on the clock, in place. Mounted against /me/team/today's real shape
// (mocked): the sentence, the people grouped by the site they clocked in at,
// the switch to the rest of the team, where a name goes, and a failed load
// that says so instead of reading as an empty team.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react';

const apiMock = vi.hoisted(() => ({ getMyTeamToday: vi.fn() }));
vi.mock('../../api', () => ({ api: apiMock }));
vi.mock('../../contexts/RoleContext', () => ({ useRole: () => ({ myEmail: 'neil@greens.test', can: () => true, myGrantedModules: new Set(), canAccessModule: () => true }) }));
vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ accounts: [{ name: 'Neil Test', username: 'neil@greens.test' }] }) }));
vi.mock('../../contexts/NotificationContext.jsx', () => ({ useNotifications: () => ({ openPanel: vi.fn() }) }));

import ClockedInSheet, { bySite, clockSentence, NO_SITE } from './ClockedInSheet.jsx';
import { takePendingPerson } from '../../lib/personNav';

const at = (h, m) => new Date(2026, 11, 16, h, m).toISOString();
const row = (name, site, extra = {}) => ({ email: `${name.toLowerCase().replace(' ', '.')}@greens.test`, name, title: 'Site Manager', since: at(8, 2), detail: 'Clocked in', onBreak: false, site, ...extra });

const TODAY = {
  date: '2026-12-16', at: at(15, 57), scheduleAvailable: true,
  in: [row('Amy Adams', 'GS Escondido'), row('Bo Burns', 'GS Temecula'), row('Cy Cole', 'GS Temecula', { onBreak: true }), row('Di Dunn', '')],
  out: [{ email: 'eve@greens.test', name: 'Eve Evans', title: 'Analyst', since: at(14, 45), detail: 'Clocked out' }],
  onLeave: [],
  late: [{ email: 'fay@greens.test', name: 'Fay Fox', title: 'Associate', since: at(8, 0), detail: 'Scheduled, not clocked in' }],
  counts: { in: 4, out: 1, onLeave: 0, late: 1 },
};

beforeEach(() => { takePendingPerson(); apiMock.getMyTeamToday.mockReset(); apiMock.getMyTeamToday.mockResolvedValue(TODAY); });
afterEach(cleanup);

describe('the rules', () => {
  it('groups by site: the busiest first, people with no site last', () => {
    expect(bySite(TODAY.in).map((g) => [g.site, g.rows.length])).toEqual([['GS Temecula', 2], ['GS Escondido', 1], ['', 1]]);
    expect(bySite([])).toEqual([]);
  });

  it('says the team in one sentence', () => {
    expect(clockSentence(TODAY.counts, true)).toBe('4 of your 6 people are on the clock - 1 late, 1 not clocked in.');
    // Late is never said for a team with no schedule to be late for.
    expect(clockSentence(TODAY.counts, false)).toBe('4 of your 6 people are on the clock - 1 not clocked in.');
    expect(clockSentence({ in: 1, out: 0, onLeave: 0, late: 0 }, false)).toBe('1 of your 1 person is on the clock.');
    expect(clockSentence({ in: 0, out: 2, onLeave: 1, late: 0 }, false)).toBe('None of your 3 people are on the clock - 1 on leave, 2 not clocked in.');
    expect(clockSentence({ in: 0, out: 0, onLeave: 0, late: 0 }, false)).toBe('No one reports to you in People yet.');
  });
});

describe('Clocked In Now sheet', () => {
  it('lists everyone on the clock under the site they clocked in at', async () => {
    render(<ClockedInSheet onClose={() => {}} />);
    const sheet = await screen.findByTestId('clocked-in-sheet');
    expect(await within(sheet).findByText(/4 of your 6 people are on the clock/)).toBeTruthy();
    const groups = [...sheet.querySelectorAll('section')].map((s) => s.getAttribute('aria-label'));
    expect(groups).toEqual(['GS Temecula', 'GS Escondido', NO_SITE]);
    // The number that was tapped is the number of names.
    expect(within(sheet).getAllByTestId('clock-row')).toHaveLength(TODAY.counts.in);
    const cy = within(sheet).getByText('Cy Cole').closest('button');
    expect(within(cy).getByText('On Break')).toBeTruthy();
    expect(within(cy).getByText('Since 8:02 AM')).toBeTruthy();
    expect(within(cy).getByText('Site Manager')).toBeTruthy();
    // The 11/17 look: a state is words - nothing in capitals.
    expect(sheet.innerHTML).not.toMatch(/text-transform:\s*uppercase/);
  });

  it('the switch shows the rest of the team; an empty group is not offered', async () => {
    render(<ClockedInSheet onClose={() => {}} />);
    const sheet = await screen.findByTestId('clocked-in-sheet');
    const names = (await within(sheet).findAllByRole('radio')).map((r) => r.getAttribute('aria-label'));
    expect(names).toEqual(['Clocked In: 4', 'Out: 1', 'Late: 1']);
    fireEvent.click(within(sheet).getByRole('radio', { name: 'Out: 1' }));
    expect(within(sheet).getAllByTestId('clock-row')).toHaveLength(1);
    expect(within(sheet).getByText('Eve Evans')).toBeTruthy();
    expect(within(sheet).getByText('Clocked out 2:45 PM')).toBeTruthy();
    expect(sheet.querySelector('section')).toBeNull();
  });

  it('Late is not offered to a team with no schedule', async () => {
    apiMock.getMyTeamToday.mockResolvedValue({ ...TODAY, scheduleAvailable: false });
    render(<ClockedInSheet onClose={() => {}} />);
    const sheet = await screen.findByTestId('clocked-in-sheet');
    await within(sheet).findByText('Amy Adams');
    expect(within(sheet).queryByRole('radio', { name: /Late/ })).toBeNull();
  });

  it('a name closes the sheet and opens the person in People', async () => {
    const onClose = vi.fn();
    render(<ClockedInSheet onClose={onClose} />);
    fireEvent.click(await screen.findByText('Bo Burns'));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(takePendingPerson()).toBe('bo.burns@greens.test');
  });

  it('nobody on the clock is said in words', async () => {
    apiMock.getMyTeamToday.mockResolvedValue({ ...TODAY, in: [], counts: { ...TODAY.counts, in: 0 } });
    render(<ClockedInSheet onClose={() => {}} />);
    expect(await screen.findByText('No one on your team is on the clock right now.')).toBeTruthy();
  });

  it('a load that failed says so and never reads as an empty team', async () => {
    apiMock.getMyTeamToday.mockRejectedValue(new Error('Server is restarting'));
    render(<ClockedInSheet onClose={() => {}} />);
    expect(await screen.findByText('Server is restarting')).toBeTruthy();
    expect(screen.queryByText(/No one/)).toBeNull();
    apiMock.getMyTeamToday.mockResolvedValue(TODAY);
    fireEvent.click(screen.getByRole('button', { name: /Retry/ }));
    expect(await screen.findByText('Amy Adams')).toBeTruthy();
  });
});
