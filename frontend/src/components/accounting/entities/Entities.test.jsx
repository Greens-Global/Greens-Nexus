import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// Accounting > Entities (Neil, 11/17/2026): the list renders its rows with
// their live figures and opens an entity; Structure draws the chart; the
// entity page shows the legal record (EIN masked, Show for Full only), the
// books with drill-downs, the owners and the look-through, and its chart.

const GRAPH = {
  seesInvestors: true,
  nodes: [
    { id: 'e:15001', kind: 'entity', code: '15001', label: 'Greens Global Inv 1, LLC', shape: 'partnership', status: 'active' },
    { id: 'e:67000', kind: 'entity', code: '67000', label: 'Greens Austin, LLC', shape: 'partnership', status: 'active', deal: { id: 'f1', name: 'Austin' } },
    { id: 'p:neil', kind: 'person', label: 'Neil Kadakia', shape: 'individual' },
    { id: 'inv:j', kind: 'investor', label: 'Jitendra Jain', shape: 'individual', outside: true },
  ],
  edges: [
    { from: 'p:neil', to: 'e:15001', kind: 'owns', pct: 100, source: 'entity' },
    { from: 'e:15001', to: 'e:67000', kind: 'owns', pct: 40, source: 'ir' },
    { from: 'inv:j', to: 'e:67000', kind: 'owns', pct: 60, source: 'ir' },
  ],
};
const ROWS = [
  { code: '15001', kind: 'entity', name: 'Greens Global Inv 1, LLC', typeLine: 'Multi-Member LLC, taxed as a partnership', formedState: 'DE', formedOn: '2016-02-01', status: 'active', ownedBy: 'Neil Kadakia', recorded: true },
  { code: '15001-1', kind: 'location', name: 'Inv 1 Ops', parentCode: '15001', status: 'active' },
  { code: '67000', kind: 'entity', name: 'Greens Austin, LLC', typeLine: '', formedState: 'TX', status: 'active', ownedBy: '2 members', deal: { id: 'f1', name: 'Austin' }, recorded: false },
];
const ENTITY = {
  code: '67000', kind: 'entity', recorded: true, rev: 2, name: 'Greens Austin, LLC', booksName: 'Greens Austin, LLC', legalName: 'Greens Austin, LLC',
  entityType: 'llc_multi', taxClass: 'partnership', taxClassTyped: '', typeLine: 'Multi-Member LLC, taxed as a partnership', shape: 'partnership',
  formedState: 'TX', formedOn: '2019-03-14', status: 'active', hasEin: true, einMasked: 'XX-XXX4821', einLast4: '4821',
  signers: [{ name: 'Neil Kadakia', title: 'Manager' }], foreignStates: [], holds: [], locations: [], managedBy: [], manages: [],
  deal: { id: 'f1', name: 'Austin' }, ownersHome: 'ir', ownersTotal: 100,
  owners: [{ id: 'e:15001', kind: 'entity', code: '15001', label: 'Greens Global Inv 1, LLC', pct: 40, source: 'ir' }, { id: 'inv:j', kind: 'investor', label: 'Jitendra Jain', pct: 60, source: 'ir' }],
  owned: [], ownerHistory: [],
  lookThrough: [{ id: 'p:neil', label: 'Neil Kadakia', pct: 40, via: ['Greens Global Inv 1, LLC'] }, { id: 'inv:j', label: 'Jitendra Jain', pct: 60, via: [] }],
  canEdit: true, canFull: true, seesInvestors: true,
};

vi.mock('../../../api', () => ({
  api: {
    getLegalEntities: vi.fn(async () => ({ entities: ROWS, canEdit: true, canFull: true, limited: false })),
    getLegalEntityFigures: vi.fn(async (codes) => ({ figures: Object.fromEntries(codes.map((c) => [c, { cash: 1000, assets: 5000, liabilities: 2000, bookEquity: 3000 }])) })),
    getLegalEntityStructure: vi.fn(async () => GRAPH),
    getLegalEntity: vi.fn(async () => ENTITY),
    getLegalEntityBooks: vi.fn(async () => ({ asOf: '2026-11-17', yearFrom: '2026-01-01', t12From: '2025-11-18', cash: 412380, cashAccounts: ['11101'], assets: 9840200, liabilities: 6118700, bookEquity: 3721500, revenueYtd: 1214900, netIncomeYtd: 386400, revenueT12: 1300000, netIncomeT12: 402000, partnerCapital: 3410000 })),
    getLoansByEntity: vi.fn(async () => ({ asOf: '2026-11-17', loans: [{ id: 'l1', lender: 'Chase', glCode: '27100', entityCode: '67000', balance: 5900000, ratePct: 5.4, maturity: '2029-06-01', dscr: 1.38, covenantMin: 1.25, belowCovenant: false }] })),
    revealLegalEntityEin: vi.fn(async () => ({ ein: '12-3454821' })),
    getLegalEntityAgreements: vi.fn(async () => ({ fees: [], leases: [], recurring: [], jobs: [] })),
    getEntities: vi.fn(async () => []),
    getPeopleDirectory: vi.fn(async () => []),
    getTicketProperties: vi.fn(async () => ({ properties: [] })),
    searchAccountingLedger: vi.fn(async () => ({ rows: [], total: 0 })),
    getAccountingPrefs: vi.fn(async () => ({ prefs: {} })),
    saveAccountingPrefs: vi.fn(async (p) => ({ prefs: p })),
  },
}));

