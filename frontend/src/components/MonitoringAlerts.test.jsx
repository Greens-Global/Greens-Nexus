import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

// Render-smoke for the monitoring alerts after they moved off the Time screen
// (Charmi, Sep 25): the Time screen keeps one line that leads to Workforce
// Analytics; the list itself is folded there until it is opened.

const alerts = [
  { email: 'a@greensglobal.com', name: 'Arnav Kapoor', reason: 'Agent stopped reporting', detail: 'Last checked in 5995 min ago', severity: 'medium' },
  { email: 'b@greensglobal.com', name: 'Amy Bolanos', reason: 'No agent reporting', detail: 'Clocked in with no enrolled agent and no recent capture.', severity: 'high' },
];
vi.mock('../api', () => ({ api: { timeMonitoringAlerts: vi.fn(async () => ({ alerts })) } }));
// Who is looking: a Workforce Analytics grant holder unless a test says not.
const who = { grants: ['employee-tracking'] };
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ canAccessModule: (m) => who.grants.includes(m) }) }));

import { MonitoringAlertsLine, MonitoringAlertsPanel } from './MonitoringAlerts';
import { api } from '../api';

beforeEach(() => { vi.clearAllMocks(); api.timeMonitoringAlerts.mockResolvedValue({ alerts }); });

describe('monitoring alerts', () => {
  it('is one line on the Time screen and leads to Workforce Analytics', async () => {
    const seen = [];
    const on = (e) => seen.push(e.detail);
    window.addEventListener('nexus:navigate', on);
    render(<MonitoringAlertsLine />);
    expect(await screen.findByText('2 monitoring alerts')).toBeTruthy();
    // Nobody is listed here: the list is what took half the screen.
    expect(screen.queryByText('Arnav Kapoor')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'View in Workforce Analytics' }));
    window.removeEventListener('nexus:navigate', on);
    expect(seen).toEqual([{ view: 'shifts', sub: 'analytics:coverage' }]);   // Team > Workforce Analytics (Oct 29 2026)
  });

  it('is not shown, nor asked for, without the Employee Tracking grant', async () => {
    // A plain manager, or someone with the Scorecard grant alone: alerts are
    // monitoring data (Neil, 10/29/2026).
    for (const grants of [[], ['workforce-scorecard']]) {
      who.grants = grants;
      const { container, unmount } = render(<MonitoringAlertsLine />);
      await Promise.resolve();
      expect(container.textContent).toBe('');
      unmount();
    }
    expect(api.timeMonitoringAlerts).not.toHaveBeenCalled();
    who.grants = ['employee-tracking'];
  });

  it('lists everyone on Workforce Analytics once it is opened', async () => {
    render(<MonitoringAlertsPanel />);
    const head = await screen.findByRole('button', { name: /Monitoring Alerts/ });
    expect(head.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('Arnav Kapoor')).toBeNull();
    fireEvent.click(head);
    expect(screen.getByText('Arnav Kapoor')).toBeTruthy();
    expect(screen.getByText('No agent reporting')).toBeTruthy();
  });

  it('lists idle time and unusual activity beside the quiet agents (12/07/2026)', async () => {
    api.timeMonitoringAlerts.mockResolvedValue({ alerts: [], flags: [
      { email: 'c@greensglobal.com', name: 'Cara Diaz', kind: 'unusual', severity: 'high', reason: 'Unusual activity',
        detail: '41 minutes of machine-regular input on one window', startedAt: '2026-12-07T18:00:00Z' },
      { email: 'c@greensglobal.com', name: 'Cara Diaz', kind: 'idle', severity: 'warning', reason: 'Idle time',
        detail: '52 minutes idle while clocked in. Hours are unchanged.', localDate: '2026-12-07' },
    ] });
    render(<MonitoringAlertsPanel />);
    const head = await screen.findByRole('button', { name: /Monitoring Alerts/ });
    expect(head.textContent).toContain('2 idle or unusual to look at');
    fireEvent.click(head);
    expect(screen.getByText('Unusual activity')).toBeTruthy();
    expect(screen.getByText('Idle time')).toBeTruthy();
  });

  it('draws nothing when all is well', async () => {
    api.timeMonitoringAlerts.mockResolvedValue({ alerts: [] });
    const { container } = render(<><MonitoringAlertsLine /><MonitoringAlertsPanel /></>);
    await Promise.resolve();
    expect(container.textContent).toBe('');
  });
});
