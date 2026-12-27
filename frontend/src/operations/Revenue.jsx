// Operations > ECRI Management (Neil, Oct 20 2026; renamed from Revenue
// Management to Cubby's words, Miranda, Oct 21 2026): rent changes for
// EXISTING tenants (in self storage, the existing-customer rate increase).
//
// "Does the rate need to go up or down? And what pricing strategy am I
// adding? ... create a strategy and apply it to a unit type or to a person."
//
// Three parts: the tenant table (rent vs today's street rate, stay, last rent
// change, balance), saved strategies, and batches (Draft -> Approved ->
// Notified -> Applied). Every number in a preview comes from the server
// (backend/ops_revenue.py); saving a batch recomputes it there. Nexus never
// emails a tenant: staff print the notice letters or use the mail-merge
// export. Push to Cubby is locked behind the Operations switch (Settings >
// Operations, OFF by default - Visesh, Oct 21 2026): while it
// is off staff enter each new rent in Cubby by hand and mark the row Entered in
// Cubby; with it on (and a Manager-role key) a Manager and above pushes a row, or
// the whole batch in groups of 25 (12/09/2026). Each row then says what Cubby
// holds (Confirmed, Held, Not Sure It Landed...), read back by the server. Cubby's
// "Tenant rates" import file works with the switch off, on the production API only.
// Street rates for new renters are Market Rates' job, not this tab's.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Plus, Pencil, Trash2, FileText, Download, Send, Check, X, RotateCcw, MinusCircle } from 'lucide-react';
import { api } from '../api';
import { ErrorBanner, LoadingState } from '../components/AsyncState';
import { DateField, Modal } from '../tasks/components';
import { Head, Headline } from './Headline';
import { formatDate, formatDateTime } from '../lib/datetime';
import { money } from './model';
import SectionPicker from './SectionPicker';
import { csvName, downloadCsv } from './csv';
import { dialog } from '../ui/dialog';
import HoldButton, { HOLD_MAJOR_MS, HOLD_RECORD_MS } from '../ui/HoldButton';
import LoadingButton from '../ui/LoadingButton';
import { FS } from '../lib/typeScale';
import ChangeState from './revenue/ChangeState';
import { CHECKABLE, ENTERABLE, LEAVABLE, OUT_OF_BATCH, PUSHABLE, batchSentence, stateOf, cancelBlocked, inGroups, lettersLeftOut, mayMarkNotSent, mayPushHere } from './revenue/cubbyPush';
import OpsGrid from './OpsGrid';
import TenantHistory from './TenantHistory';
import { signOf, signedFixed } from '../lib/numberText';

const cash = (c) => money(c, { exact: true });

// Over/Under Standard Rate (Miranda, Oct 21 2026: Cubby's words, as a percent):
// (current rate - current standard rate) / current standard rate. Negative =
// the tenant pays under the standard rate. null when there is no standard rate.
export function overUnderPct(t) {
  if (!t?.street) return null;
  return Math.round(((t.rent - t.street) / t.street) * 1000) / 10;
}
export const overUnderText = (p) => (p == null ? '-' : `${signedFixed(p, 1)}%`);
const signed = (c) => `${signOf(c / 100, 2)}${cash(Math.abs(c))}`;
const SECTIONS = [
  { key: 'tenants', label: 'Tenants' },
  { key: 'strategies', label: 'Strategies' },
  { key: 'batches', label: 'Rent Changes' },
];
const STATUS = {
  draft: ['pill-muted', 'Draft'], approved: ['pill-info', 'Approved'], notified: ['status-pending', 'Notified'],
  applied: ['status-approved', 'Applied'], canceled: ['pill-muted', 'Canceled'],
};
const CAP_LABEL = { street: 'Capped at standard rate', street_plus: 'Capped at standard rate +', none: 'No cap' };

function stay(months) {
  if (months == null) return '-';
  const y = Math.floor(months / 12), m = months % 12;
  return y ? `${y}y ${m}m` : `${m}m`;
}

// The first of the month on or after today + notice days, as YYYY-MM-DD.
export function defaultEffective(asOf, noticeDays) {
  const d = new Date(`${asOf || new Date().toISOString().slice(0, 10)}T12:00:00`);
  d.setDate(d.getDate() + Number(noticeDays || 30));
  if (d.getDate() !== 1) { d.setMonth(d.getMonth() + 1); d.setDate(1); }
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function filterTenants(rows, f) {
  const q = (f.q || '').trim().toLowerCase();
  return rows.filter((t) => {
    if (f.unitType && t.unitType !== f.unitType) return false;
    if (q && !`${t.tenant} ${t.unit}`.toLowerCase().includes(q)) return false;
    if (f.underPct !== '' && f.underPct != null) {
      const p = overUnderPct(t);     // the column's own figure: under by more than X% = below -X%
      if (!(p != null && -p > Number(f.underPct))) return false;
    }
    if (f.stayed !== '' && f.stayed != null && !((t.monthsStayed ?? -1) > Number(f.stayed))) return false;
    if (f.noIncrease !== '' && f.noIncrease != null) {
      const since = t.monthsSinceIncrease ?? t.monthsStayed ?? 0;
      if (since < Number(f.noIncrease)) return false;
    }
    return true;
  });
}

// A tenant's name is the way into their rate history and comments (Oct 28 2026, B16).
function TenantName({ name, onOpen }) {
  if (!onOpen) return name || '-';
  return <button type="button" className="ops-cell" onClick={(e) => { e.stopPropagation(); onOpen(); }} title="Rate history and comments">{name || '-'}</button>;
}
const historyKey = (r) => r.leaseId || r.key || (r.unitId ? `unit:${r.unitId}` : '');

// "In an Approved Batch"; a left-out import file is still being watched.
function pendingWords(p) {
  if (p.status === 'canceled') return 'In a Canceled Batch, Still in Cubby';
  if (p.reason) return 'Watching an Old Import File';
  const w = STATUS[p.status]?.[1] || '';
  return `In ${/^[AEIOU]/.test(w) ? 'an' : 'a'} ${w} Batch`;
}

function Badge({ map, value }) {
  const [cls, label] = map[value] || ['pill-muted', value];
  return <span className={`status-badge ${cls}`}>{label}</span>;
}

function Field({ label, children, hint }) {
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13 }}>
      <span style={{ fontWeight: 600 }}>{label}</span>
      {children}
      {hint && <span style={{ color: 'var(--muted)', fontSize: 12 }}>{hint}</span>}
    </label>
  );
}

const grid = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12 };

