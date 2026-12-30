import { useCallback, useEffect, useMemo, useState } from 'react';
import { CalendarDays, ListChecks, Pencil, RotateCcw, Send, UserRound, X } from 'lucide-react';
import { createPortal } from 'react-dom';
import { api } from '../../api';
import { formatDate, formatPacificDateTime } from '../../lib/datetime';
import { formatAmount } from './Amount';
import { BarSearch, ControlBar, EntityPicker, MenuPicker } from './reportControls';
import { EdgeTable } from './columnEdges';
import { PushHelp, PushProgress, PushResult, PushesUnderWay, SearchPick, holdPush, inIntacct } from './AmaReclass';
import { usePushNow } from './pushJobs';
import { PushSheet, periodDates } from './ReclassifyTab';
import { DateField } from '../../tasks/components';
import HoldButton, { HOLD_RECORD_MS } from '../../ui/HoldButton';

// Push Reclasses - Ask My Accountant's own page (Neil, 12/21/2026 accounting
// call): "instead of making this pop up, you should turn this into a totally
// different page, so we still have the option to filter ... we might be doing
// hundreds at the same time", "a little bit cleaner UI ... we can see the
// actual changes"; "How do we see what got pushed and what hasn't? ... we need
// to see so that we can audit that"; "we need an option for undo and edit".
//
// ONE push path: Ready ticks changes and runs AMA's own preview and push
// (usePushNow -> POST /accounting/ask/reviews/push-now, one press). Undo
// and Edit & Push Again only STAGE a change on the server
// (/accounting/ask/push-log/{id}/undo | edit) and then go through the same
// preview and push (Reclassify's PushSheet), so the closed period, the
// entity checks and the read-back are the ones every push takes.

const PERIODS = [
  { value: 'all', label: 'All Dates' },
  { value: 'current', label: 'Current Month' },
  { value: 'previous', label: 'Previous Month' },
  { value: 'year', label: 'This Year' },
  { value: 'custom', label: 'Custom' },
];
const OUTCOMES = [
  { value: '', label: 'Every Outcome' },
  { value: 'pushed', label: 'Pushed' },
  { value: 'failed', label: 'Failed' },
  { value: 'check', label: 'Check In Intacct' },
  { value: 'dry_run', label: 'Dry Run' },
];
// A log row's outcome in words (the server's OUTCOME_GROUP), and its color.
const OUTCOME_WORDS = {
  edited: 'Pushed', already_done: 'Pushed - Already So In Intacct', failed: 'Failed', stale: 'Failed - Changed In Intacct Since The Preview',
  held: 'Held - Nothing Was Sent', unconfirmed: 'Check In Intacct', dry_run: 'Dry Run - Nothing Sent',
};
const OUTCOME_TONE = { pushed: 'var(--ok-fg, #15803d)', failed: 'var(--bad-fg, #dc2626)', check: 'var(--warn-fg, #b45309)', dry_run: 'var(--text-secondary)' };
const UNDO_WORDS = { waiting: 'Undo waiting to be pushed', pushing: 'Undo being pushed', pushed: 'Undone', check: 'Undo pushed - check it in Intacct', withdrawn: 'Undo withdrawn' };
// The source a field's new value is picked from (SearchPick).
const SOURCE = { account: 'gl', department: 'department', location: 'location', vendor: 'vendor', customer: 'customer', employee: 'employee', project: 'project', item: 'item' };
const PAGE = 100;

const small = { fontSize: 13, height: 30, padding: '0 12px' };
const muted = { color: 'var(--text-muted)' };
const bad = { color: 'var(--bad-fg, #dc2626)', fontSize: 13 };
const wrap = { whiteSpace: 'normal', overflowWrap: 'anywhere' };
const money = (n) => (n < 0 ? `(${formatAmount(-n)})` : formatAmount(n));
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const words = (q) => String(q || '').toLowerCase().split(/\s+/).filter(Boolean);

