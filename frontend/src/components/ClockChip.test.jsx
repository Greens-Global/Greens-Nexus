import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, within, act } from '@testing-library/react';
import ClockChip from './ClockChip';

// The time clock chip (Oct 14 2026): a dial and a transport used by the
// sidebar and the phone sheet. The transport holds only what you can press
// (Neil, 11/03/2026): off the clock Play (Punch In), working Pause and Stop,
// on a break Play (End Break) and Stop. The rest stay mounted but gone -
// inert, so a screen reader and the Tab key never meet them.

afterEach(cleanup);

const actions = () => ({ punchIn: vi.fn(), toggleBreak: vi.fn(), punchOut: vi.fn(), startCapture: vi.fn(), stopCapture: vi.fn(), openClock: vi.fn() });
const working = (extra = {}) => ({ state: 'in', timer: '2:10', todayMin: 130, sinceLabel: 'since 7:52 AM', lost: null, note: '', busy: false, breakBusy: false, capture: null, actions: actions(), ...extra });
const btn = (name) => screen.getByRole('button', { name });
// The transport's pressable buttons, in order (the gone ones are aria-hidden).
const shown = (container) => [...container.querySelectorAll('.sbtr-slot:not(.is-gone) .sbtr-btn')].map((b) => b.getAttribute('aria-label'));

