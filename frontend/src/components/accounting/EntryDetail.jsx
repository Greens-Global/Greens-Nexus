import { useEffect, useState } from 'react';
import { Maximize2, Minimize2, X } from 'lucide-react';
import { api } from '../../api';
import { SkeletonBlocks } from '../AsyncState';
import { formatDate } from '../../lib/datetime';
import { useIsMobile } from '../../lib/useIsMobile';
import { useAccountingPrefs } from './prefs';
import { formatAmount } from './Amount';
import AskAccountantDialog, { AskButton, lineFromEntry } from './AskAccountantDialog';
import { ENTRY_COLUMNS, EntryGrid, EntryHead, entryCell, entryFacts } from './EntryGrid';
import EntryStatus, { LineMark, useEntryStatus } from './EntryStatus';
import SidePanel from './SidePanel';
import { EntryEditorSheet } from './entryEditor/EntryEditor';

// One journal entry, opened from the entry number on a search result or a
// report drill-down (Charmi, Sep 24: "we should be able to click on the entry
// after we pull the reports").
//
// Sep 25 (Neil): what has value in an entry is the itemized list - account,
// amount, department, location, memo, vendor, Project-Job, item, employee,
// customer - "the fundamental Intacct and accounting system", so every one of
// those is a column here even when the line leaves it blank. The entry
// number, the Intacct batch and the posted date have no value to a reader and
// sit in one quiet line under the title. The window takes most of the screen,
// can fill it, and can be dragged larger from its corner.
// The "Open in Nexus Accounting" button that used to sit here came off on
// 09/30 (Charmi, call of 09/29: remove it everywhere).
//
// Call of 10/27 with Charmi, item 17 (14:48-15:41, her Intacct demo: a
// General Ledger line opens the credit card transaction behind it): `panel`
// opens the entry on the right, the ledger lines still beside it, with Open
// Full (SidePanel). Over the lines go the transaction's own facts as Intacct
// heads its record - date, total, payee, description, reference - then the
// entries, every dimension a column, as before.
//
// 12/22/2026 (Neil: "maybe it should open in a way that matches Intacct and
// make sure no scrollbars unless required"): the facts and the lines are
// EntryGrid.jsx - Intacct's order, every column in view at a laptop's width,
// so the panel is as wide as they need. Here an entry only reads; the entry
// that can be changed is Ask My Accountant's (AmaLineSheet.jsx).

const BOOK_LABEL = { both: 'Both books', actual_only: 'Accrual only', tax_only: 'Cash only' };

