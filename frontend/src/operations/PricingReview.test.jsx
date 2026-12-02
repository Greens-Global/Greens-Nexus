import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react';

// Pricing Review (Neil, 11/29/2026): a read-only register - one line per unit
// type with the rate plan beside the market - and a sheet with each
// competitor's price and special. The payload below is the real Escondido
// 10 x 10 reading of 11/28/2026 as the route serves it.

const apiMock = vi.hoisted(() => ({ getOpsPricingReview: vi.fn() }));
vi.mock('../api', () => ({ api: apiMock }));

import PricingReview from './PricingReview';
import { kindText, rankText, summaryText } from './pricingReviewWords';

const competitor = (over) => ({
  store: 's1', competitor: 'SmartStop Self Storage - 852 Metcalf St', weight: 'MODERATE', counts: true, day: '2026-11-28',
  webCents: 11400, webHighCents: 11400, listings: 1, regularCents: 22900, special: '50% Savings!', netCents: 11400,
  netClear: true, applied: [], inWebPrice: ['50% off, length not stated'], notApplied: [], ...over,
});
const INTERIOR = {
  name: "10' x 10' Storage - Interior, Lower", parking: false, climate: true, drive_up: false,
  total: 196, rented: 196, vacant: 0, offline: 0, standardCents: 16400, webCents: 16400, walkInCents: 16400, sellCents: 16400,
  planKey: 'storage', planChangeCents: 1650,
  plan: { applies: true, webCents: 18050, pct: 10, threshold: 97, occupancyPct: 100,
    reason: 'Default - Self-Storage: 196 of 196 rented (100%) is at or above 97%, so the web rate is the standard rate plus 10%.' },
  marketThin: false, position: { vsMedianPct: 14.1, rank: 4, of: 6 },
  market: {
    count: 5, low: 11400, high: 18500, median: 14375, netMedian: 14250, specials: 4, newestDay: '2026-11-28',
    competitors: [
      competitor(),
      competitor({ store: 's2', competitor: 'CubeSmart Self Storage of Escondido', weight: 'HIGH', webCents: 14250, webHighCents: 18780,
        listings: 2, regularCents: 19000, special: '25% OFF', netCents: 14250, inWebPrice: ['25% off, length not stated'] }),
      competitor({ store: 's3', competitor: 'StorQuest Self Storage', webCents: 14500, webHighCents: 14500, regularCents: 14500,
        special: 'FREE First Month!', netCents: 13292, applied: ['First month free'], inWebPrice: [] }),
    ],
    otherKinds: [{ store: 'o1', competitor: 'Extra Space', webCents: 19100, climate: false, driveUp: true, day: '2026-11-28' }],
  },
};
const SMALL = {
  ...INTERIOR, name: "5' x 5' Storage - Interior", total: 3, rented: 3, sellCents: 5800, standardCents: 5800,
  planChangeCents: null, plan: { applies: false, webCents: null, occupancyPct: 100, reason: 'Default - Self-Storage covers unit types with more than 5 units; this one has 3, so the web rate is left to a person.' },
  marketThin: true, position: { vsMedianPct: null, rank: null, of: 0 },
  market: { count: 0, low: null, high: null, median: null, netMedian: null, competitors: [], otherKinds: [] },
};
const payload = (over) => ({
  facility: { id: 'fac_e', name: 'Greens Storage Escondido', asOf: '2026-11-29' },
  listings: { saved: 21, newestDay: '2026-11-28', captureOn: false },
  rows: [SMALL, INTERIOR],
  summary: { unitTypes: 2, units: 199, rented: 199, withMarket: 1, aboveMarket: 1, belowMarket: 0, planRaises: 1, planLowers: 0, leftToAPerson: 1, ambiguous: [] },
  ...over,
});
const FAC = { id: 'fac_e', name: 'Greens Storage Escondido' };

beforeEach(() => { apiMock.getOpsPricingReview.mockReset(); });

