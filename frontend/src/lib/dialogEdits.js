// What has been typed or picked in a popup and not saved yet - the one answer
// lib/dialogGuard.js asks before a popup closes (Neil, 12/22/2026: Done on a
// goal closed it with an unsaved progress note in it, and nothing asked).
//
// It used to be a mark put on the popup at the first keystroke and never taken
// off, which was fine while only a click outside asked. Done and Close ask now
// too, so the answer has to be right BOTH ways: work that would be lost asks,
// and a popup whose work is saved closes without a word. So each field keeps
// what it held before the person touched it (`base`) and what they last left
// in it (`last`):
//
//   - `last` back to `base` (typed, then deleted) is not a change.
//   - `last` is what the PERSON left: a field the screen empties by itself (a
//     chip box after Enter, a note box after its save) keeps its edit until a
//     save takes it.
//   - A save takes an edit when a successful write that started after it carries
//     the value (`noteWrite`, called by api.js), or when the person pressed that
//     popup's own Save. A reply typed beside a switch that saves by itself is
//     not taken by the switch's save.
//
// Pickers that are not real form fields (DateField, PersonSelect) say so with
// noteEdit().

const edits = new Map();          // popup -> Map(field -> edit)
const bases = new WeakMap();      // field -> what it held when first reached
const presses = new WeakMap();    // popup -> { seq, at } of its last Save press
let seq = 0;

const SAVE_PRESS_MS = 2500;       // a Save's first request leaves well within this
const TICK_MS = 3000;             // a switch or a tick that saves by itself
// Requests that only ASK the server something carry typed words without saving them.
// Whole words of the path: /checkins is a save, /check is a question.
const ASKS = /[/-](preview|search|check|validate|resolve-link|suggest\w*|lookup|dry-run|parse|estimate|rephrase|seen|presence|heartbeat)(?=[-/?]|$)/i;

const isTick = (el) => el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio');
export const fieldOf = (el) => el?.closest?.('[contenteditable="true"], [contenteditable=""]') || el;

function valueOf(el) {
  if (isTick(el)) return !!el.checked;
  if (el.tagName === 'INPUT' && el.type === 'file') return [...(el.files || [])].map((f) => f.name).join('|');
  if ('value' in el && el.tagName !== 'BUTTON' && el.tagName !== 'LI') return String(el.value ?? '');
  return el.textContent || '';
}

// A field reached (focus, a press) before anything changed in it.
export function noteReach(target) {
  const el = fieldOf(target);
  if (!(el instanceof Element) || !el.matches('input, textarea, select, [contenteditable]')) return;
  if (!bases.has(el)) bases.set(el, valueOf(el));
}

// The person changed a field of this popup.
export function noteInput(popup, target) {
  const el = fieldOf(target);
  const last = valueOf(el);
  // Never reached first (a script, a dropped file): any value is a change.
  const base = bases.get(el);
  put(popup, el, base, last, isTick(el) ? 'tick' : el.type === 'file' ? 'file' : 'words');
}

// A picker that is not a form field: what it held, what was picked.
export function notePick(popup, el, before, after) {
  const say = (v) => (v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));
  const known = edits.get(popup)?.get(el);
  put(popup, el, known ? known.base : say(before), say(after), Array.isArray(after) ? 'list' : 'words');
}

function put(popup, el, base, last, kind) {
  if (!edits.has(popup)) edits.set(popup, new Map());
  // The same value said again is not a new edit: a box that saves on Enter is told
  // "change" once more as it goes, after its save left, and the popup then asked
  // about work that was saved (a loan's rate changed in place, 12/30/2026).
  const known = edits.get(popup).get(el);
  if (known && known.base === base && known.last === last) return;
  seq += 1;
  edits.get(popup).set(el, { base, last, kind, seq, at: Date.now() });
}

export function hasEdits(popup) {
  const m = edits.get(popup);
  if (!m) return false;
  for (const e of m.values()) if (e.last !== e.base && !e.going) return true;
  return false;
}
// A save still under way: closing the browser tab would cut it off.
export function savesUnderWay() {
  return editedPopups().some((p) => [...edits.get(p).values()].some((e) => e.going));
}
export function dropEdits(popup) { edits.delete(popup); }
export function editedPopups() {
  for (const p of [...edits.keys()]) if (!p.isConnected) edits.delete(p);
  return [...edits.keys()];
}

