import { useMemo, useState } from 'react';
import { Lock } from 'lucide-react';
import { formatDate, formatDateTime } from '../../lib/datetime';
import Amount from './Amount';
import { AskButton } from './AskAccountantDialog';
import { FieldPick, MemoBox } from './FieldPick';
import { LineMark } from './EntryStatus';
import { EDIT_FIELDS, glOpen } from './lineEdits';
import { ColumnResizer } from './reportControls';
import { useColumnWidths } from './tableHooks';
import './accountingEntry.css';

// A journal entry as Intacct lays it out (Neil, 12/22/2026: "maybe it should
// open in a way that matches Intacct and make sure no scrollbars unless
// required"): its facts across the top - transaction number, journal, posting
// date, description, reference - then the lines: account, debit, credit,
// department, location, memo, and the other dimensions. Every column fits the
// width there is; words wrap rather than push a sideways scroll bar.
//
// Every screen that opens an entry draws it with these two (EntryDetail).
// Ask My Accountant hands in `edit` (lineEdits.js) and the same cells take a
// change where they stand; without it the entry only reads.

const BOOK_LABEL = { both: 'Both books', actual_only: 'Accrual only', tax_only: 'Cash only' };
const named = (name, id) => name || id || '';
// Oct 14 (Charmi): a vendor's or customer's number before the
// name - "V00412 Home Depot" - everywhere in the accounting module.
const numbered = (name, id) => (id && name && name !== id ? `${id} ${name}` : name || id || '');

export const ENTRY_COLUMNS = [
  { key: 'account', label: 'Account', width: '17%' },
  { key: 'debit', label: 'Debit', num: true, width: '6%' },
  { key: 'credit', label: 'Credit', num: true, width: '6%' },
  { key: 'department', label: 'Department', width: '8.7%' },
  { key: 'location', label: 'Location', width: '11.3%' },
  { key: 'memo', label: 'Memo', width: '12.5%' },
  { key: 'project', label: 'Project-Job', width: '7.2%' },
  { key: 'customer', label: 'Customer', width: '7%' },
  { key: 'vendor', label: 'Vendor', width: '11.3%' },
  { key: 'employee', label: 'Employee', width: '6%' },
  { key: 'item', label: 'Item', width: '4%' },
];
const FIELD = Object.fromEntries(EDIT_FIELDS.map((f) => [f.key, f]));

/** What an entry says about itself, read once from the answer. */
export function entryFacts(data) {
  const entry = data?.entry;
  const lines = data?.lines || [];
  const intacct = data?.intacct || [];
  const batch = intacct.find((g) => g.batch_no)?.batch_no || '';
  const journal = intacct.find((g) => g.journal)?.journal || '';
  const doc = intacct.find((g) => g.doc)?.doc || '';
  const title = entry?.narration || intacct.find((g) => g.batch_title)?.batch_title || '';
  const books = [...new Set(lines.map((l) => l.book_tag))];
  const payee = intacct.map((g) => numbered(g.vendor_name, g.vendor_id) || numbered(g.customer_name, g.customer_id)).filter(Boolean);
  // Who changed it from Nexus: Intacct's own Modified By only says "nexus".
  const changedBy = (data?.nexusChanges || []).map((c) => `${c.byName || c.by}, ${formatDateTime(c.at)}`).join('; ');
  return { entry, lines, intacct, batch, journal, doc, title, books, payees: [...new Set(payee)], changedBy };
}

/** The entry's facts in one line across the top. */
export function EntryHead({ facts }) {
  const { entry, batch, journal, doc, title, books, payees, changedBy } = facts;
  if (!entry) return null;
  const shown = [
    ['Transaction No.', batch || entry.entry_no || ''],
    ['Journal', journal],
    ['Posting Date', entry.entry_date ? formatDate(entry.entry_date) : ''],
    ['Description', title],
    ['Reference No.', doc || entry.entry_no || ''],
    ['Payee', payees.length === 1 ? payees[0] : ''],
    ['Posted', entry.posted_at ? formatDate(entry.posted_at) : ''],
    ['Books', books.length === 1 ? BOOK_LABEL[books[0]] || '' : ''],
    ['Changed From Nexus By', changedBy],
  ].filter(([, v]) => v);
  return (
    <dl className="acct-entry-facts" data-testid="entry-facts">
      {shown.map(([label, v]) => <div key={label}><dt>{label}</dt><dd>{v}</dd></div>)}
    </dl>
  );
}

/** One line's cell as it reads. */
export function entryCell(l, g, key) {
  switch (key) {
    case 'account': return <><span className="acct-code">{l.gl_code}</span>{l.account_name}</>;
    case 'debit': return <Amount value={l.debit} zero="blank" />;
    case 'credit': return <Amount value={l.credit} zero="blank" />;
    case 'department': return named(l.department_name, l.department);
    case 'location': return named(l.location_name, l.location);
    case 'memo': return l.description || g?.memo || '';
    case 'vendor': return numbered(g?.vendor_name, g?.vendor_id);
    case 'project': return named(g?.class_name, g?.class_id || g?.project_id);
    case 'item': return named(g?.item_name, g?.item_id);
    case 'employee': return named(g?.employee_name, g?.employee_id);
    case 'customer': return numbered(g?.customer_name, g?.customer_id);
    default: return '';
  }
}

