import { it, expect, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';

const h = vi.hoisted(() => ({ asked: [] }));
vi.mock('../../api.js', () => { const api = { getPropertyTickets: (id) => new Promise((res, rej) => { h.asked.push({ id, res, rej }); }) }; return { api, default: api }; });
import { usePropertyTickets } from './propertyTickets.js';

// 01/01/2027: walking from A to B kept A's tickets under B's name - until B answered, for good when
// B's read failed, and again when A's slow answer came in last.
it('shows a property its own tickets only', async () => {
  const { result, rerender } = renderHook(({ id }) => usePropertyTickets(id), { initialProps: { id: 'A' } });
  const ask = (id) => h.asked.filter((x) => x.id === id).pop();
  await act(async () => ask('A').res({ open: ['a'] }));
  expect(result.current.data).toEqual({ open: ['a'] });
  rerender({ id: 'B' });
  expect(result.current).toMatchObject({ loading: true, data: null });
  await act(async () => ask('B').rej(new Error('down')));
  expect(result.current.data).toBe(null);
  expect(result.current.error).toBeTruthy();
  act(() => { result.current.reload(); });
  const slowB = ask('B');
  rerender({ id: 'A' });
  await act(async () => ask('A').res({ open: ['a2'] }));
  await act(async () => slowB.res({ open: ['b'] }));
  expect(result.current.data).toEqual({ open: ['a2'] });
  act(() => { result.current.reload(); });
  await act(async () => ask('A').rej(new Error('blip')));
  expect(result.current.data).toEqual({ open: ['a2'] });       // a failed refresh keeps its own list
});
