// One draw, line by line (Neil, 11/28/2026): Budget, Previously Drawn, This
// Draw, Drawn to Date and Left to Draw for each budget line, with the cost (Posted Cost)
// posted through the draw's day beside it for reference. This Draw is the
// only thing typed, and only while the draw is a draft - cost is the books'.
// Everything else is worked out by the server (construction_draws.py).
//
// Submit makes it count as drawn; Reopen takes that back; Mark Funded keeps
// the lender's day and amount. Void cannot be brought back, so it is held.
import { useState } from 'react';
import { api } from '../../api';
import { Modal, DateField } from '../../tasks/components';
import { ErrorBanner, SkeletonBlocks } from '../../components/AsyncState';
import HoldButton, { HOLD_RECORD_MS } from '../../ui/HoldButton';
import Amount from '../../components/accounting/Amount';
import { downloadCsv } from '../../components/accounting/reportModel';
import { formatDate } from '../../lib/datetime';
import { useLoad } from '../lib/job';
import { usd } from '../lib/money';
import { changedLines, drawCsvRows, drawState } from '../lib/draws';
import LoadingButton from '../../ui/LoadingButton';
import { dialog } from '../../ui/dialog';

const quiet = { fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.5 };
const RED = 'hsl(var(--color-red))';
const COLS = ['Line', 'Budget', 'Previously Drawn', 'This Draw', 'Drawn to Date', 'Left to Draw', 'Posted Cost'];
const name = (r) => (r.code && r.label !== r.code ? <><span className="acct-code">{r.code}</span>{r.label}</> : r.label);

function Funding({ draw, onDone, onError }) {
  const [on, setOn] = useState('');
  const [amount, setAmount] = useState(String(draw.amount));
  const [busy, setBusy] = useState(false);
  const fund = async () => {
    setBusy(true);
    try {
      // The answer says what a short funding means for the next draw (`note`), shown once it is read again.
      const out = await api.setDrawStatus(draw.id, { action: 'fund', funded_on: on, funded_amount: Number(amount) });
      return () => onDone(out?.note || '');
    } catch (e) { onError(e?.message || 'Could not mark it funded.'); throw e; } finally { setBusy(false); }
  };
  return (
    <div data-draw-funding="" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
      <DateField value={on} onChange={(v) => setOn(v || '')} placeholder="Funded On" title="Funded On" />
      <span className="nx-set-number">
        <span className="nx-set-number-unit">$</span>
        <input aria-label="Amount Funded" className="form-input" type="number" min={0} step="0.01" style={{ width: 150 }} value={amount} onChange={(e) => setAmount(e.target.value)} />
      </span>
      <LoadingButton disabled={busy || !on || amount === ''} onClick={fund} doneLabel="Funded">Mark Funded</LoadingButton>
    </div>
  );
}

