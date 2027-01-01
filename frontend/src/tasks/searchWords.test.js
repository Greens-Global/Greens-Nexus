// A search reads a description's words, not its HTML (01/01/2027): "storage"
// found every task with a picture, because the picture's address has it.
import { it, expect, vi } from 'vitest';
import { matchesFilter, EMPTY_FILTER } from './lib';

const task = {
  id: 't', title: 'Call the plumber', code: 'TASK-147', tags: ['Roof'],
  description: '<p>Leak by the <strong>nor</strong>th door &amp; stairs</p><ul><li>Unit A</li><li>12</li></ul><img src="https://x/files/view?u=https%3A%2F%2Fq%2Fstorage%2Fv1%2Fobject%2Fpublic%2Ftask-files%2F1.png"><a href="https://vendor.example/portal">the quote</a>',
};
const finds = (search, t = task) => matchesFilter(t, { ...EMPTY_FILTER, search });

it('does not match markup or addresses', () => {
  for (const q of ['storage', 'public', 'task-files', 'img', 'strong', 'href', 'vendor.example', 'amp;']) expect([q, finds(q)]).toEqual([q, false]);
});
it('matches the words, across bold and entities, and keeps lines apart', () => {
  for (const q of ['north door & stairs', 'The Quote', 'unit a', 'plumber', 'task-147', 'roof']) expect([q, finds(q)]).toEqual([q, true]);
  expect(finds('a12')).toBe(false);
  expect(finds('5 < 6', { title: 'x', description: 'is 5 < 6' })).toBe(true);
});
it('works a row out once, however many keys are pressed, and again for a changed row', () => {
  const read = vi.fn(() => '<p>gate</p>');
  const row = { title: 'x', get description() { return read(); } };
  for (const q of ['g', 'ga', 'gat', 'gate']) expect(finds(q, row)).toBe(true);
  expect(read).toHaveBeenCalledTimes(1);
  expect(finds('fence', { ...row, description: '<p>fence</p>' })).toBe(true);
});
