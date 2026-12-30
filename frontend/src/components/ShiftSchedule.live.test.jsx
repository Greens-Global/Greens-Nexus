import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';

// Shift Planner, 11/04/2026 (Neil): a change shows the moment it is made and
// syncs in the background; a refusal takes it back. And a shift's edge can be
// pulled across the next days to copy it there.

const role = { current: {} };
vi.mock('../contexts/RoleContext', () => ({ useRole: () => role.current }));
const api = {
  timeSchedule: vi.fn(), timeSchedCreate: vi.fn(), timeSchedDelete: vi.fn(), timeSchedDiscard: vi.fn(), timeSchedMove: vi.fn(),
  timeSchedCheck: vi.fn(), timeOffTypes: vi.fn(), timeSchedConfirmations: vi.fn(), timeSchedUnshared: vi.fn(),
  timeSchedAssign: vi.fn(), timeSchedUpdate: vi.fn(), timeSchedPublish: vi.fn(), timeSchedPublishReview: vi.fn(),
};
vi.mock('../api', () => ({ api: new Proxy({}, { get: (_, k) => api[k] || vi.fn().mockResolvedValue({}) }) }));
vi.mock('../ui/dialog', () => ({ dialog: { confirm: vi.fn().mockResolvedValue(true), prompt: vi.fn() } }));
vi.mock('../tasks/exporting', () => ({ exportExcel: vi.fn() }));

const ShiftSchedule = (await import('./ShiftSchedule')).default;

// jsdom has no PointerEvent; the grips pull with pointer events.
if (!window.PointerEvent) {
  window.PointerEvent = class PointerEvent extends MouseEvent {
    constructor(type, init = {}) { super(type, init); this.pointerType = init.pointerType || 'mouse'; this.pointerId = init.pointerId ?? 1; }
  };
}

const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const monday = (() => { const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return iso(d); })();
const plusDays = (s, n) => { const [y, m, d] = s.split('-').map(Number); return iso(new Date(y, m - 1, d + n)); };
const A = 'amy@x.com', B = 'bob@x.com';
const shift = (over) => ({ id: 's1', email: A, date: monday, shiftId: 'p1', start: '09:00', end: '17:00', label: '', note: '', published: false,
  hasChanges: false, pendingDelete: false, openSlots: 0, code: 'GST', color: '#3b82f6', groupId: 'g1', breakMin: 0, ...over });
const data = (scheduled = []) => ({
  employees: [{ email: A, name: 'Amy Adams', canEdit: true }, { email: B, name: 'Bob Brown', canEdit: true }],
  shifts: [{ id: 'p1', code: 'GST', name: 'Store', start: '09:00', end: '17:00', color: '#3b82f6', days: '1,2,3,4,5' }],
  groups: [{ id: 'g1', name: 'Front', members: [A, B], canEdit: true, sortOrder: 0 }],
  scheduled, timeoff: [], holidays: {}, canManage: true, timeZone: 'America/Los_Angeles',
});
const blockOf = (id) => document.querySelector(`[data-shift="${id}"]`);
const pending = () => { let res, rej; const p = new Promise((a, b) => { res = a; rej = b; }); return { p, res, rej }; };
const toastOk = vi.fn(), toastErr = vi.fn();

beforeEach(() => {
  try { localStorage.clear(); } catch { /* none */ }
  role.current = { myEmail: A };
  Object.values(api).forEach((f) => f.mockReset());
  toastOk.mockReset(); toastErr.mockReset();
  api.timeSchedCheck.mockResolvedValue({ warnings: [] });
  api.timeOffTypes.mockResolvedValue({ builtIn: ['vacation'], custom: [], requestsOn: true });
  api.timeSchedConfirmations.mockResolvedValue({ people: [], unconfirmed: 0 });
  api.timeSchedUnshared.mockResolvedValue({ count: 0 });
});

describe('Instant changes', () => {
  it('takes a draft off the grid at once, before the server answers, then syncs quietly', async () => {
    api.timeSchedule.mockResolvedValue(data([shift({ id: 'd1' })]));
    const del = pending();
    api.timeSchedDelete.mockReturnValue(del.p);
    render(<ShiftSchedule toastOk={toastOk} toastErr={toastErr} />);
    await screen.findByText('Amy Adams');
    const loads = api.timeSchedule.mock.calls.length;
    blockOf('d1').focus();
    fireEvent.keyDown(blockOf('d1'), { key: 'Delete' });
    expect(blockOf('d1').className).toContain('m-leave');             // shrinking out (12/29/2026), still saving
    await waitFor(() => expect(blockOf('d1')).toBeNull());            // gone once the exit has played
    expect(api.timeSchedDelete).toHaveBeenCalledWith('d1');
    api.timeSchedule.mockResolvedValue(data([]));
    await act(async () => { del.res({ ok: true, pending: false }); });
    await waitFor(() => expect(api.timeSchedule.mock.calls.length).toBeGreaterThan(loads), { timeout: 2000 });
    expect(blockOf('d1')).toBeNull();
    expect(toastErr).not.toHaveBeenCalled();
  });

  it('puts the shift back and says why when the server refuses', async () => {
    api.timeSchedule.mockResolvedValue(data([shift({ id: 'd1' })]));
    const del = pending();
    api.timeSchedDelete.mockReturnValue(del.p);
    render(<ShiftSchedule toastOk={toastOk} toastErr={toastErr} />);
    await screen.findByText('Amy Adams');
    fireEvent.keyDown(blockOf('d1'), { key: 'Delete' });
    await waitFor(() => expect(blockOf('d1')).toBeNull());
    await act(async () => { del.rej(new Error('Outside your team')); });
    await waitFor(() => expect(blockOf('d1')).toBeTruthy());
    expect(blockOf('d1').className).not.toContain('m-leave');
    expect(toastErr).toHaveBeenCalledWith('Outside your team');
  });
});

