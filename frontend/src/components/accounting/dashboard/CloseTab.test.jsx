import { beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

// Balance Sheet Flux and the close day (the code review of 01/01/2027).
let dash, notes, close;
const act = vi.fn(async () => ({ ok: true }));
vi.mock('./DashContext', () => ({ useDash: () => dash, useBooksDown: () => false }));
vi.mock('./hooks', () => ({
  useCloseState: () => close, useNotes: () => ({ flux: notes }),
  useFlux: () => ({ hasPrior: true, rows: [{ id: 'ar', gl: '1200', name: 'Receivable', prior: 10, balance: 60, change: 50, changePct: 5, suggestion: 'Timing' }] }),
}));
vi.mock('./Filters', () => ({ Toolbar: () => null }));
vi.mock('./registry', () => ({ WidgetPanel: () => null, useDashNav: () => () => {} }));
vi.mock('./CloseWidgets', () => ({ fluxSpan: () => ({}) }));
vi.mock('./Charts', () => ({ Lines: () => null, ColoredBars: () => null }));
vi.mock('./LineDrill', () => ({ DrillFigure: ({ children }) => children, useLineDrill: () => [() => {}, null] }));
import CloseTab from './CloseTab';
import { closeState } from '../../../accounting/dashboard/model/close';

beforeEach(() => {
  cleanup(); act.mockClear();
  dash = { period: '2026-08', scope: '12000', act, loading: false, m: (v) => String(v) };
  notes = new Map();
  const tasks = [{ id: 't', phase: 'P', title: 'A', owner: '', day_offset: 1, sort: 1, is_active: true }];
  close = { state: closeState(tasks, [{ task_id: 't', completed_by: 'Pat', completed_at: '2026-09-04T17:00:00Z' }], '2026-08', new Date(2026, 11, 15)), history: [], isLoading: false, failed: false };
});
const flux = () => { render(<CloseTab canEdit />); fireEvent.click(screen.getByRole('tab', { name: /Balance Sheet Flux/ })); };

it('records the day the last task was done, not today', async () => {
  render(<CloseTab canEdit />);
  const day = close.state.closedDay;
  expect(day).toBeLessThan(6);
  fireEvent.click(screen.getByRole('button', { name: `Record Close Day ${day}` }));
  await waitFor(() => expect(act).toHaveBeenCalledWith('close-day', { period: '2026-08', day }));
});

it("an entity's explanation is its own, and a suggestion is saved only once taken", async () => {
  notes.set('1200', { body: "The whole company's words", written_by: 'Pat', written_at: '2026-09-01T00:00:00Z' });
  flux();
  expect(screen.queryByText("The whole company's words")).toBeNull();
  expect(screen.getByRole('button', { name: 'Save' }).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Use the suggestion for Receivable' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(act).toHaveBeenCalledWith('note', expect.objectContaining({ kind: 'flux', key: '12000|1200', body: 'Timing' })));
});

it('a saved explanation can be edited', async () => {
  dash.scope = 'ALL';
  notes.set('1200', { body: 'Old words', written_by: 'Pat', written_at: '2026-09-01T00:00:00Z' });
  flux();
  fireEvent.click(screen.getByRole('button', { name: 'Edit the explanation of Receivable' }));
  fireEvent.change(screen.getByLabelText('Explain Receivable'), { target: { value: 'New words' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(act).toHaveBeenCalledWith('note', expect.objectContaining({ key: '1200', body: 'New words' })));
});
