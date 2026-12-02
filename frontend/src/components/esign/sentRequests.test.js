import { describe, it, expect } from 'vitest';
import { waitingOn, stateLine, sortRequests, requestsCsv, signedCount } from './sentRequests';

// Sent Requests you can work from (Neil, 12/01/2026).
const NOW = Date.parse('2026-12-02T09:00:00Z');
const P = (name, status, ordinal, more = {}) => ({ id: name, name, email: `${name.split(' ')[0].toLowerCase()}@example.com`, partyRole: 'signer', status, ordinal, ...more });
const R = (title, createdAt, parties, more = {}) => ({ id: title, title, status: 'pending', routing: 'sequential', createdAt, parties, ...more });

const gate = R('Gate Access Policy', '2026-11-20T22:41:00Z', [P('Priya Nair', 'notified', 1)]);
const unit = R('Unit 214 Rental Addendum', '2026-12-02T05:07:00Z', [P('Jordan Avery', 'notified', 1)]);
const two = R('Service Agreement', '2026-11-25T17:12:00Z', [P('Dana Whitfield', 'signed', 1, { signedAt: '2026-11-29T17:00:00Z' }), P('Neil Kadakia', 'notified', 2), P('Copy Desk', 'waiting', 3, { partyRole: 'cc' })]);
const done = R('Old Lease', '2026-10-01T00:00:00Z', [P('Sam Okafor', 'signed', 1, { signedAt: '2026-10-02T00:00:00Z' })], { status: 'completed', completedAt: '2026-10-02T20:00:00Z' });

describe('waitingOn', () => {
  it('names the first person who has not signed, and counts from the send', () => {
    expect(waitingOn(gate, NOW)).toMatchObject({ names: ['Priya Nair'], days: 11 });
    expect(waitingOn(unit, NOW)).toMatchObject({ names: ['Jordan Avery'], days: 0 });
  });
  it('counts from the signature before them once one is in', () => {
    expect(waitingOn(two, NOW)).toMatchObject({ names: ['Neil Kadakia'], days: 2 });
    expect(signedCount(two)).toBe(1);
  });
  it('names everyone still out when all sign at once, and nobody on a finished envelope', () => {
    const all = R('Notice', '2026-11-30T09:00:00Z', [P('A One', 'notified', 1), P('B Two', 'signed', 2, { signedAt: '2026-12-01T09:00:00Z' }), P('C Three', 'viewed', 3)], { routing: 'parallel' });
    expect(waitingOn(all, NOW).names).toEqual(['A One', 'C Three']);
    expect(waitingOn(done, NOW)).toBeNull();
  });
});

describe('stateLine', () => {
  it('says whose turn it is and for how long', () => {
    expect(stateLine(gate, NOW)).toBe('Waiting on Priya Nair, 11 days');
    expect(stateLine(unit, NOW)).toBe('Waiting on Jordan Avery, sent today');
    expect(stateLine(two, NOW)).toBe('Waiting on Neil Kadakia, 2 days');
    expect(stateLine(R('x', '2026-12-01T08:00:00Z', [P('A One', 'notified', 1)]), NOW)).toBe('Waiting on A One, 1 day');
  });
  it('says how the others ended', () => {
    expect(stateLine(done, NOW)).toBe('Fully Executed 10/02/2026');
    expect(stateLine(R('d', '2026-11-01T00:00:00Z', [P('Lee Marsh', 'declined', 1)], { status: 'declined' }), NOW)).toBe('Declined by Lee Marsh');
    expect(stateLine({ status: 'voided', parties: [] }, NOW)).toBe('Voided');
    expect(stateLine({ status: 'expired', parties: [] }, NOW)).toBe('Expired');
  });
});

describe('sortRequests', () => {
  const list = [unit, done, two, gate];
  it('puts the longest wait first, then what is finished', () => {
    expect(sortRequests(list, 'waiting', NOW).map(r => r.title)).toEqual(['Gate Access Policy', 'Service Agreement', 'Unit 214 Rental Addendum', 'Old Lease']);
  });
  it('orders by the day it was sent, either way, and leaves the list it was given alone', () => {
    expect(sortRequests(list, 'newest', NOW)[0].title).toBe('Unit 214 Rental Addendum');
    expect(sortRequests(list, 'oldest', NOW)[0].title).toBe('Old Lease');
    expect(list[0]).toBe(unit);
  });
});

describe('requestsCsv', () => {
  it('writes one line an envelope with US dates and quoted commas', () => {
    const csv = requestsCsv([two, { ...done, title: 'Lease, Unit 9', expiresOn: '2026-12-15' }], NOW).split('\r\n');
    expect(csv[0]).toBe('Document,Status,Waiting On,Days Waiting,Signed,Signers,Recipients,Sent,Expires,Completed,Sent By');
    expect(csv[1]).toBe('Service Agreement,Partially Executed,Neil Kadakia,2,1,2,Dana Whitfield <dana@example.com>; Neil Kadakia <neil@example.com>,11/25/2026,,,');
    expect(csv[2].startsWith('"Lease, Unit 9",Fully Executed,,,1,1,')).toBe(true);
    expect(csv[2]).toContain(',12/15/2026,10/02/2026,');
  });
});
