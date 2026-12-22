import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CalendarDays, History, Pencil, RotateCcw, Send, X } from 'lucide-react';
import { api } from '../../api';
import { formatDate, formatDateTime } from '../../lib/datetime';
import { formatAmount } from './Amount';
import { BarSearch, ControlBar, EntityPicker, MenuPicker } from './reportControls';
import { EdgeTable } from './columnEdges';
import { PreviewTable, PushResult, SearchPick, holdPush, usePushFlow } from './AmaReclass';
import { DateField } from '../../tasks/components';
import HoldButton, { HOLD_MAJOR_MS } from '../../ui/HoldButton';
import { dialog } from '../../ui/dialog';

// Reclassify Transactions (Neil, 12/18/2026; Urmi, 12/22/2026: bulk
// re-classification "so the work is done faster"). QuickBooks' screen in
// Nexus: pick any account, see its lines for the period, tick many and give
// all of them a new account, department or location at once. The change is
// staged on AMA's own change record (routers/accounting_reclassify.py) and
// goes through AMA's preview and push (usePushFlow): the ORIGINAL Intacct
// entries are edited - never an amount or a date - and read back to confirm.
// One push takes at most `pushLimit` lines (the AMA setting); a bigger batch
// is pushed in turns, each previewed. Neil's calls: any GL account, no second
// approver, every reclass recorded; a bookkeeper may Undo or Edit & Push Again.

const PERIODS = [
  { value: 'year', label: 'This Year' },
  { value: 'current', label: 'Current Month' },
  { value: 'previous', label: 'Previous Month' },
  { value: 'custom', label: 'Custom' },
];
const PAGE = 200;
const small = { fontSize: 13, height: 30, padding: '0 12px' };
const muted = { color: 'var(--text-muted)' };
const bad = { color: 'var(--bad-fg, #dc2626)', fontSize: 13 };
const cut = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' };
const money = (n) => (n < 0 ? `(${formatAmount(-n)})` : formatAmount(n));
const pad = (n) => String(n).padStart(2, '0');
const iso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** The period's first and last day (YYYY-MM-DD); Custom once both are picked. */
export function periodDates(period, custom = {}, today = new Date()) {
  const y = today.getFullYear(), m = today.getMonth();
  if (period === 'current') return [iso(new Date(y, m, 1)), iso(new Date(y, m + 1, 0))];
  if (period === 'previous') return [iso(new Date(y, m - 1, 1)), iso(new Date(y, m, 0))];
  if (period === 'custom' && custom.from && custom.to) return [custom.from, custom.to];
  return [`${y}-01-01`, `${y}-12-31`];
}

/** What the stage call sends for a line read from the ledger. */
export const pickOf = (l) => ({ id: l.id, entryId: l.entryId, entryNo: l.entryNo, accountNo: l.accountNo, accountTitle: l.accountTitle, date: l.date,
  amount: l.amount, description: l.description, vendor: l.vendor, entity: l.entity, department: l.department });

/** The change in words: "account 63301 Car Rental, department 4500". */
export function changeWords(to) {
  const one = (word, v) => v && `${word} ${v.id}${v.name ? ` ${v.name}` : ''}`;
  return [one('account', to.account), one('department', to.department), one('location', to.location)].filter(Boolean).join(', ');
}

const CSS = `
.rc-accounts { max-height: calc(100vh - 260px); overflow-y: auto; }
.rc-accounts button { all: unset; box-sizing: border-box; display: flex; justify-content: space-between; gap: 10px; width: 100%; padding: 7px 10px; font-size: 13px; cursor: pointer; border-bottom: 1px solid var(--border-color); }
.rc-accounts button:hover { background: var(--bg-secondary); }
.rc-accounts button[aria-current="true"] { font-weight: 600; background: var(--bg-secondary); }
.rc-accounts button:focus-visible { outline: 2px solid var(--wk-brand, #2b45e1); outline-offset: -2px; }
.rc-lines td { cursor: pointer; }
.rc-lines tr.is-picked td { background: var(--wk-brand-tint, #e8f5ee); }
.rc-bar { position: sticky; bottom: 0; z-index: 3; display: flex; align-items: flex-end; gap: 12px; flex-wrap: wrap; padding: 10px 12px; background: var(--bg-card); border-top: 1px solid var(--border-color); box-shadow: 0 -6px 16px rgba(15, 23, 42, .06); }
.rc-bar label { display: block; font-size: 12px; font-weight: 600; margin-bottom: 3px; }
`;

