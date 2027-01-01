// Whose move a ticket is - the browser and the server read it the same way
// (Neil, 12/05/2026). The cases are ONE list, backend/ticket_move_cases.json,
// run here against move.js `moveOf` and in backend/test_ticket_move_parity.py
// against routers.tickets._is_their_move (the assign picker's count). No
// `needsReply` flag is given, so the browser's own copy of the needs-reply
// rule (queues.js) is checked against the server's as well.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { moveOf } from './move';

const here = dirname(fileURLToPath(import.meta.url));
const { cases } = JSON.parse(readFileSync(join(here, '../../../backend/ticket_move_cases.json'), 'utf8'));

const NOW = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const ticket = (c) => ({
  status: c.status, approvalStatus: c.approval, requesterId: c.requester, assigneeId: c.assignee,
  firstResponseAt: c.answered ? iso(NOW - 86400000) : '',
  resolvedAt: ['resolved', 'closed'].includes(c.status) ? iso(NOW - 86400000) : '',
  // A finished case says which side of the resolution the last words fell on.
  latestComment: c.lastPublicBy ? { authorId: c.lastPublicBy, internal: false,
    createdAt: iso('saidAfterResolved' in c ? NOW - (c.saidAfterResolved ? 0 : 2 * 86400000) : NOW - 3 * 86400000) } : null,
  followUpAt: c.followUp === 'past' ? iso(NOW - 3 * 3600000) : c.followUp === 'future' ? iso(NOW + 2 * 86400000) : '',
});

describe('whose move, as the server reads it too', () => {
  it('has the cases', () => { expect(cases.length).toBeGreaterThanOrEqual(15); });
  it.each(cases.map((c) => [c.name, c]))('%s', (_name, c) => {
    expect(moveOf(ticket(c), { now: NOW, me: c.assignee }) === 'yours').toBe(c.yours);
  });
});
