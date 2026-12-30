// The job's draws on its Money tab (Neil, 11/28/2026 - the development money
// plan): the cost since the last draw, asked of the lender or the owners line
// by line against the budget lines. One sentence says where the budget
// stands; one hairline row per draw opens it. Drawn against budget lines, so
// nothing shows until the job has them. Rules: backend/construction_draws.py.
//
// No card, no tiles, no status pill: a state is words on the row's own line.
import { lazy, Suspense, useState } from 'react';
import { api } from '../../api';
import { DateField } from '../../tasks/components';
import LoadingButton from '../../ui/LoadingButton';
import { ErrorBanner, ModalLoading, SkeletonBlocks } from '../../components/AsyncState';
import { formatDate } from '../../lib/datetime';
import { useLoad } from '../lib/job';
import { usd } from '../lib/money';
import { drawState, drawnWords } from '../lib/draws';

// Its own chunk: only someone opening a draw loads it.
const DrawSheet = lazy(() => import('./DrawSheet'));

const quiet = { fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.5 };
const h3 = { fontSize: 15, fontWeight: 700, margin: 0, color: 'var(--text-primary)' };

/** Start the next draw: the day it runs through and who it is asked of. */
function StartRow({ project, today, onStarted, onCancel }) {
  const [through, setThrough] = useState(today || '');
  const [lender, setLender] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const start = async () => {
    if (busy || !through) return false;
    setBusy(true); setError('');
    let out;
    try {
      out = await api.startJobDraw(project.id, { through_on: through, lender: lender.trim() });
    } catch (e) {
      setError(e?.message || 'Could not start the draw.');
      setBusy(false);
      throw e;
    }
    return () => onStarted(out.id);
  };
  return (
    <div data-draw-start="" style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: '10px 0', borderTop: '1px solid var(--border-color)', borderBottom: '1px solid var(--border-color)' }}>
      <div style={quiet}>The draw is proposed from the books: each budget line&apos;s posted cost through the day you pick, less what earlier draws drew on it.</div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <DateField value={through} onChange={(v) => setThrough(v || '')} placeholder="Through" title="Cost Through" />
        <input aria-label="Asked Of" className="form-input" value={lender} maxLength={120} placeholder="Asked of (the lender or the owners)" style={{ width: 'min(300px, 70vw)' }}
          onChange={(e) => setLender(e.target.value)} />
        <LoadingButton disabled={!through} onClick={start} busyLabel="Reading the Books…" doneLabel="Started">Start the Draw</LoadingButton>
        <button type="button" className="secondary-btn" onClick={onCancel} disabled={busy}>Cancel</button>
      </div>
      {error && <span role="alert" style={{ fontSize: 13, color: 'hsl(var(--color-red))' }}>{error}</span>}
    </div>
  );
}

/** `refresh`: a number that changes when the budget lines do, so the section reads again. */
export default function Draws({ project, refresh = 0, onChanged }) {
  const load = useLoad(() => api.getJobDraws(project.id), `${project.id}:${refresh}`);
  const [starting, setStarting] = useState(false);
  const [open, setOpen] = useState(null);
  const d = load.data;
  if (load.error) return <ErrorBanner message={load.error} onRetry={load.reload} />;
  if (!d) return <SkeletonBlocks count={1} height={60} borderRadius={8} />;
  if (!d.allowed || (!d.hasBudget && !d.draws.length)) return null;
  const changed = () => { load.reload(); onChanged?.(); };
  return (
    <section data-money-draws="" aria-label="Draws" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <h3 style={h3}>Draws</h3>
        {d.canEdit && d.hasBudget && !starting && (
          <button type="button" className="secondary-btn" disabled={d.hasDraft} onClick={() => setStarting(true)} style={{ marginLeft: 'auto', padding: '6px 12px', fontSize: 13 }}
            title={d.hasDraft ? 'Finish or void the draft draw first' : undefined}>Start a Draw</button>
        )}
      </div>
      <div style={quiet}>
        {d.draws.length ? drawnWords(d) : 'No draw yet. A draw asks the lender or the owners for the cost since the last one, line by line against the budget.'}
      </div>
      {starting && <StartRow project={project} today={d.today} onCancel={() => setStarting(false)} onStarted={(id) => { setStarting(false); changed(); setOpen(id); }} />}
      {d.draws.length > 0 && (
        <div role="list" style={{ display: 'grid' }}>
          {d.draws.map((x) => (
            <div key={x.id} role="listitem" data-draw={x.number}
              style={{ display: 'grid', gridTemplateColumns: 'clamp(70px, 14%, 110px) minmax(0, 1fr) auto', gap: 12, alignItems: 'baseline', padding: '7px 0', borderBottom: '1px solid var(--border-color)', fontSize: 13 }}>
              <button type="button" className="acct-drill" onClick={() => setOpen(x.id)} aria-label={`Open Draw ${x.number}`} style={{ fontWeight: 600, textAlign: 'left' }}>{`Draw ${x.number}`}</button>
              <span style={{ color: 'var(--text-secondary)', overflowWrap: 'anywhere' }}>
                {`Through ${formatDate(x.throughOn, x.throughOn)} - `}
                <span style={{ color: x.status === 'draft' ? 'var(--wk-live-ink, var(--text-primary))' : undefined }}>{drawState(x)}</span>
                {x.lender ? ` - ${x.lender}` : ''}
              </span>
              <span style={{ fontVariantNumeric: 'tabular-nums', textAlign: 'right' }}>{usd(x.amount)}</span>
            </div>
          ))}
        </div>
      )}
      {open && (
        <Suspense fallback={<ModalLoading />}>
          <DrawSheet drawId={open} onClose={() => setOpen(null)} onChanged={changed} />
        </Suspense>
      )}
    </section>
  );
}
