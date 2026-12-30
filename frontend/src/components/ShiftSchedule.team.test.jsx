import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';

// The Schedule, 10/02: one team at a time (the switcher), the decorated date
// block, Today only when today is out of view, click-to-place usual hours,
// per-person fill, Undo, the empty-team row, keyboard shortcuts, coverage,
// conflict dots, the Share summary and reduced motion.

const role = { current: {} };
vi.mock('../contexts/RoleContext', () => ({ useRole: () => role.current }));
const api = {
  timeSchedule: vi.fn(), timeSchedCreate: vi.fn(), timeSchedDelete: vi.fn(), timeSchedDiscard: vi.fn(), timeSchedBulk: vi.fn(),
  timeSchedCopy: vi.fn(), timeSchedUnshared: vi.fn(), timeSchedMove: vi.fn(), timeSchedCheck: vi.fn(), timeOffTypes: vi.fn(),
  timeShiftGroupMembers: vi.fn(), timeShiftGroupMeta: vi.fn(), timeSchedPublishReview: vi.fn(), timeSchedHistory: vi.fn(),
  timeSchedConfirmations: vi.fn(), timeSchedNudge: vi.fn(), timeSchedDiscardAll: vi.fn(),
};
vi.mock('../api', () => ({ api: new Proxy({}, { get: (_, k) => api[k] || vi.fn().mockResolvedValue({}) }) }));
vi.mock('../ui/dialog', () => ({ dialog: { confirm: vi.fn().mockResolvedValue(true), prompt: vi.fn() } }));
vi.mock('../tasks/exporting', () => ({ exportExcel: vi.fn() }));

const ShiftSchedule = (await import('./ShiftSchedule')).default;
const { formatRangeShort } = await import('../lib/datetime');
const { ALL_TEAMS } = await import('./shifts/TeamPicker');

const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const monday = (() => { const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return iso(d); })();
const plusDays = (s, n) => { const [y, m, d] = s.split('-').map(Number); return iso(new Date(y, m - 1, d + n)); };
const us = (s) => { const [y, m, d] = s.split('-'); return `${m}/${d}/${y}`; };
const A = 'amy@x.com', B = 'bob@x.com', C = 'cat@x.com', D = 'dan@x.com';
const shift = (over) => ({ id: 's1', email: A, date: monday, shiftId: 'p1', start: '09:00', end: '17:00', label: '', note: '', published: true,
  hasChanges: false, pendingDelete: false, openSlots: 0, code: 'GST', color: '#3b82f6', groupId: '', ...over });
function data(scheduled = [], over = {}) {
  return {
    employees: [{ email: A, name: 'Amy Adams' }, { email: B, name: 'Bob Brown' }, { email: C, name: 'Cat Cole' }, { email: D, name: 'Dan Dye' }],
    shifts: [{ id: 'p1', code: 'GST', name: 'Store', start: '09:00', end: '17:00', color: '#3b82f6', days: '1,2,3,4,5' }],
    groups: [{ id: 'g1', name: 'Front', members: [A, B], canEdit: true, sortOrder: 0 }, { id: 'g2', name: 'Back', members: [C], canEdit: true, sortOrder: 1 }],
    scheduled, timeoff: [], holidays: {}, canManage: true, timeZone: 'America/Los_Angeles', ...over,
  };
}
const teamButton = () => screen.getByRole('button', { name: 'Choose a team' });
const pickTeam = (name) => { fireEvent.click(teamButton()); fireEvent.click(screen.getByRole('option', { name: new RegExp(`^${name}`) })); };
const cellOf = (email, day = monday) => document.querySelector(`[data-cell="${email}|${day}"]`);
const asMotion = (reduce) => vi.spyOn(window, 'matchMedia').mockImplementation((q) => ({
  matches: reduce && /reduce/.test(q), media: q, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false; },
}));

beforeEach(() => {
  try { localStorage.clear(); } catch { /* none */ }
  // Most tests look at one team; the first-visit default (All Teams, Oct 28
  // 2026) has its own test, which clears this.
  try { localStorage.setItem('nexus.shifts.team.anon', 'g1'); } catch { /* none */ }
  role.current = {};
  Object.values(api).forEach((f) => f.mockReset());
  api.timeSchedCreate.mockResolvedValue({ id: 'new1' });
  api.timeSchedDelete.mockResolvedValue({ ok: true });
  api.timeSchedDiscard.mockResolvedValue({});
  api.timeSchedCopy.mockResolvedValue({ created: 3 });
  api.timeSchedUnshared.mockResolvedValue({ count: 4 });
  api.timeSchedCheck.mockResolvedValue({ warnings: [] });
  api.timeOffTypes.mockResolvedValue({ builtIn: ['vacation'], custom: [], requestsOn: true });
  api.timeSchedConfirmations.mockResolvedValue({ people: [], unconfirmed: 0 });
  api.timeSchedNudge.mockResolvedValue({ nudged: 0 });
  api.timeSchedDiscardAll.mockResolvedValue({ discarded: 1 });
});

