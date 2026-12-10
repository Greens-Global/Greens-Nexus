import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

// Demo deals (Neil, 12/10/2026): the sheet offers one of each kind, and
// adding one saves it through the ordinary routes - the deal marked demo
// with its base case, then its market study, key dates and Downside case.
const calls = vi.hoisted(() => ({
  uwCreateDeal: vi.fn(), uwSaveMarket: vi.fn(), uwPatchDeal: vi.fn(), uwAddScenario: vi.fn(),
}));
vi.mock('../api', () => ({ api: new Proxy({}, { get: (_t, k) => (...a) => (calls[k] ? calls[k](...a) : Promise.resolve({})) }) }));

const { default: DemoSheet, addDemo } = await import('./DemoSheet');
const { DEMOS } = await import('./engine/demos');

beforeEach(() => {
  Object.values(calls).forEach((f) => f.mockReset());
  calls.uwCreateDeal.mockImplementation(async (body) => ({ deal: { id: `d-${body.kind}`, name: body.name, kind: body.kind, rev: 1 } }));
  calls.uwSaveMarket.mockResolvedValue({ marketRev: 1 });
  calls.uwPatchDeal.mockResolvedValue({});
  calls.uwAddScenario.mockResolvedValue({});
});

describe('Demo Deals', () => {
  it('offers one demo of each kind, and Open for one already on the list', () => {
    render(<DemoSheet added={[{ id: 'd-x', kind: 'conversion' }]} onClose={() => {}} />);
    expect(screen.getAllByTestId('uw-demo-row')).toHaveLength(DEMOS.length);
    expect(screen.getAllByText('Add Demo')).toHaveLength(DEMOS.length - 1);
    expect(screen.getByText('Open')).toBeTruthy();
    expect(screen.getByText('Add the Rest')).toBeTruthy();
  });

  it('saves the deal as a demo, then its study, its dates and a Downside case', async () => {
    const out = await addDemo('development', '2026-12-10');
    expect(out.missed).toEqual([]);
    const body = calls.uwCreateDeal.mock.calls[0][0];
    expect(body).toMatchObject({ kind: 'development', demo: true, name: 'Desert Sky RV and Boat', scenarioName: 'Base Case' });
    expect(body.propertyAssetId).toBeUndefined();
    expect(body.results.verdict).toBeTruthy();
    expect(calls.uwSaveMarket.mock.calls[0][0]).toBe('d-development');
    expect(calls.uwSaveMarket.mock.calls[0][1].market.competitors.length).toBeGreaterThan(0);
    expect(calls.uwPatchDeal.mock.calls[0][1].dates.length).toBeGreaterThan(0);
    expect(calls.uwAddScenario.mock.calls[0][1].name).toBe('Downside');
  });

  it('names a piece that did not save instead of losing the demo', async () => {
    calls.uwSaveMarket.mockRejectedValue(new Error('nope'));
    const out = await addDemo('acquisition', '2026-12-10');
    expect(out.deal.id).toBe('d-acquisition');
    expect(out.missed).toEqual(['the market study']);
  });

  it('Add Demo adds that one and tells the list', async () => {
    const onAdded = vi.fn();
    render(<DemoSheet onClose={() => {}} onAdded={onAdded} />);
    fireEvent.click(screen.getAllByText('Add Demo')[0]);
    await waitFor(() => expect(onAdded).toHaveBeenCalled());
    expect(calls.uwCreateDeal).toHaveBeenCalledTimes(1);
    expect(calls.uwCreateDeal.mock.calls[0][0].kind).toBe(DEMOS[0].kind);
  });
});
