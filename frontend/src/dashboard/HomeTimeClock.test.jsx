import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';

// The Time Clock card on Home (Neil, 12/04/2026): the punch itself, not a
// hand-off to the Time Clock. The hook is the shared punch flow - mocked
// here so the test is about what the card offers and what a tap does.
const hook = vi.hoisted(() => ({ current: null }));
const role = vi.hoisted(() => ({ timeTrackingExempt: null }));
vi.mock('./essentials/usePunchClock.jsx', () => ({
  usePunchClock: () => hook.current,
  PUNCH_LABEL: { in: 'Punch In', out: 'Punch Out', break_start: 'Start Break', break_end: 'End Break' },
}));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ timeTrackingExempt: role.timeTrackingExempt }) }));

import HomeTimeClock from './HomeTimeClock.jsx';
import { punchButtons, punchDetail, punchDuration, span } from './homeTimeClockModel.js';
import { timeclockSurfaceClaimed } from '../lib/timeclockStore';

const act = vi.fn();
const LABEL = { in: 'Clocked In', break: 'On Break', out: 'Clocked Out', exempt: 'Time Tracking Not Required', unknown: '' };
const vmFor = (state, extra = {}) => ({
  state, stateLabel: LABEL[state], exempt: state === 'exempt', todayMin: 372, since: null, lastOutLabel: 'Not clocked in today', track: null,
  actions: { out: [{ kind: 'in' }], in: [{ kind: 'out' }, { kind: 'break_start' }], break: [{ kind: 'break_end' }, { kind: 'out' }] }[state] || [],
  ...extra,
});
const useHook = (state, extra = {}, more = {}) => {
  hook.current = { status: {}, vm: vmFor(state, extra), now: new Date(), busy: '', busyLabel: () => null, note: null, act, modals: null, ...more };
};

beforeEach(() => { act.mockReset(); role.timeTrackingExempt = null; });
afterEach(cleanup);

describe('the card model', () => {
  it('Punch In off the clock; Start Break then Punch Out working; End Break then Punch Out on a break', () => {
    expect(punchButtons(vmFor('out'))).toEqual(['in']);
    expect(punchButtons(vmFor('in'))).toEqual(['break_start', 'out']);
    expect(punchButtons(vmFor('break'))).toEqual(['break_end', 'out']);
  });
  it('offers only what the server allows', () => {
    expect(punchButtons(vmFor('in', { actions: [{ kind: 'out' }] }))).toEqual(['out']);
    expect(punchButtons(vmFor('unknown'))).toEqual([]);
  });
  it('says hours as a length, never a bare time of day', () => {
    expect(punchDuration(vmFor('in'))).toBe('6h 12m');
    expect(span(45)).toBe('45m');
    expect(span(61)).toBe('1h 01m');
    expect(punchDuration(vmFor('out'))).toBe('');
  });
  it('counts a break from its start', () => {
    const now = new Date('2026-12-04T18:00:00');
    expect(punchDuration(vmFor('break', { since: new Date('2026-12-04T17:48:00') }), now)).toBe('12m');
  });
  it('the line under the state: since when, and the day so far', () => {
    expect(punchDetail(vmFor('in', { since: new Date('2026-12-04T12:27:00') }))).toBe('Since 12:27 PM');
    expect(punchDetail(vmFor('break', { since: new Date('2026-12-04T18:27:00'), todayMin: 238 }))).toBe('Since 6:27 PM - 3h 58m worked today');
    expect(punchDetail(vmFor('out', { lastOutLabel: 'Last clocked out at 5:31 PM', todayMin: 492 }))).toBe('Since 5:31 PM - 8h 12m today');
    expect(punchDetail(vmFor('out', { todayMin: 0 }))).toBe('Not clocked in today');
  });
});

describe('<HomeTimeClock />', () => {
  it('shows nothing for a person who is not time-tracked', () => {
    useHook('exempt');
    expect(render(<HomeTimeClock />).container.innerHTML).toBe('');
  });

  it('remembered exempt: nothing while the status loads, never a flash of the card', () => {
    role.timeTrackingExempt = true;
    useHook('unknown', {}, { status: null });
    expect(render(<HomeTimeClock />).container.innerHTML).toBe('');
  });

  it('holds the card shape while the status loads, never a Clocked Out guess', () => {
    useHook('unknown', {}, { status: null });
    const { container } = render(<HomeTimeClock />);
    expect(container.querySelectorAll('.nx-skel').length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: /Punch/ })).toBeNull();
  });

  it('a status that did not load says so and keeps the way to the Time Clock', () => {
    useHook('unknown', {}, { status: { error: true } });
    render(<HomeTimeClock />);
    expect(screen.getByRole('alert').textContent).toMatch(/Couldn't load your time clock/);
    expect(screen.getByRole('button', { name: /Open Time Clock/ })).toBeTruthy();
  });

  it('punches in on one tap, with no trip to the Time Clock', () => {
    const nav = vi.fn();
    window.addEventListener('nexus:navigate', nav);
    useHook('out');
    render(<HomeTimeClock />);
    expect(screen.getByText('Clocked Out')).toBeTruthy();
    const btn = screen.getByRole('button', { name: 'Punch In' });
    expect(btn.className).toContain('tone-go');
    fireEvent.click(btn);
    expect(act).toHaveBeenCalledWith('in');
    expect(nav).not.toHaveBeenCalled();
    window.removeEventListener('nexus:navigate', nav);
  });

  it('working: the hours beside the state, Start Break and Punch Out', () => {
    useHook('in');
    render(<HomeTimeClock />);
    expect(screen.getByText('6h 12m')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Start Break' }));
    expect(act).toHaveBeenCalledWith('break_start');
    const out = screen.getByRole('button', { name: 'Punch Out' });
    expect(out.className).toContain('tone-stop');
    fireEvent.click(out);
    expect(act).toHaveBeenCalledWith('out');
  });

  it('on a break: End Break first, Punch Out beside it', () => {
    useHook('break');
    render(<HomeTimeClock />);
    const [first, second] = screen.getAllByRole('button', { name: /Break|Punch/ });
    expect(first.textContent).toBe('End Break');
    expect(second.textContent).toBe('Punch Out');
    fireEvent.click(first);
    expect(act).toHaveBeenCalledWith('break_end');
  });

  it('Open Time Clock still goes to the module', () => {
    const nav = vi.fn();
    window.addEventListener('nexus:navigate', nav);
    useHook('out');
    render(<HomeTimeClock />);
    fireEvent.click(screen.getByRole('button', { name: /Open Time Clock/ }));
    expect(nav.mock.calls[0][0].detail).toEqual({ view: 'timeclock' });
    window.removeEventListener('nexus:navigate', nav);
  });

  it('a second tap while a punch is on its way does nothing', () => {
    useHook('out', {}, { busy: 'in', busyLabel: (k) => (k === 'in' ? 'Recording…' : null) });
    render(<HomeTimeClock />);
    const btn = screen.getByRole('button', { name: /Recording/ });
    fireEvent.click(btn);
    expect(act).not.toHaveBeenCalled();
  });

  it('says what the tap did, and reads a refusal out', () => {
    useHook('out', {}, { note: { ok: false, text: 'Punch failed.' } });
    render(<HomeTimeClock />);
    expect(screen.getByRole('alert').textContent).toBe('Punch failed.');
  });

  it('while on screen the floating timer steps aside; it comes back when the card goes', () => {
    useHook('in');
    const { unmount } = render(<HomeTimeClock />);
    expect(timeclockSurfaceClaimed()).toBe(true);
    unmount();
    expect(timeclockSurfaceClaimed()).toBe(false);
  });
});