describe('Stretch to copy', () => {
  // jsdom lays nothing out: give each of Amy's day cells a 100px column.
  const layOut = () => {
    document.querySelectorAll(`[data-cell^="${A}|"]`).forEach((el) => {
      const c = Number(el.getAttribute('data-c'));
      el.getBoundingClientRect = () => ({ left: c * 100, right: c * 100 + 100, top: 0, bottom: 40, width: 100, height: 40, x: c * 100, y: 0 });
    });
  };

  it('copies the shift into every empty day it is pulled over, skipping a day that has one, instantly', async () => {
    const wed = plusDays(monday, 2), thu = plusDays(monday, 3);
    api.timeSchedule.mockResolvedValue(data([shift({ id: 'm1', jobsite: 'project-j1' }), shift({ id: 'w1', date: wed, start: '12:00', end: '16:00' })]));
    const saves = [];
    api.timeSchedCreate.mockImplementation((p) => { const d = pending(); saves.push({ p, d }); return d.p; });
    render(<ShiftSchedule toastOk={toastOk} toastErr={toastErr} />);
    await screen.findByText('Amy Adams');
    layOut();
    const grip = blockOf('m1').querySelector('[data-stretch="right"]');
    expect(grip).toBeTruthy();
    fireEvent.pointerDown(grip, { button: 0, clientX: 95, clientY: 20, pointerType: 'mouse' });
    fireEvent.pointerMove(window, { clientX: 350, clientY: 60 });   // Thursday's column, a row lower
    expect(document.querySelector(`[data-cell="${A}|${thu}"]`).style.outline).toContain('dashed');
    fireEvent.pointerUp(window, { clientX: 350, clientY: 60 });
    expect(saves.map((x) => x.p.work_date)).toEqual([plusDays(monday, 1), thu]);   // Wednesday already had one
    expect(saves.every((x) => x.p.employee_email === A && x.p.shift_id === 'p1' && x.p.start_hhmm === '09:00' && x.p.jobsite === 'project-j1')).toBe(true);
    // On screen before either save came back.
    expect(document.querySelectorAll(`[data-cell="${A}|${thu}"] [data-shift]`).length).toBe(1);
    await act(async () => { saves.forEach((x, i) => x.d.res({ ...shift({ id: `n${i}`, date: x.p.work_date }) })); });
    // One Undo for the lot, saying what was skipped.
    expect(await screen.findByText(/copied to 2 more days as drafts\. Skipped 1 day that already had one/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Undo/ })).toBeTruthy();
  });

  it('pulls the left edge back into earlier days only', async () => {
    const fri = plusDays(monday, 4);
    api.timeSchedule.mockResolvedValue(data([shift({ id: 'f1', date: fri })]));
    api.timeSchedCreate.mockImplementation((p) => Promise.resolve(shift({ id: `x-${p.work_date}`, date: p.work_date })));
    render(<ShiftSchedule toastOk={toastOk} toastErr={toastErr} />);
    await screen.findByText('Amy Adams');
    layOut();
    const grip = blockOf('f1').querySelector('[data-stretch="left"]');
    fireEvent.pointerDown(grip, { button: 0, clientX: 405, clientY: 20, pointerType: 'mouse' });
    fireEvent.pointerMove(window, { clientX: 650, clientY: 20 });   // to the right: nothing for a left pull
    fireEvent.pointerMove(window, { clientX: 250, clientY: 20 });   // Wednesday
    fireEvent.pointerUp(window, { clientX: 250, clientY: 20 });
    await waitFor(() => expect(api.timeSchedCreate).toHaveBeenCalledTimes(2));
    expect(api.timeSchedCreate.mock.calls.map((c) => c[0].work_date)).toEqual([plusDays(monday, 2), plusDays(monday, 3)]);
  });

  it('offers no grip to someone who only reads the schedule', async () => {
    api.timeSchedule.mockResolvedValue({ ...data([shift({ id: 'r1', published: true })]), canManage: false });
    render(<ShiftSchedule toastOk={toastOk} toastErr={toastErr} />);
    await screen.findByText('Amy Adams');
    expect(document.querySelector('[data-stretch]')).toBeNull();
  });
});