/** Was and is, one over the other. */
export function WasIs({ original, next }) {
  return (
    <span className="acct-was-is">
      <s>{original || 'None'}</s>
      <b>{next}</b>
    </span>
  );
}

/** The lines. `edit` + `lineOf(l)` (the editable line behind a ledger line)
 *  turn the cells into places to type; `onAsk` keeps the question mark;
 *  `marks` ({Intacct line number: {kind, on, text}}) names the reconciled lines. */
export function EntryGrid({ lines, intacct = [], totals, edit = null, lineOf = null, isBookkeeper = false, amaCodes = null, onAsk = null, marks = null }) {
  // Each column drags wider or narrower, kept per person (the Accounting
  // report rule). A new name: the widths kept before 12/22/2026 were for the
  // old order and would bring the sideways scroll bar back.
  const cw = useColumnWidths('acct-entry-lines-2', {}, { min: 50 });
  const [open, setOpen] = useState('');
  const records = useMemo(() => new Map((intacct || []).filter((x) => x.record_no).map((x) => [x.record_no, x])), [intacct]);
  const close = () => setOpen('');

  const cell = (l, g, line, locked, c, no) => {
    const at = `${l.id}:${c.key}`;
    const field = edit && line ? FIELD[c.key] : null;
    const mark = c.key === 'account' ? marks?.[l.intacct_record_no] : null;
    const text = mark ? <>{entryCell(l, g, c.key)}<LineMark mark={mark} /></> : entryCell(l, g, c.key);
    if (!field) return <td key={c.key} className={c.num ? 'acct-num' : undefined}>{text}</td>;
    const st = edit.state(line, c.key);
    const words = st.next ? <WasIs original={st.original} next={st.next} /> : c.key === 'memo' ? st.original || text : text;
    const may = !locked && !edit.busy && (c.key !== 'account' || glOpen(line, isBookkeeper));
    const cls = st.next ? `is-changed is-${st.state}` : '';
    if (!may) return <td key={c.key} className={cls || undefined} title={locked || undefined}>{words}</td>;
    if (open === at) {
      return (
        <td key={c.key} className="is-open">
          {c.key === 'memo'
            ? <MemoBox value={st.next || st.original} onKeep={(v) => edit.setField(line.key, 'memo', v)} onDone={close} />
            : <FieldPick source={field.source} label={field.label} skip={new Set([...(c.key === 'account' ? amaCodes || [] : []), st.original.split(' ')[0]])}
              onPick={(o) => edit.setField(line.key, c.key, o)} onDone={close} />}
        </td>
      );
    }
    return (
      <td key={c.key} className={`acct-cell-edit ${cls}`}>
        <button type="button" onClick={() => setOpen(at)} title={st.next ? `Was ${st.original || 'empty'}. Click to change it again.` : `Change the ${field.label}`}
          aria-label={`Change the ${field.label} on line ${no}${st.next ? `, now ${st.next}, was ${st.original || 'empty'}` : ''}`}>
          {st.next || (c.key === 'memo' && st.original) || text ? words : <span className="acct-cell-none">-</span>}
        </button>
        {st.next && st.state !== 'pushed' && (
          <button type="button" className="acct-cell-undo" onClick={() => edit.setField(line.key, c.key, null)} aria-label={`Undo the ${field.label} change on line ${no}`}>Undo</button>
        )}
      </td>
    );
  };

  return (
    <table className="acct-lines acct-entry-lines acct-sticky-head acct-entry-grid">
      <colgroup><col style={{ width: 28 }} />{ENTRY_COLUMNS.map((c) => <col key={c.key} style={{ width: cw.width(c.key) || c.width }} />)}{onAsk && <col style={{ width: 30 }} />}</colgroup>
      <thead>
        <tr>
          <th scope="col" aria-label="Line" />
          {ENTRY_COLUMNS.map((c) => <th key={c.key} scope="col" className={c.num ? 'acct-num' : undefined}>{c.label}<ColumnResizer {...cw.resizer(c.key, c.label)} /></th>)}
          {onAsk && <th scope="col" aria-label="Ask My Accountant" />}
        </tr>
      </thead>
      <tbody>
        {lines.map((l, i) => {
          const g = records.get(l.intacct_record_no);
          const line = edit && lineOf ? lineOf(l) : null;
          const locked = line ? edit.locked(line) : '';
          return (
            <tr key={l.id} className={locked ? 'is-locked' : undefined}>
              <td className="acct-entry-no" title={locked || undefined}>{locked ? <Lock size={12} aria-label={locked} /> : i + 1}</td>
              {ENTRY_COLUMNS.map((c) => cell(l, g, line, locked, c, i + 1))}
              {onAsk && <td style={{ textAlign: 'center', padding: 0 }}><AskButton onClick={() => onAsk(l, g)} /></td>}
            </tr>
          );
        })}
        <tr className="acct-grand">
          <td />
          <td>Total</td>
          <td className="acct-num"><Amount value={totals.debit} /></td>
          <td className="acct-num"><Amount value={totals.credit} /></td>
          <td colSpan={ENTRY_COLUMNS.length - 3 + (onAsk ? 1 : 0)} />
        </tr>
      </tbody>
    </table>
  );
}
