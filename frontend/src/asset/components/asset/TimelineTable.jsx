// The Development Timeline's approvals (12/27/2026), under their phases. The sheet names a phase
// once and leaves the rows below it blank, so the old table had a column of dashes; now the phase
// is a heading with how far along it is, and each approval says what it needs, how long the
// review runs and where it stands. What does not apply folds away; a finished timeline is one line.
import { useState } from 'react';
import { Plus, Check } from 'lucide-react';
import { EmptyState } from '../shared/EmptyState.jsx';
import { SummarySentence, ToolbarSearch } from '../shared/Toolbar.jsx';
import { StatusBadge } from '../shared/StatusBadge.jsx';
import { phasedRows, timelineFold, statusTone, DONE_RE, NA_RE } from '../../lib/timelineFields.js';
import { Table, RowButton, GroupRow, Faint, C, td } from '../tabs/tabParts.jsx';

const text = (v) => String(v ?? '').trim();
const isDone = (r) => DONE_RE.test(text(r.status).toLowerCase());
const isNa = (r) => NA_RE.test(text(r.status));

/** props: rows, query, onQueryChange, highlightItem, onAdd, onEdit(index), onStatusClick(index, status) */
export function TimelineTable({ rows, query = '', onQueryChange, highlightItem = '', onAdd, onEdit, onStatusClick }) {
  const [showAll, setShowAll] = useState(false);
  const [showNa, setShowNa] = useState(false);
  const all = phasedRows(rows).filter(({ row }) => [row.permit, row.agency, row.status, row.phase, row.notes].some(text));
  const fold = timelineFold(rows);
  const q = query.trim().toLowerCase();
  const folded = fold && !showAll && !q && !highlightItem;
  const na = all.filter(({ row }) => isNa(row));
  const done = all.filter(({ row }) => isDone(row)).length;
  const moving = all.filter(({ row }) => /progress|review|submitted/i.test(text(row.status))).length;
  const left = all.length - na.length - done;
  const marked = (row) => highlightItem && [row.permit, row.phase].some((v) => text(v) === highlightItem);
  const visible = all.filter(({ row, phase }) => (q ? `${phase} ${Object.values(row).map(text).join(' ')}`.toLowerCase().includes(q) : showNa || !isNa(row) || marked(row)));
  const phases = [];
  visible.forEach((x) => { const last = phases[phases.length - 1]; if (last && last.name === x.phase) last.rows.push(x); else phases.push({ name: x.phase, rows: [x] }); });

  if (!all.length) {
    return <EmptyState title="No approvals yet" action={onAdd ? 'New Approval' : undefined} onAction={onAdd}>Add each approval the project needs - the agency, what it takes and how long the review runs - and track its status here.</EmptyState>;
  }
  const newBtn = onAdd && <button type="button" className="primary-btn am-new" onClick={onAdd} aria-label="New Approval"><Plus size={14} aria-hidden="true" /> New</button>;
  if (folded) {
    return (
      <div className="am-toolbar">
        <p style={{ margin: 0, fontSize: 13, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <Check size={15} aria-hidden="true" style={{ color: C.green }} />
          <span><b style={{ fontWeight: 600 }}>Development complete{fold.year ? ` ${fold.year}` : ''}</b>{` - ${fold.done} ${fold.done === 1 ? 'approval' : 'approvals'}`}{fold.na ? `, ${fold.na} not applicable` : ''}</span>
          <button type="button" className="pt-link" aria-expanded="false" onClick={() => { setShowAll(true); setShowNa(true); }}>Show All</button>
        </p>
        <div className="am-toolbar-right">{newBtn}</div>
      </div>
    );
  }
  return (
    <div style={{ minWidth: 0 }}>
      <div className="am-toolbar">
        <SummarySentence parts={[
          `${done} of ${all.length - na.length} approvals complete`,
          moving && { text: `${moving} in progress`, tone: 'live' },
          left - moving > 0 && `${left - moving} not started`,
        ]} />
        <div className="am-toolbar-right">
          {fold && <button type="button" className="pt-link is-quiet" aria-expanded="true" onClick={() => setShowAll(false)}>Fold Up</button>}
          <ToolbarSearch value={query} onChange={onQueryChange} placeholder="Search approvals" />
          {newBtn}
        </div>
      </div>
      {phases.length ? (
        <Table label="Development Timeline" minWidth={820} head={[{ key: 'p', label: 'Approval', style: { width: '28%' } }, { key: 'w', label: 'When It Is Needed' }, { key: 'k', label: 'What to Submit' }, { key: 'r', label: 'Review Time' }, { key: 's', label: 'Status', style: { width: 130 } }]}>
          {phases.map((ph, pi) => (
            <tbody key={`${ph.name}-${pi}`}>
              <GroupRow cols={5} label={ph.name} />
              {ph.rows.map(({ row, index }) => {
                const status = text(row.status);
                const name = text(row.permit) || ph.name;
                return (
                  <RowButton key={index} label={name} onOpen={() => onEdit(index)} style={marked(row) ? { boxShadow: 'inset 0 0 0 999px hsla(var(--color-gold), 0.16)' } : undefined}>
                    <td style={td}><div style={{ fontWeight: 600 }}>{name}</div>{text(row.agency) && <div style={{ fontSize: 12, color: C.muted }}>{text(row.agency)}</div>}{text(row.notes) && <div className="am-permit-note" title={text(row.notes)}>{text(row.notes)}</div>}</td>
                    <td className="am-desk" style={td}>{text(row.whenRequired) || <Faint />}</td>
                    <td className="am-desk" style={td}>{text(row.submittals) || <Faint />}</td>
                    <td data-say="Review" style={td}>{text(row.reviewTime) || <Faint />}</td>
                    <td style={td}>
                      <button type="button" className="am-status" title="Change the status (a reason is required)" aria-label={`Status of ${name}: ${status || 'not set'}. Change it`}
                        onClick={(e) => { e.stopPropagation(); onStatusClick(index, status); }}>
                        {status ? <StatusBadge tone={statusTone(status)}>{status}</StatusBadge> : <span style={{ color: C.green, fontWeight: 500 }}>Set Status</span>}
                      </button>
                    </td>
                  </RowButton>
                );
              })}
            </tbody>
          ))}
        </Table>
      ) : (
        <EmptyState compact title={`No approvals match "${query}"`} secondary={<button type="button" className="secondary-btn" onClick={() => onQueryChange('')}>Clear Search</button>}>
          Try another word, or clear the search to see all {all.length}.
        </EmptyState>
      )}
      {!q && na.length > 0 && (
        <p className="am-note" style={{ marginTop: 12 }}>
          {na.length} not applicable. <button type="button" className="pt-link" aria-expanded={showNa} onClick={() => setShowNa((v) => !v)}>{showNa ? 'Hide' : 'Show'}</button>
        </p>
      )}
    </div>
  );
}