describe('Weeks show at once', () => {
  it('reads the weeks either side ahead, so Next and Previous show the grid with no wait', async () => {
    api.timeSchedule.mockImplementation((s) => Promise.resolve(data([shift({ id: `w-${s}`, date: s })])));
    render(<ShiftSchedule toastOk={toastOk} toastErr={toastErr} />);
    await screen.findByText('Amy Adams');
    const next = plusDays(monday, 7), prev = plusDays(monday, -7);
    await waitFor(() => {
      const asked = api.timeSchedule.mock.calls.map((c) => c[0]);
      expect(asked).toContain(next);
      expect(asked).toContain(prev);
    }, { timeout: 2000 });
    await act(async () => { await Promise.resolve(); });
    const slow = pending();
    api.timeSchedule.mockReturnValue(slow.p);                          // the refresh behind is still out
    fireEvent.click(screen.getByRole('button', { name: 'Next week' }));
    expect(blockOf(`w-${next}`)).toBeTruthy();                         // the read-ahead copy, at once
    fireEvent.click(screen.getByRole('button', { name: 'Previous week' }));
    expect(blockOf(`w-${monday}`)).toBeTruthy();                       // a week seen before, at once
    await act(async () => { slow.res(data([shift({ id: 'fresh', date: monday })])); });
    await waitFor(() => expect(blockOf('fresh')).toBeTruthy());        // then the fresh copy
  });
});

// The keyboard, like Excel (Neil and Charmi, Oct 28 2026; every part of it
// without a mouse, 12/29/2026): the arrows land on a day's shift, Enter and
// F2 open it, Delete removes it; an empty day takes Enter as a double-click.
describe('The keyboard, like Excel', () => {
  const tue = plusDays(monday, 1);
  const cellOf = (email, day = monday) => document.querySelector(`[data-cell="${email}|${day}"]`);
  const usual = (scheduled) => ({ ...data(scheduled), usual: { [B]: 'p1' } });

  it('lands on the shift of a day that has one and selects it; Down and Up step through a day\'s shifts', async () => {
    api.timeSchedule.mockResolvedValue(data([shift({ id: 'm1' }), shift({ id: 'm2', start: '18:00', end: '20:00' })]));
    render(<ShiftSchedule toastOk={toastOk} toastErr={toastErr} />);
    await screen.findByText('Amy Adams');
    cellOf(A, tue).focus();
    fireEvent.keyDown(cellOf(A, tue), { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(blockOf('m1'));
    expect(blockOf('m1').getAttribute('aria-pressed')).toBe('true');          // the box is round the shift
    fireEvent.keyDown(blockOf('m1'), { key: 'ArrowDown' });
    expect(document.activeElement).toBe(blockOf('m2'));                        // the day's second shift, not Bob's row yet
    expect(blockOf('m2').getAttribute('aria-pressed')).toBe('true');
    fireEvent.keyDown(blockOf('m2'), { key: 'ArrowDown' });
    expect(document.activeElement).toBe(cellOf(B));                            // then the row below - an empty day
    fireEvent.keyDown(cellOf(B), { key: 'ArrowUp' });
    expect(document.activeElement).toBe(blockOf('m2'));                        // back up: the nearest shift
    fireEvent.keyDown(blockOf('m2'), { key: 'ArrowRight' });
    expect(document.activeElement).toBe(cellOf(A, tue));
    expect(cellOf(A, tue).hasAttribute('data-selected')).toBe(true);
  });

  it('opens the selected shift with Enter or F2 - also from its day, where Enter used to open Add Shift', async () => {
    api.timeSchedule.mockResolvedValue(data([shift({ id: 'm1' })]));
    render(<ShiftSchedule toastOk={toastOk} toastErr={toastErr} />);
    await screen.findByText('Amy Adams');
    const close = () => fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    cellOf(A).focus();                                                         // the DAY is selected (a click on its white space)
    fireEvent.keyDown(cellOf(A), { key: 'Enter' });
    expect(screen.getByRole('dialog', { name: 'Edit Shift' })).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: 'Add Shift' })).toBeNull();
    close();
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit Shift' })).toBeNull());
    cellOf(A).focus();
    fireEvent.keyDown(cellOf(A), { key: 'F2' });
    expect(screen.getByRole('dialog', { name: 'Edit Shift' })).toBeTruthy();
    close();
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit Shift' })).toBeNull());
    blockOf('m1').focus();
    fireEvent.keyDown(blockOf('m1'), { key: 'F2' });                           // and on the shift itself
    expect(screen.getByRole('dialog', { name: 'Edit Shift' })).toBeTruthy();
  });

  it('Enter on an empty day does what a double-click does - usual hours, in that team; F2 opens the editor', async () => {
    api.timeSchedule.mockResolvedValue(usual([shift({ id: 'm1' })]));
    api.timeSchedCreate.mockResolvedValue({ id: 'n1' });
    render(<ShiftSchedule toastOk={toastOk} toastErr={toastErr} />);
    await screen.findByText('Amy Adams');
    cellOf(B, tue).focus();
    fireEvent.keyDown(cellOf(B, tue), { key: 'Enter' });
    await waitFor(() => expect(api.timeSchedCreate).toHaveBeenCalledWith({ employee_email: B, work_date: tue, shift_id: 'p1', group_id: 'g1' }));
    expect(screen.queryByRole('dialog')).toBeNull();                           // placed, not the editor
    cellOf(B, plusDays(monday, 2)).focus();
    fireEvent.keyDown(cellOf(B, plusDays(monday, 2)), { key: 'F2' });
    expect(screen.getByRole('dialog', { name: 'Add Shift' })).toBeTruthy();    // the editor, whatever their usual hours
    expect(api.timeSchedCreate).toHaveBeenCalledTimes(1);
  });

  it('Delete removes the selected shift only - never one from a day that is merely selected', async () => {
    api.timeSchedule.mockResolvedValue(data([shift({ id: 'm1' }), shift({ id: 't1', date: tue })]));
    api.timeSchedDelete.mockResolvedValue({ ok: true, pending: false });
    render(<ShiftSchedule toastOk={toastOk} toastErr={toastErr} />);
    await screen.findByText('Amy Adams');
    cellOf(B).focus();
    fireEvent.keyDown(cellOf(B), { key: 'Delete' });
    fireEvent.keyDown(cellOf(B), { key: 'Backspace' });
    expect(api.timeSchedDelete).not.toHaveBeenCalled();                        // an empty day: nothing to remove
    cellOf(A).focus();                                                         // the day selected, not its shift (review, 12/29/2026)
    fireEvent.keyDown(cellOf(A), { key: 'Delete' });
    await act(async () => {});
    expect(api.timeSchedDelete).not.toHaveBeenCalled();
    blockOf('m1').focus();
    fireEvent.keyDown(blockOf('m1'), { key: 'Delete' });
    await waitFor(() => expect(api.timeSchedDelete).toHaveBeenCalledWith('m1'));
    blockOf('t1').focus();
    fireEvent.keyDown(blockOf('t1'), { key: 'Backspace' });
    await waitFor(() => expect(api.timeSchedDelete).toHaveBeenCalledWith('t1'));
    expect(document.activeElement).toBe(cellOf(A, tue));                       // the day keeps the focus: the arrows go on from here
  });
});

