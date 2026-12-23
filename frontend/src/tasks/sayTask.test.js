// Say It (Neil, Oct 30 2026): the spoken-sentence parser. Today is pinned to
// Thursday 10/29/2026 so every relative date has one right answer.
import { describe, it, expect } from 'vitest';
import { parseSpokenTask } from './sayTask';

const TODAY = '2026-10-29';   // a Thursday
const people = [
  { email: 'bob@greensglobal.com', name: 'Bob Brown' },
  { email: 'alice@greensglobal.com', name: 'Alice Wong' },
  { email: 'sam.lee@greensglobal.com', name: 'Sam Lee' },
  { email: 'sam.ortiz@greensglobal.com', name: 'Sam Ortiz' },
  { email: 'sarah@greensglobal.com', name: 'Sarah Diaz' },
  { email: 'may@greensglobal.com', name: 'May Chen' },
  { email: 'austin@greensglobal.com', name: 'Austin Reyes' },
  { email: 'bsmith@greensglobal.com', name: 'Robert Smith' },
  { email: 'ann@greensglobal.com', name: 'Anna Ann' },
];
const say = (text, extra = {}) => parseSpokenTask(text, { people, today: TODAY, myEmail: 'neil@greensglobal.com', ...extra });

describe('the whole sentence', () => {
  it('fills name, date, priority and person from one sentence', () => {
    const r = say('Call the HVAC vendor about the leak Friday, high priority, for Bob');
    expect(r.title).toBe('Call the HVAC vendor about the leak');
    expect(r.dueOn).toBe('2026-10-30');
    expect(r.priority).toBe('high');
    expect(r.assigneeIds).toEqual(['bob@greensglobal.com']);
    expect(r.matched.map((m) => m.kind).sort()).toEqual(['assignee', 'date', 'priority']);
    expect(r.matched.find((m) => m.kind === 'date').words).toBe('Friday');
  });

  it('keeps a sentence with nothing to read as the name, capitalized, and fills nothing else', () => {
    const r = say('order more gloves for the crew.');
    expect(r).toMatchObject({ title: 'Order more gloves for the crew', dueOn: '', priority: '', assigneeIds: [], matched: [] });
  });

  it('drops the opener and says "me" is the speaker', () => {
    const r = say('Remind me to renew the permit tomorrow, assign it to me');
    expect(r.title).toBe('Renew the permit');
    expect(r.dueOn).toBe('2026-10-30');
    expect(r.assigneeIds).toEqual(['neil@greensglobal.com']);
  });

  it('empty in, empty out', () => {
    expect(say('   ')).toEqual({ title: '', dueOn: '', priority: '', assigneeIds: [], matched: [] });
  });
});

describe('dates', () => {
  const due = (t) => say(`Pay the invoice ${t}`).dueOn;
  it('reads the relative words', () => {
    expect(due('today')).toBe('2026-10-29');
    expect(due('tonight')).toBe('2026-10-29');
    expect(due('tomorrow')).toBe('2026-10-30');
    expect(due('by tomorrow morning')).toBe('2026-10-30');
    expect(due('the day after tomorrow')).toBe('2026-10-31');
    expect(due('in 3 days')).toBe('2026-11-01');
    expect(due('in two weeks')).toBe('2026-11-12');
    expect(due('in a week')).toBe('2026-11-05');
    expect(due('in a couple of days')).toBe('2026-10-31');
    expect(due('next week')).toBe('2026-11-02');
    expect(due('by the end of the week')).toBe('2026-10-30');
    expect(due('end of the month')).toBe('2026-10-31');
  });
  it('weekdays: the next one after today; said on that weekday it is next week', () => {
    expect(due('on Monday')).toBe('2026-11-02');
    expect(due('Thursday')).toBe('2026-11-05');            // today is Thursday
    expect(due('this Saturday')).toBe('2026-10-31');
    expect(due('next Friday')).toBe('2026-11-06');          // Friday of next week
    expect(due('next Monday')).toBe('2026-11-02');
  });
  it('month and day, US numbers; a date already gone this year is not moved to next year', () => {
    expect(due('on November 3rd')).toBe('2026-11-03');
    expect(due('Nov 3')).toBe('2026-11-03');
    expect(due('by the 15th of December')).toBe('2026-12-15');
    expect(due('due 11/3')).toBe('2026-11-03');
    expect(due('on 1/5/2027')).toBe('2027-01-05');
    expect(due('on March 2')).toBe('');                    // March 2026 has gone - a slip, not next year
    expect(say('Pay the invoice on March 2').title).toBe('Pay the invoice on March 2');
    expect(due('due 10/15')).toBe('');
    expect(due('on 2/30')).toBe('');                       // not a date
  });
  it('never sets a past date', () => {
    expect(due('on 1/5/2025')).toBe('');
  });
  it('takes the date words (and their "by the") out of the name', () => {
    expect(say('Pay the invoice by the end of the week').title).toBe('Pay the invoice');
    expect(say('Pay the invoice the day after tomorrow').title).toBe('Pay the invoice');
    expect(say('Due Friday send the bid package').title).toBe('Send the bid package');
  });
});

