// ── Idle, unusual-activity and offline stretches (Neil, 12/07/2026) ───────────
// Fed once a second with the system idle time, the pointer position and the
// foreground window key. Reports STRETCHES, each under its own id, to
// POST /timeclock/agent/activity; the server keeps one row per stretch
// (backend/agent_stretches.py). Nothing here reads what is typed or sends where
// the pointer was - only the counts worked out below leave the PC.
//
//  idle     - no input for the policy's idle minutes (default 10). The tray
//             shows one quiet prompt as it starts; nothing else happens here.
//  unusual  - for 5+ minutes in a row, input kept the PC "active" while either
//             the idle timer reset on a machine-regular beat (a key or mouse
//             jiggler) or the pointer only twitched inside a few pixels, and
//             the foreground window never changed. Rules, no AI.
//  offline  - the agent could not reach Nexus during a shift; sent once the
//             link is back.

const crypto = require('crypto');

const REG_WINDOW_SEC = 300;        // regularity is judged over the last 5 minutes
const REG_MIN_RESETS = 3;
const REG_MAX_CV = 0.12;           // spread of the intervals / their mean - a person is far above this
const TINY_BOX_PX = 12;
const TINY_MIN_MOVES = 6;
const UNUSUAL_REPORT_MIN = 5;      // a stretch is reported once it reaches this many minutes

const iso = (ms) => new Date(ms).toISOString();
const newId = () => crypto.randomUUID();

let openIdle = null;               // {id, kind, startMs}
let openUnusual = null;            // {id, kind, startMs, key, minutes, detail}
let openOffline = null;
const closed = [];                 // finished stretches still to send

let prevIdle = 0;
let lastResetMs = 0;
let intervals = [];                // [{atMs, sec}] - seconds between idle-timer resets
let minute = null;                 // the minute being judged

function freshMinute(now) {
  return { startMs: now, maxIdle: 0, quietSecs: 0, moves: 0, otherInput: 0, minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity,
           last: null, keys: new Set() };
}

// One second of observation. `opts`: idleMin (prompt / record threshold),
// activeSec (the agent's idle cut-off for "working"), onIdleStart().
function tick(now, idleSec, cursor, windowKey, opts = {}) {
  const idleMin = opts.idleMin > 0 ? opts.idleMin : 10;

  // ── idle ──
  if (idleSec >= idleMin * 60) {
    if (!openIdle) {
      openIdle = { id: newId(), kind: 'idle', startMs: now - idleSec * 1000 };
      if (opts.onIdleStart) opts.onIdleStart(idleMin);
    }
  } else if (openIdle) {
    closed.push({ ...openIdle, endMs: now - idleSec * 1000, closed: true });
    openIdle = null;
  }

  // Did the pointer move this second? (Before the minute's `last` moves on.)
  const here = cursor ? `${cursor.x},${cursor.y}` : null;
  const moved = !!(minute && here !== null && minute.last !== null && minute.last !== here);

  // ── input regularity: when did the idle timer drop back? ──
  const wasReset = idleSec < prevIdle && prevIdle >= 1;
  if (minute && wasReset && !moved) minute.otherInput += 1;   // a key, a click or the wheel
  if (wasReset) {
    if (lastResetMs) intervals.push({ atMs: now, sec: (now - lastResetMs) / 1000 });
    lastResetMs = now;
  }
  prevIdle = idleSec;
  intervals = intervals.filter((i) => now - i.atMs <= REG_WINDOW_SEC * 1000);

  // ── the minute being judged ──
  if (!minute) minute = freshMinute(now);
  minute.maxIdle = Math.max(minute.maxIdle, idleSec);
  if (idleSec >= 2) minute.quietSecs += 1;
  minute.keys.add(windowKey || '');
  if (cursor) {
    const p = `${cursor.x},${cursor.y}`;
    if (minute.last !== null && minute.last !== p) {
      minute.moves++;
      minute.minX = Math.min(minute.minX, cursor.x); minute.maxX = Math.max(minute.maxX, cursor.x);
      minute.minY = Math.min(minute.minY, cursor.y); minute.maxY = Math.max(minute.maxY, cursor.y);
    }
    minute.last = p;
  }
  if (now - minute.startMs >= 60_000) {
    judgeMinute(now, opts.activeSec || 120);
    minute = freshMinute(now);
  }
}

function regularity() {
  if (intervals.length < REG_MIN_RESETS) return null;
  const xs = intervals.map((i) => i.sec);
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  if (mean < 2) return null;                  // resets faster than the clock can tell apart
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / xs.length);
  return sd / mean;
}

function judgeMinute(now, activeSec) {
  const m = minute;
  const cv = regularity();
  const regular = cv !== null && cv < REG_MAX_CV;
  // A twitching pointer is a jiggler only when it is the ONLY input: no key,
  // click or wheel all minute (otherInput), and the input is otherwise sparse
  // (someone typing keeps the idle timer near zero all minute).
  const tiny = m.moves >= TINY_MIN_MOVES && m.otherInput === 0 && m.quietSecs >= 20
    && (m.maxX - m.minX) <= TINY_BOX_PX && (m.maxY - m.minY) <= TINY_BOX_PX;
  const oneWindow = m.keys.size === 1;
  const key = [...m.keys][0] || '';
  const suspicious = m.maxIdle < activeSec && oneWindow && (regular || tiny)
    && (!openUnusual || openUnusual.key === key);
  if (suspicious) {
    if (!openUnusual) openUnusual = { id: newId(), kind: 'unusual', startMs: m.startMs, key, minutes: 0 };
    openUnusual.minutes += 1;
    openUnusual.detail = { resets: intervals.length, regularity: cv === null ? 1 : Math.round(cv * 1000) / 1000,
                           tinyMoves: tiny ? m.moves : 0, minutes: openUnusual.minutes };
  } else if (openUnusual) {
    if (openUnusual.minutes >= UNUSUAL_REPORT_MIN) closed.push({ ...openUnusual, endMs: now, closed: true });
    openUnusual = null;
  }
}

// The heartbeat failed (online=false) or came back (true), while clocked in.
function network(now, online, clockedIn) {
  if (!online && clockedIn && !openOffline) openOffline = { id: newId(), kind: 'offline', startMs: now };
  if (online && openOffline) {
    if (now - openOffline.startMs >= 60_000) closed.push({ ...openOffline, endMs: now, closed: true });
    openOffline = null;
  }
}

// What to send now: every finished stretch and the open ones so far.
function pending(now) {
  const wire = (s, endMs, isClosed) => ({ id: s.id, kind: s.kind, started_at: iso(s.startMs), ended_at: iso(endMs),
                                          closed: !!isClosed, detail: s.detail || undefined });
  const out = closed.map((s) => wire(s, s.endMs, true));
  if (openIdle) out.push(wire(openIdle, now, false));
  if (openUnusual && openUnusual.minutes >= UNUSUAL_REPORT_MIN) out.push(wire(openUnusual, now, false));
  return out;
}

// The server took them: forget the finished ones (open ones are sent again).
function sent(ids) {
  const done = new Set(ids);
  for (let i = closed.length - 1; i >= 0; i--) if (done.has(closed[i].id)) closed.splice(i, 1);
}

// Off the clock: nothing carries over into the next shift.
function reset() {
  openIdle = null; openUnusual = null; minute = null; intervals = []; lastResetMs = 0; prevIdle = 0;
}

module.exports = { tick, network, pending, sent, reset, _regularity: regularity };
