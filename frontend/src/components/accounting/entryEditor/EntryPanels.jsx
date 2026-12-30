import { useEffect, useRef, useState } from 'react';
import { Check, Paperclip, Plus, X } from 'lucide-react';
import { api } from '../../../api';
import { formatDateTime } from '../../../lib/datetime';
import { Modal, localTodayISO } from '../../../tasks/components';
import { filesFromPaste, storeTaskFile } from '../../../tasks/lib';
import LoadingButton from '../../../ui/LoadingButton';
import { dialog } from '../../../ui/dialog';
import { SkeletonBlocks } from '../../AsyncState';
import { PushHelp } from '../AmaReclass';
import { FieldPick } from '../FieldPick';
import { useAccountingPrefs } from '../prefs';
import { CODE_KEYS, HEAD_LABEL, LABEL, live, money, nextDue, parseAmount, periodOf, plusMinus, shares } from './entryModel';
import { formatDate } from '../../../lib/datetime';

const REASON_MIN = 5;
const FILE_MAX = 50 * 1024 * 1024;
const FILES_MAX = 20;

/** Everything that will change in Intacct, what it moves on the books, every check, and why. */
export function ReviewCard({ review, opened, draft, doc = null, pairs = [], words, reason: first, onClose, onPost, onPosting, onPosted, onStopped, onNext = null }) {
  const [reason, setReason] = useState(first || '');
  const [res, setRes] = useState(null);
  const [error, setError] = useState('');
  const ch = review.changes;
  const isNew = opened.kind === 'new';
  const period = periodOf({ date: draft.header.date, lines: live(draft), closedThrough: opened.closedThrough, opens: opened.opens, parents: opened.parents, fmtDate: formatDate });
  const no = new Map(draft.lines.map((l, i) => [l.id, i + 1]));
  const stop = review.problems.filter((p) => p.code !== 'reason');
  const ready = !stop.length && (isNew || !ch.books || reason.trim().length >= REASON_MIN);
  const say = (kind, v) => words(kind, v) || 'None';
  const amt = (v) => `${money(v)} ${v < 0 ? 'credit' : 'debit'}`;
  // Every field of an added or removed line: the review leaves nothing out.
  const row = (l) => [say('account', l.account), amt(l.side * l.cents), ...CODE_KEYS.filter((k) => k !== 'account' && l[k]).map((k) => words(k, l[k])), l.memo && `"${l.memo}"`].filter(Boolean).join(', ');
  const codes = new Set(review.problems.map((p) => p.code));
  const unTouched = Object.keys(review.unusual || {}).filter((id) => !ch.lines.some((r) => r.id === id));
  const entities = new Set(draft.lines.filter((l) => !l.removed).map((l) => opened.entities[l.location] || l.location));
  const checks = [
    !codes.has('balance') && !codes.has('total') && { ok: true, text: opened.card ? `The lines add up to the bank\u2019s charge, ${money(opened.card.total)}` : `Debits and credits are both ${money(draft.lines.filter((l) => !l.removed && l.side > 0).reduce((t, l) => t + l.cents, 0))}` },
    !opened.card && !codes.has('entity') && { ok: true, text: review.sourceEntity ? `Money moves between entities. Intacct adds the lines that balance each one, from ${review.sourceEntity}` : entities.size > 1 ? 'Each entity balances on its own' : 'It stays inside one entity' },
    !codes.has('closed') && !codes.has('entry') && period.state !== 'closed' && (period.state === 'open' ? { ok: true, text: `The period is open for ${formatDate(draft.header.date)}` } : { ok: false, text: 'Intacct did not say whether this period is closed. It does not take an entry in a closed one.' }),
    !isNew && !codes.has('locked') && { ok: true, text: 'No reconciled or bank line changes' },
    isNew && review.live && !stop.length && { ok: true, text: 'Intacct does not have this exact entry yet' },
    !isNew && !codes.has('stale') && { ok: true, text: 'Nobody changed this entry in Intacct since you opened it' },
    ...unTouched.map((id) => ({ ok: false, text: `Line ${no.get(id)} still looks unusual: ${review.unusual[id]} You did not change it, so it stays as it is.` })),
  ].filter(Boolean);
  // What came back is said at the top: bring it into sight, the reason box is at the foot.
  const top = useRef(null);
  useEffect(() => { if (res || error || review.problems.some((p) => p.code !== 'reason')) top.current?.scrollIntoView?.({ block: 'nearest' }); }, [res, error, review]);
  const go = async (another) => {
    setError(''); setRes(null);
    let got;
    try { got = await onPost(reason.trim()); } catch (e) { setError(e?.message || 'It could not be posted.'); throw e; }
    if (!got) return false;                       // the server found something: the card shows it
    if (got.outcome === 'posting' && another) { onNext(); return false; }
    if (got.outcome === 'posting') { onPosting(); return false; }   // under way: nobody waits here for Intacct
    if (got.outcome === 'posted') return () => onPosted();
    setRes(got);
    return false;
  };
  const over = res && res.outcome !== 'dry_run' ? res : null;
  return (
    <Modal title={isNew ? 'Review New Journal Entry' : `Review ${opened.card ? `Card Charge ${opened.base.header.reference || ''}` : `Journal Entry ${opened.entryNo}`}`} placement="center" width={760} zIndex={4000} onClose={over ? onStopped : onClose} noguard
      footer={(
        <div data-ee-card="" style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', width: '100%' }}>
          <button type="button" className="secondary-btn ee-btn" onClick={over ? onStopped : onClose}>{over ? 'Close The Review' : 'Back To Editing'}</button>
          {!over && isNew && onNext && <LoadingButton className="secondary-btn ee-btn" disabled={!ready} onClick={() => go(true)} busyLabel="Posting…" doneLabel="Posted">Post &amp; Start Another</LoadingButton>}
          {!over && <LoadingButton className="primary-btn ee-btn" disabled={!ready} onClick={() => go(false)} busyLabel="Posting…" doneLabel="Posted">Post To Intacct</LoadingButton>}
        </div>
      )}>
      <div className="ee-review">
        <p className="ee-dim" ref={top}>{review.live ? (isNew ? 'This is the whole entry as it goes into Intacct.' : 'This is everything that will change in Intacct.') : 'Posting to Intacct is switched off on this server. This writes down what would be sent and changes nothing.'}</p>
        {stop.length > 0 && <ul className="ee-stop" role="alert">{stop.map((p) => <li key={p.text}>{p.text}</li>)}</ul>}
        {over && (over.outcome === 'check'
          ? <div className="ee-stop" role="alert">Intacct has not confirmed this. Nothing is sent again until you have checked it. <PushHelp help={over.help} error={over.error} /></div>
          : <div className="ee-stop" role="alert"><PushHelp help={over.help} error={over.error} lead={over.outcome === 'held' ? 'Nothing was sent. ' : 'Intacct did not take it, and nothing changed. '} /></div>)}
        {res?.outcome === 'dry_run' && <p role="status">Written down. Nothing was sent to Intacct, and your draft is kept.</p>}
        {error && <p className="ee-stop" role="alert">{error}</p>}
        <h4>{isNew ? 'The Entry' : 'Changes'}</h4>
        <ul className="ee-list">
          {(isNew ? [['Journal', draft.header.journal], [HEAD_LABEL.date, formatDate(draft.header.date)], draft.header.reverse ? [HEAD_LABEL.reverse, formatDate(draft.header.reverse)] : ['', ''], [HEAD_LABEL.reference, draft.header.reference], [HEAD_LABEL.description, draft.header.description], ['Attachments', (doc?.files || []).length ? `${doc.files.map((f) => f.name).join(', ')}${draft.header.attach === false ? ', kept in Nexus only' : ''}` : '']].filter(([, v]) => v).map(([label, after]) => ({ key: label, label, after })) : ch.header).map((h) => <li key={h.key}><span>Entry</span><span>{h.label || HEAD_LABEL[h.key]}</span><span>{!isNew && <><s>{(h.key === 'date' ? formatDate(h.before) : h.before) || 'None'}</s> </>}<b>{(h.key === 'date' ? formatDate(h.after) : h.after) || 'None'}</b></span></li>)}
          {ch.lines.map((r) => (r.kind === 'changed'
            ? r.fields.map((f) => <li key={`${r.id}${f.key}`}><span>Line {no.get(r.id)}</span><span>{LABEL[f.key]}</span><span><s>{f.key === 'amount' ? amt(f.before) : f.key === 'memo' ? f.before || 'None' : say(f.key, f.before)}</s> <b>{f.key === 'amount' ? amt(f.after) : f.key === 'memo' ? f.after || 'None' : say(f.key, f.after)}</b></span></li>)
            : <li key={r.id}><span>Line {no.get(r.id)}</span><span>{isNew ? (r.after.side > 0 ? 'Debit' : 'Credit') : r.kind === 'added' ? 'Added' : 'Removed'}</span><span>{r.kind === 'added' ? <b>{row(r.after)}</b> : <s>{row(r.before)}</s>}</span></li>))}
        </ul>
        <h4>What Moves On The Books</h4>
        {review.moves.account.length + review.moves.location.length === 0 ? <p className="ee-dim">No balance moves.</p> : (
          <div className="ee-moves">
            {['account', 'location'].map((k) => (review.moves[k].length > 0 && (
              <ul key={k} aria-label={k === 'account' ? 'By account' : 'By location'}>{review.moves[k].map((m) => <li key={m.code}><span>{words(k, m.code) || 'No location'}</span><b>{plusMinus(m.change)}</b></li>)}</ul>
            )))}
          </div>
        )}
        {pairs.length > 0 && (
          <>
            <h4>Lines Intacct Will Add</h4>
            <p className="ee-dim">From {words('location', review.sourceEntity) || review.sourceEntity}, one pair for each line in another entity. They are checked one by one after the post.</p>
            <ul className="ee-list">{pairs.map((p) => <li key={p.key}><span>{p.side > 0 ? 'Debit' : 'Credit'}</span><span>{money(p.cents)}</span><span>{words('location', p.location)}, {p.memo.replace('Inter-entity due', 'due').replace(/: (\S+)$/, (_, e) => ` ${words('location', e)}`)}</span></li>)}</ul>
          </>
        )}
        <h4>Checks</h4>
        <ul className="ee-ticks">{checks.map((c) => <li key={c.text} className={c.ok ? undefined : 'is-warn'}>{c.ok ? <Check size={15} aria-label="Yes" /> : <b aria-label="Look">!</b>}<span>{c.text}</span></li>)}</ul>
        {!over && (
          <label className="ee-why"><span>{isNew ? 'A note for the history (optional)' : `Why are you changing it?${ch.books ? '' : ' (optional)'}`}</span>
            <input type="text" value={reason} maxLength={1000} autoFocus={!isNew} onChange={(e) => setReason(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault(); }} />
            <small>Kept in the entry&apos;s history here{opened.card ? '' : ' and in Intacct'}.</small>
          </label>
        )}
      </div>
    </Modal>
  );
}

