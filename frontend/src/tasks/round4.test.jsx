import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';

// Tasks Round 4 (12/10/2026): Waiting On Others, the calendar's quick picks
// and Clean Up. Nothing here sends or changes anything until a button is
// pressed - the tests hold that.

vi.mock('../api', () => ({
  api: new Proxy({}, { get: (_t, k) => (k === 'then' ? undefined : () => Promise.resolve([])) }),
}));

import WaitingView from './WaitingView';
import { nudgeDraft, waitWords } from './waitingWords';
import CleanUpSheet from './CleanUpSheet';
import { cleanUpSummary } from './cleanUpWords';
import { draftKey, getDraft, clearDraft } from './taskDrafts';
import { todayISO, quickDays } from './lib';

const ME = 'me@greensglobal.com';
const BEN = 'ben@greensglobal.com';
const nameOf = (e) => (e === BEN ? 'Ben Cho' : e);
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const daysFromToday = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return iso(d); };

describe('quickDays', () => {
  it('offers Today, Tomorrow, Next Monday and Next Week from a Wednesday', () => {
    const wed = new Date(2026, 11, 9);
    expect(quickDays(wed).map((q) => [q.label, iso(q.day)])).toEqual([
      ['Today', '2026-12-09'], ['Tomorrow', '2026-12-10'], ['Next Monday', '2026-12-14'], ['Next Week', '2026-12-16'],
    ]);
  });
  it('leaves Next Monday out when it is tomorrow or a week away', () => {
    expect(quickDays(new Date(2026, 11, 13)).map((q) => q.label)).toEqual(['Today', 'Tomorrow', 'Next Week']);   // Sunday
    expect(quickDays(new Date(2026, 11, 14)).map((q) => q.label)).toEqual(['Today', 'Tomorrow', 'Next Week']);   // Monday
  });
});

describe('Waiting On Others', () => {
  beforeEach(() => clearDraft(draftKey('w1', 'comment')));

  it('words a row by how late it is', () => {
    expect(waitWords({ dueOn: '2026-12-07' }, '2026-12-10')).toEqual({ text: '3 days late', late: true });
    expect(waitWords({ dueOn: '' }, '2026-12-10')).toEqual({ text: 'No due date', late: false });
  });

  it('Nudge leaves a comment draft naming the person, and never replaces typed words', () => {
    const task = { id: 'w1', assigneeIds: [BEN] };
    expect(nudgeDraft(task, nameOf)).toBe(true);
    expect(getDraft(draftKey('w1', 'comment')).text).toBe(`<p><a href="mailto:${BEN}">@Ben Cho</a> where does this stand?</p>`);
    expect(nudgeDraft(task, nameOf)).toBe(false);
  });

  it('reads as a sentence and titled groups, and Nudge opens the task', () => {
    const onOpen = vi.fn();
    const tasks = [
      { id: 'w1', title: 'Send the lease', createdBy: ME, assigneeIds: [BEN], dueOn: daysFromToday(-3) },
      { id: 'w2', title: 'Order signs', createdBy: ME, assigneeIds: [BEN], dueOn: daysFromToday(30) },
    ];
    render(<WaitingView tasks={tasks} myEmail={ME} nameOf={nameOf} projectName={() => ''} onOpen={onOpen} />);
    expect(screen.getByText(/2 tasks you handed to someone else/)).toBeTruthy();
    expect(screen.getByRole('heading', { name: /^Late \d/ })).toBeTruthy();
    expect(screen.getByText('3 days late')).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: /Nudge/ })[0]);
    expect(onOpen).toHaveBeenCalledWith('w1');
  });
});

describe('Clean Up', () => {
  it('sums up what was done in one sentence', () => {
    expect(cleanUpSummary({ done: 3, moved: 2, handed: 0, deleted: 0, skipped: 1 })).toBe('3 done, 2 moved to a new date and 1 skipped.');
    expect(cleanUpSummary({ done: 0, moved: 0, handed: 0, deleted: 0, skipped: 0 })).toBe('Nothing was changed.');
  });

  it('changes nothing until a button is pressed, then steps to the next task', async () => {
    const a = { id: 'a', title: 'Fix the gate', dueOn: daysFromToday(-5), assigneeIds: [ME], completed: false };
    const b = { id: 'b', title: 'Call the roofer', dueOn: daysFromToday(-2), assigneeIds: [ME], completed: false };
    const store = {
      taskById: { a, b }, nameOf, projectName: () => '',
      toggleComplete: vi.fn(() => Promise.resolve({})), updateTask: vi.fn(() => Promise.resolve({})), deleteTask: vi.fn(() => Promise.resolve()),
    };
    render(<CleanUpSheet tasks={[a, b]} store={store} people={[{ email: BEN, name: 'Ben Cho' }]} myEmail={ME} onOpen={() => {}} onClose={() => {}} />);
    expect(screen.getByText('Fix the gate')).toBeTruthy();
    expect(screen.getByText('5 days late')).toBeTruthy();
    expect(store.toggleComplete).not.toHaveBeenCalled();
    expect(store.updateTask).not.toHaveBeenCalled();
    expect(store.deleteTask).not.toHaveBeenCalled();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Done/ })); });
    expect(store.toggleComplete).toHaveBeenCalledWith(a);
    expect(screen.getByText('Call the roofer')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Skip for Now' }));
    expect(screen.getByText('You are through the overdue list.')).toBeTruthy();
    expect(screen.getByText('1 done and 1 skipped.')).toBeTruthy();
    expect(todayISO()).toBeTruthy();
  });
});