describe('PricingReview', () => {
  it('asks for a facility before it loads anything', () => {
    render(<PricingReview facility={null} />);
    expect(screen.getByText('Pick a facility to see its pricing review.')).toBeTruthy();
    expect(apiMock.getOpsPricingReview).not.toHaveBeenCalled();
  });

  it('shows a skeleton, then one line per unit type with the plan beside the market', async () => {
    apiMock.getOpsPricingReview.mockResolvedValue(payload());
    render(<PricingReview facility={FAC} />);
    expect(screen.getByTestId('pricing-review-loading')).toBeTruthy();
    const view = await screen.findByTestId('pricing-review');
    expect(apiMock.getOpsPricingReview).toHaveBeenCalledWith('fac_e');
    expect(within(view).getByText(/2 unit types, 199 units, 199 rented\./)).toBeTruthy();
    expect(within(view).getByText(/competitor prices as of 11\/28\/2026/)).toBeTruthy();
    expect(within(view).getByText(/This screen only reads\./)).toBeTruthy();
    const row = within(view).getByText("10' x 10' Storage - Interior, Lower").closest('tr');
    expect(within(row).getByText('Climate controlled, not drive-up')).toBeTruthy();
    expect(within(row).getByText('$164.00')).toBeTruthy();
    expect(within(row).getByText('$180.50')).toBeTruthy();
    expect(within(row).getByText('Raise $16.50')).toBeTruthy();
    expect(within(row).getByText('$143.75')).toBeTruthy();
    expect(within(row).getByText('$114.00 to $185.00, 5 competitors')).toBeTruthy();
    expect(within(row).getByText('$142.50')).toBeTruthy();
    expect(within(row).getByText('14.1% above')).toBeTruthy();
    expect(within(row).getByText('4th cheapest of 6')).toBeTruthy();
    // A small unit type: no plan rate, no market read.
    const small = within(view).getByText("5' x 5' Storage - Interior").closest('tr');
    expect(within(small).getByText('Left to a person')).toBeTruthy();
    expect(within(small).getByText('No competitor has this size and kind')).toBeTruthy();
    // Read only: the one button per row opens the sheet, nothing else.
    expect(within(view).getAllByRole('button').length).toBe(2);
    expect(within(view).queryByRole('textbox')).toBeNull();
  });

  it('opens a unit type as a sheet with each competitor, its special and the price after it', async () => {
    apiMock.getOpsPricingReview.mockResolvedValue(payload());
    render(<PricingReview facility={FAC} />);
    fireEvent.click(await screen.findByRole('button', { name: "10' x 10' Storage - Interior, Lower" }));
    const detail = await screen.findByTestId('pricing-review-detail');
    expect(within(detail).getByText(/196 of 196 rented\. Web rate \$164\.00, standard rate \$164\.00, walk-in rate \$164\.00\./)).toBeTruthy();
    expect(within(detail).getByText(/is at or above 97%, so the web rate is the standard rate plus 10%\./)).toBeTruthy();
    expect(within(detail).getByText('$180.50')).toBeTruthy();
    expect(within(detail).getByText('$143.75')).toBeTruthy();
    const quest = within(detail).getByText('StorQuest Self Storage').closest('tr');
    expect(within(quest).getByText('FREE First Month!')).toBeTruthy();
    expect(within(quest).getByText('First month free')).toBeTruthy();
    expect(within(quest).getByText('$132.92')).toBeTruthy();
    expect(within(quest).getByText('11/28/2026')).toBeTruthy();
    const cube = within(detail).getByText('CubeSmart Self Storage of Escondido').closest('tr');
    expect(within(cube).getByText('High')).toBeTruthy();
    expect(within(cube).getByText('2 listings, up to $187.80')).toBeTruthy();
    expect(within(cube).getByText('Already in the web price')).toBeTruthy();
    expect(within(detail).getByText('Extra Space has this size from $191.00, not climate controlled, drive-up.')).toBeTruthy();
  });

  it('says so when no competitor listings are saved yet', async () => {
    apiMock.getOpsPricingReview.mockResolvedValue(payload({ listings: { saved: 0, newestDay: '', captureOn: false }, rows: [SMALL] }));
    render(<PricingReview facility={FAC} />);
    const view = await screen.findByTestId('pricing-review');
    expect(within(view).getByText(/No competitor listings are saved yet, so the market columns are empty\./)).toBeTruthy();
  });

  it('shows an error with a retry, never a blank screen', async () => {
    apiMock.getOpsPricingReview.mockRejectedValueOnce(new Error('boom')).mockResolvedValue(payload());
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<PricingReview facility={FAC} />);
    expect(await screen.findByText("Couldn't load the pricing review.")).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    await waitFor(() => expect(screen.getByTestId('pricing-review')).toBeTruthy());
    spy.mockRestore();
  });

  it('names pricing groups it had to leave out', async () => {
    const p = payload();
    p.summary.ambiguous = ["10' x 10' Storage - Drive-Up"];
    apiMock.getOpsPricingReview.mockResolvedValue(p);
    render(<PricingReview facility={FAC} />);
    expect(await screen.findByText(/two Cubby pricing groups share the name: 10' x 10' Storage - Drive-Up\./)).toBeTruthy();
  });
});

describe('PricingReview words', () => {
  it('describes a unit type from its tags', () => {
    expect(kindText({ parking: true })).toBe('Parking');
    expect(kindText({ climate: true, drive_up: false })).toBe('Climate controlled, not drive-up');
    expect(kindText({ climate: false, drive_up: true })).toBe('Not climate controlled, drive-up');
    expect(kindText({ climate: null, drive_up: true })).toBe('Drive-up');
    expect(kindText({ climate: null, drive_up: null })).toBe('Storage');
  });
  it('says where we rank', () => {
    expect(rankText({ rank: 1, of: 6 })).toBe('Cheapest of 6');
    expect(rankText({ rank: 6, of: 6 })).toBe('Most expensive of 6');
    expect(rankText({ rank: 2, of: 6 })).toBe('2nd cheapest of 6');
    expect(rankText({ rank: 3, of: 6 })).toBe('3rd cheapest of 6');
    expect(rankText({ rank: 11, of: 20 })).toBe('11th cheapest of 20');
    expect(rankText({ rank: null, of: 0 })).toBe('');
  });
  it('writes the summary sentence', () => {
    expect(summaryText({ unitTypes: 1, units: 6, rented: 4, aboveMarket: 1, belowMarket: 0, planRaises: 0, planLowers: 1, leftToAPerson: 0 },
      { saved: 9, newestDay: '2026-11-28' })).toBe('1 unit type, 6 units, 4 rented. 1 sit above the market and 0 below it, on competitor prices as of 11/28/2026. '
      + 'The rate plan would raise 0 and lower 1; 0 with 5 or fewer units are left to a person.');
  });
});