vi.mock('../drill', () => ({ requestStatement: vi.fn(), requestReportDrill: vi.fn() }));
vi.mock('../LinesPanel', () => ({ default: (p) => <div role="dialog" aria-label={p.title}>{p.caption}|{p.queries.length}</div> }));

import EntitiesTab from './EntitiesTab';
import { requestStatement } from '../drill';
import EntityPage from './EntityPage';
import PeopleReviewSheet from './PeopleReviewSheet';
import { api } from '../../../api';

beforeEach(() => { vi.clearAllMocks(); });

describe('Entities list', () => {
  it('lists legal entities with live figures, folds locations, searches and opens one', async () => {
    const onOpen = vi.fn();
    render(<EntitiesTab onOpen={onOpen} />);
    expect(await screen.findByText('Greens Austin, LLC')).toBeTruthy();
    expect(screen.queryByText(/location of 15001/)).toBeNull();
    expect(screen.getByText(/2 legal entities, with 1 location under them/)).toBeTruthy();
    await waitFor(() => expect(api.getLegalEntityFigures).toHaveBeenCalled());
    fireEvent.click(screen.getByLabelText('Show Locations'));
    expect(screen.getByText(/location of 15001/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Search entities'), { target: { value: 'austin' } });
    expect(screen.queryByText('Greens Global Inv 1, LLC')).toBeNull();
    fireEvent.click(screen.getByLabelText('Open Greens Austin, LLC'));
    expect(onOpen).toHaveBeenCalledWith('67000');
  });

  it('draws the structure chart with the legend', async () => {
    render(<EntitiesTab onOpen={() => {}} />);
    await screen.findByText('Greens Austin, LLC');
    fireEvent.click(screen.getByRole('button', { name: 'Structure' }));
    expect(await screen.findByRole('img', { name: 'Structure of every entity' })).toBeTruthy();
    expect(screen.getByLabelText('What the shapes mean').textContent).toContain('Partnership');
  });
});

describe('One entity', () => {
  it('shows the legal record, the books, the look-through and the chart', async () => {
    render(<EntityPage code="67000" onSubChange={() => {}} />);
    expect(await screen.findByRole('heading', { name: 'Greens Austin, LLC' })).toBeTruthy();
    expect(screen.getByText(/XX-XXX4821/)).toBeTruthy();
    expect(screen.getByText(/through Greens Global Inv 1, LLC/)).toBeTruthy();
    expect(await screen.findByText('$412,380')).toBeTruthy();
    expect(screen.getByRole('img', { name: 'Structure of Greens Austin, LLC' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show' }));
    expect(await screen.findByText(/12-3454821/)).toBeTruthy();
    expect(api.revealLegalEntityEin).toHaveBeenCalledWith('67000');
  });

  it('keeps the deal\'s members in Investor Relations on the Structure tab', async () => {
    render(<EntityPage code="67000" onSubChange={() => {}} />);
    await screen.findByRole('heading', { name: 'Greens Austin, LLC' });
    fireEvent.click(screen.getByRole('tab', { name: 'Structure' }));
    expect(screen.getByText(/kept on the deal in Investor Relations/)).toBeTruthy();
  });
});

describe('Drill-downs (Neil, 12/10/2026)', () => {
  it('a figure in the list opens that entity\'s Balance Sheet, not the entity', async () => {
    const onOpen = vi.fn();
    render(<EntitiesTab onOpen={onOpen} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Balance Sheet behind the book equity of Greens Austin, LLC' }));
    expect(requestStatement).toHaveBeenCalledWith(expect.objectContaining({ entities: ['67000'], report: 'balance-sheet' }));
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('book equity and partner capital open the Balance Sheet; debt and a loan open the loan account\'s lines', async () => {
    render(<EntityPage code="67000" onSubChange={() => {}} />);
    fireEvent.click(await screen.findByText('$3,721,500'));
    expect(requestStatement).toHaveBeenLastCalledWith({ entities: ['67000'], from: '2026-01-01', to: '2026-11-17', report: 'balance-sheet' });
    fireEvent.click(screen.getByText('$3,410,000'));
    expect(requestStatement).toHaveBeenCalledTimes(2);
    fireEvent.click(await screen.findByText('$5,900,000'));
    expect(screen.getByRole('dialog', { name: 'Debt - Greens Austin, LLC' }).textContent).toBe('Loan accounts through 11/17/2026|1');
  });
});

// People are entities too (Neil, 12/17/2026).
const PEOPLE_ROWS = [
  { code: '10000', kind: 'entity', name: 'Rajesh & Darshana Kadakia', booksName: 'Rajesh & Darshana Kadakia', entityType: '', status: 'active', recorded: false, rev: 0, signerNames: [] },
  { code: '11000', kind: 'entity', name: 'Rajesh Kadakia', booksName: 'Rajesh Kadakia', entityType: '', status: 'active', recorded: false, rev: 0, signerNames: [] },
  { code: '30000', kind: 'entity', name: 'Neil & Archana Kadakia', booksName: 'Neil & Archana Kadakia', entityType: 'joint', person: 'joint', people: ['Neil Kadakia', 'Archana Kadakia'], formedState: 'CA', status: 'active', recorded: true, owns: 2 },
  { code: '12000', kind: 'entity', name: 'Greens Global, Inc', typeLine: 'C Corporation', status: 'active', recorded: true },
];
const COUPLE = {
  ...ENTITY, code: '30000', name: 'Neil & Archana Kadakia', booksName: 'Neil & Archana Kadakia', legalName: '', entityType: 'joint', taxClass: 'individual',
  typeLine: 'Married Couple', shape: 'couple', person: 'joint', formedState: 'CA', formedOn: '', hasEin: false, einMasked: '', einLast4: '',
  people: [{ name: 'Neil Kadakia', code: '' }, { name: 'Archana Kadakia', code: '' }], partOf: [], signers: [{ name: 'Neil Kadakia' }, { name: 'Archana Kadakia' }],
  deal: null, ownersHome: 'entity', owners: [], lookThrough: [],
  owned: [{ id: 'e:61000', kind: 'entity', code: '61000', label: 'Greens Family Limited Partnership', pct: 49 }],
  locations: [{ code: '30100', name: 'Business - NRKANK', parentCode: '30000' }],
};

describe('People and married couples', () => {
  it('lists people apart from companies and offers to mark the ones that read as people', async () => {
    api.getLegalEntities.mockResolvedValueOnce({ entities: PEOPLE_ROWS, canEdit: true, canFull: true, limited: false });
    render(<EntitiesTab onOpen={() => {}} />);
    expect(await screen.findByRole('heading', { name: 'People' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Companies' })).toBeTruthy();
    expect(screen.getByText('Neil Kadakia and Archana Kadakia')).toBeTruthy();
    expect(screen.getByText(/2 entities look like people/)).toBeTruthy();
  });

  it('marks the ticked ones, naming each couple\'s people and linking a person\'s own entity', async () => {
    api.saveLegalEntity = vi.fn(async () => ({}));
    const onSaved = vi.fn();
    render(<PeopleReviewSheet rows={PEOPLE_ROWS.slice(0, 2).map((r) => ({ ...r, suggested: r.code === '10000' ? 'joint' : 'individual' }))} entities={[]} onClose={() => {}} onSaved={onSaved} />);
    fireEvent.click(screen.getByRole('button', { name: 'Mark 2 as People' }));
    await waitFor(() => expect(api.saveLegalEntity).toHaveBeenCalledTimes(2));
    expect(api.saveLegalEntity).toHaveBeenCalledWith('10000', { rev: 0, entityType: 'joint', signers: [
      { name: 'Rajesh Kadakia', title: '', email: '', code: '11000' }, { name: 'Darshana Kadakia', title: '', email: '' }] });
    expect(api.saveLegalEntity).toHaveBeenCalledWith('11000', { rev: 0, entityType: 'individual', signers: [{ name: 'Rajesh Kadakia', title: '', email: '' }] });
  });

  it('a couple\'s page says who they are and what they own, never a company\'s facts', async () => {
    api.getLegalEntity.mockResolvedValueOnce(COUPLE);
    render(<EntityPage code="30000" onSubChange={() => {}} />);
    expect(await screen.findByRole('heading', { name: 'Who They Are' })).toBeTruthy();
    expect(screen.getByText('California')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'What They Own' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Greens Family Limited Partnership' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'In the Books' })).toBeTruthy();
    expect(screen.queryByText('Registered Agent')).toBeNull();
    expect(screen.queryByText(/Not recorded yet/)).toBeNull();
  });
});