const NO_CHANGE = { account: null, department: null, location: null };

/** The screen: accounts on the left, the picked account's lines, and at the
 *  foot the change for every ticked line. */
export default function ReclassifyTab() {
  const [period, setPeriod] = useState('year');
  const [custom, setCustom] = useState({ from: '', to: '' });
  const [entity, setEntity] = useState('');
  const [entities, setEntities] = useState([]);
  const [findAcct, setFindAcct] = useState('');
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  const [info, setInfo] = useState(null);          // {accounts, mayPush, pushLimit, maxLines, live}
  const [acctError, setAcctError] = useState('');
  const [account, setAccount] = useState('');
  const [lines, setLines] = useState(null);        // {total, lines}
  const [linesError, setLinesError] = useState('');
  const [more, setMore] = useState(false);
  const [picked, setPicked] = useState([]);        // line ids
  const [to, setTo] = useState(NO_CHANGE);
  const [editing, setEditing] = useState(null);    // Edit & Push Again: {batch, lines, missing}
  const [push, setPush] = useState(null);          // the push sheet: {ids, title, sub}
  const [history, setHistory] = useState(false);
  const [staging, setStaging] = useState(false);
  const [stageError, setStageError] = useState('');
  const [from, until] = periodDates(period, custom);
  const ready = period !== 'custom' || !!(custom.from && custom.to);

  useEffect(() => { api.getAccountingLocations?.().then((x) => setEntities(x?.entities || [])).catch(() => setEntities([])); }, []);
  useEffect(() => { const t = setTimeout(() => setQ(text.trim()), 350); return () => clearTimeout(t); }, [text]);

  const loadAccounts = useCallback(() => {
    if (!ready) return;
    setAcctError('');
    api.getReclassifyAccounts({ from, to: until, entity }).then((d) => {
      setInfo(d);
      setAccount((a) => (a && (d.accounts || []).some((x) => x.accountNo === a) ? a : ''));
    }).catch((e) => setAcctError(e?.message || 'Could not read the accounts.'));
  }, [from, until, entity, ready]);
  useEffect(() => { loadAccounts(); }, [loadAccounts]);

  const seq = useRef(0);
  const loadLines = useCallback((offset = 0) => {
    if (!account || !ready) return;
    const n = ++seq.current;
    if (!offset) { setLines(null); setPicked([]); }
    setLinesError(''); setMore(!!offset);
    api.getReclassifyLines({ account, from, to: until, entity, q, offset, limit: PAGE })
      .then((d) => { if (n === seq.current) setLines((cur) => (offset && cur ? { ...d, lines: [...cur.lines, ...d.lines] } : d)); })
      .catch((e) => { if (n === seq.current) setLinesError(e?.message || 'Could not read the lines.'); })
      .finally(() => { if (n === seq.current) setMore(false); });
  }, [account, from, until, entity, q, ready]);
  useEffect(() => { if (!editing) loadLines(0); }, [loadLines, editing]);

  const accounts = useMemo(() => {
    const words = findAcct.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return (info?.accounts || []).filter((a) => words.every((w) => `${a.accountNo} ${a.title}`.toLowerCase().includes(w)));
  }, [info, findAcct]);
  const acct = info?.accounts?.find((a) => a.accountNo === account);
  const rows = editing ? editing.lines : (lines?.lines || []);
  const pickedRows = rows.filter((l) => picked.includes(l.id));
  const pickedTotal = Math.round(pickedRows.reduce((s, l) => s + l.amount, 0) * 100) / 100;
  const allShown = rows.length > 0 && rows.every((l) => picked.includes(l.id));
  const max = info?.maxLines || 200;
  const limit = info?.pushLimit || 5;
  const toggle = (id) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  const toggleShown = () => setPicked((p) => (allShown ? p.filter((id) => !rows.some((l) => l.id === id)) : [...new Set([...p, ...rows.map((l) => l.id)])]));
  const changing = !!(to.account || to.department || to.location);

  const stage = () => {
    setStaging(true); setStageError('');
    const body = { lines: pickedRows.map(pickOf), editOf: editing?.batch?.id || '',
      to: { account: to.account?.id || '', accountTitle: to.account?.name || '', department: to.department, location: to.location } };
    return api.stageReclassify(body).then((d) => {
      const n = d.reviewIds.length;
      setPush({ ids: d.reviewIds, title: `Reclassify ${n} ${n === 1 ? 'Line' : 'Lines'}`, sub: `Batch ${d.batch.ref}: ${changeWords(to)}.` });
    }).catch((e) => setStageError(e?.message || 'Could not get the change ready.')).finally(() => setStaging(false));
  };
  const afterPush = () => {
    setPicked([]); setTo(NO_CHANGE);
    if (editing) setEditing(null); else loadLines(0);
    loadAccounts();
  };
  const startEdit = (batch) => api.getReclassifyLinesNow(batch.id).then((d) => {
    setHistory(false);
    setEditing({ batch: d.batch, lines: d.lines || [], missing: d.missing || [] });
    setPicked((d.lines || []).map((l) => l.id));
    const ch = d.batch.changes || {};
    setTo({ account: d.batch.toAccount && !d.batch.undoOf ? { id: d.batch.toAccount, name: d.batch.toTitle || '' } : null, department: ch.department || null, location: ch.location || null });
  }).catch((e) => dialog.alert(e?.message || 'Could not read the lines.', { title: 'Edit & Push Again' }));
  const stopEdit = () => { setEditing(null); setPicked([]); setTo(NO_CHANGE); };

  return (
    <div style={{ display: 'grid', gap: 10 }}>
      <style>{CSS}</style>
      <ControlBar keepWords style={{ backgroundColor: 'var(--bg-card)', border: '1px solid var(--border-color)', borderRadius: 12, padding: '8px 10px' }}>
        <MenuPicker ariaLabel="Period" value={period} onChange={setPeriod} Icon={CalendarDays} options={PERIODS} />
        {period === 'custom' && (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
            <DateField value={custom.from} onChange={(v) => setCustom((c) => ({ ...c, from: v }))} placeholder="From" compact />
            <span style={muted}>to</span>
            <DateField value={custom.to} onChange={(v) => setCustom((c) => ({ ...c, to: v }))} placeholder="To" compact min={custom.from} />
          </span>
        )}
        <EntityPicker entities={entities} value={entity} onChange={setEntity} noneLabel="All Entities" ariaLabel="Entity" />
        <BarSearch value={text} onChange={setText} label="Find lines" placeholder="Find a vendor, memo or entry" width={260} />
        <div className="acct-bar-end">
          <button type="button" className="secondary-btn" onClick={() => setHistory(true)} style={{ ...small, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <History size={14} aria-hidden="true" /> Reclassify History
          </button>
        </div>
      </ControlBar>

      {editing && (
        <div style={{ fontSize: 13, display: 'flex', gap: 10, alignItems: 'baseline', flexWrap: 'wrap', padding: '0 2px' }}>
          <strong>Editing batch {editing.batch.ref}</strong>
          <span>{editing.lines.length} {editing.lines.length === 1 ? 'line' : 'lines'} as the books hold them now. Pick the change below, then Preview Change.</span>
          {editing.missing.length > 0 && <span style={bad}>{editing.missing.join(', ')} not found in the books yet.</span>}
          <button type="button" onClick={stopEdit} style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'var(--wk-brand-ink, #2b45e1)', font: 'inherit' }}>Back to the Accounts</button>
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: editing ? 'minmax(0, 1fr)' : '280px minmax(0, 1fr)', gap: 16, alignItems: 'start' }}>
        {!editing && (
          <div style={{ display: 'grid', gap: 6 }}>
            <input type="search" value={findAcct} onChange={(e) => setFindAcct(e.target.value)} placeholder="Find an account" aria-label="Find an account"
              style={{ height: 30, padding: '0 10px', border: '1px solid var(--border-color)', borderRadius: 8, font: 'inherit', fontSize: 13, background: 'var(--bg-card)', color: 'var(--text-primary)' }} />
            <nav aria-label="Accounts" className="rc-accounts" style={{ borderTop: '1px solid var(--border-color)' }}>
              {acctError ? <div style={{ ...bad, padding: 8 }}>{acctError}</div>
                : !ready ? <div style={{ ...muted, fontSize: 13, padding: 8 }}>Pick both dates.</div>
                  : !info ? <div className="nx-skel" style={{ height: 200, margin: 8 }} role="status" aria-label="Reading the accounts" />
                    : !accounts.length ? <div style={{ ...muted, fontSize: 13, padding: 8 }}>No account with activity matches.</div>
                      : accounts.map((a) => (
                        <button key={a.accountNo} type="button" aria-current={a.accountNo === account} onClick={() => { setAccount(a.accountNo); setText(''); setQ(''); }}>
                          <span style={{ minWidth: 0, ...cut }} title={`${a.accountNo} ${a.title}`}><span className="acct-code">{a.accountNo}</span>{a.title}</span>
                          <span style={{ fontVariantNumeric: 'tabular-nums', ...muted }}>{money(a.total)}</span>
                        </button>
                      ))}
            </nav>
          </div>
        )}

        <section aria-label="Lines" style={{ minWidth: 0 }}>
          {!editing && !account && <div style={{ ...muted, fontSize: 13, padding: '8px 2px' }}>Pick an account on the left to see its lines for {formatDate(from)} - {formatDate(until)}.</div>}
          {!editing && acct && lines && (
            <div style={{ fontSize: 13, padding: '0 2px 8px' }}>
              <strong>{lines.total} {lines.total === 1 ? 'line' : 'lines'}</strong> in <span className="acct-code">{acct.accountNo}</span>{acct.title}, {formatDate(from)} - {formatDate(until)}
              {q ? <span style={muted}> matching "{q}"</span> : <>, {money(acct.total)}</>}.
            </div>
          )}
          {linesError && <div role="alert" style={bad}>{linesError}</div>}
          {account && !editing && !lines && !linesError && <div className="nx-skel" style={{ height: 240 }} role="status" aria-label="Reading the lines" />}
          {(editing || lines) && (
            <div className="acct-lines-wrap" style={{ maxHeight: 'none' }}>
              <EdgeTable edges="reclassify" className="acct-lines rc-lines" style={{ width: '100%', tableLayout: 'fixed' }}>
                <thead><tr>
                  <th style={{ width: 34 }}><input type="checkbox" checked={allShown} onChange={toggleShown} aria-label="Select All Shown" disabled={!rows.length} /></th>
                  <th style={{ width: 104 }}>Date</th><th style={{ width: 110 }}>Entry</th><th style={{ width: 170 }}>Vendor</th><th>Description</th>
                  <th style={{ width: 210 }}>Entity</th><th style={{ width: 130 }}>Department</th><th className="acct-num" style={{ width: 110 }}>Amount</th>
                </tr></thead>
                <tbody>
                  {!rows.length && <tr><td colSpan={8} style={{ ...muted, fontSize: 13 }}>No lines{q ? ` match "${q}"` : ' in this period'}.</td></tr>}
                  {rows.map((l) => (
                    <tr key={l.id} className={picked.includes(l.id) ? 'is-picked' : ''} onClick={() => toggle(l.id)}>
                      <td onClick={(e) => e.stopPropagation()}><input type="checkbox" checked={picked.includes(l.id)} onChange={() => toggle(l.id)} aria-label={`Pick ${l.entryNo} ${l.vendor || l.description || ''}`.trim()} /></td>
                      <td>{formatDate(l.date)}</td>
                      <td>{l.entryNo}</td>
                      <td title={l.vendor} style={cut}>{l.vendor || <span style={muted}>-</span>}</td>
                      <td title={[l.description, l.memo].filter(Boolean).join(' - ')} style={cut}>{l.description || l.memo}</td>
                      <td title={`${l.entity} ${l.entityName || ''}`} style={cut}><span className="acct-code">{l.entity}</span>{l.entityName}</td>
                      <td title={`${l.department || ''} ${l.departmentName || ''}`} style={cut}>{l.department ? `${l.department} ${l.departmentName || ''}` : <span style={muted}>-</span>}</td>
                      <td className="acct-num">{money(l.amount)}</td>
                    </tr>
                  ))}
                </tbody>
              </EdgeTable>
            </div>
          )}
          {!editing && lines && lines.lines.length < lines.total && (
            <div style={{ fontSize: 13, padding: '8px 2px', display: 'flex', gap: 10, alignItems: 'baseline' }}>
              <span style={muted}>Showing {lines.lines.length} of {lines.total}.</span>
              <button type="button" className="secondary-btn" disabled={more} onClick={() => loadLines(lines.lines.length)} style={small}>
                {more ? 'Reading...' : `Show ${Math.min(PAGE, lines.total - lines.lines.length)} More`}
              </button>
            </div>
          )}
        </section>
      </div>

      {picked.length > 0 && (
        <div className="rc-bar" role="region" aria-label="Change the picked lines">
          <div style={{ fontSize: 13, alignSelf: 'center', minWidth: 190 }}>
            <strong>{picked.length} {picked.length === 1 ? 'line' : 'lines'} picked</strong> - {money(pickedTotal)}
            <div style={picked.length > max ? bad : muted}>{picked.length > max ? `At most ${max} at a time - untick ${picked.length - max}.` : 'For all of them, change:'}</div>
          </div>
          <div style={{ width: 240 }}><label htmlFor="rc-to-account">Account</label>
            <SearchPick id="rc-to-account" source="gl" label="account" value={to.account} onChange={(v) => setTo((t) => ({ ...t, account: v }))} placeholder="Leave As It Is" exclude={editing ? '' : account} /></div>
          <div style={{ width: 210 }}><label htmlFor="rc-to-dept">Department</label>
            <SearchPick id="rc-to-dept" source="department" label="department" value={to.department} onChange={(v) => setTo((t) => ({ ...t, department: v }))} placeholder="Leave As It Is" /></div>
          <div style={{ width: 210 }}><label htmlFor="rc-to-loc">Location</label>
            <SearchPick id="rc-to-loc" source="location" label="location" value={to.location} onChange={(v) => setTo((t) => ({ ...t, location: v }))} placeholder="Leave As It Is" /></div>
          <div style={{ marginLeft: 'auto', display: 'grid', gap: 4, justifyItems: 'end' }}>
            {stageError && <div role="alert" style={{ ...bad, maxWidth: 420, textAlign: 'right' }}>{stageError}</div>}
            {info && !info.mayPush && <div style={{ ...muted, fontSize: 12 }}>Only a bookkeeper (Ask My Accountant settings) can reclassify.</div>}
            <div style={{ display: 'flex', gap: 8 }}>
              <button type="button" className="secondary-btn" onClick={() => { setPicked([]); setStageError(''); }} style={small}>Clear</button>
              <button type="button" className="primary-btn" disabled={!changing || staging || picked.length > max || !info?.mayPush} onClick={stage} style={small}>
                {staging ? 'Getting Ready...' : 'Preview Change'}
              </button>
            </div>
          </div>
        </div>
      )}

      {push && <PushSheet push={push} limit={limit} live={info?.live !== false} onClose={() => setPush(null)} onPushed={afterPush} />}
      {history && (
        <HistorySheet onClose={() => setHistory(false)} onEdit={startEdit}
          onPush={(b, ids) => { setHistory(false); setPush({ ids, title: `Push Batch ${b.ref}`, sub: `${b.change}.` }); }} />
      )}
    </div>
  );
}

