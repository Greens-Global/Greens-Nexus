import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { buildStarter } from '../underwriting/engine/starters';
import { analyze, headline } from '../underwriting/engine/analyze';

// Underwriting (12/08/2026): the render-smoke tests. Every place in the
// module - Deals, Compare, the Library and each tab of an open deal - draws
// from one payload without crashing, a viewer gets no save, and a read that
// fails says so instead of leaving a blank screen.

const uwMe = vi.fn();
const uwDeals = vi.fn();
const uwDeal = vi.fn();
const uwLibrary = vi.fn();
const uwSaveScenario = vi.fn();
vi.mock('../api', () => ({ api: {
  uwMe: (...a) => uwMe(...a), uwDeals: (...a) => uwDeals(...a), uwDeal: (...a) => uwDeal(...a),
  uwLibrary: (...a) => uwLibrary(...a), uwSaveScenario: (...a) => uwSaveScenario(...a),
  uwTrash: () => Promise.resolve({ deals: [] }),
} }));
vi.mock('../components/ModuleTabs', () => ({
  default: ({ tabs, active, onChange }) => (
    <div role="tablist">{tabs.map((t) => <button key={t.key} role="tab" aria-selected={t.key === active} onClick={() => onChange(t.key)}>{t.label}</button>)}</div>
  ),
  ModuleActions: ({ children }) => <div data-testid="actions">{children}</div>,
}));
vi.mock('../components/PageTrail', () => ({ useTrailCrumbs: () => {} }));

import Underwriting from './Underwriting';

const MODEL = buildStarter('storage_expansion', { price: 5400000 });
const HEAD = headline(analyze(MODEL));
const DEAL = {
  id: 'd1', name: 'Maple Street Storage', kind: 'expansion', status: 'screening', city: 'Reno', state: 'NV', rev: 3,
  baseScenarioId: 's1', scenarioCount: 2, headline: HEAD, updatedAt: '2026-12-08T18:30:00Z', updatedByName: 'Jordan Avery', createdByName: 'Jordan Avery',
};
const OTHER = { ...DEAL, id: 'd2', name: 'Pine Road RV and Boat', kind: 'development', status: 'loi', city: 'Boise', state: 'ID' };
const SCENARIOS = [
  { id: 's1', name: 'Base Case', rev: 5, isBase: true, model: MODEL, results: HEAD, updatedAt: '2026-12-08T18:30:00Z' },
  { id: 's2', name: 'Construction a Year Later', rev: 1, isBase: false, model: MODEL, results: HEAD, updatedAt: '2026-12-08T18:40:00Z' },
];
const ITEMS = [
  { id: 'l1', kind: 'playbook', name: 'Greens Storage Standard', description: 'How we look at a stabilized store.', shared: true, isDefault: true, defaultFor: 'acquisition', mine: true, data: { model: MODEL }, createdByName: 'Jordan Avery', updatedAt: '2026-12-08T18:30:00Z' },
  { id: 'l2', kind: 'unit_mix', name: 'Sun Belt Drive-Up Mix', description: '', shared: false, isDefault: false, mine: true, data: { component: MODEL.components[0] }, createdByName: 'Jordan Avery', updatedAt: '2026-12-08T18:30:00Z' },
];

function Shell({ start = 'uw-deals' }) {
  const [sub, setSub] = (Shell.useState)(start);
  return <Underwriting activeSub={sub} onSubChange={setSub} />;
}
Shell.useState = (await import('react')).useState;

beforeEach(() => {
  vi.clearAllMocks();
  uwMe.mockResolvedValue({ level: 'editor', canEdit: true, canFull: false, name: 'Jordan Avery', email: 'jordan@example.com' });
  uwDeals.mockResolvedValue({ deals: [DEAL, OTHER] });
  uwDeal.mockResolvedValue({ deal: DEAL, scenarios: SCENARIOS, activity: [] });
  uwLibrary.mockResolvedValue({ items: ITEMS });
  uwSaveScenario.mockResolvedValue({ scenario: { id: 's1', rev: 6 } });
});

describe('Underwriting', () => {
  it('lists the deals and walks to Compare and the Library', async () => {
    render(<Shell />);
    expect(await screen.findByText('Maple Street Storage')).toBeTruthy();
    expect(screen.getByText('Pine Road RV and Boat')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Compare' }));
    await waitFor(() => expect(screen.getAllByText('Maple Street Storage').length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole('tab', { name: 'Library' }));
    expect(await screen.findByText('Greens Storage Standard')).toBeTruthy();
    expect(screen.getByText('Sun Belt Drive-Up Mix')).toBeTruthy();
  });

  it('says so when there are no deals yet', async () => {
    uwDeals.mockResolvedValue({ deals: [] });
    const { container } = render(<Shell />);
    await waitFor(() => expect(uwDeals).toHaveBeenCalled());
    await waitFor(() => expect(container.textContent).toMatch(/deal/i));
    expect(container.textContent.length).toBeGreaterThan(20);
  });

  it('draws every tab of an open deal', async () => {
    const { container } = render(<Shell start="d:d1:summary" />);
    await waitFor(() => expect(container.querySelector('.uw-work')).toBeTruthy());
    for (const name of ['Summary', 'Income', 'Expenses', 'Build', 'Capital', 'Returns', 'Logic', 'Scenarios', 'Package']) {
      fireEvent.click(screen.getByRole('tab', { name }));
      await waitFor(() => expect(screen.getByRole('tab', { name }).getAttribute('aria-selected')).toBe('true'));
      // Returns, Scenarios and Package take the whole width; the rest sit beside the results.
      await waitFor(() => expect(container.querySelector('.uw-page')?.textContent.length).toBeGreaterThan(400));
    }
    expect(uwDeal).toHaveBeenCalledWith('d1');
  }, 30000);

  it('opens a deal for a viewer without ever saving', async () => {
    uwMe.mockResolvedValue({ level: 'viewer', canEdit: false, canFull: false, name: 'Sam Lee', email: 'sam@example.com' });
    render(<Shell start="d:d1:income" />);
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Income' }).getAttribute('aria-selected')).toBe('true'));
    await new Promise((r) => { setTimeout(r, 50); });
    expect(uwSaveScenario).not.toHaveBeenCalled();
  });

  it('says what went wrong instead of drawing nothing', async () => {
    uwMe.mockRejectedValue(Object.assign(new Error('Underwriting is not open to you.'), { status: 403 }));
    const { container, unmount } = render(<Shell />);
    await waitFor(() => expect(container.textContent).toMatch(/Underwriting/));
    unmount();

    uwMe.mockResolvedValue({ level: 'editor', canEdit: true, canFull: false });
    uwDeal.mockRejectedValue(Object.assign(new Error('Not found'), { status: 404 }));
    const again = render(<Shell start="d:gone:summary" />);
    await waitFor(() => expect(uwDeal).toHaveBeenCalled());
    await waitFor(() => expect(again.container.textContent.trim().length).toBeGreaterThan(10));
  });
});
