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
  // An In Import File row that was left out: Nexus keeps watching the old
  // file (withdrawnUntil) in case someone imports it anyway.
  withdrawn: { words: 'Left Out - Watching the File', tone: 'muted' },
};

// Rows no longer in the batch: never pushed, entered, left out or checked,
// never counted in its total, never a reason to keep it from Cancel.
export const OUT_OF_BATCH = ['removed', 'withdrawn'];

export const stateOf = (status) => CHANGE_STATE[status] || { words: status || '-', tone: '' };

// These lists say what the server allows (backend/routers/ops_revenue.py) -
// change them together with it.
// Rows Check Again may re-read in Cubby (nothing is sent). The server also
// takes a Confirmed row; the screen keeps to the ones still in question.
export const CHECKABLE = ['unknown', 'mismatch', 'pushed', 'in_file'];
// Rows a person may push, one at a time or in Push the Whole Batch. A Held row
// is read again in Cubby by the server before anything is sent.
export const PUSHABLE = ['pending', 'held', 'failed'];
// Rows a person may mark Entered in Cubby by hand. Never Not Sure It Landed:
// press Check Again first (the server answers 409).
export const ENTERABLE = ['pending', 'held', 'failed', 'mismatch', 'in_file'];
// Rows Leave Out takes out of an approved or notified batch (Managers and
// above). An In Import File row always leaves (Left Out - Watching the File):
// Nexus keeps watching the file it went out in.
export const LEAVABLE = ['pending', 'held', 'failed', 'in_file'];
// While a row is here the batch cannot be canceled: it is in Cubby, on its
// way there, or in an import file someone may still load.
// A rent typed in Cubby by hand is in Cubby all the same (12/27/2026).
export const CANCEL_BLOCKED = ['in_file', 'pushed', 'unknown', 'mismatch', 'confirmed', 'entered'];
// Rows the notice letters leave out until Cubby's change is checked.
export const LETTERS_LEFT_OUT = ['mismatch', 'unknown'];

// Mark Not Sent: a Not Sure It Landed row, at least this long after it was
// sent. The server reads Cubby again before it puts the row back to Pending.
export const NOT_SENT_AFTER_MS = 30 * 60 * 1000;

export function mayMarkNotSent(change, now = Date.now()) {
  if (change?.status !== 'unknown') return false;
  const at = Date.parse(change.pushedAt || '');
  return Number.isFinite(at) && now - at >= NOT_SENT_AFTER_MS;
}

export const cancelBlocked = (batch) => (batch?.changes || []).some((c) => CANCEL_BLOCKED.includes(c.status));
// How many tenants the letters leave out: the rows to check, or what the last
// print said (it also leaves out a tenant on hold or moving out).
export const lettersLeftOut = (batch) => Math.max(
  (batch?.changes || []).filter((c) => LETTERS_LEFT_OUT.includes(c.status)).length,
  Number((batch?.audit || []).find((a) => a.action === 'letters')?.detail?.leftOut) || 0);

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
  ['withdrawn', 'left out'],
];

// The server's `counts` when it sends them, else counted from the rows.
export function countsOf(batch) {
  if (batch?.counts && typeof batch.counts === 'object') return batch.counts;
  const out = {};
  (batch?.changes || []).forEach((c) => { out[c.status] = (out[c.status] || 0) + 1; });
  return out;
}

// "140 tenants - 120 confirmed in Cubby - 12 waiting - 5 held - 3 not sure -
// 2 left out" (a row left out while Nexus watches its file is not one of the 140):
// only the states that have someone in them.
export function batchSentence(batch) {
  const counts = countsOf(batch);
  const live = Object.entries(counts).reduce((n, [k, v]) => (OUT_OF_BATCH.includes(k) ? n : n + (Number(v) || 0)), 0);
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