describe('a weekday beside a written date (12/22/2026)', () => {
  const on = (text, today = '2026-12-22') => { const r = parseSpokenTask(text, { people, today }); return [r.title, r.dueOn]; };
  it('the written date is the date, and both phrases leave the name', () => {
    expect(on('Send the bid by Friday 1/8/2027')).toEqual(['Send the bid', '2027-01-08']);
    expect(on('Meet the vendor on Friday, January 8, 2027')).toEqual(['Meet the vendor', '2027-01-08']);
    expect(on('Submit next friday 1/8/2027')).toEqual(['Submit', '2027-01-08']);
    expect(on('Call the vendor by 1/8/2027 (Friday), high priority')).toEqual(['Call the vendor', '2027-01-08']);
    expect(on('Close the gate Friday the 13th of November', TODAY)).toEqual(['Close the gate', '2026-11-13']);
  });
  it('sets nothing when the two disagree or the date has gone', () => {
    for (const t of ['Pay it by Friday 1/9/2027', 'Submit next friday 1/8', 'Meet the vendor on Friday, January 8']) expect(on(t)).toEqual([t, '']);
  });
  it('inside a name it stays the name, and another date is still read', () => {
    expect(on("Prep Friday 12/25's agenda")).toEqual(["Prep Friday 12/25's agenda", '']);
    expect(on('Prep the Friday 12/25 agenda by Monday')).toEqual(['Prep the Friday 12/25 agenda', '2026-12-28']);
  });
});

describe('review fixes (10/30): less eager, dates before people', () => {
  it('a weekday or month inside the name stays the name', () => {
    expect(say('Prepare the Monday meeting agenda')).toMatchObject({ title: 'Prepare the Monday meeting agenda', dueOn: '' });
    expect(say('Review the March 3 invoice')).toMatchObject({ title: 'Review the March 3 invoice', dueOn: '' });
    expect(say('Review the invoice by March 3')).toMatchObject({ title: 'Review the invoice by March 3', dueOn: '' });
    expect(say('Review the invoice by Nov 3')).toMatchObject({ title: 'Review the invoice', dueOn: '2026-11-03' });
  });
  it('"this Friday" said on a Friday is today; a bare Friday is next week', () => {
    const fri = (t) => parseSpokenTask(`Pay the invoice ${t}`, { people, today: '2026-10-30' }).dueOn;
    expect(fri('this Friday')).toBe('2026-10-30');
    expect(fri('on Friday')).toBe('2026-11-06');
    expect(say('Book the crane this Saturday for Bob')).toMatchObject({ dueOn: '2026-10-31', assigneeIds: ['bob@greensglobal.com'] });
  });
  it('"for May 5" is a date, not a person called May; a month word alone is never a name', () => {
    expect(say('Order lunch for May 5')).toMatchObject({ title: 'Order lunch for May 5', dueOn: '', assigneeIds: [] });   // May 5 has gone
    expect(say('Order lunch for Nov 5')).toMatchObject({ title: 'Order lunch', dueOn: '2026-11-05', assigneeIds: [] });
    expect(say('Order lunch for May 5 at noon').assigneeIds).toEqual([]);
    expect(say('Call the vendor for May').assigneeIds).toEqual([]);
    expect(say('Call the vendor for May Chen').assigneeIds).toEqual(['may@greensglobal.com']);
  });
  it('a first name followed by a place or a number is not the assignee', () => {
    expect(say('Order parts for Austin site')).toMatchObject({ title: 'Order parts for Austin site', assigneeIds: [] });
    expect(say('Order parts for Austin').assigneeIds).toEqual(['austin@greensglobal.com']);
  });
  it('a possessive full name is what the task is about', () => {
    expect(say('Prepare for Robert Smith\'s review')).toMatchObject({ title: 'Prepare for Robert Smith\'s review', assigneeIds: [] });
  });
  it('a two-word name whose last name sits inside the first cuts the right words', () => {
    const r = say('Walk the site for Anna Ann tomorrow');
    expect(r.assigneeIds).toEqual(['ann@greensglobal.com']);
    expect(r.title).toBe('Walk the site');
  });
  it('"emergency" is urgent only as "it\'s an emergency"', () => {
    expect(say('Call the emergency line')).toMatchObject({ title: 'Call the emergency line', priority: '' });
    expect(say('Fix the main, it\'s an emergency')).toMatchObject({ title: 'Fix the main', priority: 'urgent' });
  });
});

