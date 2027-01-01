// The ticket list and an edit made while a whole-list read is on the wire
// (12/31/2026 review): the older answer never takes the edit back. The real
// taskStore, so the second visit opens from the kept list as it does in the app.
import { it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, fireEvent, cleanup } from '@testing-library/react';

const h = vi.hoisted(() => ({ gets: [] }));
vi.mock('../api', () => ({ api: new Proxy({}, { get: (_, k) => {
  if (k === 'getTaskTickets') return () => new Promise((resolve, reject) => h.gets.push({ resolve, reject }));
  if (k === 'updateTaskTicket') return (id, b) => Promise.resolve({ id, subject: b.subject });
  if (k === 'undoTicketAssign') return (id) => Promise.resolve({ id, subject: 'Put back' });
  if (k === 'addTicketLink') return () => Promise.resolve({});
  if (k === 'getTasksDelta') return () => Promise.resolve({ tasks: [], deletedIds: [], serverTime: 't' });
  return () => Promise.resolve([]);
} }) }));
vi.mock('../lib/supabase', () => ({ supabase: null }));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ myEmail: 'neil@greensglobal.com' }) }));
vi.mock('../lib/useNameResolver', () => ({ useNameResolver: () => (e) => e }));
import { TasksProvider, useTasks } from './TasksContext';

function Probe() {
  const c = useTasks();
  return (
    <>
      <div data-testid="list">{c.tickets.map((t) => t.subject).join(',')}</div>
      <button onClick={() => c.updateTicket('a', { subject: 'Mine' })}>Save</button>
      <button onClick={() => c.addTicketLink('b', 'a', 'relates')}>Link</button>
      <button onClick={() => c.undoTicketAssign('a')}>Undo</button>
    </>
  );
}
const list = () => screen.getByTestId('list').textContent;
const flush = () => act(async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); });
const OLD = [{ id: 'a', subject: 'Old' }, { id: 'b', subject: 'Other' }];

beforeEach(async () => {
  h.gets.length = 0;
  const first = render(<TasksProvider><Probe /></TasksProvider>);
  await flush();
  h.gets.splice(0).forEach((g) => g.resolve(OLD));
  await flush();
  first.unmount();
  render(<TasksProvider><Probe /></TasksProvider>);   // the next visit: the kept list, with a read on its way
  await flush();
});
afterEach(cleanup);

it('an edit made before the opening read lands is kept, and the rest of the answer is taken', async () => {
  expect(list()).toBe('Old,Other');
  fireEvent.click(screen.getByText('Save'));
  await flush();
  h.gets[0].resolve([{ id: 'a', subject: 'Old' }, { id: 'b', subject: 'Other, changed' }]);
  await flush();
  expect(list()).toBe('Mine,Other, changed');
});

it('a failed opening read keeps what was held', async () => {
  h.gets[0].reject(new Error('offline'));
  await flush();
  expect(list()).toBe('Old,Other');
});

it('an edit made while a link\'s re-read is out is kept', async () => {
  h.gets.shift().resolve(OLD);
  await flush();
  fireEvent.click(screen.getByText('Link'));
  await flush();
  fireEvent.click(screen.getByText('Save'));
  await flush();
  h.gets[0].resolve([{ id: 'a', subject: 'Old' }, { id: 'b', subject: 'Linked' }]);
  await flush();
  expect(list()).toBe('Mine,Linked');
});

it('Undo on an assignment puts the server\'s row in the list', async () => {
  h.gets.shift().resolve(OLD);
  await flush();
  fireEvent.click(screen.getByText('Undo'));
  await flush();
  expect(list()).toBe('Put back,Other');
});
