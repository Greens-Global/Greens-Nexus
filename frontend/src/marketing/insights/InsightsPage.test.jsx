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
const leadSummary = {
  connected: true, today: '2026-12-03', from: '2026-12-01', prevFrom: '2026-11-01', prevTo: '2026-11-03',
  leads: { current: 10, previous: 20 }, moveIns: { current: 2, previous: 5 }, spend: { current: 300, previous: 200 },
  propertyDays: 90, propertyRows: [{ name: 'Greens Murrieta', leads: 6, moveIns: 14 }],
  staleNew: { count: 2, oldestDays: 9, days: 3 },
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

  it('Findings list rows from the connected sources, priority in words, and open one in full', async () => {
    api.getMarketingInsights.mockResolvedValue(report);
    render(<InsightsPage {...props} sources={{ gbp, ads: null, monthlyBudget: 0 }} />);
    expect(await screen.findByRole('heading', { name: 'Findings' })).toBeTruthy();
    expect(screen.getByText('Review Rating Dropped to 4.1★')).toBeTruthy();
    expect(screen.getByText('High Priority - Reputation')).toBeTruthy();
    expect(screen.getByText('From connected sources only, all properties. Reviews: the Google rating against the start of this month.')).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: 'Read More' })[0]);
    expect(await screen.findByText('Recommended Actions')).toBeTruthy();
    expect(screen.getByText(`Generated ${formatDate(new Date())}`)).toBeTruthy();
    expect(screen.queryByText(/Analyst/)).toBeNull();
  });

  it('with nothing connected, Findings say so and never show a sample finding', async () => {
    const empty = { ...report, totals: { ...blank }, prevTotals: { ...blank }, sources: [], properties: [], status: { cubby: false, ads: false, gbp: false } };
    api.getMarketingInsights.mockResolvedValue(empty);
    render(<InsightsPage {...props} />);
    expect(await screen.findByText('Nothing to report yet. Findings appear here once Cubby, Google Ads or Business Profile have figures.')).toBeTruthy();
    expect(screen.queryByText(/Leads Are Up|Leads are up|Website traffic|NPS|keyword/i)).toBeNull();
  });

  it('Cubby leads: this month so far against the same days of last month, and leads still New - never a property gap', async () => {
    api.getMarketingInsights.mockResolvedValue(report);
    render(<InsightsPage {...props} sources={{ leadSummary }} />);
    expect(await screen.findByText('Leads Are Down 50%')).toBeTruthy();
    expect(screen.getByText('2 Leads Still New in Cubby')).toBeTruthy();
    expect(screen.getByText('From connected sources only, all properties. Leads: this month so far (12/01/2026 - 12/03/2026) against the same days of November.')).toBeTruthy();
    expect(screen.queryByText(/Converting Far Below|Ad Spend per Lead Is/)).toBeNull();   // no gap rule; cost per lead needs Google Ads
  });

  it('connected but nothing moved says so plainly', async () => {
    api.getMarketingInsights.mockResolvedValue(report);
    render(<InsightsPage {...props} sources={{ leadSummary: { ...leadSummary, leads: { current: 20, previous: 20 }, staleNew: { count: 0, oldestDays: 0, days: 3 } } }} />);
    expect(await screen.findByText(/Nothing notable to report/)).toBeTruthy();
  });

  it('no lead sources never prints NaN%', async () => {
    api.getMarketingInsights.mockResolvedValue({ ...report, sources: [{ source: 'Website', leads: 0 }] });
    render(<InsightsPage {...props} />);
    expect(await screen.findByText('Website')).toBeTruthy();
    expect(screen.queryByText(/NaN/)).toBeNull();
  });

  it('while the Cubby lead summary loads, Findings are a skeleton, never "nothing notable"', () => {
    api.getMarketingInsights.mockReturnValue(new Promise(() => {}));
    render(<InsightsPage {...props} sources={{ leadsLoading: true }} />);
    expect(screen.getByRole('heading', { name: 'Findings' })).toBeTruthy();
    expect(screen.queryByText(/Nothing notable|Nothing to report/)).toBeNull();
  });

  it('a failed load says so with Retry', async () => {
    api.getMarketingInsights.mockRejectedValueOnce(new Error('Server is down')).mockResolvedValue(report);
    render(<InsightsPage {...props} />);
    expect(await screen.findByText(/Server is down/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(await screen.findByText(/40 leads - 12 move-ins/)).toBeTruthy();
  });

  it('a failed lead summary says the Cubby figures could not load, with Retry', async () => {
    const retryLeads = vi.fn();
    api.getMarketingInsights.mockResolvedValue(report);
    render(<InsightsPage {...props} sources={{ gbp, leadsFailed: true, retryLeads }} />);
    expect(await screen.findByText('The Cubby figures could not load, so leads are left out.', { exact: false })).toBeTruthy();
    expect(screen.queryByText(/Nothing notable/)).toBeNull();
    expect(screen.queryByText(/Leads: this month/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(retryLeads).toHaveBeenCalled();
  });
});
