// My Shifts on a phone (01/01/2027): at a dead spot it was an error, so a crew
// member could not see where they work - and an app left open overnight still
// showed the schedule from when it was opened.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { render, screen, waitFor, cleanup, act } from '@testing-library/react';

vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ myHomeZone: 'America/Los_Angeles' }) }));
vi.mock('../ui/dialog', () => ({ dialog: { confirm: vi.fn(), prompt: vi.fn(), alert: vi.fn() } }));
const answers = vi.hoisted(() => ({}));
vi.mock('../api', () => {
  const api = new Proxy({}, { get: (_, key) => (...args) => { const a = answers[key]; return typeof a === 'function' ? a(...args) : Promise.resolve(a === undefined ? null : a); } });
  return { api, default: api, getActAsSessionId: () => null };
});
const MyShifts = (await import('./MyShifts')).default;
const { _setIdentity } = await import('../lib/offline/identity');
const { _resetDb } = await import('../lib/offline/idb');

const DAY = '2026-11-18';
const week = (name) => ({ shift: null, timeoff: [], holidays: [], timeZone: 'America/Los_Angeles', teams: [],
  scheduled: [{ id: 's1', date: DAY, start: '08:00', end: '16:30', note: name, email: 'crew@x.com' }] });
const noAnswer = () => Promise.reject(Object.assign(new Error("Can't reach Nexus"), { isNetworkError: true }));
const asked = vi.fn();
const seen = (text) => waitFor(() => expect(document.body.textContent).toContain(text));

beforeEach(() => {
  for (const k of Object.keys(answers)) delete answers[k];
  Object.assign(answers, { timeSchedActuals: { cells: {} }, timeMyConfirmations: { pending: [] }, weatherCallMine: { calls: [] },
    shiftRequestsMine: { mine: [], incoming: [], openShifts: [], teammates: [], settings: {} }, availabilityMine: { days: [] }, getPeopleDirectory: [], getRolesDirectory: [] });
  globalThis.indexedDB = new IDBFactory(); _resetDb();
  _setIdentity({ email: 'crew@x.com' });
  asked.mockReset();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-17T18:00:00Z'));
});
afterEach(() => { cleanup(); vi.useRealTimers(); _setIdentity(undefined); });

describe('MyShifts on the phone', () => {
  it('with no signal shows the week this phone saved, and says so', async () => {
    answers.timeMySchedule = week('Gate Motor Repair');
    const first = render(<MyShifts />);
    await seen('Gate Motor Repair');
    first.unmount();
    await new Promise((r) => setTimeout(r, 40));
    answers.timeMySchedule = noAnswer;
    render(<MyShifts />);
    await seen('Gate Motor Repair');
    expect(screen.getByText(/Opened from this phone \(saved 11\/17\/2026/)).toBeTruthy();
    expect(screen.queryByText(/could not be loaded/)).toBeNull();
  });

  it('coming back to the app reads the week again, without blanking it', async () => {
    answers.timeMySchedule = week('Yard Crew');
    render(<MyShifts />);
    await seen('Yard Crew');
    answers.timeMySchedule = (...a) => { asked(...a); return Promise.resolve(week('Roof Crew')); };
    vi.setSystemTime(new Date('2026-11-17T18:10:00Z'));
    act(() => { window.dispatchEvent(new Event('pageshow')); });
    expect(document.body.textContent).toContain('Yard Crew');
    await seen('Roof Crew');
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it('moves on to the new week when the app slept past it', async () => {
    answers.timeMySchedule = (...a) => { asked(...a); return Promise.resolve(week('Yard Crew')); };
    render(<MyShifts />);
    await seen('Yard Crew');
    const was = asked.mock.calls.at(-1)[0];
    vi.setSystemTime(new Date('2026-11-24T18:00:00Z'));
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await waitFor(() => expect(asked.mock.calls.at(-1)[0]).not.toBe(was));
    expect(asked.mock.calls.at(-1)[0]).toBe('2026-11-23');
  });
});