// An open shift goes to a person by dropping it on their day, or from its
// menu (12/29/2026) - at once, like every other change, with Undo when the
// team has not seen the open shift yet.
describe('An open shift is filled by dropping it on a person', () => {
  const tue = plusDays(monday, 1);
  const cellOf = (email, day = monday) => document.querySelector(`[data-cell="${email}|${day}"]`);
  const open = (over) => shift({ id: 'o1', email: '', openSlots: 1, code: '', shiftId: '', label: 'Relief', ...over });
  const withOpen = (scheduled) => { const d = data(scheduled); d.groups[0].openShifts = true; return d; };
  const drag = (from, to) => {
    document.elementFromPoint = () => to;
    fireEvent.pointerDown(from, { button: 0, clientX: 10, clientY: 10, pointerType: 'mouse' });
    fireEvent.pointerMove(window, { clientX: 80, clientY: 40 });
  };
  const drop = () => fireEvent.pointerUp(window, { clientX: 80, clientY: 40 });

  it('assigns it on a drop on the same day, shows it at once, and Undo puts the open shift back', async () => {
    api.timeSchedule.mockResolvedValue(withOpen([open()]));
    const save = pending();
    api.timeSchedAssign.mockReturnValue(save.p);
    api.timeSchedDelete.mockResolvedValue({ ok: true, pending: false });
    api.timeSchedCreate.mockResolvedValue({ id: 'o2' });
    render(<ShiftSchedule toastOk={toastOk} toastErr={toastErr} />);
    await screen.findByText('Amy Adams');
    drag(blockOf('o1'), cellOf(B));
    expect(cellOf(B).style.outline).toContain('dashed');                       // where it will land
    expect(cellOf(B).hasAttribute('data-drop-on')).toBe(true);
    expect(document.body.textContent).toContain('Assign Relief 9:00 AM - 5:00 PM to Bob Brown');   // the label under the pointer says what a drop does
    drop();
    expect(api.timeSchedAssign).toHaveBeenCalledWith('o1', B);
    expect(api.timeSchedMove).not.toHaveBeenCalled();
    expect(blockOf('o1')).toBeNull();                                          // its one spot is taken: gone at once
    expect(cellOf(B).querySelector('[data-shift]').textContent).toContain('New');   // Bob has it, before the server answers
    await act(async () => { save.res(shift({ id: 'b9', email: B, label: 'Relief', shiftId: '', code: '' })); });
    expect(blockOf('b9')).toBeTruthy();
    const bar = await screen.findByRole('status');
    expect(bar.textContent).toContain('Assigned to Bob Brown as a draft. They see it once you share.');
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(api.timeSchedDelete).toHaveBeenCalledWith('b9'));
    await waitFor(() => expect(api.timeSchedCreate).toHaveBeenCalledWith(expect.objectContaining({ employee_email: '', work_date: monday, start_hhmm: '09:00', end_hhmm: '17:00', label: 'Relief', group_id: 'g1', open_slots: 1 })));
  });

  it('refuses a drop on another day - Assign keeps the shift\'s own date', async () => {
    api.timeSchedule.mockResolvedValue(withOpen([open()]));
    render(<ShiftSchedule toastOk={toastOk} toastErr={toastErr} />);
    await screen.findByText('Amy Adams');
    drag(blockOf('o1'), cellOf(B, tue));
    expect(cellOf(B, tue).style.outline || '').not.toContain('dashed');
    drop();
    expect(api.timeSchedAssign).not.toHaveBeenCalled();
    expect(api.timeSchedMove).not.toHaveBeenCalled();
    expect(blockOf('o1')).toBeTruthy();
  });

  it('takes one spot off an open shift with several, and offers no Undo for one the team has already seen', async () => {
    api.timeSchedule.mockResolvedValue(withOpen([open({ openSlots: 2, published: true })]));
    api.timeSchedAssign.mockResolvedValue(shift({ id: 'b9', email: B }));
    render(<ShiftSchedule toastOk={toastOk} toastErr={toastErr} />);
    await screen.findByText('Amy Adams');
    drag(blockOf('o1'), cellOf(B));
    drop();
    expect(blockOf('o1').querySelector('[data-open-slots]').getAttribute('data-open-slots')).toBe('1');
    await waitFor(() => expect(toastOk).toHaveBeenCalledWith('Assigned to Bob Brown as a draft. They see it once you share.'));
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  });

  it('lists the team\'s people who are free that day under Assign To in the open shift\'s menu', async () => {
    api.timeSchedule.mockResolvedValue(withOpen([open(), shift({ id: 'a1' })]));   // Amy already works Monday
    api.timeSchedAssign.mockResolvedValue(shift({ id: 'b9', email: B }));
    render(<ShiftSchedule toastOk={toastOk} toastErr={toastErr} />);
    await screen.findByText('Amy Adams');
    fireEvent.contextMenu(blockOf('o1'));
    const menu = screen.getByRole('menu', { name: 'Shift options' });
    expect(menu.querySelector('[data-assign-list]')).toBeNull();               // folded until asked for
    fireEvent.click(screen.getByRole('menuitem', { name: /^Assign To\.\.\./ }));
    expect([...menu.querySelectorAll('[data-assign-list] [role="menuitem"]')].map((b) => b.textContent)).toEqual(['Bob Brown']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Bob Brown' }));
    expect(api.timeSchedAssign).toHaveBeenCalledWith('o1', B);
    // A person's own shift has no Assign To.
    fireEvent.contextMenu(blockOf('a1'));
    expect(screen.queryByRole('menuitem', { name: /^Assign To/ })).toBeNull();
  });

  it('puts it back when the server refuses, and the block shakes once so the toast is not the only sign', async () => {
    api.timeSchedule.mockResolvedValue(withOpen([open()]));
    const save = pending();
    api.timeSchedAssign.mockReturnValue(save.p);
    render(<ShiftSchedule toastOk={toastOk} toastErr={toastErr} />);
    await screen.findByText('Amy Adams');
    drag(blockOf('o1'), cellOf(B));
    drop();
    expect(blockOf('o1')).toBeNull();
    await act(async () => { save.rej(new Error('Bob Brown already has that shift.')); });
    expect(blockOf('o1').className).toContain('m-nudge');                      // back, with one short shake
    expect(blockOf('o1').className).not.toContain('m-pop');                    // it came back; it is not new
    expect(cellOf(B).querySelector('[data-shift]')).toBeNull();
    expect(toastErr).toHaveBeenCalledWith('Bob Brown already has that shift.');
    await waitFor(() => expect(blockOf('o1').className).not.toContain('m-nudge'), { timeout: 2000 });
  });
});