export default function DrawSheet({ drawId, onClose, onChanged }) {
  const load = useLoad(() => api.getDraw(drawId), drawId);
  const [typed, setTyped] = useState({});      // lineId -> the text in This Draw
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [said, setSaid] = useState('');        // the server's words after Mark Funded (a short funding carried forward)
  const d = load.data;
  const title = d ? `Draw ${d.number} - ${d.jobName}` : 'Draw';
  if (load.error) return <Modal title="Draw" onClose={onClose} width={900}><ErrorBanner message={load.error} onRetry={load.reload} /></Modal>;
  if (!d) return <Modal title="Draw" onClose={onClose} width={900}><SkeletonBlocks count={3} height={60} borderRadius={8} /></Modal>;

  const draft = d.status === 'draft';
  const editable = draft && d.canEdit;
  const edits = editable ? changedLines(d.rows, typed) : [];
  const dirty = edits.length > 0;
  const done = (note = '') => { setTyped({}); setSaid(typeof note === 'string' ? note : ''); load.reload(); onChanged?.(); };
  // Why the posted cost is not shown, in the server's words when it gives them (no Accounting access).
  const noBooks = d.books && typeof d.books === 'object' && d.books.allowed === false ? d.books.reason || '' : '';
  // Resolves true once it landed and the draw was read again; a refusal says why and rejects.
  const run = async (key, fn, fail) => {
    if (busy) return false;
    setBusy(key); setError('');
    try { await fn(); } catch (e) { setError(e?.message || fail); setBusy(''); throw e; }
    setBusy(''); done();
    return true;
  };
  const save = () => run('save', () => api.updateDraw(d.id, { lines: edits }), 'Could not save the draw.');
  const status = (action, fail) => run(action, () => api.setDrawStatus(d.id, { action }), fail).catch(() => {});
  // Propose From the Books replaces every line. Lines someone set by hand -
  // typed and not saved, or saved - are asked about first (12/29/2026: it
  // replaced them without a word).
  const propose = async () => {
    if (dirty || (d.rows || []).some((r) => Number(r.amount) > 0)) {
      const ok = await dialog.confirm("Replace this draw's lines with the books' figures through its day? The amounts on the lines now, typed or saved, are replaced.",
        { title: 'Propose From the Books', confirmText: 'Replace the Lines' });
      if (!ok) return false;
    }
    return run('propose', () => api.proposeDraw(d.id), 'Could not read the books.');
  };
  // Submit, for its button (ui/LoadingButton): the draw is read again - and
  // the button leaves with the draft - once its check has been seen.
  const submit = async () => {
    if (busy) return false;
    setBusy('submit'); setError('');
    try { await api.setDrawStatus(d.id, { action: 'submit' }); }
    catch (e) { setError(e?.message || 'Could not submit the draw.'); setBusy(''); throw e; }
    return () => { setBusy(''); done(); };
  };
  const thisTotal = d.rows.reduce((a, r) => a + (typed[r.lineId] != null && typed[r.lineId] !== '' && editable ? Number(typed[r.lineId]) || 0 : r.amount), 0);

  return (
    <Modal title={title} onClose={onClose} width={980} isDirty={dirty} onSave={() => save().catch(() => {})}>
      {error && <ErrorBanner message={error} onRetry={() => setError('')} />}
      <div style={{ ...quiet, flexShrink: 0 }} data-draw-head="">
        {`Cost through ${formatDate(d.throughOn, d.throughOn)} - ${drawState(d)}${d.lender ? ` - asked of ${d.lender}` : ''}.`}
        {draft && d.booksRead && ' This Draw was proposed from the books; change a line if less is being asked for.'}
      </div>
      {!d.booksRead && (
        <div role="status" style={{ ...quiet, color: 'var(--warn-fg)', flexShrink: 0 }}>
          {noBooks || (d.mapped ? 'The books could not be read just now, so the posted cost is not shown.' : 'This job is not mapped to the books, so nothing could be proposed. Map it on Edit Job, or type each line.')}
        </div>
      )}
      {/* What an earlier draw asked for and was not funded rides on this one (12/29/2026). */}
      {d.carriedFrom && (
        <div data-draw-carried="" style={{ ...quiet, flexShrink: 0 }}>{`Includes ${usd(d.carriedFrom.amount)} not funded on Draw ${d.carriedFrom.number}.`}</div>
      )}
      {d.note && <div data-draw-note="" style={{ ...quiet, flexShrink: 0 }}>{d.note}</div>}
      {said && <div role="status" data-draw-said="" style={{ ...quiet, flexShrink: 0, color: 'var(--text-primary)' }}>{said}</div>}
      <div className="acct-report-wrap nx-fill" style={{ minHeight: 160 }}>
        <table className="acct-report" aria-label="Draw lines" style={{ width: '100%' }}>
          <thead><tr>{COLS.map((c, i) => <th key={c} scope="col" className={i ? 'acct-num' : undefined}>{c}</th>)}</tr></thead>
          <tbody>
            {d.rows.map((r) => {
              const t = typed[r.lineId];
              const now = editable && t != null && t !== '' ? Number(t) || 0 : r.amount;
              const toDate = Math.round((r.previous + now) * 100) / 100;
              const over = r.budget == null ? 0 : Math.max(0, Math.round((toDate - r.budget) * 100) / 100);
              return (
                <tr key={r.lineId} data-draw-line={r.code || r.label}>
                  <td title={r.gone ? 'This budget line was voided after the draw was made' : r.carried ? 'Approved change orders with no budget line of their own' : r.label}>{name(r)}{r.gone ? ' (line voided)' : ''}</td>
                  <td className="acct-num">{r.budget == null ? '-' : <Amount value={r.budget} />}</td>
                  <td className="acct-num"><Amount value={r.previous} zero="dash" /></td>
                  <td className="acct-num">
                    {editable && !r.gone ? (
                      <input aria-label={`This Draw for ${r.label}`} className="form-input" type="number" min={0} step="0.01" value={t ?? String(r.amount)}
                        onChange={(e) => setTyped({ ...typed, [r.lineId]: e.target.value })} style={{ width: 130, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }} />
                    ) : <Amount value={r.amount} zero="dash" />}
                  </td>
                  <td className="acct-num" title="Worked out"><Amount value={toDate} zero="dash" /></td>
                  <td className="acct-num" title="Worked out">
                    {over > 0 ? <span style={{ color: RED, fontWeight: 600 }}>{`Over by ${usd(over)}`}</span> : r.budget == null ? '-' : <Amount value={Math.round((r.budget - toDate) * 100) / 100} zero="dash" />}
                  </td>
                  <td className="acct-num" title="Posted cost on this cost code through the draw's day, from the books">{r.actual == null ? '-' : <Amount value={r.actual} zero="dash" />}</td>
                </tr>
              );
            })}
            <tr className="acct-grand">
              <td className="acct-label">Total</td>
              <td className="acct-num"><Amount value={d.totals.budget} /></td>
              <td className="acct-num"><Amount value={d.totals.previous} zero="dash" /></td>
              <td className="acct-num" data-draw-total=""><Amount value={Math.round(thisTotal * 100) / 100} /></td>
              <td className="acct-num"><Amount value={Math.round((d.totals.previous + thisTotal) * 100) / 100} /></td>
              <td className="acct-num"><Amount value={Math.round((d.totals.budget - d.totals.previous - thisTotal) * 100) / 100} /></td>
              <td className="acct-num">-</td>
            </tr>
          </tbody>
        </table>
      </div>
      {d.waiversMissing.length > 0 && (
        <div data-draw-waivers="" style={{ ...quiet, flexShrink: 0 }}>
          <span style={{ color: RED, fontWeight: 600 }}>{d.waiversMissing.length === 1 ? '1 vendor has billed with no lien waiver on file' : `${d.waiversMissing.length} vendors have billed with no lien waiver on file`}</span>
          {`: ${d.waiversMissing.map((w) => `${w.vendorName} (${usd(w.billed)})`).join(', ')}. A lender asks for them with the draw.`}
        </div>
      )}
      {d.status === 'submitted' && d.canEdit && <Funding draw={d} onDone={done} onError={setError} />}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', flexShrink: 0, paddingTop: 12, borderTop: '1px solid var(--border-color)' }}>
        {editable && <LoadingButton disabled={!dirty || !!busy} onClick={save}>Save</LoadingButton>}
        {editable && (
          <LoadingButton className="secondary-btn" disabled={!!busy || dirty || !(d.amount > 0)} title={dirty ? 'Save the lines first' : undefined}
            onClick={submit} busyLabel="Submitting…" doneLabel="Submitted">Submit</LoadingButton>
        )}
        {editable && (
          <LoadingButton className="secondary-btn" disabled={!!busy} title="Replace the lines with the books' figures through the draw's day"
            onClick={propose} busyLabel="Reading the Books…" doneLabel="Proposed">Propose From the Books</LoadingButton>
        )}
        {d.status === 'submitted' && d.canEdit && <button type="button" className="secondary-btn" disabled={!!busy} onClick={() => status('reopen', 'Could not reopen the draw.')}>Reopen</button>}
        {d.status === 'funded' && d.canEdit && <button type="button" className="secondary-btn" disabled={!!busy} onClick={() => status('unfund', 'Could not take the funding off.')}>Take the Funding Off</button>}
        {/* The file holds the saved figures: with lines typed and not saved it would not match the screen. */}
        <button type="button" className="secondary-btn" disabled={dirty} title={dirty ? 'Save the lines first' : undefined}
          onClick={() => downloadCsv(`Draw ${d.number} - ${d.jobName}.csv`, drawCsvRows(d))}>Export as CSV</button>
        {d.canEdit && d.status !== 'funded' && d.status !== 'void' && (
          <span style={{ marginLeft: 'auto' }}>
            <HoldButton label="Void Draw" ariaLabel={`Void Draw ${d.number}`} doneLabel="Void" holdMs={HOLD_RECORD_MS} size="sm"
              onConfirm={() => api.setDrawStatus(d.id, { action: 'void' }).then(() => { onChanged?.(); onClose(); })}
              fallbackMessage={`Void Draw ${d.number}? It cannot be brought back.`} />
          </span>
        )}
      </div>
    </Modal>
  );
}