function take(popup, el, e) {
  const m = edits.get(popup);
  if (m?.get(el) === e) m.delete(el);
  bases.set(el, e.last);
}

// Cancel pressed inside a popup: an editor that closes with it (a row changed
// in place) takes its typed words along, and the popup owes nothing for them.
export function noteCancel(popup) {
  const here = [...(edits.get(popup) || [])].filter(([el]) => el.isConnected);
  if (here.length) setTimeout(() => { const m = edits.get(popup); for (const [el, e] of here) if (!el.isConnected && m?.get(el) === e) m.delete(el); }, 60);
}

// "Save" pressed in a popup (or its form sent).
export function noteSavePress(popup) { presses.set(popup, { seq, at: Date.now() }); }

// ── Did this write carry that value? ─────────────────────────────────────────
const plain = (s) => String(s ?? '').replace(/<[^>]*>/g, ' ').replace(/&(#\d+|#x[\da-f]+|[a-z]+);/gi, ' ').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const usDay = (s) => { const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s); return m ? `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : null; };

function leaves(body) {
  const out = [];
  let run = '';   // a document saved as JSON holds one sentence in many pieces
  const walk = (v, key) => {
    if (out.length > 20000) return;
    if (v && typeof v === 'object') {
      if (Array.isArray(v)) v.forEach((x) => walk(x));
      else Object.entries(v).forEach(([k, x]) => walk(x, k));
    } else { out.push(v); if (typeof v === 'string' && key !== 'type') run += v; }
  };
  if (typeof body === 'string') { try { walk(JSON.parse(body)); } catch { out.push(body); } }
  else if (typeof FormData !== 'undefined' && body instanceof FormData) body.forEach((v) => out.push(typeof v === 'string' ? v : v?.name || ''));
  if (run) out.push(run);
  return out;
}

function carried(e, list) {
  const last = String(e.last).trim();
  if (e.kind === 'list') {
    let want; try { want = JSON.parse(last); } catch { want = []; }
    const texts = new Set(list.map((v) => String(v ?? '')));
    return want.every((v) => texts.has(typeof v === 'object' ? JSON.stringify(v) : String(v)));
  }
  const day = usDay(last);
  const num = last !== '' && Number.isFinite(Number(last.replace(/[$,%\s]/g, ''))) ? Number(last.replace(/[$,%\s]/g, '')) : null;
  const words = plain(last);
  return list.some((v) => {
    if (last === '') return v === '' || v === null;
    if (num !== null && typeof v !== 'boolean' && v !== '' && v !== null && [num, num * 100, num / 100].includes(Number(v))) return true;
    const s = String(v ?? '');
    if (s === last || (day && s.startsWith(day))) return true;
    return words.length >= 3 && plain(s).includes(words);
  });
}

const nothing = Object.assign(() => {}, { failed() {} });
// Called as a write leaves: what it returns is called once the server took it
// (`.failed()` when it did not). What the write carries is on its way from the
// moment it leaves - a box that saves as it loses the focus sends its words on
// the very press that closes the popup - so it is not asked about meanwhile,
// and it is owed again if the write fails.
export function noteWrite(path, body) {
  if (!editedPopups().length || ASKS.test(path || '')) return nothing;
  const now = Date.now();
  let list = null;
  const taken = [];
  for (const [popup, m] of edits) {
    const press = presses.get(popup);
    const bySave = press && now - press.at <= SAVE_PRESS_MS ? press.seq : 0;
    for (const [el, e] of m) {
      if (e.last === e.base) continue;
      const mine = e.seq <= bySave || e.kind === 'file' || (e.kind === 'tick' ? now - e.at <= TICK_MS : carried(e, list ??= leaves(body)));
      if (mine) { e.going = (e.going || 0) + 1; taken.push([popup, el, e]); }
    }
  }
  if (!taken.length) return nothing;
  return Object.assign(() => taken.forEach(([popup, el, e]) => take(popup, el, e)), { failed: () => taken.forEach(([, , e]) => { e.going -= 1; }) });
}
