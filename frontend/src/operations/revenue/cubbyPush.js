// Operations > ECRI Management: the words for a rent change on its way to
// Cubby (12/09/2026). The server decides every state (backend/routers/
// ops_revenue.py); this file only names them, counts them in one sentence and
// splits a long batch into the groups the push route takes.
//
// A state is plain colored words on the row's own line - never a pill
// (CLAUDE.md, the 11/17 rule). `tone`: ok = green, warn = yellow with an icon
// (a warning is never orange), bad = red, muted = grey, '' = the ink.

export const CHANGE_STATE = {
  pending:   { words: 'Pending',             tone: '' },
  held:      { words: 'Held',                tone: 'warn' },
  pushed:    { words: 'Sent',                tone: '' },
  confirmed: { words: 'Confirmed in Cubby',  tone: 'ok' },
  mismatch:  { words: "Doesn't Match Cubby", tone: 'bad' },
  unknown:   { words: 'Not Sure It Landed',  tone: 'warn' },
  in_file:   { words: 'In Import File',      tone: '' },
  entered:   { words: 'Entered in Cubby',    tone: 'ok' },
  failed:    { words: 'Failed',              tone: 'bad' },
  removed:   { words: 'Removed',             tone: 'muted' },
};

export const stateOf = (status) => CHANGE_STATE[status] || { words: status || '-', tone: '' };

// Rows Check Again may re-read in Cubby (nothing is sent).
export const CHECKABLE = ['unknown', 'mismatch', 'pushed', 'in_file'];
// Rows a person may push one at a time, and mark Entered in Cubby by hand.
export const PUSHABLE = ['pending', 'failed'];
export const ENTERABLE = ['pending', 'held', 'failed', 'unknown', 'mismatch', 'in_file'];

// The push route takes at most this many change ids a call.
export const PUSH_GROUP = 25;

export function inGroups(ids, size = PUSH_GROUP) {
  const out = [];
  for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size));
  return out;
}

// The sentence's words for each state, in the order they are said.
const SAID = [
  ['confirmed', 'confirmed in Cubby'],
  ['entered', 'entered in Cubby'],
  ['pushed', 'sent'],
  ['in_file', 'in an import file'],
  ['pending', 'waiting'],
  ['held', 'held'],
  ['unknown', 'not sure'],
  ['mismatch', (n) => (n === 1 ? "doesn't match Cubby" : "don't match Cubby")],
  ['failed', 'failed'],
];

// The server's `counts` when it sends them, else counted from the rows.
export function countsOf(batch) {
  if (batch?.counts && typeof batch.counts === 'object') return batch.counts;
  const out = {};
  (batch?.changes || []).forEach((c) => { out[c.status] = (out[c.status] || 0) + 1; });
  return out;
}

// "140 tenants - 120 confirmed in Cubby - 12 waiting - 5 held - 3 not sure":
// only the states that have someone in them.
export function batchSentence(batch) {
  const counts = countsOf(batch);
  const live = Object.entries(counts).reduce((n, [k, v]) => (k === 'removed' ? n : n + (Number(v) || 0)), 0);
  const total = batch?.count ?? live;
  const parts = [`${total} ${total === 1 ? 'tenant' : 'tenants'}`];
  SAID.forEach(([key, word]) => {
    const n = Number(counts[key]) || 0;
    if (n) parts.push(`${n} ${typeof word === 'function' ? word(n) : word}`);
  });
  return parts.join(' - ');
}

// Push buttons show only where a push can go out: the switch on, a Manager
// key on this server, a Manager and above pressing, and the production API
// (pushHere false = a dev or local copy that never pushes).
export function mayPushHere(batch) {
  return !!(batch?.pushOn && batch?.pushReady && batch?.mayPush !== false && batch?.pushHere !== false);
}