export default function EntryDetail({ entryId, entryNo, onClose, panel = false }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [prefs, setPrefs] = useAccountingPrefs();
  // A phone (Oct 1) always gets the whole screen, and the lines as stacked
  // cards instead of the 1,180 px table; the fill-screen toggle is moot there.
  const isPhone = useIsMobile('(max-width: 640px)');
  const full = isPhone || !!prefs.entryFull;
  // Oct 15 (Neil): "Ask My Accountant" on any line of the entry.
  const [asking, setAsking] = useState(null);
  const [asked, setAsked] = useState(null);
  // Edit Entry (Neil, 12/23/2026): the whole entry, for the people who may push. Not on a phone.
  const [editing, setEditing] = useState(false);
  const [reads, setReads] = useState(0);
  const [fresh, setFresh] = useState(null);                 // Copy / Reverse: a new entry that starts from this one

  useEffect(() => {
    let alive = true;
    setData(null);
    setError('');
    api.getAccountingEntry(entryId)
      // An answer without totals (an older app, or a partial read) adds its
      // own lines up rather than crashing the panel.
      .then((d) => {
        if (!alive) return;
        const ls = d?.lines || [];
        const totals = d?.totals || { debit: ls.reduce((t, l) => t + (Number(l.debit) || 0), 0), credit: ls.reduce((t, l) => t + (Number(l.credit) || 0), 0) };
        setData({ ...(d || {}), lines: ls, totals });
      })
      .catch((e) => { if (alive) setError(e?.message || 'Could not load the entry.'); });
    return () => { alive = false; };
  }, [entryId, reads]);

  useEffect(() => {
    // Escape closes the Ask dialog or the editor first, not the entry under it.
    const onKey = (e) => { if (e.key === 'Escape' && !asking && !editing) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, asking, editing]);

  // Reconciled? Closed? (Neil, 12/24/2026) Asked of Intacct while the entry is read here.
  const read = entryFacts(data);
  const status = useEntryStatus({ entryId, entryNo: entryNo || read.entry?.entry_no || '', tick: reads, off: !data });
  // The ledger keeps Intacct's record number; the transaction number people see in Intacct comes with its answer.
  const facts = { ...read, batch: status.st?.transactionNo || read.batch };
  const { entry, lines, intacct, batch, journal, doc, title, books } = facts;
  const ask = (l, g) => setAsking(lineFromEntry(l, g, { ...(entry || {}), id: entryId }, journal));
  const quiet = entry ? [
    entry.entry_no ? `Entry ${entry.entry_no}` : '',
    batch ? `Intacct batch ${batch}` : '',
    doc ? `Document ${doc}` : '',
    entry.posted_at ? `Posted ${formatDate(entry.posted_at)}` : '',
    books.length === 1 ? BOOK_LABEL[books[0]] || '' : '',
  ].filter(Boolean).join(' · ') : '';

  const marks = status.st?.lines;
  const stands = data && <div className="acct-entry-stands"><EntryStatus {...status} numbers={Object.fromEntries(lines.map((l, i) => [l.intacct_record_no, i + 1]))} />
    {data.mayEdit && status.st?.canChange === false && status.st.why && status.st.period.state !== 'closed' && <p className="acct-entry-status is-quiet"><span><b>Read Only Here.</b> {status.st.why}</span></p>}</div>;

  const mayEdit = !isPhone && !!data?.mayEdit;
  const shut = status.st?.canChange === false;             // a closed period: there is only its history to open
  const act = (label, onClick) => <button type="button" className="secondary-btn" onClick={onClick} style={{ height: 32, padding: '0 12px', fontSize: 13, whiteSpace: 'nowrap' }}>{label}</button>;
  const editButton = mayEdit && <span style={{ display: 'inline-flex', gap: 8 }}>{act('Copy', () => setFresh({ copyOf: entryId, entryNo: entryNo || entry?.entry_no || '' }))}{act('Reverse', () => setFresh({ reverseOf: entryId, entryNo: entryNo || entry?.entry_no || '' }))}{act(shut ? 'See History' : 'Edit Entry', () => setEditing(true))}</span>;
  const editor = editing && <EntryEditorSheet entryId={entryId} entryNo={entryNo || entry?.entry_no || ''} onClose={() => setEditing(false)} onPosted={() => setReads((n) => n + 1)} />;
  const started = fresh && <EntryEditorSheet fresh={fresh} backTo="The Entry" onClose={() => setFresh(null)} />;

  const body = (
    <div className={isPhone || panel ? undefined : 'acct-entry-body'} style={panel ? { minWidth: 0 } : { padding: isPhone ? '10px 12px 16px' : '12px 18px 16px', overflow: isPhone ? 'auto' : undefined }}>
      {error && <div style={{ border: '1px solid var(--bad-fg, #dc2626)', color: 'var(--bad-fg, #dc2626)', borderRadius: 8, padding: '10px 12px', fontSize: 13, marginBottom: 12 }}>{error}</div>}
      {asked && (
        <div role="status" style={{ border: '1px solid var(--border-color)', borderRadius: 8, padding: '6px 10px', fontSize: 13, marginBottom: 10, color: 'var(--ok-fg, #15803d)' }}>
          {asked.merged ? 'Added to the open question on this line' : 'Question sent'} to {asked.accountantName || asked.accountant}. It is on the AMA screen under Accounting - Reporting.
        </div>
      )}
      {stands}
      {!data && !error && <SkeletonBlocks count={3} />}
      {data && isPhone && (
        <div style={{ border: '1px solid var(--border-color)', borderRadius: 10, overflow: 'hidden' }}>
          {lines.map((l) => {
            const g = intacct.find((x) => x.record_no && x.record_no === l.intacct_record_no);
            const said = ENTRY_COLUMNS.filter((c) => !['account', 'debit', 'credit'].includes(c.key)).map((c) => [c.label, entryCell(l, g, c.key)]).filter(([, v]) => v);
            return (
              <div key={l.id} style={{ padding: '10px 12px', borderBottom: '1px solid var(--border-color)' }}>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 10 }}>
                  <span style={{ flex: 1, minWidth: 0, fontSize: 14, fontWeight: 600 }}>{entryCell(l, g, 'account')}<LineMark mark={marks?.[l.intacct_record_no]} /></span>
                  <span style={{ fontSize: 14, fontWeight: 600, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
                    {Number(l.debit) > 0 ? formatAmount(l.debit) : Number(l.credit) > 0 ? `(${formatAmount(l.credit)})` : '0.00'}
                  </span>
                  <AskButton onClick={() => ask(l, g)} />
                </div>
                {said.map(([label, v]) => (
                  <div key={label} style={{ display: 'flex', gap: 8, fontSize: 12, marginTop: 3 }}>
                    <span style={{ color: 'var(--text-muted)', flex: '0 0 88px' }}>{label}</span>
                    <span style={{ color: 'var(--text-secondary)', minWidth: 0, overflowWrap: 'anywhere' }}>{v}</span>
                  </div>
                ))}
              </div>
            );
          })}
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, padding: '10px 12px', fontSize: 13, fontWeight: 700, fontVariantNumeric: 'tabular-nums', background: 'var(--bg-secondary)' }}>
            <span>Total</span>
            <span>{formatAmount(data.totals.debit)} debit · {formatAmount(data.totals.credit)} credit</span>
          </div>
        </div>
      )}
      {data && (
        <>
          {!isPhone && <div className="acct-lines-wrap acct-entry-box" data-testid="entry-lines-box" style={{ maxHeight: 'none' }}>
            <EntryGrid lines={lines} intacct={intacct} totals={data.totals} onAsk={ask} marks={marks} />
          </div>}
          {Math.abs(data.totals.debit - data.totals.credit) >= 0.01 && (
            <div style={{ marginTop: 8, fontSize: 13, color: 'var(--bad-fg, #dc2626)' }}>This entry is out of balance by {formatAmount(data.totals.debit - data.totals.credit)}.</div>
          )}
          {books.length > 1 && (
            <div style={{ marginTop: 8, fontSize: 12, color: 'var(--text-secondary)' }}>
              Lines by book: {books.map((b) => `${BOOK_LABEL[b] || b} ${lines.filter((l) => l.book_tag === b).length}`).join(' · ')}
            </div>
          )}
          <div style={{ marginTop: 8, fontSize: 11, color: 'var(--text-muted)' }}>
            From the Nexus Accounting ledger{intacct.length ? ` · ${intacct.length} Intacct ${intacct.length === 1 ? 'record' : 'records'}` : ''}.{isPhone || panel ? '' : ' Drag the corner of this window to resize it.'}
          </div>
        </>
      )}
    </div>
  );

  if (panel) {
    return (
      <>
        <SidePanel label={`Journal entry ${entryNo || ''}`.trim()} wide title={`Journal Entry ${entryNo || entry?.entry_no || ''}`.trim()}
          caption={entry ? `${formatAmount(data.totals.debit)} on ${formatDate(entry.entry_date)}` : 'Loading the entry...'} onClose={onClose}>
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 16 }}><div style={{ flex: 1, minWidth: 0 }}><EntryHead facts={facts} /></div>{editButton}</div>
          {body}
        </SidePanel>
        {editor}
        {started}
        {asking && <AskAccountantDialog line={asking} onClose={() => setAsking(null)} onAsked={(t) => { setAsking(null); setAsked(t); }} />}
      </>
    );
  }

  return (
    <div className="modal-overlay" onClick={onClose} role="presentation" style={full ? { padding: 0 } : { padding: 12 }}>
      {/* Chat 10/26, item 03 (Urmi: "In the entry of any account, header is
          still not static"): on a computer the window is a column and the
          lines scroll in their own box, so the heading row (pinned as one
          block, acct-sticky-head) stays in view. A phone keeps its cards. */}
      <div className={`modal-content acct-entry${isPhone ? ' nx-sheet' : ' acct-entry--box'}`} role="dialog" aria-modal="true" aria-label={`Journal entry ${entryNo || ''}`} onClick={(e) => e.stopPropagation()}
        style={full ? { maxWidth: '100vw', width: '100vw', height: '100vh', maxHeight: '100vh', borderRadius: 0, resize: 'none' } : { maxWidth: '98vw', width: 'min(1720px, 96vw)', maxHeight: '94vh' }}>
        <div className="modal-header" style={{ padding: '12px 18px 10px' }}>
          <div style={{ minWidth: 0 }}>
            <h3 style={{ margin: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: isPhone ? 'normal' : 'nowrap', fontSize: isPhone ? '0.98rem' : undefined }}>
              {entry ? `${formatDate(entry.entry_date)}${journal ? ` · ${journal}` : ''}${title ? ` · ${title}` : ''}` : `Journal Entry ${entryNo || ''}`}
            </h3>
            <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>{entry ? quiet : 'Loading the entry...'}</div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            {editButton}
            {!isPhone && (
              <button type="button" onClick={() => setPrefs({ entryFull: !full })} aria-pressed={full} aria-label={full ? 'Back to window size' : 'Fill the screen'} title={full ? 'Back to window size' : 'Fill the screen'}
                style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', display: 'flex', padding: 5 }}>
                {full ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
              </button>
            )}
            <button type="button" onClick={onClose} aria-label="Close" style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', display: 'flex', padding: 4 }}>
              <X size={18} />
            </button>
          </div>
        </div>
        {!isPhone && entry && <div style={{ padding: '10px 18px 0', flexShrink: 0 }}><EntryHead facts={facts} /></div>}
        {body}
        {asking && <AskAccountantDialog line={asking} onClose={() => setAsking(null)} onAsked={(t) => { setAsking(null); setAsked(t); }} />}
        {editor}
        {started}
      </div>
    </div>
  );
}
