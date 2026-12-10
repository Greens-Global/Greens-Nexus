// Where an Investor Relations deal came from (Start the Raise, Neil, 12/10/2026).
// Everyone who reads Investor Relations sees that it started in Underwriting
// and when, and the deal's own waterfall in words. The PLAN kept from
// Underwriting - the scenario's figures and its years - is read only by
// someone who ALSO has Underwriting (GET /funds/{id}/underwritten answers 403
// to anyone else), and Update From Underwriting keeps it again from the saved
// scenario as it is now. The deal's terms stay Investor Relations' own.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { formatDate } from '../lib/datetime';
import { FS } from '../lib/typeScale';
import { openRecord } from '../lib/recordKinds';
import LoadingButton from '../ui/LoadingButton';
import { keptFrom, planOf, waterfallWords } from '../underwriting/raise';
import { formatCurrency, formatMultiple } from './lib/format';

const box = { gridColumn: '1 / -1', marginTop: 4 };
const head = { fontSize: FS.title, fontWeight: 600, color: 'var(--ink, var(--text-primary))', margin: '0 0 4px' };
const line = { fontSize: FS.body, color: 'var(--ink, var(--text-primary))', lineHeight: 1.6, margin: '0 0 6px' };
const muted = { fontSize: FS.label, color: 'var(--muted, var(--text-secondary))' };
const link = { background: 'none', border: 0, padding: 0, color: 'var(--wk-green, #00a25b)', fontWeight: 600, cursor: 'pointer', font: 'inherit' };
const cell = { padding: '6px 10px 6px 0', borderTop: '1px solid var(--line)', fontSize: FS.body, fontVariantNumeric: 'tabular-nums', textAlign: 'right', whiteSpace: 'nowrap' };
const th = { ...cell, borderTop: 0, fontWeight: 600, color: 'var(--muted, var(--text-secondary))', fontSize: FS.label };
const day = (iso) => (iso ? formatDate(`${String(iso).slice(0, 10)}T12:00:00`) : '');
const pct = (ratio) => (typeof ratio === 'number' ? `${(ratio * 100).toFixed(1)}%` : '');

export default function FromUnderwriting({ fund }) {
  const [got, setGot] = useState(null);          // { plan, deal, canUpdate } | 'closed' (no Underwriting) | null (reading)
  const [err, setErr] = useState('');
  const read = useCallback(() => api.irUnderwritten(fund.id).then(setGot).catch(() => setGot('closed')), [fund.id]);
  useEffect(() => { if (fund.uwDealId) read(); }, [fund.uwDealId, read]);
  if (!fund.uwDealId) return null;

  const water = fund.waterfall ? waterfallWords(fund.waterfall) : '';
  const update = async () => {
    setErr('');
    try {
      const k = await keptFrom(got.deal.id, got.plan.scenarioId);
      await api.irUpdateUnderwritten(fund.id, { scenarioId: k.scenario.id, scenarioRev: k.scenario.rev, plan: planOf(k.result) });
      await read();
    } catch (e) { setErr(e?.message || 'Could not update it.'); throw e; }
  };

  const plan = got && got !== 'closed' ? got.plan : null;
  const years = plan?.years || [];
  return (
    <div style={box} data-testid="ir-from-underwriting">
      <h4 style={head}>From Underwriting</h4>
      {!plan ? (
        <p style={line}>This deal started in Underwriting{fund.uwKeptAt ? ` on ${day(fund.uwKeptAt)}` : ''}.</p>
      ) : (
        <>
          <p style={line}>
            Started from the scenario &quot;{plan.scenarioName}&quot; of{' '}
            {got.deal ? <button type="button" style={link} onClick={() => openRecord(`deal:${got.deal.id}`, { title: got.deal.name })}>{got.deal.name}</button> : 'a deal no longer open in Underwriting'}
            {got.deal?.statusLabel ? ` (${got.deal.statusLabel})` : ''}, kept on {day(plan.keptAt)}{plan.keptByName ? ` by ${plan.keptByName}` : ''}.
            {' '}Underwriting planned to raise <b>{formatCurrency(plan.lpEquity)}</b> from investors
            {plan.lpIrr !== null && plan.lpIrr !== undefined ? <>, an investor IRR of <b>{pct(plan.lpIrr)}</b></> : null}
            {plan.lpMultiple ? <> and a multiple of <b>{formatMultiple(plan.lpMultiple)}</b></> : null}
            {years.length ? ` over ${years.length} ${years.length === 1 ? 'year' : 'years'}` : ''}.
          </p>
          {years.length > 0 && (
            <div style={{ overflowX: 'auto' }}>
              <table style={{ borderCollapse: 'collapse', minWidth: 520 }}>
                <thead><tr>
                  <th style={{ ...th, textAlign: 'left' }}>Year</th><th style={th}>Net Operating Income</th><th style={th}>Debt Service</th>
                  <th style={th}>Cash Flow</th><th style={th}>To Investors</th>
                </tr></thead>
                <tbody>
                  {years.map((y) => (
                    <tr key={y.y}>
                      <td style={{ ...cell, textAlign: 'left' }}>Year {y.y}</td><td style={cell}>{formatCurrency(y.noi)}</td>
                      <td style={cell}>{formatCurrency(y.debtService)}</td><td style={cell}>{formatCurrency(y.cashFlow)}</td>
                      <td style={cell}>{formatCurrency(y.toInvestors)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div style={{ ...muted, margin: '6px 0' }}>Only people who also have Underwriting see the plan. To Investors in the last year includes the sale.</div>
          {got.canUpdate && (
            <LoadingButton className="secondary-btn" onClick={update} busyLabel="Updating…" doneLabel="Updated">Update From Underwriting</LoadingButton>
          )}
          {err && <div role="alert" style={{ color: 'hsl(var(--color-red))', fontSize: FS.body, marginTop: 4 }}>{err}</div>}
        </>
      )}
      {water && <p style={{ ...line, marginTop: 8 }}><b>Waterfall.</b> {water}</p>}
    </div>
  );
}
