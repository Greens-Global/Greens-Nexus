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
import { formatDate } from '../../lib/datetime';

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
  property: ALL_PROPERTIES, onPropertyChange: vi.fn(), onNavigate: () => {}, action: null, onClearAction: () => {},
  sources: { gbp: null, ads: null, monthlyBudget: 0 },
};
const gbp = {
  connected: true, reviewCount: 120, unreplied: 0, lowStarUnreplied: 0, overdueUnreplied: 0,
  rating: { current: 4.1, previous: 4.5 }, positivePct: { current: 80, previous: 80 },
  recentPositiveTexts: [], recentNegativeTexts: [], platformRatings: [], stalePhotoLocations: [],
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
    expect(api.getMarketingInsights).toHaveBeenCalledWith('2026-11-01', '2026-11-30', '');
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

  it('Findings list rows from the connected sources, priority in words, and open one in full', async () => {
    api.getMarketingInsights.mockResolvedValue(report);
    render(<InsightsPage {...props} sources={{ gbp, ads: null, monthlyBudget: 0 }} />);
    expect(await screen.findByRole('heading', { name: 'Findings' })).toBeTruthy();
    expect(screen.getByText('Review Rating Dropped to 4.1★')).toBeTruthy();
    expect(screen.getByText('High Priority - Reputation')).toBeTruthy();
    expect(screen.getByText(/leads for 11\/01\/2026 - 11\/30\/2026, all properties; the Google rating against the start of this month, all properties\./)).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: 'Read More' })[0]);
    expect(await screen.findByText('Recommended Actions')).toBeTruthy();
    expect(screen.getByText(`Generated ${formatDate(new Date())}`)).toBeTruthy();
    expect(screen.queryByText(/Analyst/)).toBeNull();
  });

  it('with nothing connected, Findings say so and never show a sample finding', async () => {
    const empty = { ...report, totals: { ...blank }, prevTotals: { ...blank }, sources: [], properties: [], status: { cubby: false, ads: false, gbp: false } };
    api.getMarketingInsights.mockResolvedValue(empty);
    render(<InsightsPage {...props} />);
    expect(await screen.findByText('Nothing to report yet. Findings appear here once Cubby, Google Ads or Business Profile have figures for this range.')).toBeTruthy();
    expect(screen.queryByText(/Leads Are Up|Leads are up|Website traffic|NPS|keyword/i)).toBeNull();
  });

  it('connected but nothing moved says so plainly', async () => {
    api.getMarketingInsights.mockResolvedValue({ ...report, prevTotals: { ...report.totals } });
    render(<InsightsPage {...props} />);
    expect(await screen.findByText(/Nothing notable to report/)).toBeTruthy();
  });

  it('no lead sources never prints NaN%', async () => {
    api.getMarketingInsights.mockResolvedValue({ ...report, sources: [{ source: 'Website', leads: 0 }] });
    render(<InsightsPage {...props} />);
    expect(await screen.findByText('Website')).toBeTruthy();
    expect(screen.queryByText(/NaN/)).toBeNull();
  });

  it('while the Cubby report loads, Findings are a skeleton, never "nothing notable"', () => {
    api.getMarketingInsights.mockReturnValue(new Promise(() => {}));
    render(<InsightsPage {...props} />);
    expect(screen.getByRole('heading', { name: 'Findings' })).toBeTruthy();
    expect(screen.queryByText(/Nothing notable|Nothing to report/)).toBeNull();
  });

  it('a failed load says so with Retry', async () => {
    api.getMarketingInsights.mockRejectedValueOnce(new Error('Server is down')).mockResolvedValue(report);
    render(<InsightsPage {...props} />);
    expect(await screen.findByText(/Server is down/)).toBeTruthy();
    expect(screen.getByText('The Cubby figures could not load, so leads are left out.', { exact: false })).toBeTruthy();
    expect(screen.queryByText(/Nothing notable/)).toBeNull();
    expect(screen.queryByText(/leads for/)).toBeNull();
    fireEvent.click(screen.getAllByRole('button', { name: /retry/i })[0]);
    expect(await screen.findByText(/40 leads - 12 move-ins/)).toBeTruthy();
  });
});
