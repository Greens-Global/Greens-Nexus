import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';

// Four dollar figures in one row ran off an investor's phone and Distributed
// was cut mid-number (01/01/2027): two a row there, four on a computer.
const DEAL = { fundId: 'f1', fundName: 'Austin Fund', status: 'active', asOf: '2026-12-31', committed: 2500000, called: 1750000, unfunded: 750000, distributed: 1125000, dpi: 0.64, cashFlows: [], updates: [], documents: [] };
vi.mock('../api', () => ({ api: new Proxy({}, { get: (_t, k) => async () => (k === 'getIrPortalDeal' ? DEAL : k === 'getIrPortalMyDeals' ? [DEAL] : null) }) }));
vi.mock('../components/PageTrail', () => ({ useTrailCrumbs: () => {} }));
const { default: InvestorPortal } = await import('./InvestorPortal');

const real = window.matchMedia;
const width = (px) => { window.matchMedia = (q) => ({ matches: px <= Number(/max-width: (\d+)px/.exec(q)?.[1] || 0), media: q, addEventListener() {}, removeEventListener() {} }); };
afterEach(() => { window.matchMedia = real; });

describe('InvestorPortal', () => {
  it.each([[390, 'repeat(2, minmax(0, 1fr))'], [1440, 'repeat(4, 1fr)']])('the statement figures at %ipx', async (px, cols) => {
    width(px);
    render(<InvestorPortal />);
    await screen.findByText('Investor Statement');
    expect(document.querySelector('[data-statement-figures]').style.gridTemplateColumns).toBe(cols);
  });
});
