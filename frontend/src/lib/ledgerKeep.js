// Accounting opens at once (12/29/2026, Visesh: "how do we make accounting
// instantaneous"). Two rules, both in this browser tab's memory only - never
// in its storage, because these are the company's books:
//
// - A LEDGER REPORT already read is shown again without asking, for as long as
//   the books are the ones it was read from. Every accounting answer says
//   which sync of Intacct it came from (X-Ledger-Version, routers/accounting.py);
//   a newer one empties what is kept. When nothing has been heard from the
//   server for a minute, the report is asked for as before - so a figure is
//   never older here than the server's own copy by more than that minute.
// - A TAB somebody points at starts loading before the click: the reads it
//   made last time are sent again, and the first ask for each takes that
//   answer. One use, thirty seconds, gone with any change saved.
//
// Refresh (fresh=1) goes past both, and a change of person empties both.
const REPORTS = /^\/accounting\/(reports\/(pnl|balance-sheet|trial-balance|cash-position|buckets|locations|dimensions)|accounts)(\?|$)/;
const AHEAD = /^\/(accounting|leasing)\//;
// Never read ahead: work that starts something, a search, one record, pay, and
// what is only a file or a poll.
const NOT_AHEAD = /\/(scan|search|entry|entry-editor|compensation|tax-returns|payroll|export|jobs?|status|egnyte|email|share|pdf|person|preview)([/?-]|$)|[?&]fresh=/;

const HEARD_MS = 60_000;
const AHEAD_MS = 30_000;
const REPORTS_MAX = 120;
const AHEAD_EACH = 10;

const reports = new Map();   // path -> { v, text }
const ahead = new Map();     // path -> { at, promise }
const lastReads = new Map(); // tab -> Set of paths
let version = '';
let heardAt = 0;
let tab = '';
let pointing = 0;            // reads being sent ahead are not the open tab's own

/** The answer's own text when it may be shown again as it is, else undefined. */
export function keptReport(path, now = Date.now()) {
  if (!version || now - heardAt >= HEARD_MS) return undefined;
  const hit = reports.get(path);
  return hit && hit.v === version ? hit.text : undefined;
}

/** Every accounting answer passes here: what it says of the books, and a report kept. */
export function heard(path, v, text, now = Date.now()) {
  if (!v || !AHEAD.test(path)) return;
  if (v !== version) { reports.clear(); ahead.clear(); version = v; }
  heardAt = now;
  if (!text || !REPORTS.test(path)) return;
  reports.delete(path);
  reports.set(path, { v, text });
  if (reports.size > REPORTS_MAX) reports.delete(reports.keys().next().value);
}

// This person's Refresh brought a newer ledger. The server moves everyone to it
// once its reports are prepared (up to two minutes, backend/acct_store.py);
// until then this browser asks for the new figures itself, or the next report
// opened would show the old ones again.
const NEWER_MS = 180_000;
let newerUntil = 0;
export function newerLedger(now = Date.now()) { reports.clear(); ahead.clear(); newerUntil = now + NEWER_MS; }
export const wantsNewer = (path, now = Date.now()) => now < newerUntil && (REPORTS.test(path) || path.startsWith('/accounting/dashboard/'));

/** A change was saved: what was read ahead may be from before it. */
export function dropAhead() { ahead.clear(); }

export function clearLedgerKeep() {
  reports.clear(); ahead.clear(); lastReads.clear();
  version = ''; heardAt = 0; newerUntil = 0;
}

/** The tab on screen: the reads made from now on are its own. */
export function openTab(name) {
  tab = name || '';
  if (tab) lastReads.set(tab, new Set());
}

/** A read the open tab made, remembered as a question only. */
export function noteRead(path) {
  if (!tab || pointing || !AHEAD.test(path) || NOT_AHEAD.test(path)) return;
  const mine = lastReads.get(tab);
  if (mine && mine.size < AHEAD_EACH) mine.add(path);
}

/** Take an answer already on its way, once. */
export function takeAhead(path, now = Date.now()) {
  const hit = ahead.get(path);
  if (!hit) return undefined;
  ahead.delete(path);
  return now - hit.at < AHEAD_MS ? hit.promise : undefined;
}

/** Somebody points at a tab: send its last reads now. `ask(path)` is api.js's. */
export function readAhead(name, ask, now = Date.now()) {
  if (!name || name === tab) return;
  for (const path of lastReads.get(name) || []) {
    const hit = ahead.get(path);
    if ((hit && now - hit.at < AHEAD_MS) || keptReport(path, now) !== undefined) continue;
    pointing += 1;
    let promise;
    try { promise = ask(path); } finally { pointing -= 1; }
    // A failure is not an answer: the tab then asks for itself.
    promise.catch(() => { if (ahead.get(path)?.promise === promise) ahead.delete(path); });
    ahead.set(path, { at: now, promise });
  }
}
