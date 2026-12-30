import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CalendarDays, History, Pencil, RotateCcw, Send, X } from 'lucide-react';
import { api } from '../../api';
import { formatDate, formatDateTime } from '../../lib/datetime';
import { formatAmount } from './Amount';
import { BarSearch, ControlBar, EntityPicker, MenuPicker } from './reportControls';
import { EdgeTable } from './columnEdges';
import { LINE_FIELDS, PushProgress, PushResult, PushesUnderWay, SearchPick, holdPush } from './AmaReclass';
import { usePushNow } from './pushJobs';
import { DateField } from '../../tasks/components';
import EntryDetail from './EntryDetail';
import HoldButton, { HOLD_MAJOR_MS } from '../../ui/HoldButton';
import { dialog } from '../../ui/dialog';

// Reclassify Transactions (Neil, 12/18/2026; Urmi, 12/22/2026: bulk
// re-classification "so the work is done faster"). QuickBooks' screen in
// Nexus: pick any account, see its lines for the period, tick many and give
// all of them a new account, department or location at once. The change is
// staged on AMA's own change record (routers/accounting_reclassify.py) and
// goes through AMA's one-press push (usePushNow): the ORIGINAL Intacct
// entries are edited - never an amount or a date - and read back to confirm.
// One press takes at most `pushLimit` lines (the AMA setting, 200), sent to
// the server ten at a time with the count on screen. Neil's calls: any GL account, no second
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

/** A line's own memo first, as Ask My Accountant shows it: `description` is the
 *  whole entry's title, which a memo push never changes (Urmi, 12/29/2026). */
const lineWords = (l) => l.memo || l.cardMemo || l.description || '';

/** The change in words: "account 63301 Car Rental, department 4500". */
export function changeWords(to) {
  const one = (word, v) => v && `${word} ${v.id}${v.name ? ` ${v.name}` : ''}`;
  return [one('account', to.account), ...LINE_FIELDS.map((f) => one(f.label.toLowerCase(), to[f.kind])),
    to.memo ? `memo "${to.memo}"` : ''].filter(Boolean).join(', ');
}

const CSS = `
.rc-accounts { max-height: calc(100vh - 260px); overflow-y: auto; }
.rc-accounts button { all: unset; box-sizing: border-box; display: flex; justify-content: space-between; gap: 10px; width: 100%; padding: 7px 10px; font-size: 13px; cursor: pointer; border-bottom: 1px solid var(--border-color); }
.rc-accounts button:hover { background: var(--bg-secondary); }
.rc-accounts button[aria-current="true"] { font-weight: 600; background: var(--bg-secondary); }
.rc-accounts button:focus-visible { outline: 2px solid var(--wk-brand, #2b45e1); outline-offset: -2px; }
.rc-lines td { cursor: pointer; }
.rc-lines tr.is-picked td { background: var(--wk-brand-tint, #e8f5ee); }
.rc-bar { position: fixed; z-index: 40; left: 50%; transform: translateX(-50%); bottom: calc(14px + env(safe-area-inset-bottom)); width: min(1280px, calc(100vw - 48px)); box-sizing: border-box; display: grid; gap: 8px; padding: 10px 16px 12px; background: var(--bg-card); border: 1px solid var(--border-color); border-radius: 12px; box-shadow: 0 10px 30px rgba(15, 23, 42, .16); }
.rc-bar-fields { max-height: 40vh; overflow-y: auto; }
.rc-bar-fields { display: grid; grid-template-columns: repeat(auto-fill, minmax(190px, 1fr)); gap: 8px 12px; }
.rc-bar label { display: block; font-size: 12px; font-weight: 600; margin-bottom: 3px; }
.rc-bar input.rc-memo { width: 100%; height: 30px; padding: 0 10px; border: 1px solid var(--border-color); border-radius: 8px; font: inherit; font-size: 13px; background: var(--bg-card); color: var(--text-primary); box-sizing: border-box; }
.rc-spacer { height: 210px; }
.rc-entry { all: unset; cursor: pointer; color: var(--wk-brand-ink, #2b45e1); }
.rc-entry:hover { text-decoration: underline; }
.rc-entry:focus-visible { outline: 2px solid var(--wk-brand, #2b45e1); outline-offset: 2px; }
`;