describe('a possessive date word is part of the name (11/17/2026)', () => {
  const kept = (text, title = text) => {
    const r = say(text);
    expect(r.title).toBe(title);
    expect(r.dueOn).toBe('');
    expect(r.matched).toEqual([]);
  };
  it("today's, tomorrow's and tonight's stay in the name and set no date", () => {
    kept("Send agenda for tomorrow's meeting");
    kept("Review today's numbers");
    kept("Print tonight's guest list");
    kept('Send agenda for tomorrow\u2019s meeting');
  });
  it("this week's and next week's stay in the name", () => {
    kept("Post this week's schedule");
    kept("Draft next week's report");
  });
  it("a weekday's - bare, after a due word, or with next / this - stays in the name", () => {
    kept("Prep monday's call", "Prep monday's call");
    kept("Book a room for Friday's review");
    kept("Take notes on Monday's walkthrough");
    kept("Plan next Friday's lunch");
    kept("Confirm this Friday's delivery");
  });
  it('a real date beside the possessive is still read, and the possessive is not cut', () => {
    const r = say("Send agenda for tomorrow's meeting by Friday");
    expect(r.title).toBe("Send agenda for tomorrow's meeting");
    expect(r.dueOn).toBe('2026-10-30');
    const again = say("Send tomorrow's agenda tomorrow");
    expect(again.title).toBe("Send tomorrow's agenda");
    expect(again.dueOn).toBe('2026-10-30');
  });
});

describe('priority', () => {
  it('reads urgent and the three levels', () => {
    expect(say('Fix the gate asap').priority).toBe('urgent');
    expect(say('Fix the gate, it\'s urgent').title).toBe('Fix the gate');
    expect(say('Fix the gate as soon as possible').priority).toBe('urgent');
    expect(say('Fix the gate high priority').priority).toBe('high');
    expect(say('Fix the gate, low priority').priority).toBe('low');
    expect(say('Fix the gate with normal priority').priority).toBe('medium');
    expect(say('Fix the gate with normal priority').title).toBe('Fix the gate');
    expect(say('Ask Bob about the roof by Nov 3, it is urgent')).toMatchObject({ title: 'Ask Bob about the roof', priority: 'urgent', dueOn: '2026-11-03' });
  });
  it('"urgent" inside a name is the name', () => {
    expect(say('Urgent care appointment tomorrow')).toMatchObject({ title: 'Urgent care appointment', priority: '' });
  });
});

describe('assignee', () => {
  it('matches a full name or a first name one person has, and chains "and"', () => {
    expect(say('Walk the site for Alice Wong').assigneeIds).toEqual(['alice@greensglobal.com']);
    expect(say('Walk the site, assigned to Sarah').assigneeIds).toEqual(['sarah@greensglobal.com']);
    const r = say('Walk the site for Bob and Alice tomorrow');
    expect(r.assigneeIds).toEqual(['bob@greensglobal.com', 'alice@greensglobal.com']);
    expect(r.title).toBe('Walk the site');
    expect(r.dueOn).toBe('2026-10-30');
  });
  it('two people with that first name: nobody picked, the words stay', () => {
    const r = say('Call the plumber for Sam');
    expect(r.assigneeIds).toEqual([]);
    expect(r.title).toBe('Call the plumber for Sam');
    expect(say('Call the plumber for Sam Ortiz').assigneeIds).toEqual(['sam.ortiz@greensglobal.com']);
  });
  it('a possessive or a "to" recipient is not the assignee', () => {
    expect(say('Order flowers for Sarah\'s birthday').assigneeIds).toEqual([]);
    const r = say('Send the report to Bob');
    expect(r.assigneeIds).toEqual([]);
    expect(r.title).toBe('Send the report to Bob');
  });
  it('someone not in Nexus People is left in the name', () => {
    expect(say('Book the room for Jordan').title).toBe('Book the room for Jordan');
  });
});

describe('undoing a chip', () => {
  it('ignore puts the words back in the name', () => {
    const r = say('Call the vendor Friday for Bob', { ignore: ['date'] });
    expect(r.dueOn).toBe('');
    expect(r.title).toBe('Call the vendor Friday');
    expect(r.assigneeIds).toEqual(['bob@greensglobal.com']);
  });
});