describe('Team switcher', () => {
  it('opens on your own team the first time (Neil, 11/04/2026 - it was All Teams)', async () => {
    role.current = { myEmail: C };
    api.timeSchedule.mockResolvedValue(data([shift({ id: 'c1', email: C }), shift({ id: 'c2', email: C, date: plusDays(monday, 1) }), shift({ id: 'a1' })]));
    render(<ShiftSchedule />);
    await screen.findByText('Cat Cole');
    expect(teamButton().textContent).toContain('Back');
    expect(screen.queryByText('Amy Adams')).toBeNull();                     // another team is not on screen
    fireEvent.click(teamButton());
    const opts = screen.getAllByRole('option').map((o) => o.textContent);
    expect(opts[0]).toMatch(/^All Teams/);                                   // first in the list
    expect(opts[opts.length - 1]).toMatch(/^People Without a Team/);         // last
    const back = screen.getByRole('option', { name: /^Back/ });
    expect(back.textContent).toContain('1 person');
    expect(back.textContent).toContain('16:00 Hrs');
  });

  it('opens a manager who is on no team on the team of the people they manage', async () => {
    role.current = { myEmail: 'boss@x.com' };
    api.timeSchedule.mockResolvedValue(data([shift()], {
      employees: [{ email: A, name: 'Amy Adams', canEdit: false }, { email: B, name: 'Bob Brown', canEdit: false },
        { email: C, name: 'Cat Cole', canEdit: true }, { email: D, name: 'Dan Dye', canEdit: false }],
    }));
    render(<ShiftSchedule />);
    await screen.findByText('Cat Cole');
    expect(teamButton().textContent).toContain('Back');
  });

  it('remembers the choice per person, over their own team', async () => {
    role.current = { myEmail: A };
    api.timeSchedule.mockResolvedValue(data([shift()]));
    const { unmount } = render(<ShiftSchedule />);
    await screen.findByText('Amy Adams');
    expect(teamButton().textContent).toContain('Front');                   // their own team first
    pickTeam('Back');
    expect(screen.queryByText('Amy Adams')).toBeNull();
    expect(localStorage.getItem(`nexus.shifts.team.${A}`)).toBe('g2');
    unmount();
    render(<ShiftSchedule />);
    await screen.findByText('Cat Cole');
    expect(teamButton().textContent).toContain('Back');
  });

  it('All Teams stacks every team; People Without a Team shows the rest', async () => {
    api.timeSchedule.mockResolvedValue(data([shift()]));
    render(<ShiftSchedule />);
    await screen.findByText('Amy Adams');
    pickTeam('All Teams');
    expect([...document.querySelectorAll('[data-team]')].map((r) => r.getAttribute('data-team'))).toEqual(['g1', 'g2']);
    expect(screen.getByText('Everyone Else')).toBeTruthy();
    pickTeam('People Without a Team');
    expect(screen.getByText('Dan Dye')).toBeTruthy();
    expect(screen.queryByText('Amy Adams')).toBeNull();
    expect(screen.queryByText('Cat Cole')).toBeNull();
    expect(teamButton().textContent).toContain('People Without a Team');
  });

  it('moves with the arrow keys and Enter, closes on Escape, and lists the drafts and open shifts waiting', async () => {
    api.timeSchedule.mockResolvedValue(data([shift({ published: false }), shift({ id: 'o1', email: '', openSlots: 2, groupId: 'g2', published: true })]));
    render(<ShiftSchedule />);
    await screen.findByText('Amy Adams');
    fireEvent.click(teamButton());
    const list = screen.getByRole('listbox', { name: 'Teams' });
    expect(within(list).getByRole('option', { name: /^Front/ }).textContent).toContain('1 unshared');
    expect(within(list).getByRole('option', { name: /^Back/ }).textContent).toContain('2 open');
    expect(within(list).getByRole('option', { name: /^Front/ }).textContent).toContain('1');   // its 1-9 shortcut
    fireEvent.keyDown(list, { key: 'ArrowDown' });
    fireEvent.keyDown(list, { key: 'Enter' });
    expect(screen.queryByRole('listbox')).toBeNull();
    // Front has an unsaved draft on screen: switching asks first (Oct 28 2026).
    let ask = await screen.findByRole('alertdialog');
    expect(ask.textContent).toContain('1 change on this team has not been shared with the team yet');
    fireEvent.click(within(ask).getByRole('button', { name: 'Keep Editing' }));
    expect(teamButton().textContent).toContain('Front');
    fireEvent.click(teamButton());
    fireEvent.keyDown(screen.getByRole('listbox', { name: 'Teams' }), { key: 'ArrowDown' });
    fireEvent.keyDown(screen.getByRole('listbox', { name: 'Teams' }), { key: 'Enter' });
    ask = await screen.findByRole('alertdialog');
    fireEvent.click(within(ask).getByRole('button', { name: 'Discard Changes' }));
    await waitFor(() => expect(api.timeSchedDiscardAll).toHaveBeenCalledWith({ include_drafts: true, group_id: 'g1' }));
    await waitFor(() => expect(teamButton().textContent).toContain('Back'));
    fireEvent.click(teamButton());
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('switches teams with 1-9 while the schedule has focus', async () => {
    api.timeSchedule.mockResolvedValue(data([shift()]));
    render(<ShiftSchedule />);
    await screen.findByText('Amy Adams');
    // The 1-9 listener attaches in an effect after the data lands; on a busy
    // CI runner the first key could beat it (failed once on PR #464), so
    // press until the switch is seen rather than assuming it is instant.
    await waitFor(() => {
      fireEvent.keyDown(document.body, { key: '2' });
      expect(teamButton().textContent).toContain('Back');
    });
    fireEvent.keyDown(teamButton(), { key: '1' });
    await waitFor(() => expect(teamButton().textContent).toContain('Front'));
  });
});

describe('Date block and week keys', () => {
  it('reads the range decorated, keeps MM/DD/YYYY as the tooltip, hides Today on this week, and jumps from its calendar', async () => {
    api.timeSchedule.mockResolvedValue(data([shift()]));
    render(<ShiftSchedule />);
    await screen.findByText('Amy Adams');
    const block = document.querySelector('.date-block');
    expect(block.querySelector('[data-range-title]').textContent).toBe(formatRangeShort(monday, plusDays(monday, 6)));
    expect(block.querySelector('[data-range-caption]').textContent).toMatch(/^\d{4}(?: - \d{4})? · Week \d+ · This Week$/);
    expect(block.getAttribute('title')).toBe(`${us(monday)} - ${us(plusDays(monday, 6))}`);
    expect(screen.queryByRole('button', { name: 'Today' })).toBeNull();
    fireEvent.click(block);
    const target = plusDays(monday, 7);
    const picker = screen.getByRole('dialog', { name: 'Pick a date' });
    if (!within(picker).queryByRole('button', { name: `Go to ${us(target)}` })) fireEvent.click(within(picker).getByRole('button', { name: 'Next month' }));
    fireEvent.click(within(picker).getByRole('button', { name: `Go to ${us(target)}` }));
    await waitFor(() => expect(api.timeSchedule).toHaveBeenLastCalledWith(target, plusDays(target, 6)));
    expect(document.querySelector('[data-range-caption]').textContent).toContain('Next Week');
    fireEvent.click(screen.getByRole('button', { name: 'Today' }));
    await waitFor(() => expect(api.timeSchedule).toHaveBeenLastCalledWith(monday, plusDays(monday, 6)));
  });

  it('moves a week with Left / Right and comes back with T - never while typing', async () => {
    api.timeSchedule.mockResolvedValue(data([shift()]));
    render(<ShiftSchedule />);
    await screen.findByText('Amy Adams');
    fireEvent.keyDown(document.body, { key: 'ArrowRight' });
    await waitFor(() => expect(api.timeSchedule).toHaveBeenLastCalledWith(plusDays(monday, 7), plusDays(monday, 13)));
    fireEvent.keyDown(document.body, { key: 't' });
    await waitFor(() => expect(api.timeSchedule).toHaveBeenLastCalledWith(monday, plusDays(monday, 6)));
    const input = document.createElement('input');
    document.body.appendChild(input);
    const calls = api.timeSchedule.mock.calls.length;
    fireEvent.keyDown(input, { key: 'ArrowLeft' });
    expect(api.timeSchedule.mock.calls.length).toBe(calls);
    input.remove();
  });
});

describe('Fill Automatically (Neil, Oct 28 2026)', () => {
  it('opens on the team on screen, gives each person their usual hours, and names who has none', async () => {
    api.timeSchedule.mockResolvedValue(data([shift()], { usual: { [A]: 'p1' } }));
    api.timeSchedBulk.mockResolvedValue({ created: 5 });
    render(<ShiftSchedule toastOk={vi.fn()} />);
    await screen.findByText('Amy Adams');
    fireEvent.click(within(screen.getByRole('toolbar', { name: 'Shift Planner' })).getByRole('button', { name: /Fill Automatically/ }));
    const dlg = screen.getByRole('dialog', { name: 'Fill Automatically' });
    expect(within(dlg).getByRole('combobox', { name: 'Apply to' }).value).toBe('g1');            // Front, not the first group by chance
    expect(within(dlg).getByRole('combobox', { name: 'Shift' }).value).toBe('__usual');
    expect(dlg.querySelector('[data-fill-summary]').textContent).toContain('1 person gets their usual hours.');
    expect(dlg.querySelector('[data-fill-summary]').textContent).toContain('No usual hours set for Bob Brown');
    fireEvent.click(within(dlg).getByRole('button', { name: 'Fill Schedule' }));
    await waitFor(() => expect(api.timeSchedBulk).toHaveBeenCalledWith({ shift_id: 'p1', emails: [A], start_date: monday, end_date: plusDays(monday, 6),
      weekdays: [0, 1, 2, 3, 4], skip_timeoff: true, skip_holidays: true, overwrite: false }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Fill Automatically' })).toBeNull());
  });

  it('puts one picked shift type on the whole team instead', async () => {
    api.timeSchedule.mockResolvedValue(data([shift()]));
    api.timeSchedBulk.mockResolvedValue({ created: 10, people: 2 });
    render(<ShiftSchedule toastOk={vi.fn()} />);
    await screen.findByText('Amy Adams');
    fireEvent.click(within(screen.getByRole('toolbar', { name: 'Shift Planner' })).getByRole('button', { name: /Fill Automatically/ }));
    const dlg = screen.getByRole('dialog', { name: 'Fill Automatically' });
    fireEvent.change(within(dlg).getByRole('combobox', { name: 'Shift' }), { target: { value: 'p1' } });
    fireEvent.click(within(dlg).getByRole('button', { name: 'Fill Schedule' }));
    await waitFor(() => expect(api.timeSchedBulk).toHaveBeenCalledWith({ shift_id: 'p1', weekdays: [0, 1, 2, 3, 4], start_date: monday, end_date: plusDays(monday, 6),
      skip_timeoff: true, skip_holidays: true, overwrite: false, group_id: 'g1' }));
  });
});

describe('Building a week in clicks', () => {
  const usualData = (scheduled = []) => data(scheduled, { usual: { [A]: 'p1', [B]: 'p1' } });

  it('selects an empty day on a click, places the usual shift on a double-click, and Shift+click opens the editor', async () => {
    api.timeSchedule.mockResolvedValue(usualData([shift()]));
    render(<ShiftSchedule toastOk={vi.fn()} />);
    await screen.findByText('Amy Adams');
    const tue = cellOf(A, plusDays(monday, 1));
    expect(tue.getAttribute('title')).toMatch(/^Double-click to place 9:00a - 5:00p Store/);
    fireEvent.click(tue);
    expect(tue.hasAttribute('data-selected')).toBe(true);                    // a click only selects (Oct 28 2026)
    expect(api.timeSchedCreate).not.toHaveBeenCalled();
    fireEvent.doubleClick(tue);
    await waitFor(() => expect(api.timeSchedCreate).toHaveBeenCalledWith(expect.objectContaining({ employee_email: A, work_date: plusDays(monday, 1), shift_id: 'p1' })));
    // Undo removes exactly what was placed.
    const bar = await screen.findByRole('status');
    expect(bar.textContent).toContain('Store placed as a draft.');
    fireEvent.click(within(bar).getByRole('button', { name: /Undo/ }));
    await waitFor(() => expect(api.timeSchedDelete).toHaveBeenCalledWith('new1'));
    // Saturday is not a usual day: no ghost, the editor opens.
    expect(cellOf(A, plusDays(monday, 5)).querySelector('[data-ghost]')).toBeNull();
    fireEvent.click(cellOf(B, plusDays(monday, 2)), { shiftKey: true });
    expect(screen.getByRole('dialog', { name: /Add Shift/ })).toBeTruthy();
  });

  it('fills one person\'s usual hours from their menu, and Undo deletes the drafts it made', async () => {
    api.timeSchedule.mockResolvedValueOnce(usualData([shift()]))
      .mockResolvedValue(usualData([shift(), shift({ id: 'f1', date: plusDays(monday, 1), published: false }), shift({ id: 'f2', date: plusDays(monday, 2), published: false })]));
    api.timeSchedBulk.mockResolvedValue({ created: 2 });
    render(<ShiftSchedule toastOk={vi.fn()} />);
    await screen.findByText('Amy Adams');
    fireEvent.click(screen.getByLabelText('Options for Amy Adams'));
    fireEvent.click(within(screen.getByRole('menu', { name: 'Options for Amy Adams' })).getByText('Fill Usual Hours'));
    await waitFor(() => expect(api.timeSchedBulk).toHaveBeenCalledWith({ shift_id: 'p1', emails: [A], start_date: monday, end_date: plusDays(monday, 6),
      weekdays: [0, 1, 2, 3, 4], skip_timeoff: true, skip_holidays: true, overwrite: false }));
    const bar = await screen.findByRole('status');
    expect(bar.textContent).toContain('Placed 2 shifts from usual hours for Amy Adams.');
    fireEvent.click(within(bar).getByRole('button', { name: /Undo/ }));
    await waitFor(() => expect(api.timeSchedDelete).toHaveBeenCalledTimes(2));
    expect(api.timeSchedDelete.mock.calls.map((c) => c[0]).sort()).toEqual(['f1', 'f2']);
    // The hover action does the same.
    expect(screen.getByLabelText('Fill usual hours for Amy Adams')).toBeTruthy();
  });

  it('puts a deleted draft back on Undo', async () => {
    api.timeSchedule.mockResolvedValue(data([shift({ published: false, note: 'Keys', breakMin: 30, jobsite: 'project-j1' })]));
    render(<ShiftSchedule toastOk={vi.fn()} />);
    await screen.findByText('Amy Adams');
    fireEvent.doubleClick(document.querySelector('[data-shift="s1"]'));
    fireEvent.click(screen.getByRole('button', { name: /Delete/ }));
    await waitFor(() => expect(api.timeSchedDelete).toHaveBeenCalledWith('s1'));
    fireEvent.click(within(await screen.findByRole('status')).getByRole('button', { name: /Undo/ }));
    await waitFor(() => expect(api.timeSchedCreate).toHaveBeenCalledWith(expect.objectContaining({ employee_email: A, work_date: monday, shift_id: 'p1', note: 'Keys', break_min: 30, jobsite: 'project-j1' })));
  });

  it('greets a team with nothing this week with Fill Automatically and Copy Last Week', async () => {
    api.timeSchedule.mockResolvedValue(data([]));
    render(<ShiftSchedule toastOk={vi.fn()} />);
    const row = (await screen.findByText(/^No shifts yet for Front this week/)).closest('[data-empty-team]');
    fireEvent.click(within(row).getByRole('button', { name: /Copy Last Week/ }));
    await waitFor(() => expect(api.timeSchedCopy).toHaveBeenCalledWith(expect.objectContaining({ source_start: plusDays(monday, -7), source_end: plusDays(monday, -1), target_start: monday, group_id: 'g1' })));
    expect(within(row).getByRole('button', { name: /Fill Automatically/ })).toBeTruthy();
  });
});

describe('Coverage and conflicts', () => {
  it('shows expected vs on per day for the team, says who is missing, and points at their empty day', async () => {
    api.timeSchedule.mockResolvedValue(data([shift()], { usual: { [A]: 'p1', [B]: 'p1' } }));
    render(<ShiftSchedule />);
    await screen.findByText('Amy Adams');
    const chips = [...document.querySelectorAll('[data-coverage]')];
    expect(chips).toHaveLength(7);
    expect(chips[0].textContent).toBe('1 of 2on');
    expect(chips[0].getAttribute('data-coverage')).toBe('short1');
    expect(chips[0].getAttribute('title')).toBe('Missing: Bob Brown');
    expect(chips[1].getAttribute('data-coverage')).toBe('short2');
    expect(chips[5].getAttribute('data-coverage')).toBe('none');            // Saturday: nobody expected
    fireEvent.click(chips[0]);
    expect(cellOf(B).className).toContain('m-pulse-cell');
    // Off under Customize, remembered.
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(within(screen.getByRole('menu', { name: 'More' })).getByText('Customize'));
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Customize' })).getByRole('checkbox', { name: 'Show coverage' }));
    expect(document.querySelector('[data-coverage]')).toBeNull();
  });

  it('names a duplicate and an overlap on the block, counts them To Review, and a kind goes to its first one', async () => {
    api.timeSchedule.mockResolvedValue(data([shift(), shift({ id: 's2', published: false }), shift({ id: 'b1', email: B, start: '20:00', end: '04:00' }),
      shift({ id: 'b2', email: B, date: plusDays(monday, 1), start: '02:00', end: '06:00' })]));
    render(<ShiftSchedule />);
    await screen.findByText('Amy Adams');
    expect(document.querySelector('[data-shift="s1"] [data-flag]').textContent).toBe('Duplicate');
    expect(document.querySelector('[data-shift="s1"]').getAttribute('aria-label')).toContain('1 warning: Duplicate of another shift');
    expect(document.querySelector('[data-shift="b1"] [data-flag]').textContent).toBe('Overlap');
    expect(document.querySelector('[data-shift="b1"]').getAttribute('aria-label')).toContain('1 warning: Overlaps 2:00a - 6:00a');
    const review = screen.getByRole('region', { name: 'To review' });
    expect(review.textContent).toMatch(/^4 To Review/);
    Element.prototype.scrollIntoView = vi.fn();
    fireEvent.click(review.querySelector('[data-review-kind="overlap"]'));
    expect(document.querySelector('[data-shift="s1"]').classList.contains('m-pulse')).toBe(true);
  });
});

describe('The team line (Neil, Oct 30 2026)', () => {
  // ONE unshared count (Neil, 12/29/2026): the button used to wear every
  // team's and every week's total (33) over a line that said "1 Unshared On
  // This Team". The button now wears what Save & Share sends from this
  // screen, and the line says only where the rest are.
  it('Save & Share wears what it will send from this screen, and the line says where the rest are', async () => {
    api.timeSchedule.mockResolvedValue({ ...data([shift({ published: false }), shift({ id: 'c1', email: C, published: false })]), unsharedCount: 33,
      unsharedByDate: { [monday]: 2, [plusDays(monday, 9)]: 29, [plusDays(monday, 40)]: 2 } });
    render(<ShiftSchedule />);
    await screen.findByText('Amy Adams');
    const line = () => document.querySelector('[data-team-bar] [data-unshared-line]').textContent;
    expect(screen.getByRole('button', { name: 'Save & Share, 1 unsaved' })).toBeTruthy();   // Front's one draft, this week
    expect(line()).toBe('32 more unshared: 1 on other teams, 29 next week, 2 in other weeks');
    // The picker says the same per team, in words - no pill.
    fireEvent.click(teamButton());
    expect(screen.getByRole('option', { name: /^Back/ }).textContent).toContain('1 unshared');
  });
  it('counts every team in All Teams, where Save & Share opens on every team', async () => {
    localStorage.setItem('nexus.shifts.team.anon', ALL_TEAMS);
    api.timeSchedule.mockResolvedValue({ ...data([shift({ published: false }), shift({ id: 'c1', email: C, published: false })]), unsharedCount: 33,
      unsharedByDate: { [monday]: 2, [plusDays(monday, 9)]: 29, [plusDays(monday, 40)]: 2 } });
    render(<ShiftSchedule />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save & Share, 2 unsaved' })).toBeTruthy());
    expect(document.querySelector('[data-team-bar] [data-unshared-line]').textContent).toBe('31 more unshared: 29 next week, 2 in other weeks');
  });
  it('says one plain thing when the rest are in one place, and nothing when there is no rest', async () => {
    api.timeSchedule.mockResolvedValue({ ...data([shift()]), unsharedCount: 29, unsharedByDate: { [plusDays(monday, 9)]: 29 } });
    const { unmount } = render(<ShiftSchedule />);
    await screen.findByText('Amy Adams');
    expect(screen.getByRole('button', { name: 'Save & Share' })).toBeTruthy();   // nothing to send from here: no number
    expect(document.querySelector('[data-unshared-line]').textContent).toBe('29 unshared next week');
    unmount();
    // A draft another manager owns is not this caller's to share (the server's `canEdit`).
    api.timeSchedule.mockResolvedValue({ ...data([shift({ published: false }), shift({ id: 'a2', date: plusDays(monday, 1), published: false, canEdit: false })]), unsharedCount: 1, unsharedByDate: { [monday]: 1 } });
    render(<ShiftSchedule />);
    await screen.findByText('Amy Adams');
    expect(screen.getByRole('button', { name: 'Save & Share, 1 unsaved' })).toBeTruthy();
    expect(document.querySelector('[data-unshared-line]')).toBeNull();
  });
  it('names only the teams on screen in the weather setup note', async () => {
    api.timeSchedule.mockResolvedValue(data([shift()], { groups: [{ id: 'g1', name: 'Front', members: [A, B], canEdit: true, sortOrder: 0, workSiteId: 's1', siteLocated: true },
      { id: 'g2', name: 'Back', members: [C], canEdit: true, sortOrder: 1, workSiteId: '' }] }));
    render(<ShiftSchedule />);
    await screen.findByText('Amy Adams');
    expect(document.querySelector('[data-weather-setup]')).toBeNull();     // Front is on screen; Back has no site
    pickTeam('Back');
    await screen.findByText('Cat Cole');
    expect(document.querySelector('[data-weather-setup]').textContent).toContain('Back has no work site');
  });
});

describe('Share summary and motion', () => {
  it('leads with where 50+ changes are and picks the dates on screen (Oct 28 2026)', async () => {
    api.timeSchedule.mockResolvedValue({ ...data([shift({ published: false })]), unsharedCount: 242 });
    api.timeSchedUnshared.mockResolvedValueOnce({ count: 4 }).mockResolvedValueOnce({ count: 8 }).mockResolvedValue({ count: 12 });
    render(<ShiftSchedule />);
    await screen.findByText('Amy Adams');
    // The button wears this screen's one draft (12/29/2026); the dialog still leads with all 242.
    const share = screen.getByRole('button', { name: /^Save & Share, 1 unsaved/ });
    expect(share.getAttribute('title')).toBe('1 change your team has not seen yet. Save & Share sends them and tells the people affected.');
    expect(document.querySelector('[data-unshared-line]').textContent).toBe('241 more unshared in other weeks or teams');
    fireEvent.click(share);
    const dlg = screen.getByRole('dialog', { name: 'Save & Share' });
    await waitFor(() => expect(dlg.textContent).toContain('This week: 4 · Next week: 8 · Other weeks: 230'));
    expect(dlg.querySelector('[data-share-scope]').textContent).toContain(`${us(monday)} - `);
    expect(dlg.querySelector('[data-share-scope]').textContent).toContain(us(plusDays(monday, 6)));
  });

  it('animates the grid in, and not at all with reduced motion', async () => {
    let mm = asMotion(false);
    api.timeSchedule.mockResolvedValue(data([shift()]));
    const { unmount } = render(<ShiftSchedule />);
    await screen.findByText('Amy Adams');
    expect(document.querySelector('.week-grid').className).toContain('m-stagger');
    expect(document.querySelector('.week-grid').parentElement.className).toMatch(/m-(fade|slide)/);
    unmount(); mm.mockRestore();
    mm = asMotion(true);
    render(<ShiftSchedule />);
    await screen.findByText('Amy Adams');
    expect(document.querySelector('.week-grid').className).not.toContain('m-stagger');
    expect(document.querySelector('.week-grid').parentElement.className).not.toMatch(/m-(fade|slide|pop)/);
    fireEvent.click(screen.getByRole('button', { name: 'Next week' }));
    await act(async () => {});
    expect(document.querySelector('[data-range-title]').parentElement.className || '').not.toMatch(/m-slide/);
    mm.mockRestore();
  });
});

describe('Excel-style selection and the conflicts list (Neil and Charmi, Oct 28 2026)', () => {
  it('boxes a clicked shift, copies it with Ctrl+C onto a selected day, and moves it with Ctrl+X', async () => {
    api.timeSchedule.mockResolvedValue(data([shift()]));
    api.timeSchedMove.mockResolvedValue({ shift: { id: 'm1' }, moved: true });
    render(<ShiftSchedule toastOk={vi.fn()} />);
    await screen.findByText('Amy Adams');
    const block = document.querySelector('[data-shift="s1"]');
    fireEvent.click(block);
    expect(block.hasAttribute('data-selected')).toBe(true);
    expect(screen.queryByRole('dialog', { name: /Edit Shift/ })).toBeNull();   // a click selects; it does not open
    fireEvent.keyDown(window, { key: 'c', ctrlKey: true });
    const target = cellOf(B, plusDays(monday, 1));
    fireEvent.click(target);
    expect(target.hasAttribute('data-selected')).toBe(true);
    fireEvent.keyDown(window, { key: 'v', ctrlKey: true });
    await waitFor(() => expect(api.timeSchedCreate).toHaveBeenCalledWith(expect.objectContaining({ employee_email: B, work_date: plusDays(monday, 1), shift_id: 'p1' })));
    // Cut: the next paste moves the shift and empties the clipboard.
    fireEvent.click(document.querySelector('[data-shift="s1"]'));
    fireEvent.keyDown(window, { key: 'x', ctrlKey: true });
    fireEvent.click(cellOf(B, plusDays(monday, 2)));
    fireEvent.keyDown(window, { key: 'v', ctrlKey: true });
    await waitFor(() => expect(api.timeSchedMove).toHaveBeenCalledWith('s1', { employee_email: B, work_date: plusDays(monday, 2), duplicate: false }));
    // Escape clears the selection.
    fireEvent.click(cellOf(B, plusDays(monday, 3)));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(document.querySelector('[data-selected]')).toBeNull();
  });

  it('a pasted shift keeps its times, break, note, team and location (12/11/2026)', async () => {
    api.timeSchedule.mockResolvedValue(data([shift({ start: '06:30', end: '17:00', breakMin: 30, note: 'Bring the harness',
      groupId: 'g-crew', jobsite: 'project-j1', jobsiteName: 'Temecula Reno' })]));
    api.timeSchedCreate.mockImplementation(async (p) => ({ id: `n-${p.work_date}` }));
    render(<ShiftSchedule toastOk={vi.fn()} />);
    await screen.findByText('Amy Adams');
    fireEvent.click(document.querySelector('[data-shift="s1"]'));
    fireEvent.keyDown(window, { key: 'c', ctrlKey: true });
    fireEvent.click(cellOf(B, plusDays(monday, 1)));
    fireEvent.keyDown(window, { key: 'v', ctrlKey: true });
    await waitFor(() => expect(api.timeSchedCreate).toHaveBeenCalledWith(expect.objectContaining({ employee_email: B,
      start_hhmm: '06:30', end_hhmm: '17:00', break_min: 30, note: 'Bring the harness', group_id: 'g-crew', jobsite: 'project-j1' })));
  });

  it('Ctrl+click picks several days, and one Ctrl+V pastes the copied shift into each (Oct 29 2026)', async () => {
    api.timeSchedule.mockResolvedValue(data([shift({ jobsite: 'project-j1' })]));
    api.timeSchedCreate.mockImplementation(async (p) => ({ id: `n-${p.work_date}` }));
    render(<ShiftSchedule toastOk={vi.fn()} />);
    await screen.findByText('Amy Adams');
    fireEvent.click(document.querySelector('[data-shift="s1"]'));
    fireEvent.keyDown(window, { key: 'c', ctrlKey: true });
    const days = [1, 2, 3].map((n) => cellOf(B, plusDays(monday, n)));
    fireEvent.click(days[0]);
    fireEvent.click(days[1], { ctrlKey: true });
    fireEvent.click(days[2], { ctrlKey: true });
    fireEvent.click(days[1], { ctrlKey: true });                              // a second Ctrl+click takes it out again
    expect(days.map((d) => d.hasAttribute('data-selected'))).toEqual([true, false, true]);
    fireEvent.click(days[1], { ctrlKey: true });
    expect(document.querySelectorAll('[data-selected]')).toHaveLength(3);
    fireEvent.keyDown(window, { key: 'v', ctrlKey: true });
    await waitFor(() => expect(api.timeSchedCreate).toHaveBeenCalledTimes(3));
    expect(api.timeSchedCreate.mock.calls.map(([p]) => p.work_date).sort()).toEqual([1, 2, 3].map((n) => plusDays(monday, n)));
    expect(api.timeSchedCreate.mock.calls.every(([p]) => p.employee_email === B && p.shift_id === 'p1' && p.jobsite === 'project-j1')).toBe(true);
    expect(await screen.findByText('Shift copied into 3 days.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(api.timeSchedDelete).toHaveBeenCalledTimes(3));
  });

  it('lists every conflict above the schedule in plain words, and a click shows the shift', async () => {
    api.timeSchedule.mockResolvedValue({ ...data([shift()]),
      availability: { [A]: [{ weekday: 0, kind: 'unavailable', start: '', end: '', note: '' }] } });
    render(<ShiftSchedule />);
    await screen.findByText('Amy Adams');
    const list = document.querySelector('[data-conflict-list]');
    expect(list.textContent).toMatch(/^1 To Review/);
    fireEvent.click(within(list).getByRole('button', { name: /Review List/ }));
    expect(list.textContent).toContain('Amy Adams ·');
    expect(list.textContent).toContain('Scheduled on a day they marked as unavailable (Mon)');
    Element.prototype.scrollIntoView = vi.fn();
    fireEvent.click(within(list).getByRole('listitem').querySelector('button'));
    expect(document.querySelector('[data-shift="s1"]').classList.contains('m-pulse')).toBe(true);
  });

  it('never warns about 40 hours for a contractor', async () => {
    const long = [0, 1, 2, 3, 4].map((i) => shift({ id: `l${i}`, date: plusDays(monday, i), start: '06:00', end: '16:00' }));
    api.timeSchedule.mockResolvedValue({ ...data(long), employees: [{ email: A, name: 'Amy Adams', contractor: true }, { email: B, name: 'Bob Brown' }] });
    render(<ShiftSchedule />);
    await screen.findByText('Amy Adams');
    expect(screen.queryByLabelText('Over 40 hours')).toBeNull();
  });
});
