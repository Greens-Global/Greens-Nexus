import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api';
import { AWAITING, CHECK, FIELD_LABEL, LINE_FIELDS, idName, lineBody, memoOnlyDone, picksOf, reclassLabel, inIntacct } from './AmaReclass';
import { putAway, waitForPush } from './pushJobs';

// The changes to a journal entry's lines (Neil, 12/22/2026: "How do I see
// original and the change?" and "When the journal entry opens it should be
// editable also there"). ONE set of changes, read by the line's slide-out
// (AmaLineSheet) and the whole entry (EntryGrid), so what is typed in one is
// already there in the other.
//
// It adds no write path of its own (CLAUDE.md, Reclassify Transactions):
//   - a line on an Ask My Accountant account is proposed as before
//     (/ask/lines/reclass) - with the bookkeeper until one pushes it;
//   - any other line is a bookkeeper's, staged through Reclassify
//     Transactions, so its history and Undo hold it too;
//   - every push is AMA's own preview and push.
// The amount and the date are never on the list (Neil, 12/22/2026: "not
// changeable and shouldn't be").

/** The nine fields, in Intacct's order: the words of a line, then its dimensions. */
export const EDIT_FIELDS = [
  { key: 'account', label: 'GL Account', source: 'gl' },
  { key: 'memo', label: 'Memo' },
  ...['vendor', 'location', 'department', 'customer', 'employee', 'project', 'item'].map((k) => ({ key: k, label: FIELD_LABEL[k], source: k })),
];
const trimmed = (v) => String(v || '').trim();

/** What a line holds now, as text, by field. A card charge's words are on its
 *  card transaction (`cardMemo`): they are what the line says. */
export function heldBy(row) {
  return {
    account: trimmed(`${row.accountNo || ''} ${row.accountTitle || ''}`),
    memo: row.memo || row.cardMemo || '',
    vendor: row.vendor || '', customer: row.customer || '',
    location: trimmed(`${row.entityCode || ''} ${row.entityName || ''}`),
    department: row.department || '', employee: row.employee || '', project: row.project || '', item: row.item || '',
  };
}

/** What a saved change sets, by field: {account: {id, name}, memo: 'words', vendor: ...}. */
export function changeSetOf(rv) {
  if (!rv?.status) return {};
  const out = {};
  if (rv.toAccount) out.account = { id: rv.toAccount, name: rv.toAccountTitle || '' };
  if (rv.newMemo) out.memo = rv.newMemo;
  return { ...out, ...picksOf(rv) };
}

const textOf = (key, v) => (key === 'memo' ? v || '' : idName(v));
const sameSet = (a, b) => {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((k) => (k === 'memo' ? (a.memo || '') === (b.memo || '') : (a[k]?.id || '') === (b[k]?.id || '')));
};

/** Pushed, and nothing more may be picked here: its GL has moved. */
export const landed = (rv) => rv?.status === 'Pushed' && !!rv.toAccount;
/** A change still Nexus's own: waiting, or sent back. */
export const waiting = (rv) => rv?.status === AWAITING || rv?.status === 'Sent Back';

/** One field of one line: {original, next, state} - `state` '' | 'draft'
 *  (picked, not saved) | 'saved' | 'pushed'. */
export function fieldState(line, rv, draft, key) {
  const now = heldBy(line.row)[key];
  const before = rv?.before?.[key];
  if (!draft && rv?.status === 'Pushed') {
    const done = changeSetOf(rv)[key];
    if (!done) return { original: now, next: '', state: '' };
    const was = key === 'account' ? trimmed(`${rv.accountNo || ''} ${rv.accountTitle || ''}`) || now : before ? idName(before) : now;
    return { original: was, next: textOf(key, done), state: 'pushed' };
  }
  const saved = memoOnlyDone(rv) ? {} : changeSetOf(rv);
  // A change pushed without a GL move leaves the line open: what it set is what the line says now.
  const said = memoOnlyDone(rv) ? changeSetOf(rv)[key] : null;
  const set = draft || saved;
  const original = said ? textOf(key, said) : now;
  if (!(key in set)) return { original, next: '', state: '' };
  const same = key in saved && textOf(key, saved[key]) === textOf(key, set[key]);
  return { original, next: textOf(key, set[key]), state: same ? 'saved' : 'draft' };
}

