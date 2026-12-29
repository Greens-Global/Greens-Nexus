import { useCallback, useEffect, useState } from 'react';
import { api } from '../../api';
import { Modal } from '../../tasks/components';
import { ErrorBanner, SkeletonBlocks } from '../AsyncState';
import Amount from './Amount';
import { KIND, byHandWords, changeWords, familyWords, standsWords } from './pfsNetWorthModel';

// Accounting > PFS > Net Worth (Neil, 11/28/2026). One sheet: where each
// statement file stands, what it is made of, how it moved since the statement
// before, and which hand-kept values have gone stale - then the family total
// across the files a person marks.
//
// Inside the PFS lock: a file's figures show only while that file is open in
// this browser session; a locked file shows its name and an Open button, and
// nothing else. The figures are statements already kept, never a fresh read
// of the ledger - so each file says the day its statement is as of.
//
// No tiles, no boxes, no pills: a name, sentences, and hairline rows.

const quiet = { fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.5 };
const TONE = { up: 'var(--good-fg, #15803d)', down: 'var(--bad-fg, #dc2626)', flat: 'var(--text-secondary)' };
const row = { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', gap: 12, alignItems: 'baseline', padding: '5px 0', borderBottom: '1px solid var(--border-color)', fontSize: 13 };

function Lines({ title, rows }) {
  if (!rows?.length) return null;
  return (
    <div role="list" aria-label={title} style={{ display: 'grid' }}>
      <div style={{ ...quiet, fontSize: 12, fontWeight: 600, paddingTop: 6 }}>{title}</div>
      {rows.map((r) => (
        <div key={r.label} role="listitem" style={row}>
          <span style={{ overflowWrap: 'anywhere' }}>{r.label}</span>
          <span style={{ fontVariantNumeric: 'tabular-nums', textAlign: 'right' }}><Amount value={r.amount} /></span>
        </div>
      ))}
    </div>
  );
}

function File({ f, staleDays, canEdit, busy, onMark, onOpenFile }) {
  const change = changeWords(f.change);
  const hand = byHandWords(f.latest?.byHand, staleDays);
  return (
    <section aria-label={f.name} data-worth-file={f.id} style={{ display: 'grid', gap: 4, paddingTop: 14, borderTop: '1px solid var(--border-color)' }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
        <h4 style={{ margin: 0, fontSize: 15, fontWeight: 600 }}>{f.name}</h4>
        <span style={quiet}>{KIND[f.kind] || 'Individual'}</span>
        {canEdit && (
          <label style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer' }}>
            <input type="checkbox" checked={!!f.inFamilyTotal} disabled={busy} onChange={(e) => onMark(f.id, e.target.checked)} />
            In the Family Total
          </label>
        )}
      </div>
      {f.locked ? (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <span style={quiet}>Locked. Open this file to see its figures.</span>
          {onOpenFile && <button type="button" className="secondary-btn" onClick={() => onOpenFile(f.id)} style={{ fontSize: 13, padding: '4px 12px' }} aria-label={`Open ${f.name}`}>Open</button>}
        </div>
      ) : !f.latest ? (
        <div style={quiet}>No statement kept yet. Open the file and use Export to keep one - the roll-up reads only statements that were kept.</div>
      ) : (
        <>
          <div style={{ fontSize: 14 }}>{standsWords(f.latest)}</div>
          {change && <div style={{ fontSize: 13, color: TONE[change.tone] }}>{change.text}</div>}
          {hand && <div style={{ fontSize: 13, color: f.latest.byHand.stale ? 'var(--warn-fg)' : 'var(--text-secondary)' }}>{hand}</div>}
          <Lines title="Made Of" rows={f.latest.madeOf} />
          <Lines title="Owed" rows={f.latest.owed} />
        </>
      )}
    </section>
  );
}

/** `onOpenFile(id)`: leave the sheet and open that file (its code is asked for there). */
export default function PfsNetWorth({ canEdit = false, onClose, onOpenFile }) {
  const [state, setState] = useState({ data: null, error: '' });
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    setState((s) => ({ ...s, error: '' }));
    return api.getPfsNetWorth()
      .then((data) => setState({ data, error: '' }))
      .catch((e) => setState({ data: null, error: e?.message || 'Could not read the net worth.' }));
  }, []);
  useEffect(() => { Promise.resolve().then(load); }, [load]);
  const d = state.data;
  const mark = async (id, on) => {
    if (busy || !d) return;
    setBusy(true);
    const ids = d.files.filter((f) => (f.id === id ? on : f.inFamilyTotal)).map((f) => f.id);
    // The tick shows at once; the family's total is the server's, read again after.
    setState((s) => ({ ...s, data: { ...s.data, files: s.data.files.map((f) => (f.id === id ? { ...f, inFamilyTotal: on } : f)) } }));
    try { await api.setPfsFamilyTotal(ids); await load(); } catch (e) { setState({ data: d, error: e?.message || 'Could not save that.' }); }
    setBusy(false);
  };
  const family = d ? familyWords(d.family) : '';
  return (
    <Modal title="Net Worth" onClose={onClose} width={760}>
      {state.error && <ErrorBanner message={state.error} onRetry={load} />}
      {!d && !state.error && <SkeletonBlocks count={3} height={70} borderRadius={8} />}
      {d && (
        <div className="nx-fill" style={{ display: 'grid', gap: 12, alignContent: 'start', overflowY: 'auto', minHeight: 0 }}>
          <div style={quiet}>
            Each file as of the last statement kept for it - not a fresh read of the books. A file&apos;s figures show only while it is open in this browser session.
          </div>
          {family && (
            <div data-worth-family="" style={{ fontSize: 15, fontWeight: d.family.ready ? 600 : 400, color: d.family.ready ? 'var(--text-primary)' : 'var(--text-secondary)' }}>{family}</div>
          )}
          {canEdit && !d.family?.files && d.files.length > 1 && (
            <div style={quiet}>Files overlap (a joint file and its members&apos; own), so nothing is added up until you mark the files that make up the family total.</div>
          )}
          {!d.files.length && <div style={quiet}>No statement file yet.</div>}
          {d.files.map((f) => <File key={f.id} f={f} staleDays={d.staleDays} canEdit={canEdit} busy={busy} onMark={mark} onOpenFile={onOpenFile} />)}
        </div>
      )}
    </Modal>
  );
}
