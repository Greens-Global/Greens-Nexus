// What the Dashboard header's punch offers and says (HeaderPunch.jsx) -
// pure, so the rules are tested without the punch stack.

// The words on the buttons - Neil's "clock in and clock out".
export const WORD = { in: 'Clock In', out: 'Clock Out', break_start: 'Start Break', break_end: 'End Break' };

// How long: "6h 12m" - a length that can never be read as a time of day
// (a bare "6:12" did; Neil, 11/14/2026), and short enough to ride on the
// button itself, so the header grows no taller (Neil, 12/04/2026).
export const span = (min) => {
  const m = Math.max(0, Math.floor(min || 0));
  return m >= 60 ? `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m` : `${m}m`;
};

// The day so far, as the button carries it: hours worked while on the
// clock, the break's own minutes on a break, nothing off the clock (the
// green Clock In says it all).
export function punchDuration(vm, now = new Date()) {
  if (vm.state === 'in') return span(vm.todayMin);
  if (vm.state === 'break') return span(vm.since ? (now - vm.since) / 60000 : 0);
  return '';
}

// The same in words, for a screen reader and for Option B's state line.
export function punchStatusLine(vm, now = new Date()) {
  if (vm.state === 'in') return `Working ${span(vm.todayMin)}`;
  if (vm.state === 'break') return `On Break ${punchDuration(vm, now)}`;
  if (vm.lastOutLabel?.startsWith('Last clocked out at ')) return `Out Since ${vm.lastOutLabel.slice(20)}`;
  return 'Not Clocked In';
}

// The main punch and the one beside it, by state: off the clock Clock In
// alone; working Clock Out, with Start Break beside; on a break End Break
// (coming back is what the person is here for), with Clock Out beside.
// Only what the server allows (vm.actions) is ever offered.
export function punchPlan(vm) {
  const can = new Set((vm?.actions || []).map(a => a.kind));
  if (vm?.state === 'out') return { main: can.has('in') ? 'in' : null, side: null };
  if (vm?.state === 'in') return { main: can.has('out') ? 'out' : null, side: can.has('break_start') ? 'break_start' : null };
  if (vm?.state === 'break') return { main: can.has('break_end') ? 'break_end' : null, side: can.has('out') ? 'out' : null };
  return { main: null, side: null };
}

// In and back from a break are green, out is red (Neil, Oct 14 2026), a
// break is amber - the same colors as the Punch tile and the left menu.
export const TONE = { in: 'go', break_end: 'go', out: 'stop', break_start: 'pause' };