function Sheet({ label, title, sub, children, footer, onClose }) {
  const body = (
    <div className="modal-overlay" role="presentation">
      <div className="modal-content nx-popup" role="dialog" aria-modal="true" aria-label={label} style={{ width: 'max(60vw, 420px)', maxWidth: '100vw', display: 'flex', flexDirection: 'column' }}>
        <div className="modal-header">
          <div>
            <h3 style={{ margin: 0 }}>{title}</h3>
            {sub && <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 2 }}>{sub}</div>}
          </div>
          <button type="button" onClick={onClose} aria-label="Close" style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', display: 'flex', padding: 4 }}><X size={18} /></button>
        </div>
        <div style={{ padding: '12px 24px', display: 'flex', flexDirection: 'column', gap: 10, flex: 1, minHeight: 0, overflowY: 'auto' }}>{children}</div>
        {footer && <div className="modal-footer" style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', alignItems: 'center', padding: '10px 24px 16px' }}>{footer}</div>}
      </div>
    </div>
  );
  return typeof document === 'undefined' ? body : createPortal(body, document.body);
}

/** AMA's preview and push, a turn at a time: the next `limit` staged lines
 *  are read from Intacct and shown, one press (and hold) pushes them, then the
 *  next turn. A line the preview holds stays waiting in the history. */