describe('ClockChip', () => {
  it('draws nothing without a known state', () => {
    expect(render(<ClockChip vm={{ state: 'unknown' }} />).container.innerHTML).toBe('');
    expect(render(<ClockChip vm={null} />).container.innerHTML).toBe('');
  });

  it('clocked in: only Pause and Stop; Pause starts a break, Stop punches out; the dial is green', () => {
    const vm = working();
    const { container } = render(<ClockChip vm={vm} />);
    expect(screen.getByText('Clocked In', { selector: '.sbclock-state' })).toBeTruthy();
    expect(screen.getByText('2:10')).toBeTruthy();
    expect(container.querySelector('.sbring--in .sbring-arc')).toBeTruthy();
    expect(container.querySelector('.sbring-ticks line')).toBeTruthy();
    expect(shown(container)).toEqual(['Start Break', 'Punch Out']);
    expect(screen.queryByRole('button', { name: 'Punch In' })).toBeNull();          // Play is gone, not just dim
    const gone = container.querySelector('.sbtr-slot.is-gone');
    expect(gone.hasAttribute('inert')).toBe(true);
    expect(gone.getAttribute('aria-hidden')).toBe('true');
    fireEvent.click(btn('Start Break'));
    expect(vm.actions.toggleBreak).toHaveBeenCalledTimes(1);
    fireEvent.click(btn('Punch Out'));
    expect(vm.actions.punchOut).toHaveBeenCalledTimes(1);
    fireEvent.click(container.querySelector('.sbclock-head'));
    expect(vm.actions.openClock).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.sbtr-lit')).toBeNull();                       // the dial says where you are
  });

  it('on break: Play is End Break and Stop stays; Pause is gone; amber dial', () => {
    const vm = working({ state: 'break', timer: '0:14' });
    const { container } = render(<ClockChip vm={vm} />);
    expect(container.querySelector('.sbclock--break .sbring--break')).toBeTruthy();
    expect(shown(container)).toEqual(['End Break', 'Punch Out']);
    expect(btn('End Break').classList.contains('is-next')).toBe(true);
    fireEvent.click(btn('End Break'));
    expect(vm.actions.toggleBreak).toHaveBeenCalledTimes(1);
  });

  it('off the clock: a red dial and Play (Punch In) alone', () => {
    const vm = { state: 'out', sinceLabel: 'Last clocked out at 4:30 PM', busy: false, actions: { punchIn: vi.fn(), openClock: vi.fn() } };
    const { container } = render(<ClockChip vm={vm} />);
    expect(screen.getByText('Clocked Out', { selector: '.sbclock-state' })).toBeTruthy();
    expect(container.querySelector('.sbring--out')).toBeTruthy();
    expect(shown(container)).toEqual(['Punch In']);
    fireEvent.click(btn('Punch In'));
    expect(vm.actions.punchIn).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Start Break' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Punch Out' })).toBeNull();
    expect(screen.queryByText('2:10')).toBeNull();
  });

  it('a state change keeps every slot mounted, so a leaving button animates away', () => {
    const { container, rerender } = render(<ClockChip vm={working()} variant="rail" />);
    const slots = [...container.querySelectorAll('.sbtr-slot')];
    expect(slots).toHaveLength(3);
    rerender(<ClockChip vm={working({ state: 'break', timer: '0:00' })} variant="rail" />);
    expect([...container.querySelectorAll('.sbtr-slot')]).toEqual(slots);          // same nodes, only the class moved
    expect(slots.map((n) => n.classList.contains('is-gone'))).toEqual([false, true, false]);
    expect(shown(container)).toEqual(['End Break', 'Punch Out']);
  });

  // Each accepted punch has its own flourish, drawn in a layer on the page
  // (outside the chip) so it can travel right, clear of the tooltip.
  const fx = () => document.querySelector('[data-flourish]')?.getAttribute('data-flourish') || '';
  it('a break starting lifts the coffee cup with steam; nothing on first paint', () => {
    const { container, rerender } = render(<ClockChip vm={working()} />);
    expect(fx()).toBe('');
    rerender(<ClockChip vm={working({ state: 'break', timer: '0:00' })} />);
    expect(fx()).toBe('coffee');
    expect(document.querySelectorAll('.sbfx-steam path')).toHaveLength(3);
    expect(container.querySelector('[data-flourish]')).toBeNull();          // not inside the chip
  });

  it('a flourish clears itself once it has played', () => {
    vi.useFakeTimers();
    try {
      const { rerender } = render(<ClockChip vm={working()} />);
      rerender(<ClockChip vm={working({ state: 'break', timer: '0:00' })} />);
      expect(fx()).toBe('coffee');
      act(() => { vi.advanceTimersByTime(2700); });
      expect(fx()).toBe('');
    } finally { vi.useRealTimers(); }
  });

  it('End Break draws a check and sweeps the dial', () => {
    const { container, rerender } = render(<ClockChip vm={working({ state: 'break', timer: '0:00' })} />);
    rerender(<ClockChip vm={working()} />);
    expect(fx()).toBe('check');
    expect(document.querySelector('.sbfx-check [data-fx=tick]')).toBeTruthy();
    expect(container.querySelector('.sbring-sweep')).toBeTruthy();
  });

  it('Punch In bursts stars and sweeps; Punch Out fans stars, from either working state', () => {
    const { container, rerender } = render(<ClockChip vm={working({ state: 'out' })} />);
    rerender(<ClockChip vm={working()} />);
    expect(fx()).toBe('in');
    expect(document.querySelectorAll('.sbfx-star')).toHaveLength(6);
    expect(container.querySelector('.sbring-sweep')).toBeTruthy();
    rerender(<ClockChip vm={working({ state: 'out' })} />);
    expect(fx()).toBe('out');
    rerender(<ClockChip vm={working()} />);
    rerender(<ClockChip vm={working({ state: 'break' })} />);
    rerender(<ClockChip vm={working({ state: 'out' })} />);
    expect(fx()).toBe('out');
  });

  it('tooltips name the action, nothing more (Neil, Oct 14 2026)', () => {
    vi.useFakeTimers();
    try {
      render(<ClockChip vm={working()} />);
      const tipFor = (name) => {
        fireEvent.pointerEnter(btn(name));
        act(() => { vi.advanceTimersByTime(300); });
        const t = screen.getByRole('tooltip');
        const out = [t.querySelector('.navtip-label').textContent, t.querySelector('.navtip-detail')?.textContent || ''];
        fireEvent.pointerLeave(btn(name));
        act(() => { vi.advanceTimersByTime(5000); });
        return out;
      };
      expect(tipFor('Start Break')).toEqual(['Start Break', '']);
      expect(tipFor('Punch Out')).toEqual(['Punch Out', '']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows the engine\'s note (a declined screen share) as its own line under the head', () => {
    render(<ClockChip vm={working({ note: 'Share your screen to end your break - choose a screen when your browser asks, then tap again.' })} />);
    expect(screen.getByRole('status').textContent).toMatch(/Share your screen/);
    expect(screen.getByText('since 7:52 AM')).toBeTruthy();
  });

  // 01/01/2027: Stop read "Retry Punch Out" whatever was saved, and clocked people out.
  it('a parked punch: its line and a Retry that names it and sends only that; Punch Out stays Punch Out', () => {
    const lost = { text: 'Your break end at 12:30 PM is saved on this phone.', retry: 'Retry End Break' };
    for (const variant of ['wide', 'rail']) {
      const vm = working({ lost, state: 'break' });
      vm.actions.retry = vi.fn();
      const { container, unmount } = render(<ClockChip vm={vm} variant={variant} />);
      expect(container.textContent).toMatch(/is saved on this phone/);
      expect(container.querySelector('.sbring-alert')).toBeTruthy();
      fireEvent.click(btn('Retry End Break'));
      expect(vm.actions.retry).toHaveBeenCalledTimes(1);
      expect(vm.actions.punchOut).not.toHaveBeenCalled();
      expect(btn('Punch Out')).toBeTruthy();
      unmount();
    }
  });

  it('says quietly when it is the copy saved on this phone', () => {
    render(<ClockChip vm={working({ saved: 'Opened from this phone (saved 01/01/2027, 7:02 AM).' })} />);
    expect(screen.getByRole('status').textContent).toBe('Opened from this phone (saved 01/01/2027, 7:02 AM).');
  });

  it('folded rail: the dial opens the clock and the transport works without expanding', () => {
    const vm = working();
    const { container } = render(<ClockChip vm={vm} variant="rail" />);
    fireEvent.click(screen.getByRole('button', { name: /Clocked In · 2:10/ }));
    expect(vm.actions.openClock).toHaveBeenCalledTimes(1);
    fireEvent.click(btn('Start Break'));
    expect(vm.actions.toggleBreak).toHaveBeenCalledTimes(1);
    fireEvent.click(btn('Punch Out'));
    expect(vm.actions.punchOut).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.sbclock-rail .sbtr')).toBeTruthy();
  });

  it('a dropped share in the rail: the dial carries the alert, a red share circle opens the picker, the dial still opens the clock', () => {
    const vm = working({ capture: { screens: 0, paused: false, needed: true } });
    const { container } = render(<ClockChip vm={vm} variant="rail" />);
    expect(container.querySelector('.sbring-alert')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Share your screen again' }));
    expect(vm.actions.startCapture).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: /Screen sharing stopped/ }));
    expect(vm.actions.openClock).toHaveBeenCalledTimes(1);
    // The rail uses the same tooltip as the open sidebar now - drawn on the
    // page, so the folded sidebar cannot clip it - never the browser's own.
    expect(container.querySelector('[title]')).toBeNull();
  });

  it('onAfterAction fires once the punch resolved, and not when the engine blocked it', async () => {
    const vm = working();
    vm.actions.punchOut = vi.fn(async () => true);
    const after = vi.fn();
    render(<ClockChip vm={vm} onAfterAction={after} />);
    fireEvent.click(btn('Punch Out'));
    await vi.waitFor(() => expect(after).toHaveBeenCalledTimes(1));
    cleanup();
    const vm2 = working();
    vm2.actions.toggleBreak = vi.fn(async () => false);                    // a declined screen share
    const after2 = vi.fn();
    render(<ClockChip vm={vm2} onAfterAction={after2} />);
    fireEvent.click(btn('Start Break'));
    await new Promise((res) => setTimeout(res, 0));
    expect(after2).not.toHaveBeenCalled();
  });

  it('monitoring icons: share / stop, another screen, paused', () => {
    const vm = working({ capture: { screens: 0, paused: false, needed: true } });
    const r = render(<ClockChip vm={vm} />);
    const mon = screen.getByRole('group', { name: 'Screen capture' });
    fireEvent.click(within(mon).getByRole('button', { name: /Screen sharing stopped/ }));
    expect(vm.actions.startCapture).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status').textContent).toMatch(/Screen sharing stopped/);
    r.unmount();
    const vm1 = working({ capture: { screens: 2, paused: false, needed: false } });
    const r1 = render(<ClockChip vm={vm1} />);
    fireEvent.click(btn('Capture another screen'));
    expect(vm1.actions.startCapture).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: /Recording - stop capture/ }));
    expect(vm1.actions.stopCapture).toHaveBeenCalledTimes(1);
    r1.unmount();
    render(<ClockChip vm={working({ state: 'break', timer: '0:03', capture: { screens: 1, paused: true, needed: false } })} />);
    expect(screen.getByRole('button', { name: /Capture paused/ })).toBeTruthy();
  });

  it('the dial fills toward today\'s shift, with a tick per hour of it; 8h without a shift', () => {
    const { container, rerender } = render(<ClockChip vm={working({ todayMin: 120, targetMin: 240 })} />);
    expect(container.querySelectorAll('.sbring-ticks line').length).toBe(4);
    const arc = container.querySelector('.sbring-arc');
    const c = Number(arc.getAttribute('stroke-dasharray'));
    expect(Number(arc.getAttribute('stroke-dashoffset'))).toBeCloseTo(c / 2, 2);          // half of a 4h shift
    rerender(<ClockChip vm={working({ todayMin: 120 })} />);
    expect(container.querySelectorAll('.sbring-ticks line').length).toBe(8);
    expect(Number(container.querySelector('.sbring-arc').getAttribute('stroke-dashoffset'))).toBeCloseTo(c * 0.75, 2);   // a quarter of 8h
  });

  it('a second, unshared screen is flagged like a dropped share, and the row reads Recording', () => {
    const vm = working({ capture: { screens: 1, expected: 2, paused: false, needed: false, missing: true } });
    const { container } = render(<ClockChip vm={vm} />);
    const line = screen.getByRole('status');
    expect(line.textContent).toMatch(/Second screen not shared/);
    fireEvent.click(line);                                                    // the line itself opens the picker
    expect(vm.actions.startCapture).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.sbclock-mon-label').textContent).toBe('Recording1 of 2');
    expect(container.querySelector('.sbclock-mon-add.is-needed')).toBeTruthy();
    cleanup();
    render(<ClockChip vm={working({ capture: { screens: 1, expected: 1, paused: false, needed: false, missing: false } })} />);
    expect(screen.queryByRole('status')).toBeNull();
    expect(document.querySelector('.sbclock-mon-label').textContent).toBe('Recording1 screen');
  });

  it('leaving: the arc drains to zero and the chip is inert', () => {
    const { container } = render(<ClockChip vm={working()} leaving />);
    expect(container.querySelector('.sbclock.is-leaving')).toBeTruthy();
    const arc = container.querySelector('.sbring-arc');
    expect(Number(arc.getAttribute('stroke-dashoffset'))).toBeCloseTo(Number(arc.getAttribute('stroke-dasharray')), 3);
  });
});
