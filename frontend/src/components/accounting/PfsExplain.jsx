import { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import Amount from './Amount';
import SidePanel from './SidePanel';
import { lineQuery } from './reportModel';
import { formatDate } from '../../lib/datetime';
import { useRole } from '../../contexts/RoleContext';
import { linesRefusal } from './pfsExplain';

// The PFS screen's "how is this worked out" panel (Neil, 12/10/2026: "It's
// critical we can drill down everything and see how these numbers are
// calculated"). A figure opens its explanation (pfsExplain.js) on the right;
// each part's amount opens the next step down - another explanation, or an
// account's ledger lines (LinesPanel, then each line's transaction) - with
// Back to the step before. The 11/17 look: words, weight and hairlines; no
// boxes, no tiles, no pills.
//
// The ledger lines are read through Accounting's own search, so they open
// only with the reader's own Accounting access to that entity - a PFS grant
// never widens it. Without it the lines panel says so in words.

const LinesPanel = lazy(() => import('./LinesPanel'));

/** [open(ex | () => ex), panel, close] - the explanation stack for one screen. */
export function usePfsExplain() {
  const [stack, setStack] = useState([]);
  const open = useCallback((build) => {
    const ex = typeof build === 'function' ? build() : build;
    if (ex) setStack([{ kind: 'explain', ex }]);
  }, []);
  const close = useCallback(() => setStack([]), []);
  const back = useCallback(() => setStack((s) => s.slice(0, -1)), []);
  const push = useCallback((v) => setStack((s) => [...s, v]), []);
  const top = stack[stack.length - 1] || null;
  const prev = stack.length > 1 ? stack[stack.length - 2] : null;
  const panel = top ? <ExplainView key={stack.length} view={top} prev={prev} onPush={push} onBack={prev ? back : null} onClose={close} /> : null;
  return [open, panel, close];
}

function LinesView({ view, backLink, onClose }) {
  const { canAccessModule } = useRole();
  // Open in Reports leaves this screen for the General Ledger lines - only for
  // someone the Accounting screen itself would let in.
  const canReports = typeof canAccessModule === 'function' && canAccessModule('accounting', 'administrator', 'viewer');
  const queries = [lineQuery({ account: view.account, drill: { from: view.from || '', to: view.to, entity: view.entity } })];
  const report = canReports ? { account: view.account, accountName: view.title, from: view.from || '', to: view.to, entity: view.entity } : null;
  const caption = `${view.from ? `${formatDate(view.from)} - ${formatDate(view.to)}` : `Balance through ${formatDate(view.to)}`} - Entity ${view.entity}`;
  // The lines through Accounting's own search; a refusal is said in words (linesRefusal).
  const qKey = JSON.stringify(queries);
  const entity = view.entity;
  const load = useCallback(async () => {
    const { readLines } = await import('./LinesPanel');
    try { return await readLines(JSON.parse(qKey)); } catch (e) { throw new Error(linesRefusal(e, entity), { cause: e }); }
  }, [qKey, entity]);
  return (
    <Suspense fallback={null}>
      <LinesPanel title={view.title} caption={caption} queries={queries} report={report} load={load} loadKey={qKey}
        figure={view.figure ?? null} widthsKey="pfs" onClose={onClose}>
        {backLink}
      </LinesPanel>
    </Suspense>
  );
}

function ExplainView({ view, prev, onPush, onBack, onClose }) {
  const prevTitle = prev ? (prev.kind === 'explain' ? prev.ex.title : prev.title) : '';
  const backLink = onBack ? (
    <button type="button" onClick={onBack} className="acct-explain-back" style={backStyle}><ArrowLeft size={13} /> {prevTitle}</button>
  ) : null;
  const act = (o) => {
    if (!o) return;
    if (o.kind === 'explain') { const ex = o.build(); if (ex) onPush({ kind: 'explain', ex }); return; }
    if (o.kind === 'lines') onPush(o);
  };
  if (view.kind === 'lines') return <LinesView view={view} backLink={backLink} onClose={onClose} />;
  return <Explanation ex={view.ex} act={act} backLink={backLink} onBack={onBack} onClose={onClose} />;
}

function Explanation({ ex, act, backLink, onBack, onClose }) {
  const ref = useRef(null);
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') (onBack || onClose)(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onBack, onClose]);
  useEffect(() => { ref.current?.focus?.(); }, [ex.key]);
  const amount = (r) => {
    if (r.text != null) return <span>{r.text}</span>;
    if (r.amount == null) return <span style={{ color: 'var(--text-muted)' }}>-</span>;
    if (!r.open) return <Amount value={r.amount} />;
    const hint = r.open.kind === 'lines' ? 'See the ledger lines behind this amount' : 'See how this is worked out';
    return <button type="button" className="acct-drill" title={hint} aria-label={`${r.label}: ${hint}`} onClick={() => act(r.open)}><Amount value={r.amount} /></button>;
  };
  return (
    <SidePanel label="How this is worked out" title={ex.title} caption={ex.caption} onClose={onClose}>
      <div ref={ref} tabIndex={-1} data-testid="pfs-explain" className="acct-explain" style={{ outline: 'none', display: 'grid', gap: 16, fontSize: 13 }}>
        {backLink}
        {ex.lead ? <p style={{ margin: 0, color: 'var(--text-secondary)', lineHeight: 1.5 }}>{ex.lead}</p> : null}
        {ex.sections.map((s, si) => (
          <section key={s.key || si}>
            {s.title ? <h4 style={{ margin: '0 0 4px', fontSize: 13, fontWeight: 700 }}>{s.title}</h4> : null}
            {s.rows.length ? (
              <div role="table" aria-label={s.title || ex.title}>
                {s.rows.map((r) => (
                  <div key={r.key} role="row" style={{ ...rowStyle, color: r.muted ? 'var(--text-muted)' : undefined }}>
                    <span role="cell" style={{ minWidth: 0 }}>
                      <span style={{ overflowWrap: 'anywhere' }}>{r.label}</span>
                      {r.sub ? <span style={{ display: 'block', fontSize: 12, color: 'var(--text-muted)' }}>{r.sub}</span> : null}
                    </span>
                    <span role="cell" style={amountStyle}>{amount(r)}</span>
                  </div>
                ))}
              </div>
            ) : <div style={{ color: 'var(--text-muted)', padding: '6px 0' }}>Nothing here.</div>}
            {s.total ? (
              <div style={{ ...rowStyle, fontWeight: 700, borderTop: '1px solid var(--text-muted)' }}>
                <span>{s.total.label}</span><span style={amountStyle}><Amount value={s.total.amount} /></span>
              </div>
            ) : null}
          </section>
        ))}
        {ex.result ? (
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12, paddingTop: 8, borderTop: '1px solid var(--text-muted)' }}>
            <span style={{ fontSize: 15, fontWeight: 700 }}>{ex.result.label}</span>
            <span data-testid="pfs-explain-result" style={{ ...amountStyle, fontSize: 15, fontWeight: 700 }}><Amount value={ex.result.amount} /></span>
          </div>
        ) : null}
        {(ex.notes || []).filter(Boolean).map((n) => <p key={n} style={{ margin: 0, fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.5 }}>{n}</p>)}
      </div>
    </SidePanel>
  );
}

const rowStyle = { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12, padding: '6px 0', borderBottom: '1px solid var(--border-color)' };
const amountStyle = { flexShrink: 0, fontVariantNumeric: 'tabular-nums', textAlign: 'right' };
const backStyle = { justifySelf: 'start', display: 'inline-flex', alignItems: 'center', gap: 6, border: 'none', background: 'none', padding: 0, cursor: 'pointer', font: 'inherit', fontSize: 12, color: 'var(--text-secondary)', marginBottom: 8 };

/** A figure that opens how it is worked out: looks like the figure until hovered. */
export function PfsFigure({ onOpen, label, value, children, style }) {
  return (
    <button type="button" className="acct-drill" title="See how this is worked out" aria-label={label ? `${label}: see how this is worked out` : undefined}
      onClick={onOpen} style={{ color: 'inherit', ...(style || {}) }}>
      {children ?? <Amount value={value} />}
    </button>
  );
}