function download(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ── Strategy form (used to save one, and to try one in a preview) ────────────

export function blankStrategy(defaults = {}) {
  return {
    name: '', method: defaults.method || 'percent', increase_pct: defaults.increasePct ?? 8,
    increase_dollars: (defaults.increaseCents || 0) / 100 || 25, cap_mode: defaults.capMode || 'street',
    cap_pct: defaults.capPct ?? 0, round_dollar: defaults.roundDollar ?? true,
    min_months_in: defaults.minMonthsIn ?? 12, min_months_since: defaults.minMonthsSince ?? 12,
    skip_balance: defaults.skipBalance ?? true, notice_days: defaults.noticeDays ?? 30,
  };
}

const fromSaved = (s) => ({
  name: s.name, method: s.method, increase_pct: s.increasePct, increase_dollars: s.increaseCents / 100,
  cap_mode: s.capMode, cap_pct: s.capPct, round_dollar: s.roundDollar, min_months_in: s.minMonthsIn,
  min_months_since: s.minMonthsSince, skip_balance: s.skipBalance, notice_days: s.noticeDays,
});

export function toBody(f) {
  return {
    name: (f.name || '').trim() || 'Untitled Strategy', method: f.method,
    increase_pct: f.method === 'percent' ? Number(f.increase_pct) || 0 : 0,
    increase_cents: f.method === 'amount' ? Math.round((Number(f.increase_dollars) || 0) * 100) : 0,
    cap_mode: f.cap_mode, cap_pct: f.cap_mode === 'street_plus' ? Number(f.cap_pct) || 0 : 0,
    round_dollar: !!f.round_dollar, min_months_in: Number(f.min_months_in) || 0,
    min_months_since: Number(f.min_months_since) || 0, skip_balance: !!f.skip_balance,
    notice_days: Number(f.notice_days) || 30,
  };
}

function StrategyFields({ f, set }) {
  const up = (k) => (e) => set({ ...f, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <Field label="Strategy Name"><input className="form-input" value={f.name} onChange={up('name')} placeholder="Annual Increase 8%" maxLength={120} /></Field>
      <div style={grid}>
        <Field label="Increase By">
          <select className="form-input" value={f.method} onChange={up('method')} aria-label="Increase method">
            <option value="percent">Percent (+X%)</option>
            <option value="amount">Dollar Amount (+$Y)</option>
          </select>
        </Field>
        {f.method === 'percent'
          ? <Field label="Increase %"><input className="form-input" type="number" min="0" max="100" step="0.5" value={f.increase_pct} onChange={up('increase_pct')} aria-label="Increase percent" /></Field>
          : <Field label="Increase $"><input className="form-input" type="number" min="0" step="1" value={f.increase_dollars} onChange={up('increase_dollars')} aria-label="Increase dollars" /></Field>}
        <Field label="Cap">
          <select className="form-input" value={f.cap_mode} onChange={up('cap_mode')} aria-label="Cap">
            <option value="street">At Current Standard Rate</option>
            <option value="street_plus">At Current Standard Rate + %</option>
            <option value="none">No Cap</option>
          </select>
        </Field>
        {f.cap_mode === 'street_plus' && (
          <Field label="Standard Rate + %"><input className="form-input" type="number" min="0" max="100" step="0.5" value={f.cap_pct} onChange={up('cap_pct')} aria-label="Cap percent over standard rate" /></Field>
        )}
      </div>
      <div style={grid}>
        <Field label="Months Since Move-In" hint="At least this many, counted to the effective date.">
          <input className="form-input" type="number" min="0" max="240" value={f.min_months_in} onChange={up('min_months_in')} aria-label="Months since move-in" />
        </Field>
        <Field label="Months Since Last Increase" hint="Uses Cubby's last rent change date, else the last change made here.">
          <input className="form-input" type="number" min="0" max="240" value={f.min_months_since} onChange={up('min_months_since')} aria-label="Months since last increase" />
        </Field>
        <Field label="Notice Days" hint="California requires written notice before a rent change. 30 days is the default; set what the rental agreement requires.">
          <input className="form-input" type="number" min="1" max="365" value={f.notice_days} onChange={up('notice_days')} aria-label="Notice days" />
        </Field>
      </div>
      <div style={{ display: 'flex', gap: 18, flexWrap: 'wrap', fontSize: 13 }}>
        <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
          <input type="checkbox" checked={!!f.skip_balance} onChange={up('skip_balance')} /> Skip tenants with a balance due
        </label>
        <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
          <input type="checkbox" checked={!!f.round_dollar} onChange={up('round_dollar')} /> Round new rent to a whole dollar
        </label>
      </div>
      <p className="ops-note" style={{ margin: 0 }}>
        Tenants who already have a rent change scheduled in Cubby, or are in an open batch here, are always skipped.
      </p>
    </div>
  );
}

function StrategyModal({ initial, defaults, onClose, onSaved }) {
  const [f, setF] = useState(() => (initial ? fromSaved(initial) : blankStrategy(defaults)));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const save = async () => {
    setBusy(true); setErr('');
    try {
      await api.opsRevenueSaveStrategy(initial?.id, toBody(f));
      onSaved();
    } catch (e) { setErr(e?.message || "Couldn't save the strategy."); } finally { setBusy(false); }
  };
  return (
    <Modal title={initial ? 'Edit Strategy' : 'New Strategy'} onClose={onClose} minHeight="60vh"
      footer={<>
        <button type="button" className="secondary-btn" onClick={onClose}>Cancel</button>
        <button type="button" className="primary-btn" onClick={save} disabled={busy || !f.name.trim()}>{busy ? 'Saving…' : 'Save Strategy'}</button>
      </>}>
      {err && <ErrorBanner message={err} />}
      <StrategyFields f={f} set={setF} />
    </Modal>
  );
}

// ── Apply a strategy: choose, preview, save as a Draft ───────────────────────

function Impact({ totals }) {
  return (
    <Headline
      lead={[`${totals.eligible} of ${totals.inScope} tenants change, ${signed(totals.monthlyIncrease)} a month.`]}
      rest={[`${signed(totals.annualIncrease)} a year`, `${cash(totals.currentMonthly)} to ${cash(totals.newMonthly)} a month`, `average +${totals.avgIncreasePct}%`,
        totals.skipped ? `${totals.skipped} skipped` : 'none skipped', totals.capped ? `${totals.capped} held at the cap` : null]} />
  );
}

function ApplyModal({ facilityId, data, strategies, selected, onClose, onSaved, onTenant }) {
  const [strategyId, setStrategyId] = useState(strategies[0]?.id || 'new');
  const [draft, setDraft] = useState(() => blankStrategy(data.defaults));
  const [scopeType, setScopeType] = useState(selected.length > 1 ? 'tenants' : selected.length === 1 ? 'tenant' : 'unit_type');
  const [unitType, setUnitType] = useState(data.unitTypes[0] || '');
  const [oneKey, setOneKey] = useState(selected[0] || data.tenants[0]?.key || '');
  const chosen = strategies.find((s) => s.id === strategyId);
  const notice = chosen ? chosen.noticeDays : Number(draft.notice_days) || 30;
  const [effective, setEffective] = useState(() => defaultEffective(data.asOf, notice));
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const body = () => ({
    facility_id: facilityId,
    ...(chosen ? { strategy_id: chosen.id } : { strategy: toBody(draft) }),
    scope: scopeType === 'unit_type' ? { type: 'unit_type', unitType }
      : scopeType === 'tenant' ? { type: 'tenant', keys: [oneKey] } : { type: 'tenants', keys: selected },
    effective_date: effective,
  });
  // Any change to the inputs makes the preview stale - one still on its way
  // too: `asked` is the plan on screen, and an answer to an older one is
  // dropped. Save as Draft sends the plan that was previewed, never the boxes
  // as they stand by then (12/27/2026).
  const asked = useRef(0);
  const plan = useRef(null);
  useEffect(() => { asked.current += 1; plan.current = null; setResult(null); }, [strategyId, draft, scopeType, unitType, oneKey, effective]);

  const run = async (save) => {
    setBusy(true); setErr('');
    try {
      if (save) { if (plan.current) onSaved(await api.opsRevenueCreateBatch(plan.current)); return; }
      const mine = asked.current;
      const sent = body();
      const out = await api.opsRevenuePreview(sent);
      if (mine !== asked.current) return;
      plan.current = sent;
      setResult(out);
    } catch (e) { setErr(e?.message || "Couldn't build the preview."); } finally { setBusy(false); }
  };
  const saveStrategy = async () => {
    setBusy(true); setErr('');
    try {
      const s = await api.opsRevenueSaveStrategy(null, toBody(draft));
      onSaved(null, s);
      setStrategyId(s.id);
    } catch (e) { setErr(e?.message || "Couldn't save the strategy."); } finally { setBusy(false); }
  };

  return (
    <Modal title="Apply a Strategy" onClose={onClose} minHeight="60vh"
      footer={<>
        <button type="button" className="secondary-btn" onClick={onClose}>Close</button>
        <button type="button" className="secondary-btn" onClick={() => run(false)} disabled={busy}>{busy && !result ? 'Working…' : 'Preview'}</button>
        <button type="button" className="primary-btn" onClick={() => run(true)} disabled={busy || !result || !result.totals.eligible}>Save as Draft</button>
      </>}>
      <div className="ops-root" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        {err && <ErrorBanner message={err} />}
        <div style={grid}>
          <Field label="Strategy">
            <select className="form-input" value={strategyId} onChange={(e) => setStrategyId(e.target.value)} aria-label="Strategy">
              {strategies.map((s) => <option key={s.id} value={s.id}>{s.name} ({s.summary})</option>)}
              <option value="new">New Strategy…</option>
            </select>
          </Field>
          <Field label="Apply To">
            <select className="form-input" value={scopeType} onChange={(e) => setScopeType(e.target.value)} aria-label="Apply to">
              <option value="unit_type">A Unit Type</option>
              <option value="tenants" disabled={!selected.length}>Selected Tenants ({selected.length})</option>
              <option value="tenant">One Tenant</option>
            </select>
          </Field>
          {scopeType === 'unit_type' && (
            <Field label="Unit Type">
              <select className="form-input" value={unitType} onChange={(e) => setUnitType(e.target.value)} aria-label="Unit type">
                {data.unitTypes.map((u) => <option key={u} value={u}>{u}</option>)}
              </select>
            </Field>
          )}
          {scopeType === 'tenant' && (
            <Field label="Tenant">
              <select className="form-input" value={oneKey} onChange={(e) => setOneKey(e.target.value)} aria-label="Tenant">
                {data.tenants.map((t) => <option key={t.key} value={t.key}>{t.unit} - {t.tenant}</option>)}
              </select>
            </Field>
          )}
          <Field label="Effective Date" hint={`Needs ${notice} days of notice. Notice goes out by ${formatDate(new Date(new Date(`${effective}T12:00:00`).getTime() - notice * 86400000))}.`}>
            <DateField title="Effective Date" value={effective} onChange={(v) => v && setEffective(v)} />
          </Field>
        </div>
        {strategyId === 'new' && (
          <div className="ops-sec" style={{ margin: 0 }}>
            <StrategyFields f={draft} set={setDraft} />
            <div style={{ marginTop: 12 }}>
              <button type="button" className="secondary-btn" onClick={saveStrategy} disabled={busy || !draft.name.trim()}>Save This Strategy</button>
            </div>
          </div>
        )}
        {result && (
          <>
            <Impact totals={result.totals} />
            <p className="ops-note" style={{ margin: 0 }}>
              {result.scopeLabel} - {result.strategy.summary}. Effective {formatDate(result.effectiveDate)}, notice by {formatDate(result.noticeDate)}.
              Rents are per billing cycle, as Cubby's rent roll shows them. Nothing is saved until Save as Draft.
            </p>
            <div className="req-table-wrapper">
              <table className="req-table stack-table">
                <thead><tr>
                  <th>Tenant</th><th>Unit</th><th className="num">Current Rate</th><th className="num">Current Standard Rate</th>
                  <th className="num">New Rate</th><th className="num">Change</th><th>Why Not</th>
                </tr></thead>
                <tbody>
                  {result.rows.map((r) => (
                    <tr key={r.key} style={r.eligible ? undefined : { color: 'var(--muted)' }}>
                      <td><TenantName name={r.tenant} onOpen={onTenant ? () => onTenant(historyKey(r), r.tenant) : null} /></td>
                      <td data-th="Unit">{r.unit} <span style={{ color: 'var(--muted)' }}>{r.unitType}</span></td>
                      <td data-th="Current Rate" className="num">{cash(r.rent)}</td>
                      <td data-th="Current Standard Rate" className="num">{cash(r.street)}</td>
                      <td data-th="New Rate" className="num">{r.eligible ? <strong>{cash(r.newRent)}</strong> : '-'}</td>
                      <td data-th="Change" className="num">{r.eligible ? `${signed(r.increase)} (${r.increasePct}%)${r.capped ? ' Capped' : ''}` : '-'}</td>
                      <td data-th="Why Not">{r.reasons.join('; ')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

// ── A batch: approve, notices, mark entered in Cubby, applied ────────────────

function BatchModal({ batchId, onClose, onChanged, onTenant }) {
  const [b, setB] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');
  const [progress, setProgress] = useState('');   // "Pushing 50 of 140…" while the whole batch goes
  const [fileNote, setFileNote] = useState('');   // what the last import file held
  const [leaveNote, setLeaveNote] = useState('');   // what the last Leave Out came to
  const [pushedAll, setPushedAll] = useState(false);   // the button's check once a run went through
  // The clock Mark Not Sent waits on (30 minutes after a send), read once a minute.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 60_000); return () => clearInterval(t); }, []);
  const load = useCallback(async () => {
    try { setB(await api.opsRevenueBatch(batchId)); } catch (e) { setErr(e?.message || "Couldn't load the batch."); }
  }, [batchId]);
  useEffect(() => { load(); }, [load]);

  const act = async (key, fn) => {
    setBusy(key); setErr('');
    try { const out = await fn(); if (out) setB(out); onChanged(); } catch (e) {
      // It may have gone through on the server (a long push, a dropped line):
      // the rows are read again so they never offer what already happened.
      setErr(e?.message || 'That did not work.');
      try { setB(await api.opsRevenueBatch(batchId)); } catch { /* the message stands */ }
    } finally { setBusy(''); }
  };
  const status = (s, ask) => act(s, async () => {
    if (ask && !(await dialog.confirm(ask, { cancelText: 'Go Back' }))) return null;
    return api.opsRevenueSetStatus(batchId, s);
  });
  // A row's outcome (held, failed, doesn't match, not sure) is an answer, not
  // an error: the row says it. Only the gates (403 / 503) throw.
  const push = (c) => act(c.id, async () => {
    const reread = c.status === 'held' ? ' Nexus reads Cubby again first.' : '';
    if (!(await dialog.confirm(`Schedule ${c.tenant}'s new rent in Cubby: ${cash(c.rent)} -> ${cash(c.newRent)}?${reread}`, { title: 'Push to Cubby', confirmText: 'Schedule' }))) return null;
    const out = await api.opsRevenuePush(batchId, c.id);
    return out?.batch || out;
  });
  // Mark Not Sent: the server reads Cubby again and puts the row back to
  // Pending only when Cubby shows no change; otherwise the row says what it
  // found. A refusal shows under the hold button.
  const notSent = async (c) => {
    setErr('');
    const out = await api.opsRevenueNotSent(batchId, c.id);
    if (out?.batch) setB(out.batch);
    onChanged();
  };
  const notEntered = async (c) => {
    setErr('');
    const out = await api.opsRevenueNotEntered(batchId, c.id);
    if (out?.batch) setB(out.batch);
    onChanged();
  };
  // Leave Out: a row that will never go to Cubby leaves the batch (Removed;
  // an In Import File row Left Out - Watching the File), so the batch can
  // still be Applied. The server's answer says what came of it - an In
  // Import File row Cubby already shows may come back Confirmed - and the row
  // redraws from the batch. A refusal shows under the hold button.
  const leaveOut = async (c) => {
    setErr(''); setLeaveNote('');
    const out = await api.opsRevenueLeaveOut(batchId, c.id);
    if (out?.batch) setB(out.batch);
    const st = out?.result?.status;
    if (st) {
      const said = st === 'removed' ? 'left out of this batch'
        : st === 'withdrawn' ? 'left out - Nexus keeps watching the import file'
          : stateOf(st).words;
      setLeaveNote(`${c.tenant}: ${said}${out.result.message ? ` - ${out.result.message}` : ''}`);
    }
    onChanged();
  };
  const check = (c) => act(c.id, async () => {
    const out = await api.opsRevenueCheck(batchId, c.id);
    return out?.batch || out;
  });
  // Push the Whole Batch: the Pending, Held and Failed rows in groups of 25,
  // one group after another, the rows redrawn after each (the server reads a
  // Held row in Cubby again before it sends it). A gate refusal stops the run with
  // the server's words; a row Cubby held or refused does not. The button
  // follows `busy` (not the click's promise) so no ring turns while the
  // hold-to-confirm question is up.
  const pushAll = async () => {
    const ids = pushIds.map((c) => c.id);
    if (!ids.length) return;
    const many = ids.length === 1 ? "1 tenant's rent" : `${ids.length} tenants' rents`;
    const ok = await dialog.confirm(
      `${many} will change in Cubby. Each is scheduled for ${formatDate(b.effectiveDate)}, or Cubby's own rent change date, and a tenant Cubby would change too early is held. A change that went out is undone in Cubby, not here.`,
      { title: 'Push the Whole Batch?', hold: true, holdMs: HOLD_MAJOR_MS, confirmText: 'Push to Cubby', doneText: 'Started', holdIcon: Send },
    );
    if (!ok) return;
    setErr(''); setFileNote(''); setPushedAll(false); setBusy('all');
    let sent = 0;
    try {
      for (const group of inGroups(ids)) {
        setProgress(`Pushing ${sent + group.length} of ${ids.length}…`);
        const out = await api.opsRevenuePushMany(batchId, group);
        if (out?.batch) setB(out.batch);
        sent += group.length;
      }
      setProgress('');
      setPushedAll(true);
    } catch (e) {
      setErr(e?.message || 'That did not work.');
      setProgress(sent ? `Stopped after ${sent} of ${ids.length}.` : '');
      try { setB(await api.opsRevenueBatch(batchId)); } catch { /* the message stands */ }
    } finally {
      setBusy('');
      onChanged();
    }
  };
  // Cubby's "Tenant rates" import file for the rows waiting for Cubby (Pending,
  // or In Import File again when downloaded again); the server marks them In
  // Import File (or Held) and the row says so.
  const importFile = async () => {
    setErr(''); setBusy('file');
    try {
      const ids = fileRows.map((c) => c.id);
      const { blob, filename, inFile, held, keptInFile } = await api.opsRevenueImportFile(batchId, ids);
      download(blob, filename);
      let fresh = null;
      try { fresh = await api.opsRevenueBatch(batchId); setB(fresh); } catch { /* the file is out; the rows refresh on the next open */ }
      // The server's headers say it; without them (an API that does not expose
      // them), the rows that went in say it.
      const sent = ((fresh || b).changes || []).filter((c) => ids.includes(c.id));
      const n = inFile ?? sent.filter((c) => c.status === 'in_file').length;
      const h = held ?? sent.filter((c) => c.status === 'held').length;
      const kept = Number(keptInFile) || 0;
      setFileNote(`${n} ${n === 1 ? 'tenant' : 'tenants'} in the file${kept ? ` - ${kept} already in an earlier file` : ''}${h ? ` - ${h} held (see each row)` : ''}`);
      onChanged();
    } catch (e) {
      setErr(e?.message || "Couldn't build the import file.");
      throw e;
    } finally {
      setBusy('');
    }
  };
  // Printing stamps lettersPrintedAt on the batch: read it back for the line.
  const letters = () => act('letters', async () => {
    const { blob, filename } = await api.opsRevenueLetters(batchId);
    download(blob, filename);
    try { return await api.opsRevenueBatch(batchId); } catch { return null; }
  });
  const exportCsv = () => act('export', async () => {
    const x = await api.opsRevenueExport(batchId);
    downloadCsv(csvName('Rent Changes', x.facility, x.asOf), x.columns, x.rows);
    const out = x.leftOut || [];
    setLeaveNote(out.length ? `Not in the file: ${out.map((t) => `${t.unit} ${t.tenant} - ${t.why}`).join(' ')}` : '');
    return null;
  });

  if (!b) {
    return (
      <Modal title="Rent Change Batch" onClose={onClose} minHeight="60vh">
        {err ? <ErrorBanner message={err} onRetry={load} /> : <LoadingState label="Loading the batch" />}
      </Modal>
    );
  }
  const open = b.status === 'approved' || b.status === 'notified';
  const canPush = open && mayPushHere(b);
  const mayManage = b.mayPush !== false;   // Managers and above: Check Again, Leave Out and the import file
  const fileHere = mayManage && b.pushHere !== false;   // the server makes the import file on production only
  // Who may already hold a letter: whoever was in a print, else - no print kept
  // its list - everyone once letters are printed or the batch is Notified.
  const prints = (b.audit || []).filter((a) => a.action === 'letters' && a.detail?.changeIds);
  const hasLetter = (c) => (prints.length ? prints.some((a) => a.detail.changeIds.includes(c.id)) : b.status === 'notified' || !!b.lettersPrintedAt);
  const pushIds = (b.changes || []).filter((c) => PUSHABLE.includes(c.status) && c.leaseId);
  const noCancel = cancelBlocked(b);
  const leftOut = lettersLeftOut(b);
  const fileRows = (b.changes || []).filter((c) => c.status === 'pending' || c.status === 'in_file');
  const quiet = { margin: 0, fontSize: FS.body, color: 'var(--muted)' };
  return (
    <Modal title={`${b.scopeLabel} - ${b.strategyName}`} onClose={onClose} minHeight="60vh"
      footer={<>
        {['draft', 'approved', 'notified'].includes(b.status) && (noCancel
          ? <span style={quiet} data-testid="ecri-no-cancel">A row is in Cubby, or in an import file, so this batch can&apos;t be canceled yet.</span>
          : <button type="button" className="secondary-btn" disabled={!!busy} onClick={() => status('canceled', 'Cancel this batch? Nothing already in Cubby is undone.')}>Cancel Batch</button>
        )}
        {b.status === 'draft' && <button type="button" className="primary-btn" disabled={!!busy} onClick={() => status('approved')}>Approve</button>}
        {b.status === 'approved' && <button type="button" className="primary-btn" disabled={!!busy} onClick={() => status('notified', 'Mark notified? Confirm every tenant was sent their written notice.')}>Mark Notified</button>}
        {b.status === 'notified' && (b.done ?? b.inCubby) < b.count && (
          <span style={quiet}>{b.count - (b.done ?? b.inCubby)} not in Cubby yet.</span>
        )}
        {b.status === 'notified' && <button type="button" className="primary-btn" disabled={!!busy || (b.done ?? b.inCubby) < b.count} onClick={() => status('applied')}>Mark Applied</button>}
      </>}>
      <div className="ops-root ops-batch" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {err && <ErrorBanner message={err} />}
        {leaveNote && <p role="status" data-testid="ecri-leave-note" style={{ margin: 0, fontSize: FS.body }}>{leaveNote}</p>}
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', fontSize: 13 }}>
          <Badge map={STATUS} value={b.status} />
          <span>{b.facility}</span>
          <span>Effective {formatDate(b.effectiveDate)}</span>
          <span>Notice by {formatDate(b.noticeDate)}</span>
          <span>{signed(b.monthlyIncrease)} a month, {signed(b.annualIncrease)} a year</span>
        </div>
        <p style={{ margin: 0, fontSize: FS.body }} data-testid="ecri-summary">{batchSentence(b)}</p>
        {b.status !== 'draft' && b.status !== 'canceled' && (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className="secondary-btn" disabled={!!busy} onClick={letters} style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}><FileText size={14} aria-hidden="true" /> Print Notices</button>
            <button type="button" className="secondary-btn" disabled={!!busy} onClick={exportCsv} style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}><Download size={14} aria-hidden="true" /> Mail Merge and Checklist</button>
          </div>
        )}
        {b.status !== 'draft' && b.status !== 'canceled' && b.lettersPrintedAt && (
          <p style={quiet} data-testid="ecri-letters-printed">
            Letters printed {formatDate(b.lettersPrintedAt)} - Cubby must use the letters&apos; date for every tenant who has one.
          </p>
        )}
        {b.status !== 'draft' && b.status !== 'canceled' && leftOut > 0 && (
          <p style={quiet} data-testid="ecri-letters-left-out">
            {leftOut} {leftOut === 1 ? 'tenant' : 'tenants'} left out of the letters - on hold, leaving, too late for the notice days, or their Cubby change needs a check.
          </p>
        )}
        <p className="ops-note" style={{ margin: 0 }}>
          Nexus never emails tenants. Print the notices (address them from Cubby) or use the mail-merge file.
          {open && (canPush
            ? ' Push each change to Cubby, or the whole batch, or mark it Entered in Cubby if staff typed it there. The batch is Applied once every row is in Cubby.'
            : !b.pushOn
              ? " Nexus doesn't change rents in Cubby. Enter each change in Cubby, then mark it entered here. The batch is Applied once every row is marked."
              : b.pushHere === false
                ? ' Enter each change in Cubby, then mark it entered here.'
                : !b.pushReady
                  ? ' Push to Cubby is on, but this server has no Cubby key with the Manager role yet, so enter each change in Cubby and mark it entered here.'
                  : ' Push to Cubby is for Managers and above. Enter each change in Cubby, then mark it entered here.')}
        </p>
        {open && b.pushOn && b.pushHere === false && (
          <p style={quiet}>This copy of Nexus does not push to Cubby - push from nexus.greensglobal.com.</p>
        )}
        {open && fileHere && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              {canPush && (
                <LoadingButton className="primary-btn" icon={<Send size={14} aria-hidden="true" />} busyLabel="Pushing…" doneLabel="Pushed"
                  busy={busy === 'all'} done={pushedAll} onClick={pushAll} disabled={(!!busy && busy !== 'all') || !pushIds.length}>Push the Whole Batch</LoadingButton>
              )}
              <LoadingButton className="secondary-btn" icon={<Download size={14} aria-hidden="true" />} busyLabel="Building…" doneLabel="Downloaded"
                onClick={importFile} disabled={(!!busy && busy !== 'file') || !fileRows.length}>Download Cubby Import File</LoadingButton>
              {progress && <span role="status" style={quiet}>{progress}</span>}
            </div>
            {fileNote && <p role="status" style={{ margin: 0, fontSize: FS.body }}>{fileNote}</p>}
            <p style={quiet}>In Cubby: Tenant rates &gt; Import, choose this file. Nexus marks each tenant Confirmed when Cubby shows the change.</p>
          </div>
        )}
        {open && mayManage && (b.changes || []).some((c) => LEAVABLE.includes(c.status) && hasLetter(c)) && (
          <p style={quiet}>Leaving out a tenant who was sent a letter? Tell them the increase is off.</p>
        )}
        <div className="req-table-wrapper">
          <table className="req-table stack-table">
            <thead><tr>
              <th>Tenant</th><th>Unit</th><th className="num">Current Rate</th><th className="num">New Rate</th>
              <th className="num">Change</th><th>Cubby</th><th aria-label="Actions" />
            </tr></thead>
            <tbody>
              {b.changes.map((c) => (
                <tr key={c.id} style={c.status === 'removed' ? { color: 'var(--muted)', textDecoration: 'line-through' }
                  : c.status === 'withdrawn' ? { color: 'var(--muted)' } : undefined}>
                  <td>{onTenant && c.status !== 'removed' ? <TenantName name={c.tenant} onOpen={() => onTenant(historyKey(c), c.tenant)} />
                    : c.url ? <a href={c.url} target="_blank" rel="noreferrer">{c.tenant}</a> : c.tenant}</td>
                  <td data-th="Unit">{c.unit} <span style={{ color: 'var(--muted)' }}>{c.unitType}</span></td>
                  <td data-th="Current Rate" className="num">{cash(c.rent)}</td>
                  <td data-th="New Rate" className="num">{cash(c.newRent)}</td>
                  <td data-th="Change" className="num">{signed(c.increase)}</td>
                  <td data-th="Cubby"><ChangeState change={c} />{hasLetter(c) && !OUT_OF_BATCH.includes(c.status) && <div style={{ fontSize: FS.label, color: 'var(--muted)' }}>Letter sent</div>}</td>
                  <td style={{ whiteSpace: 'nowrap', textAlign: 'right' }}>
                    {b.status === 'draft' && c.status !== 'removed' && (
                      <button type="button" className="icon-btn" title="Remove from batch" aria-label={`Remove ${c.tenant}`} disabled={!!busy}
                        onClick={() => act(c.id, () => api.opsRevenueRemoveChange(batchId, c.id))}><X size={14} /></button>
                    )}
                    {mayManage && b.status !== 'draft' && CHECKABLE.includes(c.status) && (
                      <button type="button" className="ops-link" disabled={!!busy} onClick={() => check(c)} aria-label={`Check ${c.tenant} Again in Cubby`}
                        style={{ background: 'none', border: 0, padding: 0, cursor: 'pointer', marginRight: 10 }}>Check Again</button>
                    )}
                    {canPush && PUSHABLE.includes(c.status) && c.leaseId && (
                      <button type="button" className="secondary-btn" disabled={!!busy} onClick={() => push(c)} aria-label={`Push ${c.tenant} to Cubby`}
                        style={{ display: 'inline-flex', gap: 4, alignItems: 'center', marginRight: 6 }}><Send size={13} aria-hidden="true" /> Push to Cubby</button>
                    )}
                    {open && ENTERABLE.includes(c.status) && (
                      <button type="button" className="secondary-btn" disabled={!!busy}
                        onClick={() => act(c.id, () => api.opsRevenueEntered(batchId, c.id))} aria-label={`Mark ${c.tenant} Entered in Cubby`}
                        style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}><Check size={13} aria-hidden="true" /> Entered in Cubby</button>
                    )}
                    {open && mayManage && c.status === 'entered' && c.leaseId && (
                      <HoldButton label="Not Entered" doneLabel="Checked" size="sm" icon={RotateCcw} holdMs={HOLD_RECORD_MS}
                        ariaLabel={`${c.tenant} Was Not Entered in Cubby`} disabled={!!busy} onConfirm={() => notEntered(c)}
                        fallbackMessage={`Was ${c.tenant}'s rent not entered after all? Nexus checks Cubby first and puts the row back only if Cubby shows no change.`} />
                    )}
                    {open && mayManage && LEAVABLE.includes(c.status) && (
                      <div style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4, whiteSpace: 'normal', marginLeft: 6 }}>
                        <HoldButton label="Leave Out" doneLabel="Done" size="sm" icon={MinusCircle} holdMs={HOLD_RECORD_MS}
                          ariaLabel={`Leave ${c.tenant} Out`} disabled={!!busy} onConfirm={() => leaveOut(c)}
                          fallbackMessage={c.status === 'in_file'
                            ? `Leave ${c.tenant} out of this batch? Nexus keeps watching this tenant for 60 days.`
                            : `Leave ${c.tenant} out of this batch? Their rent is not changed in Cubby.`} />
                        {c.status === 'in_file' && (
                          <span style={{ fontSize: FS.label, color: 'var(--muted)', maxWidth: 260, textAlign: 'right' }}>Throw away the import file or delete this tenant&apos;s row from it - Nexus keeps watching this tenant for 60 days.</span>
                        )}
                      </div>
                    )}
                    {open && mayManage && mayMarkNotSent(c, now) && (
                      <div style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4, whiteSpace: 'normal' }}>
                        <HoldButton label="Mark Not Sent" doneLabel="Checked" size="sm" icon={RotateCcw} holdMs={HOLD_RECORD_MS}
                          ariaLabel={`Mark ${c.tenant} Not Sent`} disabled={!!busy} onConfirm={() => notSent(c)}
                          fallbackMessage={`Mark ${c.tenant} not sent? Nexus checks Cubby again first and puts the row back to Pending only if Cubby still shows no change.`} />
                        <span style={{ fontSize: FS.label, color: 'var(--muted)', maxWidth: 260, textAlign: 'right' }}>Only if Cubby still shows no change - Nexus checks Cubby again first.</span>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {b.audit?.length > 0 && (
          <details>
            <summary style={{ cursor: 'pointer', fontSize: 13, fontWeight: 600 }}>History</summary>
            <ul style={{ fontSize: 13, color: 'var(--muted)', paddingLeft: 18 }}>
              {b.audit.map((a, i) => (
                <li key={i}>{formatDateTime(a.at)} - {a.actor} - {a.action.replaceAll('_', ' ')}{a.detail?.unit ? ` (${a.detail.unit})` : ''}{a.detail?.error ? `: ${a.detail.error}` : ''}</li>
              ))}
            </ul>
          </details>
        )}
      </div>
    </Modal>
  );
}

// ── The tab ───────────────────────────────────────────────────────────────────

// The facility comes from the page's one Facility dropdown (Oct 20).
// Operations' top bar picks the view (ECRI Management menu, Oct 21) through
// `section` / `onSection`; without them the in-page View dropdown does.
export default function Revenue({ facility, section: sectionProp, onSection }) {
  const facilityId = facility?.id || '';
  const [ownSection, setOwnSection] = useState('tenants');
  const section = sectionProp || ownSection;
  const setSection = onSection || setOwnSection;
  const [state, setState] = useState({ status: 'idle', data: null, error: null });
  const [strategies, setStrategies] = useState([]);
  const [batches, setBatches] = useState([]);
  const [batchErr, setBatchErr] = useState('');
  const at = useRef('');            // the facility on screen: an answer for another one is dropped
  at.current = facilityId;
  const [filters, setFilters] = useState({ unitType: '', q: '', underPct: '', stayed: '', noIncrease: '' });
  const [picked, setPicked] = useState(() => new Set());
  const [modal, setModal] = useState(null);   // {kind: 'apply' | 'strategy' | 'batch', ...}
  const [history, setHistory] = useState(null);   // { key, name } - one tenant's rents (B16)
  const openHistory = useCallback((key, name) => { if (key) setHistory({ key, name }); }, []);

  const loadStrategies = useCallback(async () => {
    try { setStrategies((await api.opsRevenueStrategies()).strategies || []); } catch { /* the tenant table still works */ }
  }, []);
  const loadBatches = useCallback(async () => {
    if (!facilityId) return;
    try {
      const got = (await api.opsRevenueBatches(facilityId)).batches || [];
      if (at.current === facilityId) { setBatches(got); setBatchErr(''); }
    } catch (e) {
      if (at.current === facilityId) setBatchErr(e?.message || "Couldn't load the rent changes.");
    }
  }, [facilityId]);
  const load = useCallback(async () => {
    if (!facilityId) return;
    setState((s) => ({ status: 'loading', data: s.data?.facilityId === facilityId ? s.data : null, error: null }));
    try {
      const got = await api.opsRevenueTenants(facilityId);
      if (at.current === facilityId) setState({ status: 'ready', data: got, error: null });
    } catch (err) {
      if (at.current === facilityId) setState({ status: 'error', data: null, error: err });
    }
  }, [facilityId]);
  useEffect(() => {
    // Another facility: nothing of the last one stays on screen or picked.
    setPicked(new Set()); setBatches([]); setBatchErr(''); setModal(null); setHistory(null);
    setFilters((f) => ({ ...f, unitType: '' }));
    load(); loadBatches();
  }, [load, loadBatches]);
  useEffect(() => { loadStrategies(); }, [loadStrategies]);

  const data = state.data;
  const rows = useMemo(() => filterTenants(data?.tenants || [], filters), [data, filters]);
  const setF = (k) => (e) => setFilters((f) => ({ ...f, [k]: e.target.value }));
  const toggle = (key) => setPicked((s) => { const n = new Set(s); if (n.has(key)) n.delete(key); else n.add(key); return n; });
  const allPicked = rows.length > 0 && rows.every((t) => picked.has(t.key));

  if (!facilityId) {
    return (
      <div className="ops-sec">
        <div className="dash-card-title">Pick a Facility</div>
        <div className="dash-card-sub">Pick a facility above to see ECRI Management. Rent changes are planned one facility at a time.</div>
      </div>
    );
  }

  // The page's one button ends its first line (12/09/2026), never a row of its own.
  const applyBtn = (
    <button type="button" className="primary-btn ops-btn-sm" disabled={!data} onClick={() => setModal({ kind: 'apply' })}>
      <Plus size={14} aria-hidden="true" /> Apply Strategy{picked.size ? ` (${picked.size})` : ''}
    </button>
  );
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {!onSection && (
        <SectionPicker label="View" value={section} onChange={setSection}
          options={SECTIONS.map((x) => ({ value: x.key, label: x.label }))} />
      )}

      {state.status === 'loading' && !data && <LoadingState label="Reading the tenants" minHeight={240} />}
      {state.status === 'error' && <ErrorBanner message={state.error?.message || "Couldn't load the tenants."} onRetry={load} />}

      {section === 'tenants' && data && (
        <div className="ops-sec">
          <div className="ops-table-tools has-head">
            <Head title="Current Tenants" sub="Each tenant's rate against today's standard rate. Tick tenants to apply a strategy to just them." />
            {applyBtn}
          </div>
          <div className="ops-first-line">
            <input className="form-input" placeholder="Search tenant or unit" value={filters.q} onChange={setF('q')} aria-label="Search tenants" style={{ maxWidth: 220 }} />
            <select className="form-input" value={filters.unitType} onChange={setF('unitType')} aria-label="Filter by unit type" style={{ maxWidth: 200 }}>
              <option value="">All Unit Types</option>
              {data.unitTypes.map((u) => <option key={u} value={u}>{u}</option>)}
            </select>
            <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center', fontSize: 13 }}>Under Standard by
              <input className="form-input" type="number" min="0" value={filters.underPct} onChange={setF('underPct')} aria-label="Under standard rate by more than percent" style={{ width: 70 }} />%</label>
            <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center', fontSize: 13 }}>Stayed Over
              <input className="form-input" type="number" min="0" value={filters.stayed} onChange={setF('stayed')} aria-label="Stayed more than months" style={{ width: 70 }} />Months</label>
            <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center', fontSize: 13 }}>No Increase In
              <input className="form-input" type="number" min="0" value={filters.noIncrease} onChange={setF('noIncrease')} aria-label="No increase in months" style={{ width: 70 }} />Months</label>
          </div>
          {/* The same column controls as every Operations table (Oct 28 2026, B5); a name opens the rate history (B16). */}
          <OpsGrid tableKey="revenue:tenants" title={`ECRI Tenants - ${data.facility || ''}`.trim()} where={data.facility} asOf={data.asOf}
            rows={rows} rowKey={(t) => t.key} label="tenants" search={false} limit={25} empty="No tenants match these filters."
            columns={[
              { key: 'pick', fixed: 'start', label: '', sortable: false, width: 34,
                headCell: <input type="checkbox" aria-label="Select all shown" checked={allPicked}
                  onChange={() => setPicked((s) => { const n = new Set(s); rows.forEach((t) => (allPicked ? n.delete(t.key) : n.add(t.key))); return n; })} />,
                cell: (t) => <input type="checkbox" checked={picked.has(t.key)} onChange={() => toggle(t.key)} aria-label={`Select ${t.tenant}`} /> },
              { key: 'tenant', label: 'Tenant', value: (t) => t.tenant, cell: (t) => <TenantName name={t.tenant} onOpen={() => openHistory(t.key, t.tenant)} /> },
              { key: 'unit', label: 'Unit', value: (t) => t.unit, cell: (t) => <b>{t.unit}</b> },
              { key: 'unitType', label: 'Unit Type', value: (t) => t.unitType, cell: (t) => <span className="ops-nowrap">{t.unitType}</span> },
              { key: 'moveIn', label: 'Move-In', type: 'date', value: (t) => t.moveIn, cell: (t) => formatDate(t.moveIn, '-') },
              { key: 'stay', label: 'Stay (Months)', type: 'int', value: (t) => t.monthsStayed, cell: (t) => stay(t.monthsStayed) },
              { key: 'rent', label: 'Current Rate', type: 'money', value: (t) => t.rent, cell: (t) => cash(t.rent) },
              { key: 'street', label: 'Current Standard Rate', type: 'money', value: (t) => t.street, cell: (t) => cash(t.street) },
              { key: 'overUnder', label: 'Over/Under Standard Rate', type: 'pct', value: (t) => overUnderPct(t),
                cell: (t) => { const p = overUnderPct(t); return <span data-under={p != null && p < 0} style={p != null && p < 0 ? { color: 'var(--bad-fg)', fontWeight: 600 } : undefined}>{overUnderText(p)}</span>; } },
              { key: 'lastIncrease', label: 'Last Rent Change', type: 'date', value: (t) => t.lastIncrease,
                cell: (t) => (t.lastIncrease ? `${formatDate(t.lastIncrease)}${t.lastIncreaseSource === 'nexus' ? ' (Nexus)' : ''}` : 'None') },
              { key: 'balance', label: 'Balance', type: 'money', value: (t) => t.balance,
                cell: (t) => (t.balance ? <span style={t.pastDue ? { color: 'var(--bad-fg)', fontWeight: 600 } : undefined}>{`${cash(t.balance)}${t.pastDue ? ' Past Due' : ''}`}</span> : '-') },
              { key: 'status', label: 'Status', value: (t) => [t.scheduled ? 'Scheduled in Cubby' : '', t.pending ? pendingWords(t.pending) : '', t.hold ? 'On Hold' : ''].filter(Boolean).join(', '),
                cell: (t) => (
                  <>
                    {t.scheduled && <span className="ops-state" title={`${cash(t.scheduled.amount)} from ${formatDate(t.scheduled.date)}`}>Scheduled in Cubby</span>}
                    {t.pending && <span className="ops-state" title={t.pending.reason || undefined}>{pendingWords(t.pending)}</span>}
                    {t.hold && <span className="ops-state" title={t.hold.text || undefined}>On Hold</span>}
                  </>
                ) },
            ]} />
        </div>
      )}

      {section === 'strategies' && (
        <div className="ops-sec">
          <div className="ops-table-tools has-head">
            <Head title="Strategies" sub="Saved rent-change rules. Apply one to a unit type, to selected tenants or to one person." />
            <button type="button" className="secondary-btn ops-btn-sm" onClick={() => setModal({ kind: 'strategy' })}><Plus size={14} aria-hidden="true" /> New Strategy</button>
            {applyBtn}
          </div>
          <OpsGrid tableKey="revenue:strategies" title="ECRI Strategies" rows={strategies} rowKey={(x) => x.id} label="strategies" search={false}
            empty="No strategies yet. Create one to get started."
            columns={[
              { key: 'name', label: 'Name', value: (x) => x.name, cell: (x) => <strong>{x.name}</strong> },
              { key: 'rule', label: 'Rule', value: (x) => `${x.summary}${x.roundDollar ? ', whole dollars' : ''}`, cell: (x) => `${x.summary}${x.roundDollar ? ', whole dollars' : ''}` },
              { key: 'eligibility', label: 'Eligibility', value: (x) => `${x.minMonthsIn}+ months in, ${x.minMonthsSince}+ months since last increase${x.skipBalance ? ', no balance due' : ''}`,
                cell: (x) => `${x.minMonthsIn}+ months in, ${x.minMonthsSince}+ months since last increase${x.skipBalance ? ', no balance due' : ''}` },
              { key: 'notice', label: 'Notice (Days)', type: 'int', value: (x) => x.noticeDays, cell: (x) => `${x.noticeDays} days` },
              { key: 'acts', fixed: 'end', label: '', cell: (x) => (
                <span style={{ whiteSpace: 'nowrap' }}>
                  <button type="button" className="icon-btn" aria-label={`Edit ${x.name}`} onClick={() => setModal({ kind: 'strategy', strategy: x })}><Pencil size={14} /></button>
                  <button type="button" className="icon-btn" aria-label={`Archive ${x.name}`}
                    onClick={async () => { if (await dialog.confirm(`Archive ${x.name}? Batches built from it keep it.`, { title: 'Archive Strategy', confirmText: 'Archive' })) { await api.opsRevenueArchiveStrategy(x.id).catch(() => {}); loadStrategies(); } }}><Trash2 size={14} /></button>
                </span>
              ) },
            ]} />
          <p className="ops-note" style={{ marginTop: 10 }}>Cap: {Object.values(CAP_LABEL).join(', ')}. Notice days are set per strategy (California requires written notice; 30 days by default).</p>
        </div>
      )}

      {section === 'batches' && (
        <div className="ops-sec">
          <div className="ops-table-tools has-head">
            <Head title="Rent Changes" sub="Each batch moves Draft, Approved, Notified, Applied. Open one to print notices and get it into Cubby." />
            {applyBtn}
          </div>
          {batchErr && <ErrorBanner message={batchErr} onRetry={loadBatches} />}
          {!batchErr && <OpsGrid tableKey="revenue:batches" title="Rent Changes" rows={batches} rowKey={(b) => b.id} label="rent changes" search={false}
            empty="No rent changes at this facility yet." onRowClick={(b) => setModal({ kind: 'batch', id: b.id })}
            columns={[
              { key: 'created', label: 'Created', type: 'date', value: (b) => b.createdAt,
                cell: (b) => (<><button type="button" className="ops-link" onClick={(e) => { e.stopPropagation(); setModal({ kind: 'batch', id: b.id }); }}>{formatDate(b.createdAt)}</button>
                  <div style={{ fontSize: 12, color: 'var(--muted)' }}>{b.createdBy}</div></>) },
              { key: 'scope', label: 'Applies To', value: (b) => b.scopeLabel, cell: (b) => b.scopeLabel },
              { key: 'strategy', label: 'Strategy', value: (b) => b.strategyName, cell: (b) => b.strategyName },
              { key: 'effective', label: 'Effective', type: 'date', value: (b) => b.effectiveDate, cell: (b) => formatDate(b.effectiveDate) },
              { key: 'count', label: 'Tenants', type: 'int', value: (b) => b.count, cell: (b) => b.count },
              { key: 'monthly', label: 'Monthly', type: 'money', value: (b) => b.monthlyIncrease, cell: (b) => signed(b.monthlyIncrease) },
              { key: 'annual', label: 'Annual', type: 'money', value: (b) => b.annualIncrease, cell: (b) => signed(b.annualIncrease) },
              { key: 'inCubby', label: 'In Cubby', type: 'int', value: (b) => b.inCubby, cell: (b) => `${b.inCubby} of ${b.count}` },
              { key: 'status', label: 'Status', value: (b) => STATUS[b.status]?.[1] || b.status, cell: (b) => <Badge map={STATUS} value={b.status} /> },
            ]} />}
        </div>
      )}

      {modal?.kind === 'strategy' && (
        <StrategyModal initial={modal.strategy} defaults={data?.defaults} onClose={() => setModal(null)}
          onSaved={() => { setModal(null); loadStrategies(); }} />
      )}
      {modal?.kind === 'apply' && data && (
        <ApplyModal facilityId={facilityId} data={data} strategies={strategies} selected={[...picked]}
          onClose={() => setModal(null)} onTenant={openHistory}
          onSaved={(batch) => {
            loadStrategies();
            if (!batch) return;                  // a strategy was saved from inside the modal
            setPicked(new Set());
            load(); loadBatches(); setSection('batches');
            setModal({ kind: 'batch', id: batch.id });
          }} />
      )}
      {modal?.kind === 'batch' && (
        <BatchModal batchId={modal.id} onClose={() => setModal(null)} onTenant={openHistory}
          onChanged={() => { loadBatches(); load(); }} />
      )}
      {history && (
        <TenantHistory key={history.key} facilityId={facilityId} tenantKey={history.key} name={history.name} onClose={() => { setHistory(null); load(); }} zIndex={4300} />
      )}
    </div>
  );
}
