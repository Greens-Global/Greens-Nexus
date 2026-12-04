import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

// The Dashboard header's punch (Neil, 12/04/2026): the punch itself, not a
// hand-off to the Time Clock. The hook is the shared punch flow - mocked
// here so the test is about what the header offers and what a tap does.
const hook = { current: null };
vi.mock('./essentials/usePunchClock.jsx', () => ({ usePunchClock: () => hook.current }));

import HeaderPunch from './HeaderPunch.jsx';
import { punchPlan, punchStatusLine, punchDuration, span } from './headerPunchModel.js';

const act = vi.fn();
const vmFor = (state, extra = {}) => ({
  state, exempt: state === 'exempt', todayMin: 372, since: null, lastOutLabel: 'Not clocked in today', track: null,
  actions: { out: [{ kind: 'in' }], in: [{ kind: 'out' }, { kind: 'break_start' }], break: [{ kind: 'break_end' }, { kind: 'out' }] }[state] || [],
  ...extra,
});
const useHook = (state, extra = {}, more = {}) => {
  hook.current = { status: {}, vm: vmFor(state, extra), now: new Date(), busy: '', busyLabel: () => null, note: null, act, modals: null, ...more };
};

beforeEach(() => { act.mockReset(); });

describe('punchPlan', () => {
  it('offers Clock In off the clock, Clock Out with a break working, End Break with Clock Out on a break', () => {
    expect(punchPlan(vmFor('out'))).toEqual({ main: 'in', side: null });
    expect(punchPlan(vmFor('in'))).toEqual({ main: 'out', side: 'break_start' });
    expect(punchPlan(vmFor('break'))).toEqual({ main: 'break_end', side: 'out' });
  });
  it('offers only what the server allows', () => {
    expect(punchPlan(vmFor('in', { actions: [{ kind: 'out' }] }))).toEqual({ main: 'out', side: null });
    expect(punchPlan(vmFor('unknown'))).toEqual({ main: null, side: null });
  });
});

describe('punchStatusLine', () => {
  it('says the hours worked as a length, never a bare time of day', () => {
    expect(punchStatusLine(vmFor('in'))).toBe('Working 6h 12m');
    expect(punchDuration(vmFor('in'))).toBe('6h 12m');
    expect(span(45)).toBe('45m');
    expect(span(61)).toBe('1h 01m');
  });
  it('counts the break from its start', () => {
    const now = new Date('2026-12-04T18:00:00');
    expect(punchStatusLine(vmFor('break', { since: new Date('2026-12-04T17:48:00') }), now)).toBe('On Break 12m');
  });
  it('carries no length off the clock', () => {
    expect(punchDuration(vmFor('out'))).toBe('');
  });
  it('says when the day ended, or that there was no shift', () => {
    expect(punchStatusLine(vmFor('out', { lastOutLabel: 'Last clocked out at 5:31 PM' }))).toBe('Out Since 5:31 PM');
    expect(punchStatusLine(vmFor('out'))).toBe('Not Clocked In');
  });
});

describe('HeaderPunch', () => {
  it('shows nothing for a person who is not time-tracked', () => {
    useHook('exempt');
    const { container } = render(<HeaderPunch />);
    expect(container.innerHTML).toBe('');
  });

  it('holds the button shape while the status loads, never a Clocked Out guess', () => {
    useHook('unknown', {}, { status: null });
    const { container } = render(<HeaderPunch />);
    expect(container.querySelector('.dk-punch.is-loading')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('clocks in on one tap, with no trip to the Time Clock', () => {
    const nav = vi.fn();
    window.addEventListener('nexus:navigate', nav);
    useHook('out');
    render(<HeaderPunch />);
    const btn = screen.getByRole('button', { name: /^Clock In/ });
    expect(btn.className).toContain('tone-go');
    fireEvent.click(btn);
    expect(act).toHaveBeenCalledWith('in');
    expect(nav).not.toHaveBeenCalled();
    window.removeEventListener('nexus:navigate', nav);
  });

  it('working: Clock Out with the hours, and Start Break beside it', () => {
    useHook('in');
    render(<HeaderPunch />);
    const out = screen.getByRole('button', { name: /^Clock Out/ });
    expect(out.textContent).toContain('6h 12m');
    expect(out.getAttribute('aria-label')).toContain('Working 6h 12m');
    expect(out.className).toContain('tone-stop');
    fireEvent.click(screen.getByRole('button', { name: 'Start Break' }));
    expect(act).toHaveBeenCalledWith('break_start');
    fireEvent.click(out);
    expect(act).toHaveBeenCalledWith('out');
  });

  it('on a break: End Break first, Clock Out beside it', () => {
    useHook('break');
    render(<HeaderPunch />);
    fireEvent.click(screen.getByRole('button', { name: /^End Break/ }));
    expect(act).toHaveBeenCalledWith('break_end');
    fireEvent.click(screen.getByRole('button', { name: 'Clock Out' }));
    expect(act).toHaveBeenCalledWith('out');
  });

  it('a second tap while a punch is on its way does nothing', () => {
    useHook('out', {}, { busy: 'in', busyLabel: (k) => (k === 'in' ? 'Recording…' : null) });
    render(<HeaderPunch />);
    const btn = screen.getByRole('button', { name: /Clock In/ });
    expect(btn.textContent).toContain('Recording…');
    fireEvent.click(btn);
    expect(act).not.toHaveBeenCalled();
  });

  it('says what the tap did, and reads a refusal out', () => {
    useHook('out', {}, { note: { ok: false, text: 'Punch failed.', short: 'Punch failed.' } });
    render(<HeaderPunch />);
    expect(screen.getByRole('alert').textContent).toBe('Punch failed.');
    expect(screen.getByRole('button', { name: /Clock In/ }).textContent).toContain('Punch failed.');
  });
});
