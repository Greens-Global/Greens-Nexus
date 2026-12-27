// A property's permits (12/27/2026). They came in from a spreadsheet, so the table used to draw
// the sheet's own columns in the sheet's own order: the notes first and bold, six lines tall, the
// permit's name off the right edge, days as "2026-04-24 00:00:00". Now a permit reads the way a
// person asks about it - what it is, where it stands, who has it, when it runs out - and the
// rest of the row (contact, owner, submittals) is one click away on its form.
//
// A permit already on file cannot be entered again (the form says so, and the server refuses it).
// One still on the list twice from before is one row (lib/permits.js); the line says how many and
// shows both on request, so the extra one can be opened and deleted.
import { useMemo, useState } from 'react';
import { Plus } from 'lucide-react';
import { EmptyState } from '../shared/EmptyState.jsx';
import { SummarySentence, ToolbarSearch } from '../shared/Toolbar.jsx';
import { StatusBadge } from '../shared/StatusBadge.jsx';
import { permitValue, PERMIT_KEYS, PERMIT_DONE } from '../../lib/permitKeys.js';
import { mergedPermits, permitDay, permitOpen, permitOurs } from '../../lib/permits.js';
import { formatDate, daysUntil } from '../../lib/format.js';
import { Table, RowButton, Faint, C, td } from '../tabs/tabParts.jsx';

const text = (v) => { const s = String(v ?? '').trim(); return /^n\/?a$/i.test(s) ? '' : s; };
const by = (row, re) => { const k = Object.keys(row || {}).find((x) => re.test(x)); return k ? text(row[k]) : ''; };
const RED = /expired|violation|denied|rejected|recovery/i;
const GREEN = /approv|issued|permitted|final|complet|closed/i;
const toneOf = (s) => (RED.test(s) ? 'red' : GREEN.test(s) ? 'green' : 'live');

function Day({ raw, due = false, done = false }) {
  const v = text(raw);
  if (!v) return <Faint />;
  const day = permitDay(v);
  if (!day) return <span>{v}</span>;
  const d = daysUntil(day);
  const passed = due && !done && d < 0 && d >= -365;
  return <span style={{ color: passed ? C.red : done ? C.muted : C.ink, fontWeight: passed ? 600 : 400, fontVariantNumeric: 'tabular-nums' }}>{formatDate(day)}</span>;
}