// A Share that landed (12/29/2026): the blocks it sent turn from dashed to
// solid and pulse once.
describe('A Share that landed', () => {
  it('pulses the blocks that were just shared, once, as they turn solid', async () => {
    api.timeSchedule.mockResolvedValue(data([shift({ id: 'd1' }), shift({ id: 'p1', date: plusDays(monday, 1), published: true })]));
    api.timeSchedPublishReview.mockResolvedValue({ changes: [{ email: A, name: 'Amy Adams', kind: 'added', date: monday, start: '09:00', end: '17:00', label: '', was: null }], people: 1, warnings: [], reasonRequired: false });
    api.timeSchedPublish.mockResolvedValue({ published: 1, added: 1, notified: 1 });
    render(<ShiftSchedule toastOk={toastOk} toastErr={toastErr} />);
    await screen.findByText('Amy Adams');
    expect(blockOf('d1').getAttribute('data-unshared')).toBe('new');
    fireEvent.click(screen.getByRole('button', { name: 'Save & Share, 1 unsaved' }));
    const dlg = screen.getByRole('dialog', { name: 'Save & Share' });
    const share = await waitFor(() => { const b = [...dlg.querySelectorAll('button')].find((x) => /^Share$/.test(x.textContent.trim()) && !x.disabled); if (!b) throw new Error('not ready'); return b; });
    api.timeSchedule.mockResolvedValue(data([shift({ id: 'd1', published: true }), shift({ id: 'p1', date: plusDays(monday, 1), published: true })]));
    fireEvent.click(share);
    await waitFor(() => expect(api.timeSchedPublish).toHaveBeenCalled());
    await waitFor(() => expect(blockOf('d1').className).toContain('m-settle'));
    expect(blockOf('d1').getAttribute('data-unshared')).toBeNull();            // solid now
    expect(blockOf('p1').className).not.toContain('m-settle');                 // it was shared already: nothing to say
    await waitFor(() => expect(blockOf('d1').className).not.toContain('m-settle'), { timeout: 2500 });   // once, then gone
  });
});