const PERIOD = /[\s,\-–]*\b(?:(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s*,?\s*(?:20)\d{2}|\d{1,2}\/(?:\d{1,2}\/)?20\d{2}|20\d{2})\s*$/i;
/** The entry kept to start from again: its lines, with or without the amounts, and how often it comes back as a draft. */
export function TemplateCard({ draft = null, template = null, onClose, onSave, onRemove = null }) {
  // "Accrued Electricity - December 2026" is this month's entry; the template is "Accrued Electricity".
  const [name, setName] = useState(() => { if (template) return template.name; const d = draft.header.description || ''; return d.replace(PERIOD, '').trim() || d; });
  const [amounts, setAmounts] = useState(template ? template.amounts : true);
  const [repeats, setRepeats] = useState(template?.repeats || '');
  const [error, setError] = useState('');
  const save = () => { setError(''); return onSave({ name: name.trim(), amounts, repeats }).catch((e) => { setError(e?.message || 'Could not save the template.'); throw e; }); };
  const next = template ? (repeats === template.repeats ? template.next : '') : nextDue(draft.header.date, repeats, localTodayISO());
  const hint = `${next ? `The next one is ${formatDate(next)}. ` : ''}It waits under Not Posted Yet and you get a bell. Nothing posts by itself.`;
  const pick = (value, label, hint) => <label className="ee-pick" key={label}><input type="radio" name="ee-repeats" checked={repeats === value} onChange={() => setRepeats(value)} /><span>{label}{hint && <small>{hint}</small>}</span></label>;
  return (
    <Modal title={template ? 'Change Template' : 'Save As Template'} placement="center" width={520} zIndex={4000} onClose={onClose}
      footer={<div data-ee-card="" style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', width: '100%' }}>{onRemove && <button type="button" className="ee-quiet is-bad" style={{ marginRight: 'auto' }} onClick={onRemove}>Remove</button>}<button type="button" className="secondary-btn ee-btn" onClick={onClose}>Cancel</button><LoadingButton className="primary-btn ee-btn" disabled={!name.trim()} onClick={save} busyLabel="Saving…" doneLabel="Saved">{template ? 'Save' : 'Save Template'}</LoadingButton></div>}>
      <div className="ee-split">
        <label className="ee-why"><span>Name</span><input type="text" value={name} maxLength={100} onChange={(e) => setName(e.target.value)} /></label>
        <label className="ee-pick"><input type="checkbox" checked={amounts} onChange={(e) => setAmounts(e.target.checked)} /><span>Keep the amounts<small>Off keeps the accounts and locations, and you type the amounts each time.</small></span></label>
        <h4>Make A Draft From It</h4>
        {pick('', 'Only when I use it')}
        {pick('month', 'Every month', repeats === 'month' && hint)}
        {pick('quarter', 'Every quarter', repeats === 'quarter' && hint)}
        {pick('year', 'Every year', repeats === 'year' && hint)}
        {error && <p className="is-bad" role="alert">{error}</p>}
      </div>
    </Modal>
  );
}

const PCT = (v) => { const c = parseAmount(v); return c == null || c < 0 ? null : c; };   // hundredths of a percent
const pctText = (p) => String(p / 100);
/** One line shared across locations by percent. The shares always add up: the last one takes the odd cent. */
export function SplitCard({ line, words, nameOf, onClose, onSplit }) {
  const [prefs, setPrefs] = useAccountingPrefs();
  const saved = Array.isArray(prefs.entrySplits) ? prefs.entrySplits : [];
  const start = { location: line.location, name: nameOf('location', line.location) };
  const [parts, setParts] = useState([{ ...start, text: '50' }, { location: '', name: '', text: '50' }]);
  const [open, setOpen] = useState(-1);
  const [keep, setKeep] = useState('');
  const pcts = parts.map((p) => PCT(p.text));
  const sum = pcts.reduce((t, p) => t + (p || 0), 0);
  const whole = pcts.every((p) => p > 0) && sum === 10000;
  const each = whole ? shares(line.cents, pcts) : pcts.map((p) => Math.floor((line.cents * (p || 0)) / 10000));
  const twice = new Set(parts.map((p) => p.location)).size !== parts.length;
  const ready = whole && !twice && parts.every((p) => p.location) && each.every((c) => c > 0);
  const set = (i, more) => setParts((ps) => ps.map((p, j) => (j === i ? { ...p, ...more } : p)));
  const even = () => setParts((ps) => { const s = shares(10000, ps.map((_, i) => (i ? Math.floor(10000 / ps.length) : 10000 - Math.floor(10000 / ps.length) * (ps.length - 1)))); return ps.map((p, i) => ({ ...p, text: pctText(s[i]) })); });
  const done = () => {
    if (keep.trim()) setPrefs((cur) => ({ entrySplits: [...(Array.isArray(cur.entrySplits) ? cur.entrySplits : []).filter((x) => x.name !== keep.trim()), { name: keep.trim().slice(0, 60), parts: parts.map((p, i) => ({ location: p.location, name: p.name, percent: pcts[i] })) }].slice(-20) }));
    onSplit(parts.map((p, i) => ({ location: p.location, name: p.name, percent: pcts[i] })));
  };
  return (
    <Modal title="Split This Line" placement="center" width={560} zIndex={4000} onClose={onClose} noguard
      footer={<div data-ee-card="" style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', width: '100%' }}><button type="button" className="secondary-btn ee-btn" onClick={onClose}>Cancel</button><button type="button" className="primary-btn ee-btn" disabled={!ready} onClick={done}>Split The Line</button></div>}>
      <div className="ee-split">
        <p className="ee-dim">{words('account', line.account)}, {money(line.cents)} {line.side > 0 ? 'debit' : 'credit'}, by location.</p>
        {saved.length > 0 && <p className="ee-dim">Use a saved split: {saved.map((s) => <button key={s.name} type="button" className="ee-quiet is-set" onClick={() => setParts(s.parts.map((p) => ({ location: p.location, name: p.name, text: pctText(p.percent) })))}>{s.name}</button>)}</p>}
        <div className="ee-split-rows">
          {parts.map((p, i) => (
            <div key={i}>{/* a part has no id of its own: its place is what it is */}
              {open === i ? <FieldPick source="location" label="Location" onPick={(o) => set(i, { location: o.id, name: o.name })} onDone={() => setOpen(-1)} />
                : <button type="button" className="ee-quiet is-set" onClick={() => setOpen(i)}>{p.location ? p.name || p.location : 'Pick a location'}</button>}
              <span className="ee-pct"><input type="text" inputMode="decimal" aria-label={`Percent for part ${i + 1}`} value={p.text} onChange={(e) => set(i, { text: e.target.value })} />%</span>
              <b>{money(each[i])}</b>
              <button type="button" className="ee-icon" aria-label={`Take part ${i + 1} off`} title="Take this part off" disabled={parts.length < 3} onClick={() => setParts((ps) => ps.filter((_, j) => j !== i))}><X size={14} /></button>
            </div>
          ))}
        </div>
        <p><button type="button" className="ee-quiet" onClick={() => setParts((ps) => [...ps, { location: '', name: '', text: pctText(Math.max(0, 10000 - sum)) }])}><Plus size={14} aria-hidden="true" /> Add A Location</button>
          <button type="button" className="ee-quiet" onClick={even}>Split Evenly</button></p>
        <p role="status" className={whole && !twice ? undefined : 'is-bad'}>{twice && parts.every((p) => p.location) ? 'A location is there twice.' : whole ? `Adds up to 100%, ${money(line.cents)}.` : `Adds up to ${pctText(sum)}%. It has to be 100%.`}</p>
        <label className="ee-why"><span>Save this split as (optional)</span><input type="text" value={keep} maxLength={60} placeholder="Insurance by building" onChange={(e) => setKeep(e.target.value)} /></label>
      </div>
    </Modal>
  );
}

const count = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;
function changeWords(ch) {
  const n = (k) => (ch.lines || []).filter((r) => r.kind === k);
  const f = n('changed').reduce((t, r) => t + r.fields.length, 0) + (ch.header || []).length;
  return [f && `${count(f, 'field')} changed`, n('added').length && `${count(n('added').length, 'line')} added`, n('removed').length && `${count(n('removed').length, 'line')} removed`].filter(Boolean).join(', ') || 'No change';
}
const RESULT = { check: 'not confirmed by Intacct', failed: 'Intacct did not take it', dry_run: 'written down only, posting was off' };

/** The files behind the change, the questions asked on the entry, and every change made to it from Nexus. */
export function SupportHistory({ opened, doc, ed, editable, words, changed, onClose, onPutBack }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const file = useRef(null);
  useEffect(() => {
    let alive = true;
    api.entryEditHistory(opened.id).then((d) => { if (alive) setData(d); }).catch((e) => { if (alive) setError(e?.message || 'Could not read the history.'); });
    return () => { alive = false; };
  }, [opened.id, opened.state]);
  const add = async (list) => {
    const files = [...list];
    if (!files.length || !editable) return;
    if (doc.files.length + files.length > FILES_MAX) { setError(`${FILES_MAX} files at most.`); return; }
    setError('');
    for (const f of files) {
      setBusy(f.name);
      try {
        const url = await storeTaskFile(f, null, 'accounting/entries', FILE_MAX);
        if (!url || url.startsWith('data:')) throw new Error('file storage is not set up here');
        ed.change((d) => ({ ...d, files: [...d.files, { name: f.name.slice(0, 200), url, size: `${Math.max(1, Math.round(f.size / 1024))} KB` }] }), { undo: false });
      } catch (e) { setError(`"${f.name}" could not be stored: ${e?.message || 'the upload failed'}.`); }
    }
    setBusy('');
  };
  const back = (v) => dialog.confirm(`The entry is filled in as it was before the change on ${formatDateTime(v.at)}.${changed ? ' What you have typed is replaced.' : ''} You review it, and nothing is posted until you do.`,
    { title: 'Put The Entry Back?', confirmText: 'Put Back', cancelText: 'Keep It' }).then((ok) => {
    if (!ok) return undefined;
    setError('');
    return ed.flush().then(() => api.putBackEntryEdit(opened.id, ed.rev(), v.id)).then(onPutBack).catch((e) => setError(e?.message || 'Could not put it back.'));
  });
  const files = (list, off) => list.map((f, i) => <li key={f.url}><a href={f.url} target="_blank" rel="noreferrer">{f.name}</a><span className="ee-dim">{f.size}</span>{off && <button type="button" className="ee-icon" aria-label={`Take ${f.name} off`} title="Take this file off" onClick={() => off(i)}><X size={14} /></button>}</li>);
  return (
    <aside className="ee-side" aria-label="Support and history" onPaste={(e) => { const f = filesFromPaste(e); if (f.length) { e.preventDefault(); add(f); } }}>
      <header><h4>Support &amp; History</h4><button type="button" className="ee-icon" onClick={onClose} aria-label="Close Support & History" title="Close"><X size={18} /></button></header>
      {error && <p className="is-bad" role="alert">{error}</p>}
      <h5>Support</h5>
      <ul className="ee-files">{files(doc.files, editable ? (i) => ed.change((d) => ({ ...d, files: d.files.filter((_, j) => j !== i) }), { undo: false }) : null)}</ul>
      {editable ? (
        <p className="ee-dim"><input ref={file} type="file" multiple hidden onChange={(e) => { add(e.target.files); e.target.value = ''; }} />
          <button type="button" className="secondary-btn ee-btn" disabled={!!busy} onClick={() => file.current?.click()}><Paperclip size={14} aria-hidden="true" /> {busy ? `Storing ${busy}` : 'Add A File'}</button> or press Ctrl+V.{opened.kind === 'new' ? '' : ' Kept with this change in Nexus, not sent to Intacct.'}</p>
      ) : !doc.files.length && <p className="ee-dim">No files on this change.</p>}
      {opened.kind === 'new' && editable && (
        <label className="ee-pick"><input type="checkbox" checked={doc.draft.header.attach !== false} onChange={(e) => { const on = e.target.checked; ed.edit((d) => ({ ...d, header: { ...d.header, attach: on } })); }} />
          <span>Attach In Intacct Too<small>The files go in just before the entry. Off keeps them in Nexus only.</small></span></label>
      )}
      <h5>Questions</h5>
      {!data && !error && <SkeletonBlocks count={2} />}
      {data && !data.questions.length && <p className="ee-dim">Nobody has asked about this entry.</p>}
      <ul>{data?.questions.map((q) => <li key={q.id}><b>{q.question}</b><span className="ee-dim">{q.by}, {formatDateTime(q.at)}, on {words('account', q.accountNo)}</span>{q.reply ? <span>{q.replyBy}: {q.reply}</span> : <span className="ee-dim">No answer yet.</span>}</li>)}</ul>
      <h5>History</h5>
      {data && !data.rows.length && <p className="ee-dim">Not changed from Nexus yet. Changes made in Intacct itself are in Intacct&apos;s own history.</p>}
      <ul>
        {data?.rows.map((v) => (
          <li key={v.id}>
            <b>{v.made ? `Entry made in Nexus, ${count((v.changes.lines || []).length, 'line')}` : changeWords(v.changes)}</b>
            <span className="ee-dim">{v.byName}, {formatDateTime(v.at)}{RESULT[v.outcome] ? '. ' : ''}{RESULT[v.outcome] && <span className="is-bad">{RESULT[v.outcome]}</span>}</span>
            {v.reason && <span>{v.reason}</span>}
            {v.note && <span className="is-warn">{v.note}</span>}
            {v.error && v.outcome !== 'posted' && <span className="ee-dim">{v.error}</span>}
            {v.files.length > 0 && <ul className="ee-files">{files(v.files)}</ul>}
            {v.canPutBack && editable && <button type="button" className="ee-quiet is-set" onClick={() => back(v)}>Put Back</button>}
          </li>
        ))}
      </ul>
    </aside>
  );
}
