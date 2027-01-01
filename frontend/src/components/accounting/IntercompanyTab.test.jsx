import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const line = (account_no, title, balance) => ({ account_no, title, balance });
const DATA = {
  pairs: [
    { id: '1-2', from_code: '1', from_name: 'Alpha', to_code: '2', to_name: 'Beta', due_from: 50, due_to: 0, difference: 50, from_lines: [line('13002', 'Beta (AR)', 50)], to_lines: [] },
    { id: '1-3', from_code: '1', from_name: 'Alpha', to_code: '3', to_name: 'Gamma', due_from: 20, due_to: 20, difference: 0, from_lines: [line('13003', 'Gamma (AR)', 30), line('21003', 'Gamma (AP)', -10)], to_lines: [line('21001', 'Alpha (AP)', -20)] },
  ],
  other: [{ entity_code: '2', entity_name: 'Beta', own: true, ...line('13002', 'Beta (AR)', 7) }],
};
const get = vi.fn(async () => DATA);
vi.mock('../../api', () => ({ api: { getAccountingIntercompany: (d) => get(d) } }));
vi.mock('./dashboard/DashContext', () => ({ useDash: () => ({}), useBooksDown: () => false }));
vi.mock('./LinesPanel', () => ({ default: ({ title, queries, figure, keep }) => <div data-testid="lines">{title}|{queries.map((q) => `${q.account}@${q.location}:${q.book}`).join(',')}|{figure}|{String(!!keep)}</div> }));

import IntercompanyTab from './IntercompanyTab';

const show = () => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><IntercompanyTab /></QueryClientProvider>);

describe('IntercompanyTab', () => {
  it('reads both sides, says where each pair stands and opens its ledger lines', async () => {
    show();
    const table = await screen.findByRole('table', { name: 'Balances between entities' });
    expect(screen.getByText(/2 balances between entities through .*: 1 match, 1 do not/)).toBeTruthy();
    expect(within(table).getByText("Not posted by Beta")).toBeTruthy();
    expect(within(table).getByText('Matches')).toBeTruthy();
    expect(screen.getByText('Posted to its own account')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Gamma, on Alpha's books: 20\.00/ }));
    expect((await screen.findByTestId('lines')).textContent).toBe("Gamma, on Alpha's books|13003@1:accrual,21003@1:accrual|20|true");
    fireEvent.click(screen.getByRole('button', { name: /^Alpha, on Gamma's books: 20\.00/ }));
    expect(screen.getByTestId('lines').textContent).toBe("Alpha, on Gamma's books|21001@3:accrual|-20|true");
  });

  it('keeps to the differences when asked', async () => {
    show();
    await screen.findByText('Matches');
    fireEvent.click(screen.getByRole('button', { name: 'Show' }));
    fireEvent.click(screen.getByRole('option', { name: 'Differences Only' }));
    expect(screen.queryByText('Matches')).toBeNull();
    expect(screen.getByText("Not posted by Beta")).toBeTruthy();
  });

  it('a failed read says so, never an empty list', async () => {
    get.mockRejectedValueOnce(new Error('down'));
    show();
    expect(await screen.findByText('Could not load')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try Again' })).toBeTruthy();
  });
});
