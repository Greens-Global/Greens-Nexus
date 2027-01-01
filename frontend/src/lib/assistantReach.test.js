import { describe, it, expect } from 'vitest';
import { changesWords, readsWords } from './assistantReach';

describe('what an assistant reaches, in words', () => {
  it('names only what the person\u2019s own access has', () => {
    expect(readsWords({})).toBe('your tasks, tickets and the Knowledge Base');
    expect(readsWords({ areas: { schedule: 1, approvals: true } })).toBe('your tasks, tickets, the Knowledge Base, your schedule and what waits on you in Approvals');
    expect(readsWords({ marketing: 1, areas: { schedule: 3, approvals: true, operations: true } }))
      .toBe('your tasks, tickets, the Knowledge Base, your schedule, the Shift Planner for your teams, what waits on you in Approvals, your facilities\u2019 unit counts and your locations\u2019 Google reviews');
  });

  it('an area that is off is not named', () => {
    expect(readsWords({ areas: { schedule: 0, approvals: false, operations: false } })).toBe('your tasks, tickets and the Knowledge Base');
  });

  it('a manager is told it can mark people out and fix their Time Sheets', () => {
    expect(readsWords({ areas: { timeSheets: 1 } })).toMatch(/and your Time Sheet$/);
    expect(changesWords({ areas: { timeSheets: 1 } })).not.toMatch(/Time Sheet/);
    expect(readsWords({ areas: { timeSheets: 2 } })).toMatch(/hours, never pay/);
    expect(changesWords({ areas: { timeSheets: 2 } })).toMatch(/mark your people out and fix their Time Sheets.*a Time Sheet change cannot be taken back\.$/);
  });

  it('says a schedule change is a draft and what cannot be taken back', () => {
    const plain = changesWords({ areas: { schedule: 2 } });
    expect(plain).not.toMatch(/schedule|time off/);
    expect(plain).toMatch(/tickets and ticket replies cannot be taken back\.$/);
    const all = changesWords({ marketing: 2, areas: { schedule: 3, timeOff: true } });
    expect(all).toMatch(/answer Google reviews in public/);
    expect(all).toMatch(/nobody is told and the team sees nothing until you share them/);
    expect(all).toMatch(/one request at a time, after a preview/);
    expect(all).toMatch(/tickets, ticket replies, a shared schedule and a time off decision cannot be taken back\.$/);
  });
});