// A sheet closes ITSELF, after its button's check has been seen (12/29/2026,
// the integration pass). The planner's handlers answer with their result and
// no longer close the sheet the instant the server answers; a refusal keeps
// the sheet open and is said inside it, in the server's own words - the
// page's toast is drawn under an open sheet.
describe('Sheets close themselves, and say a refusal in place', () => {
  const within = (el) => ({ button: (name) => [...el.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === name || b.querySelector('.nx-lbtn-face')?.textContent.trim() === name || b.textContent.trim() === name) });
  const openMore = (label) => { fireEvent.click(screen.getByRole('button', { name: 'More' })); fireEvent.click([...screen.getByRole('menu', { name: 'More' }).querySelectorAll('[role=menuitem]')].find((b) => b.textContent.trim() === label)); };
  beforeEach(() => { api.timeSchedCopy = vi.fn(); api.timeSchedShares = vi.fn().mockResolvedValue({ shares: [] }); });

  it('Copy Week: a refusal stays in the sheet with the server\'s sentence and no toast; nothing copied keeps it; a copy closes it', async () => {
    api.timeSchedule.mockResolvedValue(data([shift({ id: 'd1' })]));
    render(<ShiftSchedule toastOk={toastOk} toastErr={toastErr} />);
    await screen.findByText('Amy Adams');
    openMore('Copy Week');
    const dlg = screen.getByRole('dialog', { name: 'Copy Week' });
    api.timeSchedCopy.mockRejectedValueOnce(new Error('Outside your team - Bob Brown is not someone you can schedule.'));
    fireEvent.click(within(dlg).button('Copy Shifts'));
    await waitFor(() => expect(dlg.querySelector('[data-sheet-error]')?.textContent).toBe('Outside your team - Bob Brown is not someone you can schedule.'));
    expect(toastErr).not.toHaveBeenCalled();                                    // the toast would sit under the sheet
    expect(screen.getByRole('dialog', { name: 'Copy Week' })).toBeTruthy();
    // Nothing copied: the sheet stays, the old reason goes.
    api.timeSchedCopy.mockResolvedValueOnce({ created: 0, skipped: 5, targetStart: plusDays(monday, 7), targetEnd: plusDays(monday, 13) });
    fireEvent.click(within(dlg).button('Copy Shifts'));
    await waitFor(() => expect(api.timeSchedCopy).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(toastOk).toHaveBeenCalled());
    expect(dlg.querySelector('[data-sheet-error]')).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Copy Week' })).toBeTruthy();
    // Copied: it closes by itself.
    api.timeSchedCopy.mockResolvedValueOnce({ created: 5, targetStart: plusDays(monday, 7), targetEnd: plusDays(monday, 13) });
    fireEvent.click(within(dlg).button('Copy Shifts'));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Copy Week' })).toBeNull());
  });

  it('Save & Share stays for its check, then leaves - the handler does not close it', async () => {
    const { setMotionEnabled } = await import('../lib/motion');
    api.timeSchedule.mockResolvedValue(data([shift({ id: 'd1' })]));
    api.timeSchedPublishReview.mockResolvedValue({ changes: [{ email: A, name: 'Amy Adams', kind: 'added', date: monday, start: '09:00', end: '17:00', label: '', was: null }], people: 1, warnings: [], reasonRequired: false });
    const sent = pending();
    api.timeSchedPublish.mockReturnValue(sent.p);
    render(<ShiftSchedule toastOk={toastOk} toastErr={toastErr} />);
    await screen.findByText('Amy Adams');
    fireEvent.click(screen.getByRole('button', { name: 'Save & Share, 1 unsaved' }));
    const dlg = screen.getByRole('dialog', { name: 'Save & Share' });
    const share = await waitFor(() => { const b = within(dlg).button('Share'); if (!b || b.disabled) throw new Error('not ready'); return b; });
    setMotionEnabled(true);
    try {
      fireEvent.click(share);
      await act(async () => { sent.res({ published: 1, added: 1, notified: 1 }); });
      await waitFor(() => expect(share.getAttribute('data-state')).toBe('done'));   // "Shared", with its check
      expect(screen.getByRole('dialog', { name: 'Save & Share' })).toBeTruthy();    // still here while the check is seen
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Save & Share' })).toBeNull(), { timeout: 3000 });
    } finally { setMotionEnabled(false); }
  });

  it('a refused Save opens the editor again with what was typed and the server\'s reason', async () => {
    api.timeSchedule.mockResolvedValue(data([shift({ id: 'd1' })]));
    const save = pending();
    api.timeSchedUpdate.mockReturnValue(save.p);
    render(<ShiftSchedule toastOk={toastOk} toastErr={toastErr} />);
    await screen.findByText('Amy Adams');
    fireEvent.doubleClick(blockOf('d1'));
    let dlg = await screen.findByRole('dialog', { name: 'Edit Shift' });
    fireEvent.change(dlg.querySelector('input[aria-label="Label"]'), { target: { value: 'Front Desk' } });
    fireEvent.click(within(dlg).button('Save'));
    expect(screen.queryByRole('dialog', { name: 'Edit Shift' })).toBeNull();      // an instant change: the editor leaves at once
    await act(async () => { save.rej(new Error('Amy Adams is already on the schedule for that day, 9:00 AM - 5:00 PM.')); });
    dlg = await screen.findByRole('dialog', { name: 'Edit Shift' });
    expect(dlg.querySelector('input[aria-label="Label"]').value).toBe('Front Desk');
    expect(dlg.querySelector('[data-sheet-error]').textContent).toBe('Amy Adams is already on the schedule for that day, 9:00 AM - 5:00 PM.');
    expect(toastErr).not.toHaveBeenCalled();                                    // said in the editor; a toast would sit under it
  });

  it('Keyboard Shortcuts is a small card that Escape closes', async () => {
    api.timeSchedule.mockResolvedValue(data([shift({ id: 'd1' })]));
    render(<ShiftSchedule toastOk={toastOk} toastErr={toastErr} />);
    await screen.findByText('Amy Adams');
    openMore('Keyboard Shortcuts');
    const card = screen.getByRole('dialog', { name: 'Keyboard Shortcuts' });
    expect(card.textContent).toContain('Ctrl + Z');
    fireEvent.keyDown(card, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Keyboard Shortcuts' })).toBeNull());
  });
});

// The independent review of the planner (12/29/2026): each was reproduced
// before it was fixed.
describe('What the review found', () => {
  const tue = plusDays(monday, 1);
  const cellAt = (e, d) => document.querySelector(`[data-cell="${e}|${d}"]`);
  const later = (ms) => act(() => new Promise((r) => { setTimeout(r, ms); }));
  const draw = async () => { render(<ShiftSchedule toastOk={toastOk} toastErr={toastErr} />); await screen.findByText('Amy Adams'); };

  it('a refused save waits for the editor that is open now, and loses neither text', async () => {
    api.timeSchedule.mockResolvedValue(data([shift({ id: 'a1' }), shift({ id: 'b1', email: B, date: tue })]));
    const up = pending(); api.timeSchedUpdate.mockReturnValue(up.p);
    await draw();
    fireEvent.doubleClick(blockOf('a1'));
    fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'first' } });
    fireEvent.click(screen.getByRole('button', { name: /^Save$/ }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.doubleClick(blockOf('b1'));
    fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'still typing' } });
    await act(async () => { up.rej(new Error('Nope')); });
    expect(screen.getByLabelText('Note').value).toBe('still typing');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.getByLabelText('Label').value).toBe('first'));   // its turn, with what was typed
    expect(screen.getByRole('dialog').textContent).toContain('Nope');
  });

  it('Delete held down or tapped twice removes the one shift that was picked', async () => {
    api.timeSchedule.mockResolvedValue(data([shift({ id: 's1', start: '06:00', end: '10:00' }), shift({ id: 's2', start: '12:00', end: '16:00' })]));
    api.timeSchedDelete.mockResolvedValue({ ok: true });
    await draw();
    blockOf('s2').focus();
    const block = blockOf('s2');
    fireEvent.keyDown(block, { key: 'Delete' });
    fireEvent.keyDown(document.activeElement, { key: 'Delete', repeat: true });
    fireEvent.keyDown(document.activeElement, { key: 'Delete' });
    fireEvent.keyDown(block, { key: 'Delete' });   // the block itself, still on its way out
    await later(300);
    expect(api.timeSchedDelete.mock.calls).toEqual([['s2']]);
    expect(toastErr).not.toHaveBeenCalled();
  });

  it('Ctrl+Z never reaches past the last change', async () => {
    let sched = [];
    api.timeSchedule.mockImplementation(async () => ({ ...data(sched), usual: { [A]: 'p1' } }));
    api.timeSchedCreate.mockImplementation(async () => { sched = [shift({ id: 'n1' })]; return sched[0]; });
    api.timeSchedUpdate.mockImplementation(async (id, p) => { sched = [shift({ id: 'n1', label: p.label })]; return sched[0]; });
    await draw();
    fireEvent.doubleClick(cellAt(A, monday));
    await waitFor(() => expect(blockOf('n1')).toBeTruthy());
    expect(await screen.findByRole('button', { name: /Undo/ })).toBeTruthy();
    fireEvent.doubleClick(blockOf('n1'));
    fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'Front desk' } });
    fireEvent.click(screen.getByRole('button', { name: /^Save$/ }));
    await waitFor(() => expect(toastOk).toHaveBeenCalledWith('Shift saved.'));
    expect(screen.queryByRole('button', { name: /Undo/ })).toBeNull();     // the bar was the placing's, not this edit's
    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
    await later(50);
    expect(api.timeSchedDelete).not.toHaveBeenCalled();
  });

  it('Enter again while a new shift is still saving opens no editor on the stand-in', async () => {
    api.timeSchedule.mockResolvedValue({ ...data([]), usual: { [A]: 'p1' } });
    const c = pending(); api.timeSchedCreate.mockReturnValue(c.p);
    await draw();
    cellAt(A, monday).focus();
    fireEvent.keyDown(cellAt(A, monday), { key: 'Enter' });
    await later(30);
    fireEvent.keyDown(cellAt(A, monday), { key: 'Enter' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(toastOk).toHaveBeenCalledWith('One moment - that shift is still saving.');
    await act(async () => { c.res(shift({ id: 'n1' })); });
  });

  it('Ctrl+Enter twice while the editor slides out saves once', async () => {
    const { setMotionEnabled } = await import('../lib/motion');
    setMotionEnabled(true);
    try {
      api.timeSchedule.mockResolvedValue(data([]));
      api.timeSchedCreate.mockResolvedValue(shift({ id: 'n1' }));
      await draw();
      fireEvent.click(cellAt(A, monday), { shiftKey: true });
      const start = screen.getByLabelText('Start');
      fireEvent.keyDown(start, { key: 'Enter', ctrlKey: true });
      await later(40);
      fireEvent.keyDown(start, { key: 'Enter', ctrlKey: true });
      await later(500);
      expect(api.timeSchedCreate).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('dialog')).toBeNull();
    } finally { setMotionEnabled(false); }
  });

  it('Save & Share opens on the week on screen, not the one it was last left on', async () => {
    api.timeSchedule.mockImplementation(async (st) => ({ ...data([shift({ id: st === monday ? 's0' : 's1', date: st })]), unsharedCount: 2 }));
    api.timeSchedPublishReview.mockImplementation(async (q) => ({ changes: [{ kind: 'added', date: q.start, start: '09:00', end: '17:00', name: 'Amy', label: '' }], people: 1, major: [],
      warnings: [{ email: A, name: 'Amy', date: monday, text: 'x', kind: 'rule', shiftId: 's0' }] }));
    await draw();
    fireEvent.click(screen.getByRole('button', { name: /^Save & Share/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Show On Schedule' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Next week' }));
    await waitFor(() => expect(blockOf('s1')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /^Save & Share/ }));
    await waitFor(() => expect(api.timeSchedPublishReview.mock.calls.at(-1)[0].start).toBe(plusDays(monday, 7)));
  });

  it('a change of label alone is said in the review', async () => {
    api.timeSchedule.mockResolvedValue(data([shift({ id: 's1' })]));
    api.timeSchedPublishReview.mockResolvedValue({ changes: [{ kind: 'changed', date: monday, start: '09:00', end: '17:00', name: 'Amy', label: 'Front', was: { start: '09:00', end: '17:00', label: '' } }], people: 1, major: [], warnings: [] });
    await draw();
    fireEvent.click(screen.getByRole('button', { name: /^Save & Share/ }));
    await waitFor(() => expect(document.querySelector('[data-change]')).toBeTruthy());
    expect(document.querySelector('[data-change]').textContent).toContain('Front');
  });

  it('says nothing is waiting elsewhere while the only draft is being removed', async () => {
    api.timeSchedule.mockResolvedValue({ ...data([shift({ id: 's1' })]), unsharedCount: 1, unsharedByDate: { [monday]: 1 } });
    api.timeSchedDelete.mockReturnValue(pending().p);
    await draw();
    blockOf('s1').focus();
    fireEvent.keyDown(blockOf('s1'), { key: 'Delete' });
    await waitFor(() => expect(blockOf('s1')).toBeNull());
    expect(document.querySelector('[data-unshared-line]')).toBeNull();
  });
});