/** Why a line cannot be changed ('' when it can). `ama` = it sits on an Ask
 *  My Accountant account; `source` = it is the money side of the entry. */
export function lockedWhy(line, rv, { isBookkeeper = false } = {}) {
  if (line.source) return 'The bank or card side of the entry - it follows the charge';
  if (line.row.readOnly) return line.row.readOnly;
  if (!Number(line.row.amount)) return 'This line holds no amount';
  if (landed(rv)) return 'Already changed in Intacct';
  if (rv?.status === CHECK) return 'Check this line in Intacct first';
  if (rv?.status === 'Pushing') return 'Being pushed right now';
  if (rv?.status === AWAITING && !isBookkeeper) return 'With the bookkeeper - only a bookkeeper can change it now';
  if (!line.ama && !line.asked && !isBookkeeper) return 'Only a bookkeeper changes a line that is not on Ask My Accountant';
  return '';
}

/** May this line's GL be picked here? An AMA line's by anyone who may change it, any other line's by a bookkeeper. */
export const glOpen = (line, isBookkeeper) => !!line.ama || !!isBookkeeper;

/** A line as Reclassify Transactions stages it. */
function stagePick(row) {
  const b = lineBody(row);
  return { id: b.lineId, entryId: b.entryId, entryNo: b.entryNo, accountNo: b.accountNo, accountTitle: b.accountTitle, date: b.date, amount: b.amount,
    description: b.description, vendor: row.vendor || '', entity: b.entityCode, department: b.departmentId };
}

const DIFFERENT_CARDS = /different credit card transactions/i;

/** The change set over some lines.
 *  `lines` = [{key, row, ama, asked, source}]; `reviews` = {key: the change
 *  saved on it}; `onSaved(key, review)` tells the list. */
