// Posting a comment reads the thread twice: reload(), and the task's own stamp
// moving. The first answer shows at once; an older one never covers a newer.
import { act, renderHook } from '@testing-library/react';
import { expect, it } from 'vitest';
import { useTaskComments } from './threadModel';

const setup = () => {
  const asks = [];
  const get = (id) => new Promise((resolve, reject) => asks.push({ id, resolve, reject }));
  const hook = renderHook(({ id, stamp }) => useTaskComments(id, get, stamp), { initialProps: { id: 'a', stamp: '1' } });
  return { asks, hook, list: () => hook.result.current[0], failed: () => hook.result.current[2] };
};
const answer = (ask, rows) => act(async () => { ask.resolve(rows); });

it('shows the first answer without waiting for the second read', async () => {
  const { asks, hook, list } = setup();
  await answer(asks[0], []);
  act(() => hook.result.current[1]());
  hook.rerender({ id: 'a', stamp: '2' });
  expect(asks).toHaveLength(3);
  await answer(asks[1], ['mine']);
  expect(list()).toEqual(['mine']);
});

it('never lets an older answer, or a failed older read, cover a newer one', async () => {
  const { asks, hook, list, failed } = setup();
  hook.rerender({ id: 'a', stamp: '2' });
  hook.rerender({ id: 'a', stamp: '3' });
  await answer(asks[2], ['new']);
  await answer(asks[0], ['old']);
  await act(async () => { asks[1].reject(new Error('x')); });
  expect(list()).toEqual(['new']);
  expect(failed()).toBe(false);
});

it('never shows a late answer for the task just left', async () => {
  const { asks, hook, list } = setup();
  hook.rerender({ id: 'b', stamp: '1' });
  await answer(asks[0], ['task a']);
  expect(list()).toBeNull();
  await answer(asks[1], ['task b']);
  expect(list()).toEqual(['task b']);
});
