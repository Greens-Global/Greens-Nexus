import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

// Edit Breaks (Neil, 12/23/2026): a break's times CHANGE - the old form could
// only add a second punch beside it, which the card hid.
const api = {
  timeSetShiftBreaks: vi.fn(), timeAskShiftBreaks: vi.fn(),
};
vi.mock('../../api', () => ({ api, default: api }));
const BreakEditor = (await import('./BreakEditor')).default;
const { inputToUtcTz } = await import('../../lib/displayTz');
const { shiftBreaks, shiftsWithAsks, straysToShow, typedInShift, newBreakAt, breakWindow } = await import('../../lib/shiftBreaks');

const D = '2026-12-22';
const u = (hhmm, day = D) => inputToUtcTz(`${day}T${hhmm}`);
const seg = { in: u('06:00'), inId: 'in1', out: u('14:30'), outId: 'out1', breaks: [{ start: u('12:00'), end: u('12:30'), min: 30, startId: 'bs', endId: 'be' }] };
const meta = { in1: { kind: 'in', at: seg.in }, bs: { kind: 'break_start', at: u('12:00') }, be: { kind: 'break_end', at: u('12:30') }, out1: { kind: 'out', at: seg.out } };

beforeEach(() => { Object.values(api).forEach((f) => f.mockReset().mockResolvedValue({ id: 'r1' })); });
const open = (props = {}) => {
  const onDone = vi.fn();
  render(<BreakEditor date={D} shifts={[seg]} punchMeta={meta} name="Dana Cole" onDone={onDone} onClose={() => {}} toastOk={() => {}} {...props} />);
  return { onDone };
};
const row = (n) => within(screen.getByRole('group', { name: `Break ${n}` }));
const type = (n, label, v) => { const box = row(n).getByLabelText(label); fireEvent.change(box, { target: { value: v } }); fireEvent.blur(box); };
const save = (name = 'Save Breaks') => fireEvent.click(screen.getByRole('button', { name }));