export function useLineEdits({ lines, reviews: given, isBookkeeper = false, onSaved }) {
  const [drafts, setDrafts] = useState({});
  const [mine, setMine] = useState({});                  // reviews saved here, over the ones handed in
  const [busy, setBusy] = useState('');                  // '' | save | preview | push | back
  const [error, setError] = useState('');
  const [previews, setPreviews] = useState([]);
  const [result, setResult] = useState(null);
  const [pushing, setPushing] = useState(0);             // lines on their way to Intacct
  const reviews = useMemo(() => ({ ...(given || {}), ...mine }), [given, mine]);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const byKey = useMemo(() => Object.fromEntries(lines.map((l) => [l.key, l])), [lines]);

  const savedSet = (key) => (memoOnlyDone(reviews[key]) ? {} : changeSetOf(reviews[key]));
  const setOf = (key) => drafts[key] || savedSet(key);
  const dirtyKeys = Object.keys(drafts).filter((k) => byKey[k] && !sameSet(drafts[k], savedSet(k)));
  const reset = () => { setPreviews([]); setResult(null); setError(''); };

  /** Pick (or with null keep) one field of one line. */
  const setField = (key, field, value) => {
    const line = byKey[key];
    if (!line) return;
    const next = { ...setOf(key) };
    const now = fieldState(line, reviews[key], {}, field).original;
    const same = field === 'memo' ? trimmed(value) === trimmed(now) : value && now.split(' ')[0] === value.id;
    if (!value || same || (field === 'memo' && !trimmed(value))) delete next[field];
    else next[field] = field === 'memo' ? trimmed(value) : { id: value.id, name: value.name || '' };
    setDrafts((d) => ({ ...d, [key]: next }));
    reset();
  };
  const discard = (only) => { setDrafts((d) => (only ? Object.fromEntries(Object.entries(d).filter(([k]) => !only.includes(k))) : {})); reset(); };

  const keep = (key, rv) => {
    if (!alive.current) return;
    setMine((m) => ({ ...m, [key]: { ...(reviews[key]?.id === rv?.id && reviews[key]?.before ? { before: reviews[key].before } : {}), ...rv } }));
    setDrafts((d) => { const n = { ...d }; delete n[key]; return n; });
  };
  /** Save every line changed: proposed, staged or taken back. Answers the reviews by key, or null. */
  const saveAll = async (only) => {
    const out = {};
    const staged = new Map();
    for (const key of dirtyKeys.filter((k) => !only || only.includes(k))) {
      const { row, ama } = byKey[key];
      const set = drafts[key];
      const rv = reviews[key];
      const { account, memo = '', ...fields } = set;
      if (!Object.keys(set).length) {
        out[key] = await api.withdrawAskReclass(rv.id);
      } else if (ama || !isBookkeeper) {
        out[key] = await api.proposeAskReclass({
          ...lineBody(row), toAccount: account?.id || '', toAccountTitle: account?.name || '', partyKind: '', partyId: '', partyName: '',
          fields, memo: waiting(rv) ? rv.reclassMemo || '' : '', newMemo: memo,
        });
      } else {
        // The same change on several lines is one batch in Reclassify's history.
        const to = { account: account?.id || '', accountTitle: account?.name || '', memo, ...fields };
        const id = JSON.stringify(to);
        staged.set(id, { to, keys: [...(staged.get(id)?.keys || []), key] });
        continue;
      }
      keep(key, out[key]);
      onSaved?.(key, out[key]);
    }
    for (const { to, keys } of staged.values()) {
      await api.stageReclassify({ lines: keys.map((k) => stagePick(byKey[k].row)), to });
      const fresh = await api.getAskEntryChanges(byKey[keys[0]].row.entryId);
      for (const k of keys) {
        const rv = (fresh?.changes || []).find((c) => c.lineId === byKey[k].row.lineId);
        if (!rv) throw new Error('The change was saved, but could not be read back. Close this and open it again.');
        out[k] = rv;
        keep(k, rv);
        onSaved?.(k, rv);
      }
    }
    return out;
  };
  const run = async (what, call) => {
    setBusy(what);
    setError('');
    try { return await call(); } catch (e) {
      if (alive.current) setError(e?.message || (what === 'save' ? 'Could not save the change.' : what === 'preview' ? 'Could not preview the change.' : 'The push did not go through.'));
      return null;
    } finally { if (alive.current) setBusy(''); }
  };
  const save = (only) => run('save', async () => { reset(); return saveAll(only); });

  /** The lines a push would send, once saved. */
  const readyIds = (over = {}, only = null) => lines.filter((l) => !only || only.includes(l.key)).map((l) => over[l.key] || reviews[l.key]).filter((rv) => rv?.id && (rv.status === AWAITING || (rv.status === CHECK && !inIntacct(rv)))).map((rv) => rv.id);
  /** Save what is not saved, then read from Intacct exactly what a push would change.
   *  Card charges are each their own card transaction, which Intacct takes one at a time. */
  const preview = (only) => run('preview', async () => {
    reset();
    const ids = readyIds(await saveAll(only), only);
    if (!ids.length) throw new Error('Nothing here is waiting to be pushed.');
    const all = await api.previewAskPush(ids);
    let list = [{ ...all, ids }];
    if (ids.length > 1 && (all.entries || []).some((e) => (e.problems || []).some((p) => DIFFERENT_CARDS.test(p)))) {
      list = [];
      for (const id of ids) list.push({ ...(await api.previewAskPush([id])), ids: [id] });
    }
    if (alive.current) setPreviews(list);
    return list;
  });
  const pushable = previews.filter((p) => p.previewId);
  const pushCount = pushable.reduce((n, p) => n + (p.pushIds || p.ids).length, 0);
  /** Send exactly what the preview showed. Several card charges are each read again and sent on their own.
   *  Answered at once: the lines read Pushing, and what Intacct said comes back to the list even if this is closed. */
  const push = () => run('push', async () => {
    if (!pushable.length) return null;
    const ids = pushable.flatMap((p) => p.pushIds || p.ids);
    const { job } = await api.startAskPush(pushable.length > 1 ? { ids } : { ids, previewId: pushable[0].previewId });
    const tell = (list) => list.forEach((rv) => {
      const key = lines.find((l) => reviews[l.key]?.id === rv.id || l.key === rv.lineId)?.key;
      if (key) { keep(key, rv); onSaved?.(key, rv); }
    });
    if (alive.current) { setPreviews([]); setPushing(ids.length); }
    tell(Object.values(reviews).filter((rv) => rv && ids.includes(rv.id)).map((rv) => ({ ...rv, status: 'Pushing' })));
    waitForPush(job.id).then((end) => {
      tell(end.reviews || []);
      if (alive.current) { setPushing(0); setResult(end); putAway(end); }
    });
    return job;
  });
  const sendBack = (key, note) => run('back', async () => {
    const rv = await api.sendBackAskReclass(reviews[key].id, note);
    keep(key, rv);
    onSaved?.(key, rv);
    reset();
    return rv;
  });

  /** A person looked in Intacct and the change is there: marked pushed, nothing sent. */
  const markChecked = (key) => run('check', async () => {
    const rv = await api.markAskChecked(reviews[key].id);
    keep(key, rv);
    onSaved?.(key, rv);
    reset();
    return rv;
  });

  const changesOn = (key) => Object.keys(setOf(key)).length;
  /** What Save, Preview and Push act on: `only` these lines, or the whole entry.
   *  The line's own view never saves or pushes another line. */
  const scope = (only = null) => {
    const dirty = dirtyKeys.some((k) => !only || only.includes(k));
    return { dirty, waitingCount: readyIds({}, only).length, pushCount, busy, push, save: () => save(only), preview: () => preview(only), discard: () => discard(only) };
  };
  return {
    drafts, reviews, busy, error, previews, result, pushing, pushCount, dirtyKeys, setField, discard, save, preview, push, sendBack, markChecked, changesOn, scope, clear: reset,
    dirty: dirtyKeys.length > 0, waitingCount: readyIds().length,
    state: (line, field) => fieldState(line, reviews[line.key], drafts[line.key], field),
    locked: (line) => lockedWhy(line, reviews[line.key], { isBookkeeper }),
  };
}

