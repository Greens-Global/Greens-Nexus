import { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import SidePanel from './SidePanel';
import { formatAmount } from './Amount';

// "How is this figure worked out" on the right, for any Accounting screen
// (Neil, 12/10/2026: "It's critical we can drill down everything and see how
// these numbers are calculated"). The context-free cousin of the dashboard's
// CashExplain.jsx: a POSTED figure opens its ledger lines (LinesPanel, each
// line opening its transaction); a WORKED-OUT figure opens an explanation -
// the parts that make it, each part opening the next step down (another
// explanation, the ledger lines behind it, or another screen) - with Back to
// the step before and Escape to step back / close. The 11/17 look: words,
// weight and hairlines; no boxes, no tiles, no pills.
//
// API (kept small and stable - other screens reuse it):
//
//   const [open, panel, close] = useExplainPanel({ widthsKey: 'mre' });
//   ...
//   <ExplainFigure label="Expected to date" onOpen={() => open(explanation)}>
//     <Amount value={1234.5} />
//   </ExplainFigure>
//   {panel}
//
//   close()            - closes it (e.g. before the screen opens a panel of its own)
//   open(explanation)  - an explanation object (below), or a function
//                        returning one (null = nothing opens)
//   open({ kind: 'lines', title, caption?, queries, report?, figure?, keep?, load?, loadKey? })
//                      - straight to the ledger lines (LinesPanel's own props:
//                        `queries` are ledger searches, e.g. lineQuery(...)
//                        from reportModel.js; `report` is Open in Reports;
//                        `figure` is the amount the lines must add up to)
//
//   explanation = {
//     title, caption?, lead?,            // lead: one plain sentence of the rule
//     sections: [{ key?, title?, rows: [row], total?: { label, amount | text } }],
//     result?: { label, amount | text }, // the figure itself, at the foot
//     notes?: [string],                  // quiet lines under it
//   }
//   row = { key, label, sub?, amount? | text?, muted?, open? }
//     amount: dollars (formatted 1,234.56 / (1,234.56)); text: any other figure ("12.5%", "160 h")
//   row.open (what pressing the amount does):
//     { kind: 'lines', title, caption?, queries, report?, figure? }  - its ledger lines
//     { kind: 'explain', build: () => explanation }                 - a further explanation
//     { kind: 'explain', ex: explanation }                          - the same, already built
//     { kind: 'run', label, run: () => void }                        - another screen (the panel closes)
//
// `sectionTotal(section)` / `addsUp(section)` (explainModel.js) are the
// arithmetic the tests use to prove an explanation adds up to its figure.

const LinesPanel = lazy(() => import('./LinesPanel'));

/** [open, panel, close] - put `panel` anywhere in the screen's tree. */
export function useExplainPanel({ widthsKey = 'explain' } = {}) {
  const [stack, setStack] = useState([]);
  const open = useCallback((what) => {
    const v = typeof what === 'function' ? what() : what;
    if (!v) return;
    setStack([v.kind === 'lines' ? v : { kind: 'explain', ex: v }]);
  }, []);
  const close = useCallback(() => setStack([]), []);
  const back = useCallback(() => setStack((s) => s.slice(0, -1)), []);
  const push = useCallback((v) => setStack((s) => [...s, v]), []);
  const top = stack[stack.length - 1] || null;
  const prev = stack.length > 1 ? stack[stack.length - 2] : null;
  const panel = top ? <ExplainView key={stack.length} view={top} prev={prev} widthsKey={widthsKey} onPush={push} onBack={prev ? back : null} onClose={close} /> : null;
  return [open, panel, close];
}

function titleOf(v) { return v ? (v.kind === 'explain' ? v.ex.title : v.title) : ''; }

function ExplainView({ view, prev, widthsKey, onPush, onBack, onClose }) {
  const backLink = onBack ? (
    <button type="button" onClick={onBack} className="acct-explain-back" style={backStyle}><ArrowLeft size={13} /> {titleOf(prev)}</button>
  ) : null;
  const act = (o) => {
    if (!o) return;
    if (o.kind === 'explain') { const ex = o.ex || o.build?.(); if (ex) onPush({ kind: 'explain', ex }); return; }
    if (o.kind === 'run') { onClose(); o.run(); return; }
    if (o.kind === 'lines') onPush(o);
  };
  if (view.kind === 'lines') {
    return (
      <Suspense fallback={null}>
        <LinesPanel title={view.title} caption={view.caption || ''} queries={view.queries || []} report={view.report || null}
          figure={view.figure ?? null} keep={view.keep || null} load={view.load || null} loadKey={view.loadKey || ''}
          widthsKey={widthsKey} onClose={onClose}>
          {backLink}
        </LinesPanel>
      </Suspense>
    );
  }
  return <Explanation ex={view.ex} act={act} backLink={backLink} onBack={onBack} onClose={onClose} />;
}

function Explanation({ ex, act, backLink, onBack, onClose }) {
  const ref = useRef(null);
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') (onBack || onClose)(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onBack, onClose]);
  useEffect(() => { ref.current?.focus?.(); }, [ex]);
  const shown = (r) => (r.text != null ? String(r.text) : r.amount == null ? null : formatAmount(r.amount));
  const amount = (r) => {
    const words = shown(r);
    if (words == null) return <span style={{ color: 'var(--text-muted)' }}>-</span>;
    if (!r.open) return <span>{words}</span>;
    const hint = r.open.kind === 'lines' ? 'See the ledger lines behind this amount' : r.open.kind === 'run' ? `Open ${r.open.label || 'it'}` : 'See how this is worked out';
    return <button type="button" className="acct-drill" title={hint} aria-label={`${r.label}: ${words}. ${hint}`} onClick={() => act(r.open)}>{words}</button>;
  };
  const foot = (t) => t.text ?? formatAmount(t.amount);
  return (
    <SidePanel label="How this is worked out" title={ex.title} caption={ex.caption || ''} onClose={onClose}>
      <div ref={ref} tabIndex={-1} data-testid="acct-explain" className="acct-explain" style={{ outline: 'none', display: 'grid', gap: 16, fontSize: 13 }}>
        {backLink}
        {ex.lead ? <p style={{ margin: 0, color: 'var(--text-secondary)', lineHeight: 1.5 }}>{ex.lead}</p> : null}
        {(ex.sections || []).map((s, si) => (
          <section key={s.key || s.title || si}>
            {s.title ? <h4 style={{ margin: '0 0 4px', fontSize: 13, fontWeight: 700 }}>{s.title}</h4> : null}
            {s.rows?.length ? (
              <div role="table" aria-label={s.title || ex.title}>
                {s.rows.map((r, ri) => (
                  <div key={r.key || ri} role="row" style={{ ...rowStyle, color: r.muted ? 'var(--text-muted)' : undefined }}>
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
                <span>{s.total.label}</span><span style={amountStyle}>{foot(s.total)}</span>
              </div>
            ) : null}
          </section>
        ))}
        {ex.result ? (
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12, paddingTop: 8, borderTop: '1px solid var(--text-muted)' }}>
            <span style={{ fontSize: 15, fontWeight: 700 }}>{ex.result.label}</span>
            <span data-testid="acct-explain-result" style={{ ...amountStyle, fontSize: 15, fontWeight: 700 }}>{foot(ex.result)}</span>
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

/** A figure that opens how it is worked out (or its lines): looks like the figure until hovered. */
export function ExplainFigure({ onOpen, children, label, lines = false, style }) {
  const hint = lines ? 'See the ledger lines behind this amount' : 'See how this is worked out';
  return (
    <button type="button" className="acct-drill" title={hint} aria-label={label ? `${label}: ${hint.toLowerCase()}` : undefined}
      onClick={(e) => { e.stopPropagation(); onOpen(); }} style={style}>{children}</button>
  );
}
