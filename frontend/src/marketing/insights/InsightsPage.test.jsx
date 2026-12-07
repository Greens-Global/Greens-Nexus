import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

// Render-smoke for Marketing > Insights on real figures only
// (GET /marketing/insights): the summary sentence, the comparison in words,
// lead sources, the property table and the Google lines - and a failed load
// says so with Retry, never a blank page.

vi.mock('../../api', () => ({ api: { getMarketingInsights: vi.fn(), getGbpReviewFeed: vi.fn(), getMarketingProperties: vi.fn() } }));
vi.mock('../../contexts/RoleContext', () => ({ useRole: () => ({ can: () => true, canAccessModule: () => true }) }));
vi.mock('recharts', async () => {
  const actual = await vi.importActual('recharts');
  return { ...actual, ResponsiveContainer: ({ children }) => <div style={{ width: 600, height: 240 }}>{children}</div> };
});

import { api } from '../../api';
import InsightsPage from './InsightsPage';
import { ALL_PROPERTIES } from '../shared/facilities';

const blank = { leads: 0, moveIns: 0, spend: 0, clicks: 0, conversions: 0, calls: 0, directions: 0, websiteClicks: 0 };
const report = {
  start: '2026-11-01', end: '2026-11-30', prevStart: '2026-10-01', prevEnd: '2026-10-31',
  totals: { ...blank, leads: 40, moveIns: 12, spend: 800, clicks: 300, conversions: 20, calls: 55, directions: 90, websiteClicks: 33 },
  prevTotals: { ...blank, leads: 32, moveIns: 14, spend: 800 },
  days: [{ date: '2026-11-01', ...blank, leads: 40, moveIns: 12 }],
  sources: [{ source: 'Website', leads: 30 }, { source: 'Drive By', leads: 10 }],
  properties: [{ name: 'Greens Murrieta', ...blank, leads: 40, moveIns: 12, spend: 800, calls: 55, directions: 90 }],
  status: { cubby: true, cubbySyncedAt: '2026-11-30T10:00:00+00:00', ads: true, gbp: true },
};

const props = {
  liveRange: { start: '2026-11-01', end: '2026-11-30' }, onLiveRangeChange: () => {},
  property: ALL_PROPERTIES, onPropertyChange: vi.fn(), onNavigate: () => {}, alerts: [], insights: [], onClearAlert: () => {},
  action: null, onClearAction: () => {},
};

beforeEach(() => {
  vi.clearAllMocks();
  api.getGbpReviewFeed.mockResolvedValue({ connected: false, reviews: [] });
  api.getMarketingProperties.mockResolvedValue([]);
});

describe('InsightsPage', () => {
  it('says the real figures in sentences', async () => {
    api.getMarketingInsights.mockResolvedValue(report);
    render(<InsightsPage {...props} />);
    expect(await screen.findByText(/40 leads - 12 move-ins/)).toBeTruthy();
    expect(screen.getByText(/\$20\.00 a lead/)).toBeTruthy();
    expect(api.getMarketingInsights).toHaveBeenCalledWith('2026-11-01', '2026-11-30', '', '');
    expect(screen.getByText('25.0% more')).toBeTruthy();       // leads 32 -> 40
    expect(screen.getByText('14.3% fewer')).toBeTruthy();      // move-ins 14 -> 12
    expect(screen.getByText('Drive By')).toBeTruthy();
    expect(screen.getByText('75%')).toBeTruthy();
    expect(screen.getByText(/55 calls, 90 direction requests, 33 website clicks/)).toBeTruthy();
    expect(screen.queryByText('Website Sessions')).toBeNull();
  });

  it('a property row narrows the page to that property', async () => {
    api.getMarketingInsights.mockResolvedValue(report);
    render(<InsightsPage {...props} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Greens Murrieta' }));
    expect(props.onPropertyChange).toHaveBeenCalledWith('Greens Murrieta');
  });

  it('the Analyst lists findings as rows, priority in words, and opens one in full', async () => {
    api.getMarketingInsights.mockResolvedValue(report);
    const finding = {
      id: 'review-rating', severity: 'High', category: 'Risk', title: 'Rating Slipped', summary: 'The rating fell to 4.1.',
      whatHappened: 'Three 1-star reviews this month.', why: 'Gate trouble.', impact: 'Fewer calls.', actions: ['Reply to each review'],
      metrics: [{ label: 'Rating', value: '4.1' }], generatedAt: '2026-12-03T10:00:00Z',
    };
    render(<InsightsPage {...props} insights={[finding]} />);
    expect(await screen.findByText('1 finding - 1 high')).toBeTruthy();
    expect(screen.getByText('High Priority - Risk')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Read More' }));
    expect(await screen.findByText('Recommended Actions')).toBeTruthy();
    expect(screen.getByText('Rating: 4.1')).toBeTruthy();
    expect(screen.getByText('Generated 12/03/2026')).toBeTruthy();
  });

  it('a failed load says so with Retry', async () => {
    api.getMarketingInsights.mockRejectedValueOnce(new Error('Server is down')).mockResolvedValue(report);
    render(<InsightsPage {...props} />);
    expect(await screen.findByText(/Server is down/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(await screen.findByText(/40 leads - 12 move-ins/)).toBeTruthy();
  });
});