describe('Edit Breaks', () => {
  it('opens on the break as it is and moves it: the same two punches, one save', async () => {
    const { onDone } = open();
    expect(row(1).getByLabelText('Break Start').value).toBe('12:00 PM');
    type(1, 'Break Start', '11'); type(1, 'Break End', '1130a');
    expect(row(1).getByLabelText('Break Start').value).toBe('11:00 AM');
    expect(document.querySelector('[data-break-total]').textContent).toContain('8h 30m on the clock, 30 min on break - 8h 00m worked');
    save();
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(api.timeSetShiftBreaks.mock.calls).toEqual([['in1', { note: '', out_id: 'out1', seen: ['bs', 'be'], breaks: [{ start: u('11:00'), end: u('11:30'), start_id: 'bs', end_id: 'be' }] }]]);
  });

  it('removes a break on its row, with a way back, and saves none', async () => {
    const { onDone } = open();
    fireEvent.click(screen.getByRole('button', { name: 'Remove break 1' }));
    expect(screen.getByText(/comes off when you save/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Put Back' }));
    expect(row(1).getByLabelText('Break End').value).toBe('12:30 PM');
    fireEvent.click(screen.getByRole('button', { name: 'Remove break 1' }));
    save();
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(api.timeSetShiftBreaks).toHaveBeenCalledWith('in1', { note: '', out_id: 'out1', seen: ['bs', 'be'], breaks: [] });
  });

  it('a break end with no start is a row that asks for its start, or comes off - never on its own', async () => {
    const left = { in1: meta.in1, x: { kind: 'break_end', at: u('11:30') }, out1: meta.out1 };
    const { onDone } = open({ shifts: [{ ...seg, breaks: [] }], punchMeta: left });
    expect(row(1).getByText(/This break has no start, so it does not count/)).toBeTruthy();
    expect(row(1).getByLabelText('Break End').value).toBe('11:30 AM');
    save();
    expect(api.timeSetShiftBreaks).not.toHaveBeenCalled();
    type(1, 'Break Start', '11');
    save();
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(api.timeSetShiftBreaks.mock.calls[0][1].breaks).toEqual([{ start: u('11:00'), end: u('11:30'), start_id: '', end_id: 'x' }]);
  });

  it('an employee whose break start never recorded asks for the start alone', async () => {
    const left = { in1: meta.in1, x: { kind: 'break_end', at: u('12:30') }, out1: meta.out1 };
    const { onDone } = open({ self: true, shifts: [{ ...seg, breaks: [] }], punchMeta: left });
    type(1, 'Break Start', '12');
    fireEvent.click(screen.getByRole('button', { name: "It didn't record" }));
    save('Send Request');
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(api.timeAskShiftBreaks.mock.calls).toEqual([['in1', { note: "It didn't record", confirm_long: false, out_id: 'out1', seen: ['x'],
      breaks: [{ start: u('12:00'), end: u('12:30'), start_id: '', end_id: 'x' }] }]]);
  });

  it('names a second start that never counted; saving takes it off', async () => {
    const left = { ...meta, y: { kind: 'break_start', at: u('12:10') } };
    const { onDone } = open({ punchMeta: left });
    expect(document.querySelector('[data-break-strays]').textContent).toContain('a break start at 12:10 PM. Saving takes it off.');
    save();
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(api.timeSetShiftBreaks.mock.calls[0][1].breaks).toEqual([{ start: u('12:00'), end: u('12:30'), start_id: 'bs', end_id: 'be' }]);
  });

  it('says what is wrong at the row and sends nothing', () => {
    open();
    type(1, 'Break End', '2:30 PM');
    save();
    expect(row(1).getByRole('alert').textContent).toMatch(/has to end before the clock-out at 2:30 PM/);
    type(1, 'Break End', 'noonish');
    expect(row(1).getByRole('alert').textContent).toMatch(/Type a time like/);
    // A time it cannot read never saves as the time that was there before.
    save();
    expect(api.timeSetShiftBreaks).not.toHaveBeenCalled();
  });

  it('keeps the sheet open with the reason when the server refuses', async () => {
    api.timeSetShiftBreaks.mockRejectedValue(new Error('This pay period is finalized and locked.'));
    const { onDone } = open();
    type(1, 'Break End', '12:45');
    save();
    await waitFor(() => expect(screen.getByText('This pay period is finalized and locked.')).toBeTruthy());
    expect(onDone).not.toHaveBeenCalled();
  });

  it('a shift changed by someone else is read again when the sheet closes', async () => {
    api.timeSetShiftBreaks.mockRejectedValue(Object.assign(new Error('These breaks changed while you had them open.'), { status: 409 }));
    const onClose = vi.fn();
    open({ onClose });
    type(1, 'Break End', '12:45');
    save();
    await waitFor(() => expect(screen.getByText(/changed while you had them open/)).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledWith(true);
  });

  it('switches shifts until something is typed, then holds what was typed', () => {
    const second = { in: u('16:00'), inId: 'in2', out: u('20:00'), outId: 'out2', breaks: [] };
    open({ shifts: [seg, second], add: true, punchMeta: { ...meta, in2: { kind: 'in', at: second.in }, out2: { kind: 'out', at: second.out } } });
    fireEvent.click(screen.getByRole('button', { name: '4:00 PM - 8:00 PM' }));
    expect(row(1).getByLabelText('Break Start').value).toBe('5:45 PM');
    type(1, 'Break Start', '5p');
    expect(screen.getByRole('button', { name: '6:00 AM - 2:30 PM' }).disabled).toBe(true);
  });

  it('a break that never ended takes its end in one tap', async () => {
    const m = { in1: meta.in1, bs: meta.bs, out1: meta.out1 };
    const { onDone } = open({ shifts: [{ ...seg, breaks: [{ start: u('12:00'), end: seg.out, implicit: true, startId: 'bs', endId: '' }] }], punchMeta: m });
    // Left alone it blocks nothing: there is just nothing to save yet.
    save();
    expect(screen.getByRole('alert').textContent).toBe('Nothing has changed yet.');
    expect(row(1).getByText(/This break was never ended/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Back After 45 Min' }));
    save();
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(api.timeSetShiftBreaks.mock.calls[0][1].breaks).toEqual([{ start: u('12:00'), end: u('12:45'), start_id: 'bs', end_id: '' }]);
  });
});

describe('an employee asks their approver', () => {
  it('sends one request for the whole change, with a reason', async () => {
    const { onDone } = open({ self: true });
    type(1, 'Break End', '12:45');
    fireEvent.click(screen.getByRole('button', { name: 'Add Break' }));
    type(2, 'Break Start', '2p'); type(2, 'Break End', '210p');
    save('Send Request');
    expect(screen.getByText('Add a reason so your approver can confirm it.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Took a call' }));
    save('Send Request');
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(api.timeAskShiftBreaks).toHaveBeenCalledTimes(1);
    expect(api.timeAskShiftBreaks.mock.calls[0][1].breaks).toEqual([
      { start: u('12:00'), end: u('12:45'), start_id: 'bs', end_id: 'be' }, { start: u('14:00'), end: u('14:10'), start_id: '', end_id: '' }]);
    expect(api.timeSetShiftBreaks).not.toHaveBeenCalled();
  });

  it('says what is already asked for, and takes it back with nothing changed', async () => {
    api.timeAskShiftBreaks.mockResolvedValue({ asked: false, withdrawn: true });
    const toastOk = vi.fn();
    const { onDone } = open({ self: true, toastOk, punchMeta: { ...meta, be: { ...meta.be, editStatus: 'pending', pendingAt: u('12:45'), fixText: '12:00 PM - 12:30 PM to 12:00 PM - 12:45 PM' } } });
    expect(document.querySelector('[data-break-asked]').textContent).toContain('from 12:00 PM - 12:30 PM to 12:00 PM - 12:45 PM. Send without changing anything');
    save('Send Request');
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(toastOk.mock.calls[0][0]).toMatch(/taken back/);
  });

  it('asks about AM / PM on a shift still open past 11 hours, then sends it confirmed', async () => {
    const long = { in: u('06:00'), inId: 'in1', out: '', outId: '', breaks: [] };
    const { onDone } = open({ self: true, shifts: [long], punchMeta: { in1: meta.in1, bs: { kind: 'break_start', at: u('17:00') } } });
    type(1, 'Break End', '5:30 PM');
    fireEvent.click(screen.getByRole('button', { name: 'Took a call' }));
    save('Send Request');
    expect(api.timeAskShiftBreaks).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Keep and Explain' }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(api.timeAskShiftBreaks.mock.calls[0][1].confirm_long).toBe(true);
  });
});

describe('the edges', () => {
  it('works on the punches as they were when it opened, and says which it showed', async () => {
    const props = { date: D, shifts: [seg], name: 'Dana Cole', onDone: vi.fn(), onClose: () => {}, toastOk: () => {} };
    const { rerender } = render(<BreakEditor {...props} punchMeta={meta} />);
    rerender(<BreakEditor {...props} punchMeta={{ ...meta, z: { kind: 'break_start', at: u('14:00') } }} />);   // the card read again behind it
    type(1, 'Break End', '12:45');
    save();
    await waitFor(() => expect(props.onDone).toHaveBeenCalled());
    expect(api.timeSetShiftBreaks.mock.calls[0][1].seen).toEqual(['bs', 'be']);
  });

  it('a break the clock recorded to the last second never blocks another fix', async () => {
    const m = { ...meta, s2: { kind: 'break_start', at: `${u('14:20').slice(0, 17)}05` }, e2: { kind: 'break_end', at: `${u('14:30').slice(0, 17)}05` } };
    const { onDone } = open({ shifts: [{ ...seg, out: `${u('14:30').slice(0, 17)}20` }], punchMeta: m });
    type(1, 'Break End', '12:45');
    save();
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(api.timeSetShiftBreaks.mock.calls[0][1].breaks[1]).toEqual({ start: m.s2.at, end: m.e2.at, start_id: 's2', end_id: 'e2' });
  });

  it('a break the clock-out closed does not block fixing lunch', async () => {
    const { onDone } = open({ punchMeta: { ...meta, s2: { kind: 'break_start', at: u('14:10') } } });
    type(1, 'Break End', '12:45');
    save();
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(api.timeSetShiftBreaks.mock.calls[0][1].breaks[1]).toEqual({ start: u('14:10'), end: '', start_id: 's2', end_id: '' });
  });

  it('reads a time typed key by key as it would read it whole', () => {
    const m = { in1: { kind: 'in', at: u('10:00') }, bs: { kind: 'break_start', at: u('20:00') }, be: { kind: 'break_end', at: u('22:45') }, out1: { kind: 'out', at: u('23:00') } };
    open({ shifts: [{ in: u('10:00'), inId: 'in1', out: u('23:00'), outId: 'out1', breaks: [] }], punchMeta: m });
    const box = row(1).getByLabelText('Break Start');
    fireEvent.focus(box);
    ['1', '10', '101', '1015'].forEach((v) => fireEvent.change(box, { target: { value: v } }));
    fireEvent.blur(box);
    expect(box.value).toBe('10:15 PM');
  });

  it('a break after midnight on a night shift with no clock-out', () => {
    const night = { in: u('22:00'), inId: 'n', out: '', outId: '', breaks: [] };
    open({ shifts: [night], add: true, punchMeta: { n: { kind: 'in', at: night.in } } });
    type(1, 'Break Start', '1:00 AM'); type(1, 'Break End', '1:30 AM');
    save();
    expect(row(1).queryByRole('alert')).toBeNull();
    expect(api.timeSetShiftBreaks.mock.calls[0][1].breaks[0].start).toBe(u('01:00', '2026-12-23'));
  });

  it('a shift with no clock-out stops at the next one', () => {
    const open1 = { in: u('06:00'), inId: 'in1', out: '', outId: '', breaks: [] };
    open({ shifts: [open1], add: true, punchMeta: { in1: meta.in1, n: { kind: 'in', at: u('16:00') }, o: { kind: 'out', at: u('20:00') } } });
    type(1, 'Break Start', '3:50 PM'); type(1, 'Break End', '4:20 PM');
    save();
    expect(row(1).getByRole('alert').textContent).toContain('before the next shift at 4:00 PM');
  });
});

describe('shiftsWithAsks', () => {
  const q = (id, punchKind, at, localDate = D) => ({ id, status: 'pending', action: 'add', punchKind, at, localDate });
  const morning = { in: u('06:00'), inId: 'a', out: u('10:00'), outId: 'b', breaks: [], day: D };
  it('lists the shifts on the card and the ones asked for', () => {
    const got = shiftsWithAsks(D, [morning], [q('r1', 'in', u('12:00')), q('r2', 'out', u('18:00'))]);
    expect(got.map((s) => [s.inId, s.outId])).toEqual([['a', 'b'], ['r1', 'r2']]);
  });
  it('pairs a real punch with the half that is still asked for, next morning included', () => {
    const lone = { in: '', inId: '', out: u('14:30'), outId: 'o', breaks: [], day: D };
    expect(shiftsWithAsks(D, [lone], [q('r1', 'in', u('06:00'))]).map((s) => [s.inId, s.outId])).toEqual([['r1', 'o']]);
    const night = { in: u('22:00'), inId: 'n', out: '', outId: '', breaks: [], day: D };
    const got = shiftsWithAsks(D, [night], [q('r2', 'out', u('06:00', '2026-12-23'), '2026-12-23')]);
    expect(got[0]).toMatchObject({ inId: 'n', out: u('06:00', '2026-12-23'), outId: 'r2' });
  });
});

describe('shiftBreaks', () => {
  const p = (...xs) => Object.fromEntries(xs.map(([id, kind, t]) => [id, { kind, at: u(t) }]));
  it('pairs as the card does and names what the card drops', () => {
    const m = p(['in1', 'in', '06:00'], ['a', 'break_start', '11:00'], ['b', 'break_start', '12:00'], ['c', 'break_end', '12:30'], ['d', 'break_end', '12:30'], ['out1', 'out', '14:30']);
    const got = shiftBreaks(seg, m);
    expect(got.breaks.map((b) => [b.startId, b.endId])).toEqual([['a', 'c']]);
    expect(got.strays.map((s) => s.id)).toEqual(['b', 'd']);
    expect(straysToShow(got).map((s) => s.id)).toEqual(['b']);   // a copy of a counted punch is not worth a line
  });
  it('leaves the next shift alone', () => {
    const m = p(['in1', 'in', '06:00'], ['out1', 'out', '10:00'], ['in2', 'in', '11:00'], ['a', 'break_start', '12:00'], ['b', 'break_end', '12:10']);
    expect(shiftBreaks({ ...seg, out: u('10:00') }, m).breaks).toEqual([]);
  });
  it('reads a time after midnight as the next morning of a night shift', () => {
    const win = breakWindow({ in: u('22:00'), out: u('06:00', '2026-12-23') }, '', u('09:00', '2026-12-24'));
    expect(typedInShift('1:00 AM', '', win)).toBe('2026-12-23T01:00');
    expect(newBreakAt([], win)).toBe('2026-12-23T01:45');
  });
});
