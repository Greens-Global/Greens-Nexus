import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

const { site, api } = vi.hoisted(() => ({ site: { dev: true, copiedAt: '' }, api: { getDevGuard: vi.fn() } }));
vi.mock('../api', () => ({ api }));
vi.mock('../lib/devSite', () => ({ useDevSite: () => site }));

import DevBar, { copiedWords, PROD_ORIGIN } from './DevBar';

describe('DevBar', () => {
  beforeEach(() => { site.dev = true; site.copiedAt = ''; api.getDevGuard.mockReset(); });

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

  it('words the copy day', () => {
    const now = new Date('2026-12-21T20:00:00Z');
    expect(copiedWords('2026-12-14T09:00:00Z', now)).toBe('7 days ago');
    expect(copiedWords('2026-12-21T09:00:00Z', now)).toBe('today');
    expect(copiedWords('', now)).toBe('');
  });
});