export function PushSheet({ push, limit, live, onClose, onPushed }) {
  const [left, setLeft] = useState(push.ids);
  const [done, setDone] = useState(0);
  const flow = usePushFlow((r) => { if (r) onPushed?.(); });
  const next = left.slice(0, limit);
  // The first turn is read as the sheet opens, once.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { if (next.length) flow.load(next); }, []);
  const sentNow = (flow.preview?.pushIds || []).length;
  const go = () => {
    const turn = flow.preview?.ids || next;
    const count = sentNow;
    return flow.push().then((r) => {
      if (!r) return;
      setDone((n) => n + count);
      setLeft((l) => l.filter((id) => !turn.includes(id)));
    });
  };
  const total = push.ids.length;
  return (
    <Sheet label="Reclassify Preview" title={push.title} onClose={onClose}
      sub={<>{push.sub} The amounts and dates never change.
        {total > limit ? ` A push takes ${limit} ${limit === 1 ? 'line' : 'lines'} at a time - ${done} of ${total} pushed so far.` : ''}
        {live ? '' : ' The Intacct push is switched off on this server - a push only records what it would send.'}</>}
      footer={<>
        {!flow.preview && !flow.busy && left.length > 0 && done > 0 && <span style={{ ...muted, fontSize: 13, marginRight: 'auto' }}>{left.length} still to push.</span>}
        <button type="button" className="secondary-btn" onClick={onClose} style={small}>Close</button>
        {!flow.preview && left.length > 0 && (
          <button type="button" className="secondary-btn" disabled={!!flow.busy} onClick={() => flow.load(next)} style={small}>
            {flow.busy === 'preview' ? 'Reading Intacct...' : `Preview the ${done ? 'Next ' : ''}${next.length}`}
          </button>
        )}
        <button type="button" className="primary-btn" disabled={!flow.preview?.previewId || !sentNow || !!flow.busy}
          onClick={() => (live ? holdPush(sentNow, go) : go())} style={{ ...small, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <Send size={13} aria-hidden="true" /> {flow.busy === 'push' ? 'Pushing...' : `${live ? 'Push To Intacct' : 'Record Dry Run'}${sentNow ? ` (${sentNow})` : ''}`}
        </button>
      </>}>
      {flow.error && <div role="alert" style={bad}>{flow.error}</div>}
      {flow.busy === 'preview' && <div className="nx-skel" style={{ height: 160 }} role="status" aria-label="Reading the entries from Intacct" />}
      <PushResult result={flow.result} />
      {!left.length && done > 0 && <div style={{ fontSize: 13 }}>Every line in this batch has gone through. Reclassify History keeps it.</div>}
      <PreviewTable preview={flow.preview} />
    </Sheet>
  );
}

/** Every reclass made here, newest first: what moved, who and when. A
 *  bookkeeper may push what is still waiting, Undo a batch or Edit & Push Again. */
export function HistorySheet({ onClose, onEdit, onPush }) {
  const [d, setD] = useState(null);
  const [error, setError] = useState('');
  const load = useCallback(() => api.getReclassifyHistory().then(setD).catch((e) => setError(e?.message || 'Could not read the history.')), []);
  useEffect(() => { load(); }, [load]);
  const undo = (b) => api.undoReclassify(b.id).then((r) => {
    if (r.reviewIds?.length) onPush({ ...b, ref: r.batch.ref, change: r.batch.change }, r.reviewIds);
    else load();
  });
  return (
    <Sheet label="Reclassify History" title="Reclassify History" onClose={onClose}
      sub="Every reclass made from Reclassify Transactions, newest first. Undo puts the pushed lines back as they were - previewed and pushed like any change - and withdraws lines not pushed yet.">
      {error && <div role="alert" style={bad}>{error}</div>}
      {!d && !error && <div className="nx-skel" style={{ height: 160 }} role="status" aria-label="Reading the history" />}
      {d && !d.batches.length && <div style={{ ...muted, fontSize: 13 }}>Nothing has been reclassified here yet.</div>}
      {(d?.batches || []).map((b) => {
        const counts = b.counts || {};
        return (
          <div key={b.id} style={{ borderTop: '1px solid var(--border-color)', padding: '10px 0', display: 'grid', gap: 6 }}>
            <div style={{ display: 'flex', gap: 12, alignItems: 'baseline', flexWrap: 'wrap', fontSize: 13 }}>
              <strong>{b.count} {b.count === 1 ? 'line' : 'lines'}, {money(b.total)}</strong>
              <span>{b.change}</span>
              <span style={muted}>{b.ref} - {b.by}, {formatDateTime(b.at)}</span>
            </div>
            <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap', fontSize: 13 }}>
              <span style={{ color: /confirmed/.test(b.state) ? 'var(--ok-fg, #15803d)' : /check/i.test(b.state) ? 'var(--warn-fg, #b45309)' : 'var(--text-secondary)' }}>{b.state}</span>
              {b.undoOf && <span style={muted}>An Undo.</span>}
              {b.undoneBy && <span style={muted}>Undone by {b.undoneBy.ref}, {b.undoneBy.by}, {formatDateTime(b.undoneBy.at)} - {String(b.undoneBy.state || '').toLowerCase()}.</span>}
              {d.mayPush && (
                <span style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
                  {(b.waitingIds || []).length > 0 && (
                    <button type="button" className="primary-btn" onClick={() => onPush(b, b.waitingIds)} style={{ ...small, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <Send size={13} aria-hidden="true" /> Push the Waiting {b.waitingIds.length}
                    </button>
                  )}
                  {!b.undoOf && (counts.pushed || 0) > 0 && (
                    <button type="button" className="secondary-btn" onClick={() => onEdit(b)} style={{ ...small, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <Pencil size={13} aria-hidden="true" /> Edit & Push Again
                    </button>
                  )}
                  {!b.undoOf && !b.undoneBy && ((counts.pushed || 0) + (counts.waiting || 0)) > 0 && (
                    <HoldButton label="Undo" doneLabel="Undone" icon={RotateCcw} holdMs={HOLD_MAJOR_MS} size="sm" onConfirm={() => undo(b)} />
                  )}
                </span>
              )}
            </div>
            <div style={{ fontSize: 13, ...muted }}>
              {(b.lines || []).slice(0, 6).map((l) => `${l.entryNo} ${l.vendor || l.description || ''} ${money(l.amount)}`.replace(/\s+/g, ' ').trim()).join(' - ')}
              {(b.lines || []).length > 6 ? ` - and ${b.lines.length - 6} more` : ''}
            </div>
          </div>
        );
      })}
    </Sheet>
  );
}
