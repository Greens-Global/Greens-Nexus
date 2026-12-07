// What the Home Time Clock card offers and says (HomeTimeClock.jsx) - pure,
// so the rules are tested without the punch stack.
import { formatTime } from '../lib/datetime';

// The words on the buttons are the app's own (Neil, 12/04/2026: "be
// consistent punch in and punch out") - the Time Clock, the Punch tile and
// the left menu's clock say the same.
export { PUNCH_LABEL as WORD } from './essentials/usePunchClock.jsx';

// How long: "6h 12m" - a length that can never be read as a time of day
// (a bare "6:12" did; Neil, 11/14/2026).
export const span = (min) => {
  const m = Math.max(0, Math.floor(min || 0));
  return m >= 60 ? `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m` : `${m}m`;
};

// The number beside the state: hours worked on the clock, the break's own
// minutes on a break, nothing off the clock.
export function punchDuration(vm, now = new Date()) {
  if (vm.state === 'in') return span(vm.todayMin);
  if (vm.state === 'break') return span(vm.since ? (now - vm.since) / 60000 : 0);
  return '';
}

// The quiet line under the state: since when, and the day's hours where
// the state's own number is not already them.
export function punchDetail(vm) {
  const at = vm.since ? formatTime(vm.since) : '';
  if (vm.state === 'in') return at ? `Since ${at}` : '';
  if (vm.state === 'break') return [at && `Since ${at}`, vm.todayMin > 0 && `${span(vm.todayMin)} worked today`].filter(Boolean).join(' - ');
  if (vm.state !== 'out') return '';
  const last = (vm.lastOutLabel || '').startsWith('Last clocked out at ') ? `Since ${vm.lastOutLabel.slice(20)}` : vm.lastOutLabel;
  return [last, vm.todayMin > 0 && `${span(vm.todayMin)} today`].filter(Boolean).join(' - ');
}

// The buttons, left to right, by state: off the clock Punch In alone;
// working Start Break then Punch Out; on a break End Break (coming back is
// what the person is here for) then Punch Out. Only what the server allows
// (vm.actions) is ever offered.
export function punchButtons(vm) {
  const can = new Set((vm?.actions || []).map(a => a.kind));
  const order = { out: ['in'], in: ['break_start', 'out'], break: ['break_end', 'out'] }[vm?.state] || [];
  return order.filter(k => can.has(k));
}

// In and back from a break are green and solid, out is red, a break is
// amber (Neil, Oct 14 2026) - the colors of the Punch tile and the left menu.
export const TONE = { in: 'go', break_end: 'go', out: 'stop', break_start: 'pause' };