/** props: rows (asset.permits), query, onQueryChange, highlightItem, onAdd, onEdit(index) */
export function PermitsTable({ rows, query = '', onQueryChange, highlightItem = '', onAdd, onEdit }) {
  const [both, setBoth] = useState(false);
  const merged = useMemo(() => mergedPermits(rows).filter(({ row }) => Object.entries(row).some(([k, v]) => k !== 'id' && k !== 'propertyId' && text(v))), [rows]);
  const twice = merged.filter((m) => m.entries.length > 1).length;
  const list = both ? merged.flatMap((m) => m.entries.map((i) => ({ row: rows[i], index: i, entries: [i], fromJob: /^cx-/.test(rows[i].id || '') }))) : merged;
  const q = query.trim().toLowerCase();
  const shown = q ? list.filter(({ row }) => Object.values(row).map(text).join(' ').toLowerCase().includes(q)) : list;
  const open = merged.filter((m) => permitOpen(m.row)).length;
  const ours = merged.filter((m) => permitOpen(m.row) && permitOurs(m.row)).length;
  const passed = merged.filter(({ row }) => { const d = daysUntil(permitDay(permitValue(row, PERMIT_KEYS.expiration))); return d != null && d < 0 && d >= -365 && !PERMIT_DONE.test(permitValue(row, PERMIT_KEYS.status)); }).length;
  const has = (re) => shown.some(({ row }) => by(row, re));
  const cols = [
    { key: 't', label: 'Permit', style: { width: '34%' } },
    { key: 's', label: 'Status' },
    shown.some(({ row }) => permitOpen(row) && by(row, PERMIT_KEYS.court)) && { key: 'c', label: 'Waiting On' },
    { key: 'a', label: 'Agency' },
    has(/issuance|issued/i) && { key: 'i', label: 'Issued' },
    { key: 'e', label: 'Expires' },
  ].filter(Boolean);
  const col = (k) => cols.some((c) => c.key === k);

  if (!merged.length) {
    return <EmptyState title="No permits yet" action={onAdd ? 'New Permit' : undefined} onAction={onAdd}>Add each permit with its number, agency and expiration, and it is watched for you on the Dates tab.</EmptyState>;
  }
  return (
    <div style={{ minWidth: 0 }}>
      <div className="am-toolbar">
        <SummarySentence parts={[
          `${merged.length} ${merged.length === 1 ? 'permit' : 'permits'}`,
          open && `${open} open`,
          ours && { text: `${ours} waiting on us`, tone: 'live' },
          passed && { text: `${passed} past expiration`, tone: 'red' },
        ]} />
        <div className="am-toolbar-right">
          <ToolbarSearch value={query} onChange={onQueryChange} placeholder="Search permits" />
          {onAdd && <button type="button" className="primary-btn am-new" onClick={onAdd} aria-label="New Permit"><Plus size={14} aria-hidden="true" /> New</button>}
        </div>
      </div>
      {twice > 0 && (
        <p className="am-note">
          {twice === 1 ? 'One permit is' : `${twice} permits are`} on the list twice from before. {both ? 'Both entries are shown - open the extra one to delete it.' : 'Each shows as one row.'}{' '}
          <button type="button" className="pt-link" onClick={() => setBoth((v) => !v)}>{both ? 'Show One Row Each' : 'Show Both Entries'}</button>
        </p>
      )}
      {shown.length ? (
        <Table label="Permits" head={cols} minWidth={760}>
          <tbody>
            {shown.map(({ row, index, fromJob }) => {
              const status = permitValue(row, PERMIT_KEYS.status);
              const name = permitValue(row, PERMIT_KEYS.type) || by(row, /^phase$/i) || 'Permit';
              const number = permitValue(row, PERMIT_KEYS.number);
              const note = by(row, /^notes?$/i);
              const court = by(row, PERMIT_KEYS.court);   // whose move it is - said only while the permit is open
              const marked = highlightItem && Object.values(row).some((v) => text(v) === highlightItem);
              return (
                <RowButton key={index} label={[name, number].filter(Boolean).join(' ')} onOpen={() => onEdit(index)} style={marked ? { boxShadow: 'inset 0 0 0 999px hsla(var(--color-gold), 0.16)' } : undefined}>
                  <td style={td}>
                    <div style={{ fontWeight: 600 }}>{name}</div>
                    <div style={{ fontSize: 12, color: C.muted }}>{[number, fromJob && 'from a job'].filter(Boolean).join(' · ')}</div>
                    {note && note.toLowerCase() !== status.toLowerCase() && <div className="am-permit-note" title={note}>{note}</div>}
                  </td>
                  <td style={td}>{status ? <StatusBadge tone={toneOf(status)}>{status}</StatusBadge> : <Faint />}</td>
                  {col('c') && <td style={td}>{court && permitOpen(row) ? (permitOurs(row) ? <span style={{ color: C.live, fontWeight: 600 }}>Us</span> : court) : <Faint />}</td>}
                  <td style={td}>{permitValue(row, PERMIT_KEYS.agency) || by(row, /agency contact/i) || <Faint />}</td>
                  {col('i') && <td data-say="Issued" style={td}><Day raw={by(row, /issuance|issued/i)} /></td>}
                  <td data-say="Expires" style={td}><Day raw={permitValue(row, PERMIT_KEYS.expiration)} due done={PERMIT_DONE.test(status)} /></td>
                </RowButton>
              );
            })}
          </tbody>
        </Table>
      ) : (
        <EmptyState compact title={`No permits match "${query}"`} secondary={<button type="button" className="secondary-btn" onClick={() => onQueryChange('')}>Clear Search</button>}>
          Try another word, or clear the search to see all {merged.length}.
        </EmptyState>
      )}
    </div>
  );
}