/** The view in the address (`?view=history`), so History is a link of its own. */
function viewFromUrl() {
  try { return new URLSearchParams(window.location.search).get('view') === 'history' ? 'history' : 'ready'; } catch { return 'ready'; }
}
function writeView(view) {
  try {
    const qs = new URLSearchParams(window.location.search);
    if (view === 'history') qs.set('view', 'history'); else qs.delete('view');
    const s = qs.toString();
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${s ? `?${s}` : ''}${window.location.hash}`);
  } catch { /* not in a browser */ }
}

/** The dates a period picker means: [] for All Dates. */
function rangeOf(period, custom) {
  if (period === 'all') return ['', ''];
  if (period === 'custom' && !(custom.from && custom.to)) return ['', ''];
  return periodDates(period, custom);
}

/** One field's change on a row: "Account: 63501 -> 61000 Repairs". */
function ChangeLine({ c }) {
  const before = [c.before, c.beforeName].filter(Boolean).join(' ');
  const after = [c.after, c.afterName].filter(Boolean).join(' ');
  return (
    <div style={wrap}>
      <span style={{ color: 'var(--text-secondary)' }}>{c.label}: </span>
      {before ? <>{before} {'->'} </> : c.known === false ? 'to ' : <span style={muted}>(none) {'->'} </span>}
      <strong style={{ fontWeight: 600 }}>{after || '(none)'}</strong>
    </div>
  );
}

/** An entity and everything under it (Urmi, 12/23/2026: 10000 picked must show
 *  10001's changes): the ledger's parent chain, and Intacct's "15001-1" child
 *  codes - the server's own rule (accounting._with_children). */
export function entityFamily(entities, code) {
  const out = new Set([code]);
  for (let size = 0; size !== out.size;) {
    size = out.size;
    entities.forEach((e) => { if (e.code && (out.has(e.parent_code) || [...out].some((c) => e.code.startsWith(`${c}-`)))) out.add(e.code); });
  }
  return out;
}

/** Ready and History, the switch on the first line. */
function ViewSwitch({ value, onChange }) {
  return (
    <span role="radiogroup" aria-label="Show" style={{ display: 'inline-flex', border: '1px solid var(--border-color)', borderRadius: 8, overflow: 'hidden', flexShrink: 0 }}>
      {[['ready', 'Ready'], ['history', 'History']].map(([k, label]) => (
        <button key={k} type="button" role="radio" aria-checked={value === k} onClick={() => onChange(k)}
          style={{ border: 'none', font: 'inherit', fontSize: 13, height: 28, padding: '0 12px', cursor: 'pointer',
            background: value === k ? 'var(--wk-brand-tint, #e8f5ee)' : 'var(--bg-card)', color: value === k ? 'var(--wk-brand-ink, #15803d)' : 'var(--text-primary)', fontWeight: value === k ? 600 : 500 }}>
          {label}
        </button>
      ))}
    </span>
  );
}

function PeriodPicker({ period, setPeriod, custom, setCustom }) {
  return (
    <>
      <MenuPicker ariaLabel="Period" value={period} onChange={setPeriod} Icon={CalendarDays} options={PERIODS} />
      {period === 'custom' && (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
          <DateField value={custom.from} onChange={(v) => setCustom((c) => ({ ...c, from: v || '' }))} placeholder="From" compact />
          <span style={muted}>to</span>
          <DateField value={custom.to} onChange={(v) => setCustom((c) => ({ ...c, to: v || '' }))} placeholder="To" compact min={custom.from} />
        </span>
      )}
    </>
  );
}

/** The page. `initialView` lets a test pick Ready or History; a link uses `?view=history`. */
export default function AmaPushPage({ initialView }) {
  const [view, setViewState] = useState(() => initialView || viewFromUrl());
  const setView = (v) => { setViewState(v); writeView(v); };
  const [period, setPeriod] = useState('all');
  const [custom, setCustom] = useState({ from: '', to: '' });
  const [entities, setEntities] = useState([]);
  useEffect(() => { api.getAccountingLocations?.().then((x) => setEntities(x?.entities || [])).catch(() => setEntities([])); }, []);
  const [from, to] = rangeOf(period, custom);
  const shared = { view, setView, period, setPeriod, custom, setCustom, from, to };
  return view === 'history' ? <HistoryView {...shared} /> : <ReadyView {...shared} entities={entities} />;
}

// ── Ready ───────────────────────────────────────────────────────────────────
/** A held line's reasons, from its own entry in the preview (never worked out
 *  here): the entry's problems, less the ones another line's reference names. */
export function heldReasons(preview, row) {
  if (!preview || !(preview.heldIds || []).includes(row.id)) return [];
  const entry = (preview.entries || []).find((e) => (e.ids || []).includes(row.id) || (e.changes || []).some((c) => c.reviewId === row.id));
  if (!entry) return ['Not sent - preview again to see why.'];
  const own = (entry.problems || []).filter((p) => { const m = /^(R-[0-9a-f]{8}): /i.exec(p); return !m || m[1] === row.reclassRef; });
  return own.length ? own.map((p) => p.replace(/^R-[0-9a-f]{8}: /i, '')) : ['Another line on the same entry has a problem, so the entry stays waiting.'];
}

function ReadyView({ view, setView, period, setPeriod, custom, setCustom, from, to, entities }) {
  const [d, setD] = useState(null);
  const [error, setError] = useState('');
  const [entity, setEntity] = useState('');
  const [account, setAccount] = useState('');
  const [who, setWho] = useState('');
  const [text, setText] = useState('');
  const [picked, setPicked] = useState([]);
  const load = useCallback(() => {
    setError('');
    return api.getAskPushReady().then(setD).catch((e) => setError(e?.message || 'Could not read the changes waiting to be pushed.'));
  }, []);
  useEffect(() => { load(); }, [load]);
  const flow = usePushNow(undefined, { resume: true });
  // Read again as entries land, not only at the end: a pushed one leaves the
  // list, one that did not go through is back with its reason.
  const [known, setKnown] = useState([]);
  const landed = flow.landed.join(' ');
  useEffect(() => { if (landed) load().then(() => setKnown(landed.split(' '))); }, [landed, load]);
  const limit = d?.limit || 1;
  const [checking, setChecking] = useState('');
  const live = !!d?.live;
  const all = useMemo(() => d?.rows || [], [d]);
  const accounts = useMemo(() => {
    const m = new Map();
    all.forEach((r) => {
      if (r.accountNo) m.set(r.accountNo, r.accountTitle || '');
      if (r.toAccount) m.set(r.toAccount, r.toAccountTitle || '');
    });
    return [...m.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [all]);
  const people = useMemo(() => [...new Map(all.map((r) => [r.proposedBy, r.proposedByName || r.proposedBy])).entries()].sort((a, b) => a[1].localeCompare(b[1])), [all]);
  const family = useMemo(() => (entity ? entityFamily(entities, entity) : null), [entities, entity]);
  const rows = useMemo(() => all.filter((r) => (!family || family.has(r.entityCode))
    && (!account || r.accountNo === account || r.toAccount === account)
    && (!who || r.proposedBy === who)
    && (!from || (r.date || '') >= from) && (!to || (r.date || '') <= to)
    && words(text).every((w) => `${r.entryNo} ${r.description} ${r.reclassRef} ${(r.changes || []).map((c) => `${c.before} ${c.after}`).join(' ')}`.toLowerCase().includes(w))),
  [all, family, account, who, from, to, text]);
  const isPushing = (r) => flow.sent.some((x) => x.id === r.id && !known.includes(x.key)) || (!!r.pushing && !flow.sent.some((x) => x.id === r.id));
  const pickable = rows.filter((r) => !r.blocked && !inIntacct(r) && !isPushing(r));
  const waiting = rows.filter((r) => !isPushing(r)).length;
  const pickedRows = all.filter((r) => picked.includes(r.id));
  const toggle = (id) => { flow.reset(); setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : p.length >= limit ? p : [...p, id])); };
  // Select All takes the first rows on screen, never more than one push holds.
  const shownPicked = pickable.length > 0 && pickable.slice(0, limit).every((r) => picked.includes(r.id));
  const selectAll = () => { flow.reset(); setPicked(shownPicked ? [] : pickable.slice(0, limit).map((r) => r.id)); };
  // ONE press (Neil, 12/23/2026): read, check and push - no preview step. It
  // is answered at once: the lines read Pushing, more can be ticked, and one
  // that does not go through is waiting here again with its reason.
  const go = () => flow.run(picked).then((job) => { if (job) setPicked((p) => p.filter((id) => !job.reviewIds.includes(id))); });
  const sendCount = picked.length;
  const checked = (id) => {
    setChecking(id); setError('');
    return api.markAskChecked(id).then(load).catch((e) => setError(e?.message || 'Could not mark it checked.')).finally(() => setChecking(''));
  };
  const pickedTotal = Math.round(pickedRows.reduce((s, r) => s + (r.amount || 0), 0) * 100) / 100;

  if (d && !d.mayPush) {
    return (
      <div style={{ display: 'grid', gap: 10 }}>
        <ControlBar keepWords style={barStyle}><ViewSwitch value={view} onChange={setView} /></ControlBar>
        <div style={{ ...muted, fontSize: 13, padding: '0 2px' }}>Only a bookkeeper can push reclasses to Intacct. Who that is stands in Settings, under Roles & Access (Post To Intacct).</div>
      </div>
    );
  }
  return (
    <div style={{ display: 'grid', gap: 10 }}>
      <ControlBar keepWords style={barStyle}>
        <ViewSwitch value={view} onChange={setView} />
        <PeriodPicker period={period} setPeriod={setPeriod} custom={custom} setCustom={setCustom} />
        <EntityPicker entities={entities} value={entity} onChange={setEntity} noneLabel="All Entities" ariaLabel="Entity" />
        <MenuPicker ariaLabel="Account" value={account} onChange={setAccount} Icon={ListChecks} active={!!account}
          options={[{ value: '', label: 'Every Account' }, ...accounts.map(([code, title]) => ({ value: code, label: `${code} ${title}`.trim() }))]} />
        <BarSearch value={text} onChange={setText} label="Find changes" placeholder="Find a vendor, memo or entry" width={240} />
        <MenuPicker ariaLabel="Changed By" value={who} onChange={setWho} Icon={UserRound} active={!!who}
          options={[{ value: '', label: 'Anyone' }, ...people.map(([email, name]) => ({ value: email, label: name || email }))]} />
        <div className="acct-bar-end">
          <button type="button" className="primary-btn" disabled={!sendCount || flow.starting}
            onClick={() => (live ? holdPush(sendCount, go) : go())} style={{ ...small, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Send size={13} aria-hidden="true" /> {live ? 'Push To Intacct' : 'Record Dry Run'}{sendCount ? ` (${sendCount})` : ''}
          </button>
        </div>
      </ControlBar>

      {/* One quiet line: what is here, what is ticked, how many a push takes. */}
      {d && (
        <div style={{ fontSize: 13, padding: '0 2px', display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'baseline' }}>
          <span>{plural(waiting, 'change')} waiting{rows.length !== all.length ? ` of ${all.length}` : ''}{picked.length ? ` - ${picked.length} ticked, ${money(pickedTotal)}` : ''}.</span>
          <span style={muted}>Up to {plural(limit, 'change')} a push. Push reads each entry from Intacct, checks it and sends only the change; an entry with a reason not to go is held and named.</span>
          {!live && <span style={muted}>The Intacct push is switched off on this server - a push only records what it would send.</span>}
        </div>
      )}
      {error && <div role="alert" style={bad}>{error}</div>}
      {flow.error && <div role="alert" style={bad}>{flow.error}</div>}
      <PushProgress progress={flow.progress} busy={flow.busy} />
      <PushResult result={flow.result} />
      {!d && !error && <div className="nx-skel" style={{ height: 220 }} role="status" aria-label="Reading the changes waiting to be pushed" />}
      {d && (
        <div className="acct-lines-wrap" style={{ maxHeight: 'none' }}>
          <EdgeTable edges="ama-push-ready" className="acct-lines" style={{ width: '100%', tableLayout: 'fixed' }}>
            <thead><tr>
              <th style={{ width: 34 }}><input type="checkbox" checked={shownPicked} onChange={selectAll} disabled={!pickable.length} aria-label={`Select All - up to ${limit}`} title={`Ticks the first ${limit} on screen`} /></th>
              <th style={{ width: 110 }}>Entry</th><th style={{ width: 104 }}>Date</th><th style={{ width: 90 }}>Entity</th><th style={{ width: 220 }}>Description</th>
              <th className="acct-num" style={{ width: 110 }}>Amount</th><th>Change (Before {'->'} After)</th><th style={{ width: 150 }}>Changed By</th>
            </tr></thead>
            <tbody>
              {!rows.length && <tr><td colSpan={8} style={{ ...muted, fontSize: 13 }}>{all.length ? 'No change waiting matches the filters.' : 'Nothing is waiting to be pushed. History shows what was pushed.'}</td></tr>}
              {rows.map((r) => {
                const on = picked.includes(r.id);
                const held = [];
                return (
                  <tr key={r.id} className={on ? 'is-picked' : ''} style={isPushing(r) ? muted : undefined}>
                    <td><input type="checkbox" checked={on} disabled={!!r.blocked || isPushing(r) || inIntacct(r) || (!on && picked.length >= limit)} onChange={() => toggle(r.id)} aria-label={`Pick entry ${r.entryNo}`} /></td>
                    <td>{r.entryNo}</td>
                    <td>{formatDate(r.date)}</td>
                    <td>{r.entityCode}</td>
                    <td style={wrap}>{r.description || <span style={muted}>-</span>}</td>
                    <td className="acct-num">{money(r.amount)}</td>
                    <td style={{ ...wrap, fontSize: 13 }}>
                      {(r.changes || []).map((c) => <ChangeLine key={c.label} c={{ ...c, known: !!c.before }} />)}
                      {isPushing(r) && <div style={{ marginTop: 4, color: 'var(--wk-live-ink, #c2410c)', fontWeight: 600 }}>Pushing to Intacct</div>}
                      {r.status === 'Check In Intacct' && !isPushing(r) && (
                        <div style={{ marginTop: 4 }}>
                          <PushHelp help={r.pushHelp} error={r.pushError || 'Pushed before, but Intacct read back differently.'} tone="var(--warn-fg, #b45309)" />
                          <button type="button" className="secondary-btn" disabled={checking === r.id} onClick={() => checked(r.id)} style={{ ...small, marginTop: 4 }}>
                            {checking === r.id ? 'Marking...' : 'Checked In Intacct'}
                          </button>
                        </div>
                      )}
                      {r.pushError && r.status !== 'Check In Intacct' && !isPushing(r) && <div style={{ marginTop: 4 }}><PushHelp help={r.pushHelp} error={r.pushError} lead="The last push did not go through. " /></div>}
                      {r.blocked && <div style={muted}>{r.blocked}</div>}
                      {held.map((h) => <div key={h} style={bad}>Held: {h}</div>)}
                    </td>
                    <td style={wrap}>{r.proposedByName || r.proposedBy}<div style={{ ...muted, fontSize: 12 }}>{formatPacificDateTime(r.proposedAt)}</div></td>
                  </tr>
                );
              })}
            </tbody>
          </EdgeTable>
        </div>
      )}
    </div>
  );
}

const barStyle = { backgroundColor: 'var(--bg-card)', border: '1px solid var(--border-color)', borderRadius: 12, padding: '8px 10px' };

// ── History ─────────────────────────────────────────────────────────────────
function HistoryView({ view, setView, period, setPeriod, custom, setCustom, from, to }) {
  const [who, setWho] = useState('');
  const [outcome, setOutcome] = useState('');
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  useEffect(() => { const t = setTimeout(() => setQ(text.trim()), 350); return () => clearTimeout(t); }, [text]);
  const [d, setD] = useState(null);
  const [error, setError] = useState('');
  const [more, setMore] = useState(false);
  const [push, setPush] = useState(null);         // {ids, title, sub}
  const [editing, setEditing] = useState(null);   // a history row
  const load = useCallback((offset = 0) => {
    setError(''); if (offset) setMore(true); else setD(null);
    return api.getAskPushHistory({ from, to, by: who, outcome, q, offset, limit: PAGE })
      .then((x) => setD((cur) => (offset && cur ? { ...x, rows: [...cur.rows, ...x.rows] } : x)))
      .catch((e) => setError(e?.message || 'Could not read the push history.'))
      .finally(() => setMore(false));
  }, [from, to, who, outcome, q]);
  useEffect(() => { load(0); }, [load]);
  const limit = d?.limitPerPush || 1;
  const undo = (row) => api.undoAskPush(row.id).then((r) => {
    setPush({ ids: r.reviewIds, title: `Undo The Push Of Entry ${row.entryNo || row.entryKey}`, sub: 'Each line goes back to what it held before this push.' });
  });
  return (
    <div style={{ display: 'grid', gap: 10 }}>
      <ControlBar keepWords style={barStyle}>
        <ViewSwitch value={view} onChange={setView} />
        <PeriodPicker period={period} setPeriod={setPeriod} custom={custom} setCustom={setCustom} />
        <MenuPicker ariaLabel="Pushed By" value={who} onChange={setWho} Icon={UserRound} active={!!who}
          options={[{ value: '', label: 'Anyone' }, ...(d?.people || []).map((p) => ({ value: p.email, label: p.name || p.email }))]} />
        <MenuPicker ariaLabel="Outcome" value={outcome} onChange={setOutcome} Icon={ListChecks} active={!!outcome} options={OUTCOMES} />
        <BarSearch value={text} onChange={setText} label="Find pushes" placeholder="Find an entry, account or memo" width={240} />
      </ControlBar>
      {d && (
        <div style={{ fontSize: 13, padding: '0 2px', display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'baseline' }}>
          <span>{plural(d.total, 'push', 'pushes')}{from ? `, ${formatDate(from)} - ${formatDate(to)}` : ''}.</span>
          <span style={muted}>Every push to Intacct, kept as it happened. Undo and Edit & Push Again are previewed and pushed like any change.</span>
        </div>
      )}
      {error && <div role="alert" style={bad}>{error}</div>}
      {!push && <PushesUnderWay onDone={() => load(0)} />}
      {!d && !error && <div className="nx-skel" style={{ height: 220 }} role="status" aria-label="Reading the push history" />}
      {d && (
        <div className="acct-lines-wrap" style={{ maxHeight: 'none' }}>
          <EdgeTable edges="ama-push-history" className="acct-lines" style={{ width: '100%', tableLayout: 'fixed' }}>
            <thead><tr>
              <th style={{ width: 170 }}>When</th><th style={{ width: 150 }}>Who</th><th style={{ width: 110 }}>Entry</th>
              <th className="acct-num" style={{ width: 110 }}>Amount</th><th style={{ width: 90 }}>Entity</th>
              <th>What Changed</th><th style={{ width: 320 }}>Outcome</th><th style={{ width: 230 }}>Actions</th>
            </tr></thead>
            <tbody>
              {!d.rows.length && <tr><td colSpan={8} style={{ ...muted, fontSize: 13 }}>No push matches.</td></tr>}
              {d.rows.map((r) => (
                <tr key={r.id}>
                  <td>{formatPacificDateTime(r.at)}</td>
                  <td style={wrap}>{r.byName || r.by}</td>
                  <td>{r.entryNo || r.entryKey}{r.date ? <div style={{ ...muted, fontSize: 12 }}>{formatDate(r.date)}</div> : null}</td>
                  {/* Its own column (Urmi, 12/23/2026); several lines show their total here and their own amounts beside each change. */}
                  <td className="acct-num">{r.lines.length ? money(Math.round(r.lines.reduce((s, ln) => s + (ln.amount || 0), 0) * 100) / 100) : <span style={muted}>-</span>}</td>
                  <td>{r.entity}</td>
                  <td style={{ ...wrap, fontSize: 13 }}>
                    {!r.lines.length && <span style={muted}>Nexus does not have this push's preview.</span>}
                    {r.lines.map((ln) => (
                      <div key={ln.reviewId || ln.lineNo} style={{ padding: '2px 0' }}>
                        <span style={muted}>Line {ln.lineNo}{r.lines.length > 1 ? `, ${money(ln.amount)}` : ''}</span>
                        {ln.changes.map((c) => <ChangeLine key={c.label} c={c} />)}
                      </div>
                    ))}
                    {r.isUndo && <div style={muted}>An Undo of an earlier push.</div>}
                  </td>
                  <td style={wrap}>
                    <span style={{ color: OUTCOME_TONE[r.group] || 'var(--text-primary)', fontWeight: 600 }}>{OUTCOME_WORDS[r.outcome] || r.outcome}</span>
                    {r.error && <PushHelp help={r.help} error={r.error} tone="var(--text-secondary)" />}
                    {r.undo && <div style={{ fontSize: 12, ...muted }}>{UNDO_WORDS[r.undo.state] || r.undo.state}{r.undo.byName ? ` - ${r.undo.byName}` : ''}{r.undo.at ? `, ${formatPacificDateTime(r.undo.at)}` : ''}</div>}
                  </td>
                  <td>
                    <span style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {r.undo?.state === 'waiting' && r.undo.ids.length > 0 && (
                        <button type="button" className="primary-btn" onClick={() => setPush({ ids: r.undo.ids, title: `Undo The Push Of Entry ${r.entryNo || r.entryKey}`, sub: 'Each line goes back to what it held before this push.' })}
                          style={{ ...small, display: 'inline-flex', alignItems: 'center', gap: 6 }}><Send size={13} aria-hidden="true" /> Push The Undo</button>
                      )}
                      {r.mayUndo && <HoldButton label="Undo" doneLabel="Staged" icon={RotateCcw} holdMs={HOLD_RECORD_MS} size="sm" onConfirm={() => undo(r)} />}
                      {r.mayEdit && (
                        <button type="button" className="secondary-btn" onClick={() => setEditing(r)} style={{ ...small, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          <Pencil size={13} aria-hidden="true" /> Edit & Push Again
                        </button>
                      )}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </EdgeTable>
        </div>
      )}
      {d && d.rows.length < d.total && (
        <div style={{ fontSize: 13, padding: '0 2px', display: 'flex', gap: 10, alignItems: 'baseline' }}>
          <span style={muted}>Showing {d.rows.length} of {d.total}.</span>
          <button type="button" className="secondary-btn" disabled={more} onClick={() => load(d.rows.length)} style={small}>{more ? 'Reading...' : `Show ${Math.min(PAGE, d.total - d.rows.length)} More`}</button>
        </div>
      )}
      {editing && <EditSheet row={editing} onClose={() => setEditing(null)} onStaged={(ids) => { const r = editing; setEditing(null); setPush({ ids, title: `Edit & Push Again - Entry ${r.entryNo || r.entryKey}`, sub: 'The lines as the books hold them now, changed as picked.' }); }} />}
      {push && <PushSheet push={push} limit={limit} live={d?.live !== false} onClose={() => { setPush(null); load(0); }} onPushed={() => load(0)} />}
    </div>
  );
}

/** Edit & Push Again: each field the push changed, what it held before, what
 *  the push made it, and a box for what it should be now. Staged on the
 *  server, then previewed and pushed like any change. */
export function EditSheet({ row, onClose, onStaged }) {
  const [picks, setPicks] = useState({});        // `${reviewId}:${kind}` -> {id, name} | memo string
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = (k, v) => setPicks((p) => ({ ...p, [k]: v }));
  const lines = row.lines.map((ln) => {
    const out = { reviewId: ln.reviewId, fields: {} };
    ln.changes.forEach((c) => {
      const v = picks[`${ln.reviewId}:${c.kind}`];
      if (!v) return;
      if (c.kind === 'account') out.account = v;
      else if (c.kind === 'memo') out.memo = v;
      else out.fields[c.kind] = v;
    });
    return out;
  }).filter((x) => x.account || x.memo || Object.keys(x.fields).length);
  const stage = () => {
    setBusy(true); setError('');
    return api.editAskPush(row.id, { lines }).then((r) => onStaged(r.reviewIds))
      .catch((e) => setError(e?.message || 'Could not get the change ready.')).finally(() => setBusy(false));
  };
  const body = (
    <div className="modal-overlay" role="presentation">
      <div className="modal-content nx-popup" role="dialog" aria-modal="true" aria-label="Edit & Push Again" style={{ width: 'max(60vw, 420px)', maxWidth: '100vw', display: 'flex', flexDirection: 'column' }}>
        <div className="modal-header">
          <div>
            <h3 style={{ margin: 0 }}>Edit & Push Again - Entry {row.entryNo || row.entryKey}</h3>
            <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 2 }}>Pick what each field should be now. Nothing changes until it is previewed and pushed; the amounts and dates never change.</div>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', display: 'flex', padding: 4 }}><X size={18} /></button>
        </div>
        <div style={{ padding: '12px 24px', display: 'flex', flexDirection: 'column', gap: 10, flex: 1, minHeight: 0, overflowY: 'auto' }}>
          {error && <div role="alert" style={bad}>{error}</div>}
          {row.lines.map((ln) => (
            <div key={ln.reviewId} style={{ borderTop: '1px solid var(--border-color)', paddingTop: 8, display: 'grid', gap: 8 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>Line {ln.lineNo}, {money(ln.amount)}</div>
              {ln.changes.map((c) => {
                const k = `${ln.reviewId}:${c.kind}`;
                const id = `ama-edit-${ln.reviewId}-${c.kind}`;
                return (
                  <div key={k} style={{ display: 'grid', gridTemplateColumns: 'minmax(90px, 120px) minmax(0, 1fr) minmax(0, 1.2fr)', gap: 12, alignItems: 'center', fontSize: 13 }}>
                    <label htmlFor={id} style={{ fontWeight: 600 }}>{c.label}</label>
                    <span style={wrap}>{[c.before, c.beforeName].filter(Boolean).join(' ') || '(none)'} {'->'} <strong style={{ fontWeight: 600 }}>{[c.after, c.afterName].filter(Boolean).join(' ') || '(none)'}</strong></span>
                    {c.kind === 'memo'
                      ? <input id={id} type="text" value={picks[k] || ''} maxLength={1000} onChange={(e) => set(k, e.target.value)} placeholder="Leave As It Is"
                        style={{ height: 30, padding: '0 8px', border: '1px solid var(--border-color)', borderRadius: 8, font: 'inherit', fontSize: 13, background: 'var(--bg-card)', color: 'var(--text-primary)' }} />
                      : SOURCE[c.kind]
                        ? <SearchPick id={id} source={SOURCE[c.kind]} label={c.label.toLowerCase()} value={picks[k] || null} onChange={(v) => set(k, v)} placeholder="Leave As It Is" exclude={c.after} />
                        : <span style={muted}>Change it in Intacct.</span>}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
        <div className="modal-footer" style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', padding: '10px 24px 16px' }}>
          <button type="button" className="secondary-btn" onClick={onClose} style={small}>Close</button>
          <button type="button" className="primary-btn" disabled={!lines.length || busy} onClick={stage} style={small}>{busy ? 'Getting Ready...' : 'Continue To Push'}</button>
        </div>
      </div>
    </div>
  );
  return typeof document === 'undefined' ? body : createPortal(body, document.body);
}
