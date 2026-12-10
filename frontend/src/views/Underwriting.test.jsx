import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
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
const uwSaveMarket = vi.fn();
const uwAiMemo = vi.fn();
const uwPackages = vi.fn();
const uwDecideReading = vi.fn();
const uwAddPackage = vi.fn();
const nexusMcpTokens = vi.fn();
const uwOwnFacilities = vi.fn();
const uwOwnFacility = vi.fn();
const uwOwnReading = vi.fn();
const uwCreateDeal = vi.fn();
const uwPatchDeal = vi.fn();
const searchRecords = vi.fn();
const resolveRecords = vi.fn();
vi.mock('../api', () => ({ api: {
  uwMe: (...a) => uwMe(...a), uwDeals: (...a) => uwDeals(...a), uwDeal: (...a) => uwDeal(...a),
  uwLibrary: (...a) => uwLibrary(...a), uwSaveScenario: (...a) => uwSaveScenario(...a),
  uwTrash: () => Promise.resolve({ deals: [] }),
  uwSaveMarket: (...a) => uwSaveMarket(...a), uwAiMemo: (...a) => uwAiMemo(...a),
  uwOpsFacilities: () => Promise.resolve({ facilities: [] }),
  uwPackages: (...a) => uwPackages(...a), uwDecideReading: (...a) => uwDecideReading(...a), uwAddPackage: (...a) => uwAddPackage(...a),
  nexusMcpTokens: (...a) => nexusMcpTokens(...a),
  uwOwnFacilities: (...a) => uwOwnFacilities(...a), uwOwnFacility: (...a) => uwOwnFacility(...a), uwOwnReading: (...a) => uwOwnReading(...a),
  uwCreateDeal: (...a) => uwCreateDeal(...a), uwPatchDeal: (...a) => uwPatchDeal(...a),
  searchRecords: (...a) => searchRecords(...a), resolveRecords: (...a) => resolveRecords(...a),
  irRaiseForDeal: () => Promise.resolve({ irView: false, fund: null, canStart: false }),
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
// The deal's market study: two competitors surveyed, one being built.
const MARKET = {
  area: { radiusMiles: 3, population: 42000 },
  lines: [{ id: 'a', label: '10x10 Climate', sf: 100 }],
  competitors: [
    { id: 'c1', name: 'Lock Box Storage', distanceMiles: 1.2, nrsf: 60000, status: 'open', surveys: [{ date: '2026-12-01', rates: { a: 130 }, occupancyPct: 92 }, { date: '2026-09-01', rates: { a: 120 } }] },
    { id: 'c2', name: 'Birchside Mini', distanceMiles: 2.4, nrsf: 40000, status: 'open', surveys: [{ date: '2026-11-15', rates: { a: 140 }, occupancyPct: 88 }] },
    { id: 'c3', name: 'Summit Self Storage', nrsf: 50000, status: 'construction', opensOn: '2027-06-01', surveys: [] },
  ],
};
const ITEMS = [
  { id: 'l1', kind: 'playbook', name: 'Greens Storage Standard', description: 'How we look at a stabilized store.', shared: true, isDefault: true, defaultFor: 'acquisition', mine: true, data: { model: MODEL }, createdByName: 'Jordan Avery', updatedAt: '2026-12-08T18:30:00Z' },
  { id: 'l2', kind: 'unit_mix', name: 'Sun Belt Drive-Up Mix', description: '', shared: false, isDefault: false, mine: true, data: { component: MODEL.components[0] }, createdByName: 'Jordan Avery', updatedAt: '2026-12-08T18:30:00Z' },
];

// A package a broker sent, read by rules: a draft waiting to be gone through.
const READING = {
  id: 'r1', packageId: 'p1', source: 'rules', reader: 'jordan@example.com', readerName: 'Jordan Avery', status: 'draft', kept: {}, createdAt: '2026-12-09T17:00:00Z',
  data: {
    summary: 'Read by rules from 2 files: a rent roll and a trailing twelve months.', files: ['Rent Roll.xlsx', 'T12.xlsx'],
    facts: [
      { key: 'price', value: 6100000, source: 'OM.pdf p. 2', quote: 'Asking Price: $6,100,000' },
      { key: 't12Revenue', value: 742000, source: 'T12.xlsx > T-12 N9' },
      { key: 'brokerNoi', value: 455000, source: 'T12.xlsx > T-12 N31' },
    ],
    units: [{ label: '10x10 Drive-Up', count: 120, sf: 100, occupied: 109, rate: 118, streetRate: 129, source: 'Rent Roll.xlsx > Units rows 2-121' }],
    income: [{ label: 'Rental Income', amount: 700000, source: 'T12.xlsx > T-12 N5' }], expenses: [{ label: 'Property Tax', amount: 61000, source: 'T12.xlsx > T-12 N14' }],
    competitors: [], notes: [{ text: 'The rent roll shows 11 units at no rent.', source: 'Rent Roll.xlsx' }],
  },
};
const PACKAGE = {
  id: 'p1', dealId: 'd1', name: 'Maple Street Offering', sender: 'Harbor Brokerage', note: '', createdAt: '2026-12-09T17:00:00Z', createdByName: 'Jordan Avery',
  files: [{ id: 'f1', name: 'Rent Roll.xlsx', url: 'https://x.example/files/view?u=1', size: 48000 }, { id: 'f2', name: 'T12.xlsx', url: 'https://x.example/files/view?u=2', size: 31000 }],
  readings: [READING],
};

// One of our own facilities, as Operations gives it: the unit mix by size and type, never a tenant.
const FACILITY = { id: 'fac1', name: 'Cedar Ridge Storage', units: 412, rented: 371, state: 'ID', asOf: '2026-12-08' };
const OWN_READING = {
  id: 'r9', packageId: 'p9', source: 'operations', reader: 'jordan@example.com', readerName: 'Jordan Avery', status: 'draft', kept: {}, createdAt: '2026-12-09T18:00:00Z',
  data: {
    summary: 'Cedar Ridge Storage as Operations held it on 12/08/2026: 412 units in 2 types, 371 rented.', files: [],
    facts: [{ key: 'name', value: 'Cedar Ridge Storage', source: 'Operations, as of 12/08/2026' }, { key: 'unitCount', value: 412, source: 'Operations, as of 12/08/2026' },
      { key: 'physicalOccPct', value: 90, source: 'Operations, as of 12/08/2026', quote: '371 of 412 units rented' }],
    units: [{ label: '10x10 Climate Controlled', count: 300, sf: 100, occupied: 280, rate: 155, streetRate: 175, source: 'Operations, as of 12/08/2026' },
      { label: '10x20 Drive-Up', count: 112, sf: 200, occupied: 91, rate: 210, streetRate: 220, source: 'Operations, as of 12/08/2026' }],
    income: [], expenses: [], competitors: [], notes: [{ text: '3 units are off the market in Operations (repairs, cleaning or held back). They are counted in the mix as not rented.', source: 'Operations, as of 12/08/2026' }],
  },
};
const OWN_PACKAGE = { id: 'p9', dealId: 'd1', name: 'Cedar Ridge Storage - Operations, 12/09/2026', sender: 'Operations', note: '', createdAt: '2026-12-09T18:00:00Z', createdByName: 'Jordan Avery', files: [], readings: [OWN_READING] };

const uwNexusCalls = () => nexusMcpTokens.mock.calls.length;

function Shell({ start = 'uw-deals' }) {
  const [sub, setSub] = (Shell.useState)(start);
  return <Underwriting activeSub={sub} onSubChange={setSub} />;
}
Shell.useState = (await import('react')).useState;

beforeEach(() => {
  vi.clearAllMocks();
  uwMe.mockResolvedValue({ level: 'editor', canEdit: true, canFull: false, name: 'Jordan Avery', email: 'jordan@example.com' });
  uwDeals.mockResolvedValue({ deals: [DEAL, OTHER] });
  uwDeal.mockResolvedValue({ deal: DEAL, scenarios: SCENARIOS, activity: [], market: MARKET, marketRev: 2 });
  uwLibrary.mockResolvedValue({ items: ITEMS });
  uwSaveScenario.mockResolvedValue({ scenario: { id: 's1', rev: 6 } });
  uwSaveMarket.mockResolvedValue({ marketRev: 3 });
  uwPackages.mockResolvedValue({ packages: [] });
  nexusMcpTokens.mockResolvedValue({ enabled: false, tokens: [] });
  uwOwnFacilities.mockResolvedValue({ facilities: [], assets: false });
  resolveRecords.mockResolvedValue({ records: {} });
  searchRecords.mockResolvedValue({ groups: [] });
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
    for (const name of ['Summary', 'Received', 'Income', 'Expenses', 'Market', 'Build', 'Capital', 'Returns', 'Logic', 'Scenarios', 'Package']) {
      fireEvent.click(screen.getByRole('tab', { name }));
      await waitFor(() => expect(screen.getByRole('tab', { name }).getAttribute('aria-selected')).toBe('true'));
      // Returns, Scenarios and Package take the whole width; the rest sit beside the results.
      await waitFor(() => expect(container.querySelector('.uw-page')?.textContent.length).toBeGreaterThan(400));
    }
    expect(uwDeal).toHaveBeenCalledWith('d1');
  }, 30000);

  it('shows the market study: the competitors, their rates and what is coming', async () => {
    const { container } = render(<Shell start="d:d1:market" />);
    await waitFor(() => expect(container.querySelector('[data-testid="uw-market"]')).toBeTruthy());
    const text = container.querySelector('[data-testid="uw-market"]').textContent;
    expect(container.querySelector('[data-testid="uw-market-read"]').textContent).toMatch(/Two competitors are on file within 3 miles/);
    for (const word of ['Lock Box Storage', 'Birchside Mini', 'Summit Self Storage', 'Competitor Average', '$135', 'Rates Against the Market', 'New Supply', 'The Trade Area']) expect(text, word).toContain(word);
    expect(text).not.toMatch(/\u2014/);
    // Opening it is not a change: nothing is saved until something is.
    await new Promise((r) => { setTimeout(r, 50); });
    expect(uwSaveMarket).not.toHaveBeenCalled();
  });

  it('a deal with no study says how to start one', async () => {
    uwDeal.mockResolvedValue({ deal: DEAL, scenarios: SCENARIOS, activity: [], market: {}, marketRev: 0 });
    const { container } = render(<Shell start="d:d1:market" />);
    await waitFor(() => expect(container.querySelector('[data-testid="uw-market"]')).toBeTruthy());
    expect(screen.getByRole('button', { name: 'Add a Competitor' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Add a Sale' })).toBeTruthy();
  });

  it('Market: the comparable sales are a sentence, a table and one picture, and a new sale is saved with the study', async () => {
    const sales = [
      { id: 'x1', name: 'Cedar Point Storage', place: 'Sparks, NV', soldOn: '2025-03-14', price: 7600000, nrsf: 20000, units: 160, capRatePct: 6.6, source: 'Broker' },
      { id: 'x2', name: 'Harbor Mini', place: 'Reno, NV', soldOn: '2026-06-01', price: 4000000, nrsf: 10000 },
    ];
    uwDeal.mockResolvedValue({ deal: DEAL, scenarios: SCENARIOS, activity: [], market: { ...MARKET, sales }, marketRev: 2 });
    const { container } = render(<Shell start="d:d1:market" />);
    await waitFor(() => expect(container.querySelector('[data-testid="uw-sales"]')).toBeTruthy());
    const box = container.querySelector('[data-testid="uw-sales"]');
    expect(container.querySelector('[data-testid="uw-sales-read"]').textContent).toMatch(/^Two sales since 03\/2025 average \$390 a sq ft and a 6\.6% cap rate on the one that gives one/);
    for (const word of ['Property', 'Sold', '$ / Sq Ft', 'Cap Rate', 'More About It', '$380.00', '$400.00', 'Average Price a Sq Ft', 'Low to High', '160 units']) expect(box.textContent, word).toContain(word);
    expect(box.querySelector('input[type="date"]')).toBeNull();
    expect(box.querySelectorAll('[role="img"]').length).toBeLessThanOrEqual(1);          // one picture, never one a sale
    expect(box.textContent).not.toMatch(/\u2014|2025-03-14|2026-06-01/);
    expect(box.querySelector('input[value="Cedar Point Storage"]')).toBeTruthy();
    // Opening it is not a change.
    await new Promise((r) => { setTimeout(r, 50); });
    expect(uwSaveMarket).not.toHaveBeenCalled();
    // A new sale goes into the study, and the study is what is saved - whole, as before.
    fireEvent.click(within(box).getByRole('button', { name: 'Add a Sale' }));
    await waitFor(() => expect(uwSaveMarket).toHaveBeenCalled(), { timeout: 6000 });
    const [dealId, body] = uwSaveMarket.mock.calls[0];
    expect(dealId).toBe('d1');
    expect(body.rev).toBe(2);
    expect(body.market.sales).toHaveLength(3);
    expect(body.market.sales[2]).toMatchObject({ name: '', price: null, nrsf: null, soldOn: '' });
    expect(body.market.competitors).toHaveLength(3);
  }, 20000);

  it('Market: a study with no sales says so quietly, and a viewer reads the sales without the means to change them', async () => {
    const { container, unmount } = render(<Shell start="d:d1:market" />);
    await waitFor(() => expect(container.querySelector('[data-testid="uw-sales"]')).toBeTruthy());
    const box = container.querySelector('[data-testid="uw-sales"]');
    expect(box.textContent).toMatch(/No comparable sales on file yet/);
    expect(container.querySelector('[data-testid="uw-sales-read"]')).toBeNull();
    expect(within(box).getByRole('button', { name: 'Add a Sale' })).toBeTruthy();
    unmount();

    uwMe.mockResolvedValue({ level: 'viewer', canEdit: false, canFull: false, name: 'Sam Lee', email: 'sam@example.com' });
    uwDeal.mockResolvedValue({ deal: DEAL, scenarios: SCENARIOS, activity: [], market: { ...MARKET, sales: [{ id: 'x1', name: 'Cedar Point Storage', soldOn: '2025-03-14', price: 7600000, nrsf: 20000 }] }, marketRev: 2 });
    const second = render(<Shell start="d:d1:market" />);
    await waitFor(() => expect(second.container.querySelector('[data-testid="uw-sales-read"]')).toBeTruthy());
    const read = second.container.querySelector('[data-testid="uw-sales"]');
    expect(read.textContent).toContain('$380.00');
    expect(within(read).queryByRole('button', { name: 'Add a Sale' })).toBeNull();
    expect(read.querySelector('input[value="Cedar Point Storage"]').disabled).toBe(true);
    expect(uwSaveMarket).not.toHaveBeenCalled();
  }, 20000);

  it('Received: a package, what was read out of it, and nothing kept until it is ticked', async () => {
    uwPackages.mockImplementation((dealId) => Promise.resolve({ packages: dealId === 'd1' ? [PACKAGE] : [] }));
    uwDecideReading.mockImplementation((id, status, kept) => Promise.resolve({ reading: { ...READING, status, kept, decidedByName: 'Jordan Avery', decidedAt: '2026-12-09T17:05:00Z' } }));
    const { container } = render(<Shell start="d:d1:received" />);
    await waitFor(() => expect(container.querySelector('[data-testid="uw-package"]')).toBeTruthy());
    const tab = container.querySelector('[data-testid="uw-received"]');
    expect(container.querySelector('[data-testid="uw-received-words"]').textContent).toBe('1 package received. 1 reading is waiting for you to go through.');
    for (const word of ['Maple Street Offering', 'From Harbor Brokerage', 'Rent Roll.xlsx', 'Read by Rules', 'Waiting for you to go through it', 'As Presented Beside Ours', '$742,000', 'Read With Your Own Assistant', 'underwriting_file_reading', 'or press Ctrl+V']) expect(tab.textContent, word).toContain(word);
    expect(tab.textContent).toMatch(/Reading a package with Nexus AI is not connected yet/);
    expect(tab.textContent).not.toMatch(/\u2014/);
    // Opening the tab reads; it keeps nothing.
    expect(uwDecideReading).not.toHaveBeenCalled();
    expect(uwSaveScenario).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    const sheet = await screen.findByTestId('uw-reading-review');
    for (const word of ['Asking Price', '$6,100,000', 'OM.pdf p. 2', 'T12.xlsx > T-12 N9', '10x10 Drive-Up', 'The rent roll shows 11 units at no rent.']) expect(sheet.textContent, word).toContain(word);
    // The seller's lines are shown and have no tick: they never become our expenses.
    expect(sheet.textContent).toContain('Property Tax');
    fireEvent.click(screen.getByTestId('uw-read-keep'));
    await waitFor(() => expect(uwDecideReading).toHaveBeenCalled());
    const [id, status, kept] = uwDecideReading.mock.calls[0];
    expect([id, status]).toEqual(['r1', 'kept']);
    expect(kept.facts).toEqual(['t12Revenue', 'brokerNoi']);        // our own price is never ticked to be replaced
    expect(kept.units).toBe(true);
  });

  it('Received: one of our own facilities comes in from Operations as a draft to go through', async () => {
    uwOwnFacilities.mockResolvedValue({ facilities: [FACILITY] });
    uwOwnReading.mockResolvedValue({ package: OWN_PACKAGE, reading: OWN_READING, again: false });
    const { container } = render(<Shell start="d:d1:received" />);
    fireEvent.click(await screen.findByTestId('uw-from-operations'));
    const pick = await screen.findByTestId('uw-own-sheet');
    expect(pick.textContent).toContain('Cedar Ridge Storage');
    expect(pick.textContent).toContain('412 units, 371 rented (90%) - ID - Operations as of 12/08/2026');
    fireEvent.click(screen.getByTestId('uw-own-row'));
    await waitFor(() => expect(uwOwnReading).toHaveBeenCalledWith('fac1', 'd1'));
    // It opens to be gone through, worded as ours - not as a seller's package - and nothing is kept yet.
    const sheet = await screen.findByTestId('uw-reading-review');
    for (const word of ['Brought In From Operations by Jordan Avery', 'The Property as Operations Holds It', '10x10 Climate Controlled', '$155.00', 'Things to Know', 'never a tenant']) expect(sheet.textContent, word).toContain(word);
    expect(sheet.textContent).not.toMatch(/seller|\u2014/i);
    expect(uwDecideReading).not.toHaveBeenCalled();
    expect(uwSaveScenario).not.toHaveBeenCalled();
    await waitFor(() => expect(container.querySelector('[data-testid="uw-package"]')).toBeTruthy());
    expect(container.querySelector('[data-testid="uw-package"]').textContent).toContain('No file was uploaded: this is what Operations held');
  });

  it('Deals: a deal starts from one of our facilities, and its units wait on Received', async () => {
    uwOwnFacilities.mockResolvedValue({ facilities: [FACILITY] });
    uwOwnFacility.mockResolvedValue({ facility: { id: 'fac1', name: 'Cedar Ridge Storage', asOf: FACILITY.asOf }, place: { propertyAssetId: 'cedar-ridge', address: '4410 Cedar Ridge Road', city: 'Boise', state: 'ID' },
      summary: OWN_READING.data.summary, unitTypes: 2 });
    uwCreateDeal.mockResolvedValue({ deal: { ...DEAL, id: 'd9', name: 'Cedar Ridge Storage', facilityId: 'fac1' } });
    uwOwnReading.mockResolvedValue({ package: { ...OWN_PACKAGE, dealId: 'd9' }, reading: OWN_READING, again: false });
    uwPackages.mockImplementation((dealId) => Promise.resolve({ packages: dealId === 'd9' ? [{ ...OWN_PACKAGE, dealId: 'd9' }] : [] }));
    render(<Shell />);
    await screen.findAllByTestId('uw-deal-row');
    await waitFor(() => expect(uwOwnFacilities).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId('uw-new'));
    fireEvent.click(await screen.findByText('From One of Our Facilities...'));
    fireEvent.click(await screen.findByTestId('uw-own-row'));
    const words = await screen.findByTestId('uw-new-from-package');
    expect(words.textContent).toContain('412 units in 2 types, 371 rented');
    expect(screen.getByDisplayValue('Cedar Ridge Storage')).toBeTruthy();
    expect(screen.getByDisplayValue('Boise')).toBeTruthy();
    fireEvent.click(screen.getByTestId('uw-create'));
    await waitFor(() => expect(uwOwnReading).toHaveBeenCalledWith('fac1', 'd9'));
    const sent = uwCreateDeal.mock.calls[0][0];
    expect([sent.kind, sent.facilityId, sent.propertyAssetId, sent.state]).toEqual(['expansion', 'fac1', 'cedar-ridge', 'ID']);
    await screen.findByTestId('uw-received');
  });

  it('ties a deal to one of our places from its menu, and takes the tie off again', async () => {
    uwOwnFacilities.mockResolvedValue({ facilities: [FACILITY], assets: true });
    uwOwnFacility.mockResolvedValue({ facility: { id: 'fac1', name: 'Cedar Ridge Storage', asOf: FACILITY.asOf }, place: { propertyAssetId: 'cedar-ridge' }, summary: '', unitTypes: 2 });
    let rev = DEAL.rev;
    uwPatchDeal.mockImplementation((id, body) => { rev += 1; return Promise.resolve({ deal: { ...DEAL, ...body, rev } }); });
    resolveRecords.mockImplementation((refs) => Promise.resolve({ records: Object.fromEntries(refs.map((r) => [r, {
      'property:cedar-ridge': { kind: 'property', id: 'cedar-ridge', title: 'Cedar Ridge' }, 'facility:fac1': { kind: 'facility', id: 'fac1', title: 'Cedar Ridge Storage' },
      'property:lot-9': { kind: 'property', id: 'lot-9', title: 'Lot 9 on Marina Way' },
    }[r] || null])) }));
    searchRecords.mockResolvedValue({ groups: [{ kind: 'property', rows: [{ kind: 'property', id: 'lot-9', title: 'Lot 9 on Marina Way', detail: 'Reno, NV' }] }] });
    const { container } = render(<Shell start="d:d1" />);
    await screen.findByTestId('uw-deal');
    expect(container.querySelector('[data-testid="uw-deal-places"]')).toBeNull();          // a deal about no place of ours says nothing
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(await screen.findByText('This Is One of Ours...'));
    const sheet = await screen.findByTestId('uw-place-sheet');
    fireEvent.click(await screen.findByTestId('uw-place-facility'));
    // The facility brings its property with it, and no number is saved.
    await waitFor(() => expect(uwPatchDeal).toHaveBeenCalledWith('d1', { rev: 3, facilityId: 'fac1', propertyAssetId: 'cedar-ridge' }));
    expect(sheet.textContent).toContain('No number changes');
    const line = await screen.findByTestId('uw-deal-places');
    expect(line.textContent).toBe('One of ours: Cedar Ridge in Asset Management and Cedar Ridge Storage in Operations.');
    expect(uwSaveScenario).not.toHaveBeenCalled();

    // A property Operations does not run is found through Asset Management's own search.
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(await screen.findByText('Change Which Place This Is...'));
    fireEvent.change(await screen.findByTestId('uw-place-search'), { target: { value: 'marina' } });
    fireEvent.click(await screen.findByTestId('uw-place-property'));
    await waitFor(() => expect(uwPatchDeal).toHaveBeenLastCalledWith('d1', { rev: 4, propertyAssetId: 'lot-9' }));
    expect(searchRecords).toHaveBeenCalledWith('marina', ['property'], 8);

    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(await screen.findByText('Not One of Ours'));
    await waitFor(() => expect(uwPatchDeal).toHaveBeenLastCalledWith('d1', { rev: 5, facilityId: '', propertyAssetId: '' }));
    await waitFor(() => expect(container.querySelector('[data-testid="uw-deal-places"]')).toBeNull());
  });

  it('a person with no place of ours to offer is told so, and a viewer is never offered the tie', async () => {
    const first = render(<Shell start="d:d1" />);
    await screen.findByTestId('uw-deal');
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(await screen.findByText('This Is One of Ours...'));
    expect((await screen.findByTestId('uw-place-none')).textContent).toContain('no place of ours to tie this deal to');
    expect(first.container.querySelector('[data-testid="uw-place-search"]')).toBeNull();
    first.unmount();
    uwMe.mockResolvedValue({ level: 'viewer', canEdit: false, canFull: false, name: 'Jordan Avery', email: 'jordan@example.com' });
    render(<Shell start="d:d1" />);
    await screen.findByTestId('uw-deal');
    expect(screen.queryByRole('button', { name: 'More' })).toBeNull();
  });

  it('Received for a viewer: everything can be read, nothing can be added or kept', async () => {
    uwMe.mockResolvedValue({ level: 'viewer', canEdit: false, canFull: false, name: 'Sam Lee', email: 'sam@example.com' });
    uwPackages.mockResolvedValue({ packages: [PACKAGE] });
    const { container } = render(<Shell start="d:d1:received" />);
    await waitFor(() => expect(container.querySelector('[data-testid="uw-package"]')).toBeTruthy());
    expect(container.querySelector('[data-testid="uw-add-package"]')).toBeNull();
    expect(container.querySelector('[data-testid="uw-from-operations"]')).toBeNull();
    expect(uwOwnFacilities).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="uw-assistant-help"]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    await screen.findByTestId('uw-reading-review');
    expect(screen.queryByTestId('uw-read-keep')).toBeNull();
    expect(uwNexusCalls()).toBe(0);
  });

  it('Deals says when packages received are not on a deal yet, and lists them', async () => {
    uwPackages.mockResolvedValue({ packages: [{ ...PACKAGE, dealId: '' }] });
    render(<Shell />);
    const line = await screen.findByTestId('uw-waiting');
    expect(line.textContent).toBe('1 package received is not on a deal yet.');
    fireEvent.click(line);
    const box = await screen.findByTestId('uw-inbox');
    expect(box.textContent).toContain('Maple Street Offering');
    expect(screen.getByRole('button', { name: 'Start a Deal From It' })).toBeTruthy();
  });

  it('AI stays dormant until Nexus AI is on: a quiet line, never a button, never a call', async () => {
    const { container, unmount } = render(<Shell start="d:d1:summary" />);
    await waitFor(() => expect(container.querySelector('.uw-work')).toBeTruthy());
    await waitFor(() => expect(container.querySelector('[data-testid="uw-ai-off"]')).toBeTruthy());
    expect(container.querySelector('[data-testid="uw-ai-off"]').textContent).toMatch(/is not connected yet\. It turns on with Nexus AI\./);
    expect(screen.queryByRole('button', { name: 'Draft With AI' })).toBeNull();
    expect(uwAiMemo).not.toHaveBeenCalled();
    unmount();

    uwMe.mockResolvedValue({ level: 'editor', canEdit: true, canFull: false, ai: true, name: 'Jordan Avery', email: 'jordan@example.com' });
    const on = render(<Shell start="d:d1:summary" />);
    await waitFor(() => expect(on.container.querySelector('.uw-work')).toBeTruthy());
    expect(await screen.findByRole('button', { name: 'Draft With AI' })).toBeTruthy();
    expect(on.container.querySelector('[data-testid="uw-ai-off"]')).toBeNull();
    expect(uwAiMemo).not.toHaveBeenCalled();            // connected is not asked: only a press sends anything
  });

  it('Key Dates: the deal, its row and its header say what is next and what slipped', async () => {
    const dated = { ...DEAL, status: 'contract', dates: [
      { id: 'k1', kind: 'psa', label: '', on: '2026-01-05', note: '', done: true },
      { id: 'k2', kind: 'dd_end', label: '', on: '2026-02-10', note: 'Phase I still out', done: false },
      { id: 'k3', kind: 'closing', label: '', on: '2099-03-01', note: '', done: false },
    ] };
    uwDeals.mockResolvedValue({ deals: [dated, OTHER] });
    uwDeal.mockResolvedValue({ deal: dated, scenarios: SCENARIOS, activity: [], market: MARKET, marketRev: 2 });
    const list = render(<Shell />);
    await waitFor(() => expect(screen.getByTestId('uw-dates-line').textContent).toBe('1 date is late.'));
    expect(screen.getByTestId('uw-row-date').textContent).toMatch(/^Due Diligence Ends was/);
    list.unmount();

    const { container } = render(<Shell start="d:d1:summary" />);
    await waitFor(() => expect(screen.getByTestId('uw-next-date').textContent).toMatch(/Due Diligence Ends was/));
    const read = screen.getByTestId('uw-dates-read').textContent;
    expect(read).toMatch(/Due Diligence Ends was \d+ days ago \(02\/10\/2026\) and is not marked done\./);
    expect(read).toMatch(/Closing/);
    expect(read).toContain('03/01/2099');
    expect(container.textContent).not.toMatch(/2026-02-10|2099-03-01/);           // never a raw ISO day
    expect(screen.getByRole('button', { name: /Add a Date/ })).toBeTruthy();
    // The open questions can become tasks, through the one many-tasks door.
    expect(screen.getByTestId('uw-make-tasks').textContent).toMatch(/Make \d+ Tasks/);
  }, 20000);

  it('Key Dates and Make Tasks are an editor\'s: a viewer reads the dates and is offered neither', async () => {
    uwMe.mockResolvedValue({ level: 'viewer', canEdit: false, canFull: false, name: 'Sam Lee', email: 'sam@example.com' });
    const dated = { ...DEAL, dates: [{ id: 'k3', kind: 'closing', label: '', on: '2099-03-01', note: '', done: false }] };
    uwDeal.mockResolvedValue({ deal: dated, scenarios: SCENARIOS, activity: [], market: MARKET, marketRev: 2 });
    render(<Shell start="d:d1:summary" />);
    await waitFor(() => expect(screen.getByTestId('uw-dates-read').textContent).toMatch(/Next up: Closing/));
    expect(screen.queryByRole('button', { name: /Add a Date/ })).toBeNull();
    expect(screen.queryByTestId('uw-make-tasks')).toBeNull();
    expect(uwPatchDeal).not.toHaveBeenCalled();
  });

  it('Returns: When to Sell draws a row a year with the plan marked', async () => {
    render(<Shell start="d:d1:returns" />);
    const box = await screen.findByTestId('uw-when-to-sell', {}, { timeout: 15000 });
    expect(box.textContent).toMatch(new RegExp(`Year ${MODEL.general.holdYears} - the plan`));
    expect(box.querySelectorAll('tbody tr').length).toBeGreaterThan(5);
    expect(box.textContent).toContain('Sell at the End Of');
  }, 30000);

  it('opens a deal for a viewer without ever saving', async () => {
    uwMe.mockResolvedValue({ level: 'viewer', canEdit: false, canFull: false, name: 'Sam Lee', email: 'sam@example.com' });
    render(<Shell start="d:d1:income" />);
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Income' }).getAttribute('aria-selected')).toBe('true'));
    await new Promise((r) => { setTimeout(r, 50); });
    expect(uwSaveScenario).not.toHaveBeenCalled();
    expect(uwSaveMarket).not.toHaveBeenCalled();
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
