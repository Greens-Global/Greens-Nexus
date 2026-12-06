import { describe, it, expect } from 'vitest';
import { teamsChatUrl, teamsCallUrl, teamsVideoUrl, canReachOnTeams, teamsGroup, teamsGroupChatUrl, namesLine, discussInTeams, TEAMS_GROUP_MAX } from './teamsLinks';

describe('Teams deep links', () => {
  it('builds the 1:1 chat link, trimmed and encoded', () => {
    expect(teamsChatUrl(' Ana@greensglobal.com ')).toBe('https://teams.microsoft.com/l/chat/0/0?users=Ana%40greensglobal.com');
  });
  it('carries a prefilled message, encoded', () => {
    expect(teamsChatUrl('a@x.com', 'Hi Ana, about your time sheet:\n- 2 items'))
      .toBe('https://teams.microsoft.com/l/chat/0/0?users=a%40x.com&message=Hi%20Ana%2C%20about%20your%20time%20sheet%3A%0A-%202%20items');
  });
  it('builds the call and video links', () => {
    expect(teamsCallUrl('a@x.com')).toBe('https://teams.microsoft.com/l/call/0/0?users=a%40x.com');
    expect(teamsVideoUrl('a@x.com')).toBe('https://teams.microsoft.com/l/call/0/0?users=a%40x.com&withVideo=true');
  });
  it('reaches internal staff with a work email only', () => {
    expect(canReachOnTeams({ email: 'a@x.com' })).toBe(true);
    expect(canReachOnTeams({ email: 'a@x.com', external: true })).toBe(false);
    expect(canReachOnTeams({ email: 'a@x.com', isExternal: true })).toBe(false);
    expect(canReachOnTeams({ email: 'a@x.com', kind: 'guest' })).toBe(false);
    expect(canReachOnTeams({ email: '' })).toBe(false);
    expect(canReachOnTeams(null)).toBe(false);
    expect(canReachOnTeams('a@x.com')).toBe(true);
  });
  it('never offers to message yourself', () => {
    expect(canReachOnTeams({ email: 'Me@x.com' }, 'me@x.com')).toBe(false);
    expect(canReachOnTeams({ email: 'you@x.com' }, 'me@x.com')).toBe(true);
  });
});

// Discuss in Teams (Neil, 12/05/2026): one chat about a record.
describe('Discuss in Teams', () => {
  const people = new Map([
    ['ana@x.com', { email: 'ana@x.com', name: 'Ana Diaz' }],
    ['bo@x.com', { email: 'bo@x.com', name: 'Bo Chen' }],
    ['cy@x.com', { email: 'cy@x.com', name: 'Cy Odum' }],
    ['guest@partner.com', { email: 'guest@partner.com', name: 'Guest', external: true }],
    ['me@x.com', { email: 'me@x.com', name: 'Me Myself' }],
  ]);
  const nameOf = (e) => people.get(String(e).toLowerCase())?.name || '';

  it('keeps Nexus People once each, in order, without yourself, guests or unknown addresses', () => {
    expect(teamsGroup(['Ana@x.com', 'me@x.com', 'bo@x.com', 'ana@x.com', 'guest@partner.com', 'vendor@outside.com', '', null],
      { personById: people, myEmail: 'ME@x.com' })).toEqual(['Ana@x.com', 'bo@x.com']);
  });
  it('holds nobody while the people list has not loaded', () => {
    expect(teamsGroup(['ana@x.com'], { personById: new Map(), myEmail: 'me@x.com' })).toEqual([]);
  });
  it('stops at the cap', () => {
    const many = Array.from({ length: 40 }, (_, i) => `p${i}@x.com`);
    expect(teamsGroup(many)).toHaveLength(TEAMS_GROUP_MAX);
  });
  it('builds one chat link: people comma-joined, the chat named, the message typed', () => {
    expect(teamsGroupChatUrl(['ana@x.com', 'bo@x.com'], 'Gate Repair', 'Gate Repair - https://nexus.example/tasks?task=1'))
      .toBe('https://teams.microsoft.com/l/chat/0/0?users=ana%40x.com,bo%40x.com&topicName=Gate%20Repair&message=Gate%20Repair%20-%20https%3A%2F%2Fnexus.example%2Ftasks%3Ftask%3D1');
  });
  it('leaves the name off a chat with one other person (Teams names group chats only)', () => {
    expect(teamsGroupChatUrl(['ana@x.com'], 'Gate Repair')).toBe('https://teams.microsoft.com/l/chat/0/0?users=ana%40x.com');
  });
  it('says who in first names', () => {
    expect(namesLine(['Ana'])).toBe('Ana');
    expect(namesLine(['Ana', 'Bo'])).toBe('Ana and Bo');
    expect(namesLine(['Ana', 'Bo', 'Cy'])).toBe('Ana, Bo and Cy');
    expect(namesLine(['Ana', 'Bo', 'Cy', 'Di', 'Ed'])).toBe('Ana, Bo and 3 others');
  });
  it('gives the chat and who is in it, or null when there is nobody to talk to', () => {
    const chat = discussInTeams({ emails: ['ana@x.com', 'bo@x.com', 'me@x.com'], personById: people, myEmail: 'me@x.com', nameOf,
      topic: 'Gate Repair', link: 'https://nexus.example/tasks?task=1' });
    expect(chat.who).toBe('Ana and Bo');
    expect(chat.url).toContain('users=ana%40x.com,bo%40x.com&topicName=Gate%20Repair&message=Gate%20Repair%20-%20https');
    expect(discussInTeams({ emails: ['me@x.com', 'guest@partner.com'], personById: people, myEmail: 'me@x.com', nameOf })).toBeNull();
  });
});
