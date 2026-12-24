import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

// What's New > Release (Neil, 12/21/2026): the render-smoke test and the one
// line it leads with. It never says ready for something it could not read.
const { state } = vi.hoisted(() => ({ state: { answer: null } }));
vi.mock('../contexts/RoleContext', () => ({ MODULES: [], useRole: () => ({ can: () => true, myLevel: 5 }) }));
vi.mock('../api', () => ({ api: { whatsNewRelease: () => state.answer } }));

import ReleaseTab, { verdict } from './ReleaseTab';

const check = (name) => ({ name, url: `https://github.com/run/${name}` });
const READY = {
  enabled: true, ready: true, unread: [], onlyMain: [], tables: ['uw_deals'], pull: null,
  github: 'https://github.com/x/y/compare/main...dev?expand=1', lastRelease: '2026-12-21T21:24:38Z',
  checks: { passed: [check('Lint'), check('Build')], failed: [], running: [] },
  waiting: { total: 2, rows: [
    { number: 13, title: 'Dev bar', author: 'Neil Kadakia', url: 'https://github.com/x/y/pull/13', mergedAt: '2026-12-21T20:00:00Z' },
    { number: 12, title: 'Tickets: Mine leads', author: '', url: 'https://github.com/x/y/pull/12', mergedAt: '' }] },
};
const none = { passed: [check('Lint')], failed: [], running: [] };

describe('verdict', () => {
  it('leads with the answer', () => {
    expect(verdict(READY)).toEqual({ text: 'Ready for Production', tone: 'good', rest: '2 updates waiting for production, and every check passed.' });
    expect(verdict({ ...READY, ready: false, checks: { ...none, failed: [check('Build')] } }).rest).toBe('1 check failed. 2 updates waiting for production.');
    expect(verdict({ ...READY, ready: false, onlyMain: [{ title: 'Hotfix' }] }).rest).toMatch(/1 production fix not on dev yet/);
    expect(verdict({ ...READY, ready: false, waiting: { total: 0, rows: [] } }).text).toBe('Production Is Up to Date');
  });
  it('says what GitHub would not answer and never calls it ready', () => {
    const v = verdict({ ...READY, ready: false, checks: null, unread: ['checks'] });
    expect(v.text).toBe('Not Ready Yet');
    expect(v.rest).toMatch(/GitHub did not answer for the automatic checks/);
  });
});

describe('ReleaseTab', () => {
  it('lists what is waiting, the new tables and the way to GitHub', async () => {
    state.answer = Promise.resolve(READY);
    render(<ReleaseTab />);
    expect(await screen.findByText('Ready for Production')).toBeTruthy();
    expect(screen.getByText('Dev bar')).toBeTruthy();
    expect(screen.getByText('uw_deals')).toBeTruthy();
    expect(screen.getByRole('link', { name: /Start the Release on GitHub/ }).getAttribute('href')).toBe(READY.github);
  });
  it('draws every part it could not read, and a server with no GitHub', async () => {
    state.answer = Promise.resolve({ ...READY, ready: false, waiting: null, onlyMain: null, checks: null, tables: null, pull: null, lastRelease: null, unread: ['waiting', 'onlyMain', 'checks', 'tables'] });
    const { unmount } = render(<ReleaseTab />);
    expect((await screen.findAllByText(/could not be checked/)).length).toBe(4);
    unmount();
    state.answer = Promise.resolve({ enabled: false });
    render(<ReleaseTab />);
    expect(await screen.findByText(/not connected to GitHub/)).toBeTruthy();
  });
});
