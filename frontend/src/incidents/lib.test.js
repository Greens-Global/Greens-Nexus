import { describe, it, expect } from 'vitest';
import { clock, fieldProblemsOf, sectionOf, stagesOf } from './lib';

describe('incidents lib', () => {
  it('shows a stored time on a 12-hour clock', () => {
    expect([clock('09:20'), clock('00:05'), clock('12:00'), clock('17:45'), clock('')]).toEqual(['9:20 AM', '12:05 AM', '12:00 PM', '5:45 PM', '']);
  });

  it('names the stages a case passes through, with the one in hand', () => {
    const names = (c) => stagesOf(c).map((s) => `${s.name}:${s.state}`);
    expect(stagesOf({ status: 'draft' })).toEqual([]);
    expect(names({ status: 'decided', notice: { followUpDate: '2027-01-06' }, trail: [] }))
      .toEqual(['Reported:done', 'Notice Ready:now', 'Delivered:todo', 'Signed:todo', 'Follow-Up:todo', 'Closed:todo']);
    // A case that went to HR first shows that stage; one waiting there is on it.
    expect(names({ status: 'submitted', trail: [{ action: 'sent_to_hr' }] }).slice(0, 2)).toEqual(['Reported:done', 'HR Review:now']);
    expect(names({ status: 'acknowledged', notice: { followUpDate: '2027-01-06' }, trail: [] })[4]).toBe('Follow-Up:now');
    expect(names({ status: 'refused', notice: { refused: true, followUpDate: '2027-01-06' }, trail: [] })[3]).toBe('Refused to Sign:done');
    // Closed with no notice (No Action, Not an Incident): no notice stages at all.
    expect(names({ status: 'closed', notice: null, trail: [{ action: 'sent_to_hr' }] })).toEqual(['Reported:done', 'HR Review:done', 'Closed:done']);
  });

  it('sorts a refusal into the fields the sheet can mark and the rest', () => {
    const e = { detail: { problems: ['a', 'b', 'c'], fields: [{ field: 'facts', message: 'a' }, { field: 'details:1', message: 'b' }, { field: '', message: 'c' }] } };
    expect(fieldProblemsOf(e)).toEqual({ fields: { facts: 'a', 'details:1': 'b' }, other: ['c'] });
    expect(fieldProblemsOf({ message: 'Offline' })).toEqual({ fields: {}, other: ['Offline'] });
    expect([sectionOf('details:0'), sectionOf('level'), sectionOf('nope')]).toEqual(['what', 'action', '']);
  });
});
