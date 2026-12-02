import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

const calls = vi.hoisted(() => []);
const answer = vi.hoisted(() => ({ fail: '' }));
vi.mock('../api', () => ({ api: { timeHistoryLoad: (b) => {
  calls.push(b);
  return answer.fail === b.person.key ? Promise.reject(new Error('The times overlap.'))
    : Promise.resolve({ created: true, restored: false, days: 2, minutes: 605, skipped: [] });
} } }));
import TimeHistoryLoad from './TimeHistoryLoad';

const FILE = { people: ['a.one', 'b.two'].map((key) => ({ name: key, person: { key }, days: [{ date: '2019-01-01' }] })) };
const open = async (text = JSON.stringify(FILE)) => {
  render(<TimeHistoryLoad />);
  fireEvent.click(screen.getByRole('button', { name: /SwipeClock History/ }));
  fireEvent.change(screen.getByLabelText('History file'), { target: { files: [{ text: () => Promise.resolve(text) }] } });
};
beforeEach(() => { calls.length = 0; answer.fail = ''; });
afterEach(cleanup);

describe('SwipeClock History', () => {
  it('checks everyone first and writes nothing', async () => {
    await open();
    fireEvent.click(await screen.findByRole('button', { name: 'Check First' }));
    await screen.findByText(/Nothing was written/);
    expect(calls.map((c) => c.dry_run)).toEqual([true, true]);
    expect(screen.getByRole('status').textContent).toContain('2 new people');
    expect(screen.getByRole('status').textContent).toContain('20:10 hours');
  });

  it('does not load before a clean check', async () => {
    await open();
    expect((await screen.findByRole('button', { name: /Load Into Nexus/ })).disabled).toBe(true);
    answer.fail = 'b.two';
    fireEvent.click(screen.getByRole('button', { name: 'Check First' }));
    await screen.findByText(/The times overlap/);
    await waitFor(() => expect(screen.getByRole('button', { name: /Load Into Nexus/ }).disabled).toBe(true));
  });

  it('refuses a file that is not one', async () => {
    await open('[]');
    expect((await screen.findByRole('alert')).textContent).toContain('not a SwipeClock history file');
  });
});