const NO_CHANGE = { account: null, ...Object.fromEntries(LINE_FIELDS.map((f) => [f.kind, null])), memo: '' };
const PICK_SOURCE = { vendor: 'vendor', customer: 'customer' };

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
  const [entry, setEntry] = useState(null);        // the entry opened beside the list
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
  const open = rows.filter((l) => !l.readOnly);          // a part of a bill or check is changed in Intacct
  const allShown = open.length > 0 && open.every((l) => picked.includes(l.id));
  const limit = info?.pushLimit || 5;
  const max = Math.min(info?.maxLines || 200, limit);   // one press takes them all
  const toggle = (id) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  const toggleShown = () => setPicked((p) => (allShown ? p.filter((id) => !rows.some((l) => l.id === id)) : [...new Set([...p, ...open.map((l) => l.id)])]));
  const changing = !!(to.account || to.memo.trim() || LINE_FIELDS.some((f) => to[f.kind]));
  const live = info?.live !== false;

  // ONE press (Neil, 12/23/2026: "fold into push"): hold, the change is
  // recorded as a batch and pushed at once - each entry read, checked, sent.
  const stage = () => {
    setStaging(true); setStageError('');
    const fields = Object.fromEntries(LINE_FIELDS.map((f) => [f.kind, to[f.kind]]));
    const body = { lines: pickedRows.map(pickOf), editOf: editing?.batch?.id || '',
      to: { account: to.account?.id || '', accountTitle: to.account?.name || '', ...fields, memo: to.memo.trim() } };
    return api.stageReclassify(body).then((d) => {
      const n = d.reviewIds.length;
      setPush({ ids: d.reviewIds, auto: true, title: `Reclassify ${n} ${n === 1 ? 'Line' : 'Lines'}`, sub: `Batch ${d.batch.ref}: ${changeWords(to)}.` });
    }).catch((e) => setStageError(e?.message || 'Could not get the change ready.')).finally(() => setStaging(false));
  };
  const pushNow = () => (live ? holdPush(picked.length, stage) : stage());
  const afterSent = () => { setPicked([]); setTo(NO_CHANGE); if (editing) setEditing(null); };
  const afterPush = () => { if (!editing && account) loadLines(0); loadAccounts(); };
  const startEdit = (batch) => api.getReclassifyLinesNow(batch.id).then((d) => {
    setHistory(false);
    setEditing({ batch: d.batch, lines: d.lines || [], missing: d.missing || [] });
    setPicked((d.lines || []).map((l) => l.id));
    const ch = d.batch.changes || {};
    setTo({ ...NO_CHANGE, account: d.batch.toAccount && !d.batch.undoOf ? { id: d.batch.toAccount, name: d.batch.toTitle || '' } : null,
      ...Object.fromEntries(LINE_FIELDS.map((f) => [f.kind, ch[f.kind] && ch[f.kind].id !== '(as before)' ? ch[f.kind] : null])),
      memo: ch.memo && ch.memo.id !== '(as before)' ? ch.memo.name || '' : '' });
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

      {!push && <PushesUnderWay onDone={afterPush} />}
      {editing && (
        <div style={{ fontSize: 13, display: 'flex', gap: 10, alignItems: 'baseline', flexWrap: 'wrap', padding: '0 2px' }}>
          <strong>Editing batch {editing.batch.ref}</strong>
          <span>{editing.lines.length} {editing.lines.length === 1 ? 'line' : 'lines'} as the books hold them now. Pick the change below, then Push To Intacct.</span>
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
              {lines.reading > 0 && <span style={muted}> Reading {lines.reading} combined {lines.reading === 1 ? 'line' : 'lines'} from Intacct - refresh in a few minutes to see every charge.</span>}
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
                    <tr key={l.id} className={picked.includes(l.id) ? 'is-picked' : ''} onClick={() => !l.readOnly && toggle(l.id)}>
                      <td onClick={(e) => e.stopPropagation()}><input type="checkbox" checked={picked.includes(l.id)} disabled={!!l.readOnly} title={l.readOnly || undefined} onChange={() => toggle(l.id)} aria-label={`Pick ${l.entryNo} ${l.vendor || l.description || ''}`.trim()} /></td>
                      <td>{formatDate(l.date)}</td>
                      <td onClick={(e) => e.stopPropagation()}>
                        <button type="button" className="rc-entry" title="Open the entry" onClick={() => setEntry({ id: l.entryId, no: l.entryNo })}>{l.entryNo}</button>
                      </td>
                      <td title={l.vendor} style={cut}>{l.vendor || <span style={muted}>-</span>}</td>
                      <td title={[lineWords(l), l.description && l.description !== lineWords(l) ? `Entry: ${l.description}` : ''].filter(Boolean).join('\n')} style={cut}>{lineWords(l)}</td>
                      <td title={`${l.entity} ${l.entityName || ''}`} style={cut}><span className="acct-code">{l.entity}</span>{l.entityName}</td>
                      <td title={`${l.department || ''} ${l.departmentName || ''}`} style={cut}>{l.department ? `${l.department} ${l.departmentName || ''}` : <span style={muted}>-</span>}</td>
                      <td className="acct-num">{money(l.amount)}</td>
                    </tr>
                  ))}
                </tbody>
              </EdgeTable>
            </div>
          )}
          {!editing && lines && (lines.next ?? lines.lines.length) < lines.total && (
            <div style={{ fontSize: 13, padding: '8px 2px', display: 'flex', gap: 10, alignItems: 'baseline' }}>
              <span style={muted}>Showing {lines.next ?? lines.lines.length} of {lines.total}.</span>
              <button type="button" className="secondary-btn" disabled={more} onClick={() => loadLines(lines.next ?? lines.lines.length)} style={small}>
                {more ? 'Reading...' : `Show ${Math.min(PAGE, lines.total - (lines.next ?? lines.lines.length))} More`}
              </button>
            </div>
          )}
        </section>
      </div>

      {picked.length > 0 && <div className="rc-spacer" aria-hidden="true" />}
      {picked.length > 0 && (
        <div className="rc-bar" role="region" aria-label="Change the picked lines">
          <div style={{ display: 'flex', gap: 12, alignItems: 'baseline', flexWrap: 'wrap', fontSize: 13 }}>
            <strong>{picked.length} selected of {editing ? rows.length : (lines?.total ?? rows.length)}</strong>
            <span>{money(pickedTotal)}</span>
            <span style={picked.length > max ? bad : muted}>{picked.length > max ? `At most ${max} at a time - untick ${picked.length - max}.` : 'For all of them, change what you pick - the rest stays as it is.'}</span>
            <span style={{ marginLeft: 'auto', display: 'flex', gap: 8, alignItems: 'center' }}>
              {stageError && <span role="alert" style={{ ...bad, maxWidth: 420 }}>{stageError}</span>}
              {info && !info.mayPush && <span style={{ ...muted, fontSize: 12 }}>Only a bookkeeper (Ask My Accountant settings) can reclassify.</span>}
              <button type="button" className="secondary-btn" onClick={() => { setPicked([]); setTo(NO_CHANGE); setStageError(''); }} style={small}>Clear</button>
              <button type="button" className="primary-btn" disabled={!changing || staging || picked.length > max || !info?.mayPush} onClick={pushNow}
                style={{ ...small, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Send size={13} aria-hidden="true" /> {staging ? 'Getting Ready...' : `${live ? 'Push To Intacct' : 'Record Dry Run'} (${picked.length})`}
              </button>
            </span>
          </div>
          <div className="rc-bar-fields">
            <div><label htmlFor="rc-to-account">Account</label>
              <SearchPick id="rc-to-account" source="gl" label="account" value={to.account} onChange={(v) => setTo((t) => ({ ...t, account: v }))} placeholder="Leave As It Is" exclude={editing ? '' : account} /></div>
            {LINE_FIELDS.map((f) => (
              <div key={f.kind}><label htmlFor={`rc-to-${f.kind}`}>{f.label}</label>
                <SearchPick id={`rc-to-${f.kind}`} source={PICK_SOURCE[f.kind] || f.kind} label={f.label.toLowerCase()} value={to[f.kind]}
                  onChange={(v) => setTo((t) => ({ ...t, [f.kind]: v }))} placeholder="Leave As It Is" /></div>
            ))}
            <div style={{ gridColumn: 'span 2' }}><label htmlFor="rc-to-memo">Memo</label>
              <input id="rc-to-memo" className="rc-memo" value={to.memo} maxLength={1000} placeholder="Leave As It Is"
                onChange={(e) => setTo((t) => ({ ...t, memo: e.target.value }))} /></div>
          </div>
        </div>
      )}
      {entry && <EntryDetail key={entry.id} entryId={entry.id} entryNo={entry.no} onClose={() => setEntry(null)} panel />}

      {push && <PushSheet push={push} limit={limit} live={live} onClose={() => setPush(null)} onSent={afterSent} onPushed={afterPush} />}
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

/** ONE press (Neil, 12/23/2026: "fold into push"): every staged line is
 *  read from Intacct, checked and pushed in the same step. The press is
 *  answered at once and the sheet may be closed: the count moves here, or on
 *  the page behind it. A line held for a reason stays waiting with the
 *  reason; the others still go. */
export function PushSheet({ push, limit, live, onClose, onSent, onPushed }) {
  const flow = usePushNow(() => onPushed?.());
  const ids = push.ids.slice(0, Math.max(1, limit || push.ids.length));
  const [sent, setSent] = useState(false);
  const go = () => flow.run(ids).then((job) => { if (job) { setSent(true); onSent?.(); } return job; });
  const finished = sent && !flow.busy;
  // From the change bar the hold was already given: the push starts at once.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { if (push.auto) go(); }, []);
  return (
    <Sheet label="Push To Intacct" title={push.title} onClose={onClose}
      sub={<>{push.sub} The amounts and dates never change. Each entry is read from Intacct, checked and sent only if it still reads as expected.
        {push.ids.length > ids.length ? ` A push takes ${ids.length} lines - push again for the rest.` : ''}
        {live ? '' : ' The Intacct push is switched off on this server - a push only records what it would send.'}</>}
      footer={<>
        <button type="button" className="secondary-btn" onClick={onClose} style={small}>{finished ? 'Done' : 'Close'}</button>
        {!sent && (
          <button type="button" className="primary-btn" disabled={flow.starting || !ids.length}
            onClick={() => (live ? holdPush(ids.length, go) : go())} style={{ ...small, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Send size={13} aria-hidden="true" /> {live ? 'Push To Intacct' : 'Record Dry Run'} ({ids.length})
          </button>
        )}
      </>}>
      {flow.error && <div role="alert" style={bad}>{flow.error}</div>}
      <PushProgress progress={flow.progress} busy={flow.busy} />
      <PushResult result={flow.result} />
      {finished && (flow.result.results || []).some((x) => x.outcome === 'edited') && (
        <div style={{ ...muted, fontSize: 13 }}>A new memo on a journal line shows in Nexus now. Any other change shows after the next sync from Intacct, which runs about every 30 minutes.</div>
      )}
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
      sub="Every reclass made from Reclassify Transactions, newest first. Undo puts the pushed lines back as they were - pushed like any change - and withdraws lines not pushed yet.">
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
