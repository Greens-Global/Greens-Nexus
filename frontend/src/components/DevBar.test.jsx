import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { onComputer, onPhone } from '../tasks/changelogTestWindow';

const { site, api } = vi.hoisted(() => ({ site: { dev: true, copiedAt: '' }, api: { getDevGuard: vi.fn(), nexusMapPulls: vi.fn() } }));
vi.mock('../api', () => ({ api }));
vi.mock('../lib/devSite', () => ({ useDevSite: () => site }));

import DevBar, { copiedWords, PROD_ORIGIN } from './DevBar';

describe('DevBar', () => {
  beforeEach(() => { site.dev = true; site.copiedAt = ''; api.getDevGuard.mockReset(); api.nexusMapPulls.mockReset(); api.nexusMapPulls.mockRejectedValue(new Error('404')); });

  it('says nothing off the dev site', () => {
    site.dev = false;
    api.getDevGuard.mockResolvedValue({});
    const { container } = render(<DevBar />);
    expect(container.firstChild).toBeNull();
  });

  it('names the environment and opens this page in production', () => {
    api.getDevGuard.mockRejectedValue(new Error('403'));
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    render(<DevBar />);
    expect(screen.getByRole('region', { name: 'Development Environment' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Open This Page in Production' }));
    expect(open.mock.calls[0][0].startsWith(PROD_ORIGIN + window.location.pathname)).toBe(true);
    open.mockRestore();
  });

  it("shows this week's held-back alerts to those who may read them", async () => {
    api.getDevGuard.mockResolvedValue({ alertsThisWeek: 12 });
    render(<DevBar />);
    expect(await screen.findByText(/12 Alerts Held This Week/)).toBeTruthy();
  });

  it('says how many updates are not in production, and opens them', async () => {
    api.getDevGuard.mockRejectedValue(new Error('403'));
    api.nexusMapPulls.mockResolvedValue({ enabled: true, testingTotal: 41 });
    const heard = vi.fn();
    window.addEventListener('nexus:navigate', heard, { once: true });
    render(<DevBar />);
    fireEvent.click(await screen.findByRole('button', { name: /41 Updates Not in Production/ }));
    expect(heard.mock.calls[0][0].detail).toEqual({ view: 'whats-new', sub: 'release' });
  });

  // A phone (Neil, 12/21/2026): one thin line; its name opens the rest.
  it('opens the details from its name on a phone, and goes on from there', async () => {
    onPhone();
    api.getDevGuard.mockResolvedValue({ alertsThisWeek: 12 });
    api.nexusMapPulls.mockResolvedValue({ enabled: true, testingTotal: 41 });
    const heard = vi.fn();
    window.addEventListener('nexus:navigate', heard, { once: true });
    render(<DevBar />);
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Development Environment' }));
    const sheet = await screen.findByRole('dialog', { name: 'Development Environment' });
    fireEvent.click(await within(sheet).findByRole('button', { name: /Alerts Held This Week/ }));
    expect(heard.mock.calls[0][0].detail).toEqual({ view: 'admin-console', sub: 'access:dev-testers' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    onComputer();
  });

  it('words the copy day', () => {
    const now = new Date('2026-12-21T20:00:00Z');
    expect(copiedWords('2026-12-14T09:00:00Z', now)).toBe('7 days ago');
    expect(copiedWords('2026-12-21T09:00:00Z', now)).toBe('today');
    expect(copiedWords('', now)).toBe('');
  });
});
