import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { SCENARIOS } from '../../../accounting/dashboard/model/cash-plan';
import { fmtMDY, monthsBetween } from '../../../accounting/dashboard/model/months';
import { inScope } from '../../../accounting/dashboard/model/scope';
import { lineQuery } from '../reportModel';
import SidePanel from '../SidePanel';
import { useDash } from './DashContext';
import { useCashPlan, useHoldings, useLoans } from './hooks';
import { useDashNav } from './nav';

// The Cash tab's "how is this worked out" panel (Neil, 12/10/2026: "It's
// critical we can drill down everything and see how these numbers are
// calculated"). A figure opens its explanation (cashExplanations.js) on the right:
// the parts that make it, each part's amount opening the next step down - a
// further explanation, or the ledger lines behind it (LinesPanel, then each
// line's transaction) - with Back to the step before. The 11/17 look: words,
// weight and hairlines; no boxes, no tiles, no pills.

const LinesPanel = lazy(() => import('../LinesPanel'));

/** Everything the explanations read, in the dashboard's scope, window and book. */
export function useCashContext() {
  const d = useDash();
  const { loans } = useLoans();
  const { holdings, mv } = useHoldings();
  const plan = useCashPlan();
  const { ix, entities, scope } = d;
  const scopeEntities = useMemo(() => (scope === 'ALL' || !entities ? [] : entities.filter((e) => inScope(ix, e.code, scope)).map((e) => e.code)), [ix, entities, scope]);
  return useMemo(() => ({
    L: d.ledger, loans, holdings, mv, plan, scenario: SCENARIOS[d.scenarioId],
    cashSplit: d.cashSplit, reconAccounts: d.reconAccounts, ix, m: d.m,
    period: d.period, fromKey: d.fromKey, windowLines: d.lines, windowMonths: monthsBetween(d.fromKey, d.period).length,
    budgetAhead: d.budgetAhead, scopeEntities, book: d.book === 'all' ? 'both' : d.book,
  }), [d.ledger, loans, holdings, mv, plan, d.scenarioId, d.cashSplit, d.reconAccounts, ix, d.m, d.period, d.fromKey, d.lines, d.budgetAhead, scopeEntities, d.book]);
}

const my = (iso) => (iso ? `${iso.slice(5, 7)}/${iso.slice(0, 4)}` : '');

/**
 * [open(build), panel]: `build(ctx)` returns an explanation (cashExplanations.js);
 * a `{ kind: 'lines', ... }` action opens the ledger lines straight away.
 */
export function useExplain() {
  const ctx = useCashContext();
  const [stack, setStack] = useState([]);
  const open = (build) => {
    if (build?.kind === 'lines') { setStack([build]); return; }
    const ex = typeof build === 'function' ? build(ctx) : build;
    if (ex) setStack([{ kind: 'explain', ex }]);
  };
  const close = () => setStack([]);
  const back = () => setStack((s) => s.slice(0, -1));
  const push = (v) => setStack((s) => [...s, v]);
  const top = stack[stack.length - 1] || null;
  const prev = stack.length > 1 ? stack[stack.length - 2] : null;
  const panel = top ? <ExplainView key={stack.length} view={top} prev={prev} ctx={ctx} onPush={push} onBack={prev ? back : null} onClose={close} /> : null;
  return [open, panel];
}

function ExplainView({ view, prev, ctx, onPush, onBack, onClose }) {
  const nav = useDashNav();
  const prevTitle = prev ? (prev.kind === 'explain' ? prev.ex.title : prev.title) : '';
  const backLink = onBack ? (
    <button type="button" onClick={onBack} className="acct-explain-back" style={backStyle}><ArrowLeft size={13} /> {prevTitle}</button>
  ) : null;
  const act = (o) => {
    if (!o) return;
    if (o.kind === 'explain') { const ex = o.build(); if (ex) onPush({ kind: 'explain', ex }); return; }
    if (o.kind === 'go') { onClose(); nav(o.sub); return; }
    // `run`: open another screen with the figure picked (an Income Statement on Reports, a report's lines).
    if (o.kind === 'run') { onClose(); o.run(); return; }
    if (o.kind === 'lines') onPush(o);
  };
  if (view.kind === 'lines') {
    const v = view;
    const gls = (v.gls || []).filter(Boolean);
    const queries = gls.map((gl) => lineQuery({ account: gl, drill: { from: v.from, to: v.to, book: v.book || ctx.book }, entities: v.entities || [] }));
    const report = gls.length === 1 ? { account: gls[0], accountName: v.title, from: v.from, to: v.to, book: v.book || ctx.book, entities: v.entities || [] } : null;
    return (
      <Suspense fallback={null}>
        <LinesPanel title={v.title} caption={!v.from ? `Balance through ${fmtMDY(v.to)}` : my(v.from) === my(v.to) ? my(v.to) : `${my(v.from)} - ${my(v.to)}`} queries={queries} report={report}
          figure={v.figure ?? null} widthsKey="dash-cash" onClose={onClose}>
          {backLink}
        </LinesPanel>
      </Suspense>
    );
  }
  return <Explanation ex={view.ex} ctx={ctx} act={act} nav={nav} backLink={backLink} onBack={onBack} onClose={onClose} />;
}

function Explanation({ ex, ctx, act, nav, backLink, onBack, onClose }) {
  const ref = useRef(null);
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') (onBack || onClose)(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onBack, onClose]);
  useEffect(() => { ref.current?.focus?.(); }, [ex.key]);
  const fmt = (v) => ctx.m(v, { report: true });
  const canGo = (o) => o?.kind !== 'go' || (nav.can?.(o.sub) ?? true);
  const amount = (r) => {
    if (r.text != null) return <span>{r.text}</span>;
    if (r.amount == null) return <span style={{ color: 'var(--text-muted)' }}>-</span>;
    const words = fmt(r.amount);
    if (!r.open || !canGo(r.open)) return <span>{words}</span>;
    const hint = r.open.kind === 'lines' ? 'See the ledger lines behind this amount' : r.open.kind === 'go' || r.open.kind === 'run' ? `Open ${r.open.label}` : 'See how this is worked out';
    return <button type="button" className="acct-drill" title={hint} aria-label={`${r.label}: ${words}. ${hint}`} onClick={() => act(r.open)}>{words}</button>;
  };
  return (
    <SidePanel label="How this is worked out" title={ex.title} caption={ex.caption} onClose={onClose}>
      <div ref={ref} tabIndex={-1} data-testid="cash-explain" className="acct-explain" style={{ display: 'grid', gap: 16, fontSize: 13 }}>
        {backLink}
        {ex.lead ? <p style={{ margin: 0, color: 'var(--text-secondary)', lineHeight: 1.5 }}>{ex.lead}</p> : null}
        {ex.sections.map((s, si) => (
          <section key={s.key || s.title || si}>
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
                <span>{s.total.label}</span><span style={amountStyle}>{s.total.text ?? fmt(s.total.amount)}</span>
              </div>
            ) : null}
          </section>
        ))}
        {ex.result ? (
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12, paddingTop: 8, borderTop: '1px solid var(--text-muted)' }}>
            <span style={{ fontSize: 15, fontWeight: 700 }}>{ex.result.label}</span>
            <span data-testid="cash-explain-result" style={{ ...amountStyle, fontSize: 15, fontWeight: 700 }}>{ex.result.text ?? fmt(ex.result.amount)}</span>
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
export function ExplainFigure({ onOpen, children, label }) {
  return <button type="button" className="acct-drill" title="See how this is worked out" aria-label={label ? `${label}: see how this is worked out` : undefined} onClick={onOpen}>{children}</button>;
}
