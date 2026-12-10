import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

// Start the Raise (Neil, 12/10/2026): the sheet reads the SAVED scenario,
// offers its terms as ticked lines, and sends only what stays ticked, with
// the scenario's rev and the plan.
const calls = vi.hoisted(() => ({ uwDeal: vi.fn(), irStartRaise: vi.fn() }));
vi.mock('../api', () => ({ api: new Proxy({}, { get: (_t, k) => (...a) => (calls[k] ? calls[k](...a) : Promise.resolve({})) }) }));

const { default: StartRaiseSheet } = await import('./StartRaiseSheet');
const DEAL = { id: 'd1', name: 'Maple Street Storage', kind: 'acquisition', city: 'Fresno', state: 'CA', status: 'contract' };

beforeEach(() => {
  Object.values(calls).forEach((f) => f.mockReset());
  calls.uwDeal.mockResolvedValue({
    deal: { ...DEAL, baseScenarioId: 's1' }, market: {},
    scenarios: [{ id: 's1', name: 'Base Case', rev: 4, model: { purchase: { price: 5_000_000 }, general: { holdYears: 5 } } }],
  });
  calls.irStartRaise.mockResolvedValue({ id: 'f1', name: 'Maple Street Storage' });
});

describe('Start the Raise', () => {
  it('saves the scenario first, then sends the ticked terms, the rev and the plan', async () => {
    const prepare = vi.fn().mockResolvedValue();
    const onStarted = vi.fn();
    render(<StartRaiseSheet deal={DEAL} scenarioId="s1" prepare={prepare} onStarted={onStarted} onClose={() => {}} />);
    await screen.findByText('What It Starts With');
    expect(prepare).toHaveBeenCalled();
    expect(screen.getByText(/from the scenario "Base Case"/)).toBeTruthy();
    fireEvent.click(screen.getByText('Sponsor Promote'));          // untick one line
    fireEvent.click(screen.getByTestId('uw-start-raise'));
    await waitFor(() => expect(calls.irStartRaise).toHaveBeenCalled());
    const [dealId, body] = calls.irStartRaise.mock.calls[0];
    expect(dealId).toBe('d1');
    expect(body).toMatchObject({ scenarioId: 's1', scenarioRev: 4, name: 'Maple Street Storage', strategy: 'Acquisition', propertyName: 'Fresno, CA' });
    expect(body.terms.gpPromotePct).toBeUndefined();
    expect(body.terms.preferredReturnPct).toBe(8);
    expect(body.terms.holdPeriodYears).toBe(5);
    expect(body.waterfall.tiers.map((t) => t.hurdlePct)).toEqual([8, 15, null]);
    expect(body.plan.years).toHaveLength(5);
    await waitFor(() => expect(onStarted).toHaveBeenCalledWith({ id: 'f1', name: 'Maple Street Storage' }));
  });

  it('says why when the scenario cannot be read, and never blanks', async () => {
    calls.uwDeal.mockRejectedValue(new Error('Deal not found'));
    render(<StartRaiseSheet deal={DEAL} scenarioId="" onStarted={() => {}} onClose={() => {}} />);
    expect(await screen.findByRole('alert')).toBeTruthy();
  });
});
