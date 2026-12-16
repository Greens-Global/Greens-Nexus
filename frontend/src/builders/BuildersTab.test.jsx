import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';

// What's New > Builders (Neil, 12/16/2026): the render-smoke test. The
// figures are the server's; the screen ranks, words and shares them.
vi.mock('../contexts/RoleContext', () => ({
  MODULES: [],
  useRole: () => ({ isExternal: false, can: () => true, myGrantedModules: new Set(), myLevel: 5 }),
}));
let answer;
vi.mock('../api', () => ({ api: { whatsNewBuilders: vi.fn(() => answer) } }));

import BuildersTab, { headline, periodLine, moduleLabel } from './BuildersTab';

const weeks = (n) => Array.from({ length: 12 }, (_, i) => (i === 11 ? n : 0));
const p = (login, name, email, today, all, d30, extra = {}) => ({
  login, name, email, today, todayClaude: 0, modules: [['tasks', today], ['nexus', 1]],
  all, d90: all, d30, weeks: weeks(d30.added), ...extra,
});
const STATS = {
  available: true, v: 1, builtAt: '2026-12-16T15:34:00Z', sha: '412507d2b1', since: '2026-05-26T02:43:09Z',
  totals: { today: 1000, files: 10 },
  people: [
    p('neilkadakia', 'Neil Kadakia', 'neil@greensglobal.com', 600,
      { added: 900, removed: 10, commits: 9, prs: 4, claudeCommits: 3, claudeAdded: 300 },
      { added: 10, removed: 0, commits: 1, prs: 1, claudeCommits: 0, claudeAdded: 0 }),
    p('vlow2k', 'Visesh Lodha', 'visesh.lodha@greensglobal.com', 400,
      { added: 500, removed: 5, commits: 5, prs: 2, claudeCommits: 0, claudeAdded: 0 },
      { added: 90, removed: 0, commits: 3, prs: 1, claudeCommits: 0, claudeAdded: 0 }),
    p('claude-not-matched', 'Claude, Not Matched to a Pull Request', '', 20,
      { added: 0, removed: 0, commits: 0, prs: 0, claudeCommits: 0, claudeAdded: 0 },
      { added: 0, removed: 0, commits: 0, prs: 0, claudeCommits: 0, claudeAdded: 0 }, { unmatched: true }),
  ],
  modules: [{ key: 'tasks', lines: 800, people: [['neilkadakia', 600], ['vlow2k', 200]] }],
};

const rows = () => [...document.querySelectorAll('[data-builder]')].map((r) => r.getAttribute('data-builder'));

describe('BuildersTab', () => {
  beforeEach(() => { answer = Promise.resolve(STATS); });

  it('draws the headline, the team ranked by the code today and each module', async () => {
    render(<BuildersTab />);
    expect(await screen.findByText(/Nexus is 1,000 lines of code today/)).toBeTruthy();
    expect(screen.getByText(/built by 2 people since 05\/26\/2026/)).toBeTruthy();
    expect(rows()).toEqual(['neilkadakia', 'vlow2k']);
    const neil = document.querySelector('[data-builder="neilkadakia"]');
    expect(within(neil).getByText('60%')).toBeTruthy();
    expect(within(neil).getByText('600 lines')).toBeTruthy();
    expect(within(neil).getByText(/Most in Tasks/)).toBeTruthy();
    expect(within(neil).queryByText(/Across Nexus/)).toBeNull();
    const mod = document.querySelector('[data-builders-modules]');
    expect(within(mod).getByText('Tasks')).toBeTruthy();
    expect(within(mod).getByText('Neil 75%')).toBeTruthy();
  });

  it('re-ranks by what was added in a window, keeping the code today as it is', async () => {
    render(<BuildersTab />);
    await screen.findByText(/Nexus is 1,000 lines/);
    fireEvent.click(screen.getByRole('radio', { name: 'Last 30 Days' }));
    expect(rows()).toEqual(['vlow2k', 'neilkadakia']);
    expect(screen.getByText(/Ranked by lines added in the last 30 days/)).toBeTruthy();
    const visesh = document.querySelector('[data-builder="vlow2k"]');
    expect(within(visesh).getByText('40%')).toBeTruthy();
  });

  it('opens How This Is Counted', async () => {
    render(<BuildersTab />);
    fireEvent.click(await screen.findByRole('button', { name: 'How This Is Counted' }));
    expect(document.querySelector('[data-builders-how]').textContent).toMatch(/credited to the person whose pull request/);
  });

  it('says so when the server shipped without the counts', async () => {
    answer = Promise.resolve({ available: false });
    render(<BuildersTab />);
    expect(await screen.findByText(/deployed without them/)).toBeTruthy();
  });

  it('says why when the server refuses', async () => {
    answer = Promise.reject(new Error('Builders is for Administrators.'));
    render(<BuildersTab />);
    expect(await screen.findByText('Builders is for Administrators.')).toBeTruthy();
  });
});

describe('the words', () => {
  it('names a module the way the left menu does', () => {
    expect(moduleLabel('tasks')).toBe('Tasks');
    expect(moduleLabel('nexus')).toBe('Across Nexus');
    expect(moduleLabel('whats-new')).toBe("What's New");
  });
  it('the headline and the period sentence', () => {
    expect(headline(STATS).total).toBe(1000);
    expect(periodLine(STATS, 'all')).toBe('All Time: 1,400 lines added in 14 commits and 6 pull requests - 21% of those lines written with Claude.');
  });
});
