import { beforeEach, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';

// "30 accounts behind" was the loans alone, before the bank and card accounts were in; it was really 89 (12/29/2026).
let dash;
vi.mock('./DashContext', () => ({ useDash: () => dash, RUNWAY_TARGET_MONTHS: 6 }));
vi.mock('../../../accounting/dashboard/model/recon', () => ({
  reconList: ({ glAccounts }) => [{ key: 'loan:1', status: 'Behind' }, ...glAccounts.map((g) => ({ key: g, status: 'Behind' }))],
}));
vi.mock('@tanstack/react-query', () => ({ useQuery: () => ({}) }));
vi.mock('./liabilityRecon', () => ({ applyLiabilityRecons: (rows) => rows }));
vi.mock('../../../accounting/dashboard/model/attention', () => ({ attentionItems: (a) => a }));
import { useAttention } from './hooks';

beforeEach(() => {
  dash = { period: '2026-11', scope: 'ALL', ix: { byCode: new Map(), isPartner: () => false }, tables: {}, lines: [], cashSplit: { onHand: 0 }, reconAccounts: [], reconAccountsLoading: false, reconAccountsDown: false, liabilityRecons: {} };
});
const read = () => { const { recon, reconDown } = renderHook(() => useAttention()).result.current; return [recon.length, reconDown]; };

it('counts nothing until the bank and card accounts are in', () => {
  dash.reconAccountsLoading = true;
  expect(read()).toEqual([0, false]);
  dash = { ...dash, reconAccountsLoading: false, reconAccounts: ['a', 'b'] };
  expect(read()).toEqual([3, false]);
});

it('says so when they could not be read, never a part of the count', () => {
  dash.reconAccountsDown = true;
  expect(read()).toEqual([0, true]);
});