const many = (n, one, more = `${one}s`) => `${n} ${n === 1 ? one : more}`;

const STANDS = { 'Ready to Push': 'ready to push', 'Awaiting Bookkeeper': 'with the bookkeeper', 'Sent Back': 'sent back', 'Check In Intacct': 'to check in Intacct', 'Edited In Intacct': 'made in Intacct', 'Pushed To Intacct': 'made in Intacct' };

/** Where the changes stand, in words: "3 changes on 2 lines, not saved yet". */
export function changeWords(edit, keys) {
  const drafted = keys.filter((k) => edit.dirtyKeys.includes(k));
  const on = keys.filter((k) => (drafted.length || edit.reviews[k]?.status) && edit.changesOn(k));
  const across = on.length > 1 ? ` on ${on.length} lines` : '';
  if (drafted.length) {
    const count = keys.reduce((n, k) => n + edit.changesOn(k), 0);
    return count ? `${many(count, 'change')}${across}, not saved yet` : 'a change taken off, not saved yet';
  }
  const rvs = keys.map((k) => edit.reviews[k]).filter((rv) => rv?.status);
  if (!rvs.length) return '';
  const labels = [...new Set(rvs.map((rv) => reclassLabel(rv)))];
  const total = rvs.reduce((n, rv) => n + Object.keys(changeSetOf(rv)).length, 0);
  return `${many(total, 'change')}${across}${labels.length === 1 ? ` ${STANDS[labels[0]] || labels[0]}` : ''}`;
}
