// Start the Raise (Neil, 12/10/2026): an Underwriting deal Under Contract
// becomes a deal in Investor Relations. The person ticks what it starts with;
// the plan (the scenario's figures and its years) always goes with it and is
// read there only by people who also have Underwriting. Nobody is told,
// nothing in Underwriting changes, and the figures are the SAVED scenario's
// (raise.js keptFrom), never numbers still being typed.
import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { LoadingState } from '../components/AsyncState';
import { Modal } from '../tasks/components';
import LoadingButton from '../ui/LoadingButton';
import { DEAL_KINDS } from './engine/defaults';
import { keptFrom, planOf, raiseLines, waterfallOf, waterfallWords } from './raise';
import { BODY, ERR, H3, HINT, LABEL, NUMS, money, mult, plural, problemOf, pts } from './lib';

const ROW = { display: 'flex', alignItems: 'baseline', gap: 10, padding: '9px 0', borderTop: '1px solid var(--line)', cursor: 'pointer' };
const show = (l) => ({ money: money(l.value), pts: pts(l.value, 2), x: mult(l.value), years: plural(l.value, 'year') }[l.kind]);

export default function StartRaiseSheet({ deal, scenarioId, prepare, onStarted, onClose }) {
  const [kept, setKept] = useState(null);           // { scenario, model, result } once read
  const [err, setErr] = useState('');
  const [name, setName] = useState(deal.name || '');
  const [off, setOff] = useState(() => new Set());  // the lines left unticked

  useEffect(() => {
    let on = true;
    (async () => {
      try {
        await prepare?.();                          // the scenario on screen is saved first
        const k = await keptFrom(deal.id, scenarioId);
        if (on) setKept(k);
      } catch (e) { if (on) setErr(problemOf(e, 'Could not read the scenario.')); }
    })();
    return () => { on = false; };
  }, [deal.id, scenarioId, prepare]);

  const lines = useMemo(() => (kept ? raiseLines(deal, kept.model, kept.result) : []), [deal, kept]);
  const water = useMemo(() => (kept ? waterfallOf(kept.model) : null), [kept]);
  const plan = useMemo(() => (kept ? planOf(kept.result) : null), [kept]);
  const flip = (key) => setOff((s) => { const n = new Set(s); if (n.has(key)) n.delete(key); else n.add(key); return n; });

  const start = async () => {
    setErr('');
    if (!name.trim()) { setErr('Name the deal.'); return false; }
    try {
      const out = await api.irStartRaise(deal.id, {
        scenarioId: kept.scenario.id, scenarioRev: kept.scenario.rev, name: name.trim(),
        strategy: DEAL_KINDS.find((k) => k.key === deal.kind)?.label || '',
        propertyName: [deal.address, [deal.city, deal.state].filter(Boolean).join(', ')].filter(Boolean).join(', '),
        terms: Object.fromEntries(lines.filter((l) => !off.has(l.key)).map((l) => [l.key, l.value])),
        waterfall: off.has('waterfall') ? null : water,
        plan,
      });
      return () => onStarted(out);
    } catch (e) { setErr(problemOf(e)); throw e; }
  };

  const footer = (close) => (
    <>
      <button type="button" className="secondary-btn" onClick={() => close()}>Cancel</button>
      <LoadingButton onClick={start} disabled={!kept} busyLabel="Starting…" doneLabel="Started" data-testid="uw-start-raise">Start the Raise</LoadingButton>
    </>
  );
  const tick = (key, label, hint, value) => (
    <label key={key} style={ROW}>
      <input type="checkbox" checked={!off.has(key)} onChange={() => flip(key)} style={{ alignSelf: 'center' }} />
      <span style={{ flex: 1, minWidth: 0 }}>
        <span style={{ ...BODY, fontWeight: 600 }}>{label}</span>
        {hint && <span style={{ ...HINT, display: 'block' }}>{hint}</span>}
      </span>
      {value !== undefined && <span style={{ ...BODY, ...NUMS, whiteSpace: 'nowrap' }}>{value}</span>}
    </label>
  );

  return (
    <Modal title="Start the Raise" onClose={onClose} saveText={null} footer={footer}>
      <p style={{ ...BODY, marginTop: 0 }}>
        This starts {deal.name} in Investor Relations{kept ? <> from the scenario &quot;{kept.scenario.name}&quot; as it was last saved</> : null}.
        Nobody is told, and nothing in Underwriting changes.
      </p>
      {err && <div style={{ ...ERR, margin: '8px 0' }} role="alert">{err}</div>}
      {!kept ? (!err && <LoadingState label="Reading the scenario" />) : (
        <>
          <label style={{ display: 'block', marginTop: 14 }}>
            <span style={LABEL}>Name in Investor Relations</span>
            <input className="form-input" value={name} onChange={(e) => setName(e.target.value)} maxLength={160} aria-label="Name in Investor Relations" />
          </label>

          <h3 style={H3}>What It Starts With</h3>
          <div style={{ ...HINT, marginBottom: 6 }}>Untick a line to leave it for Investor Relations to fill in.</div>
          {lines.map((l) => tick(l.key, l.label, l.hint, show(l)))}
          {water && tick('waterfall', 'Waterfall', `${waterfallWords(water)} A starting point: the deal's own terms can be changed in Investor Relations.`)}
          {deal.propertyAssetId && <div style={{ ...HINT, borderTop: '1px solid var(--line)', paddingTop: 9 }}>The property this deal is tied to comes with it.</div>}

          <h3 style={H3}>Kept With It</h3>
          <p style={{ ...BODY, margin: 0 }}>
            The plan: the scenario&apos;s figures and its {plural(plan.years.length, 'year')} of income, debt service and cash to investors.
            In Investor Relations only people who also have Underwriting can read it.
          </p>
        </>
      )}
    </Modal>
  );
}
