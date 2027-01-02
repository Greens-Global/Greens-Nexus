import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Download, Save, Settings2 } from 'lucide-react';
import { api } from '../../api';
import Amount from './Amount';
import AsyncSection, { SkeletonBlocks } from '../AsyncState';
import { BarMore, BarSummary, ControlBar, SyncButton, ValueStepper, control } from './reportControls';
import { useTableSync } from './tableSync';
import { useFitHeight } from './tableHooks';
import { downloadBlob } from './reportModel';
import { formatHM } from '../../lib/hoursText';
import { formatDate, formatDateTime } from '../../lib/datetime';
import { dialog } from '../../ui/dialog';
import { ensureStepUp, isStepUpRequired, StepUpNeeded } from '../../stepup/StepUp';
import { StatusLabel } from '../StatusLabel';
import HoldButton, { HOLD_RECORD_MS } from '../../ui/HoldButton';
import { WarnMark } from './warnMark';
import { EdgeTable } from './columnEdges';
import SideScroll from '../../ui/SideScroll';

// Accounting > Allocations (Neil, 10/01: "allocations journal entry from
// people and done monthly"). Pick a month; the basis is each person's hours
// by work site from Time Clock and the cost that month's wages from the
// payroll card. The preview entry debits each entity's wage expense account
// by the person's share and credits the paying entity's allocation clearing
// account. The mapping (work site -> entity + account, company -> paying
// entity + clearing account) is edited here and saved in nexus_settings.
// Keep Run saves the preview; a kept run exports as an Intacct GL import
// CSV (the accounting app's bank-import layout) or a workbook. Nothing is
// posted anywhere.
//
// Wages for everyone are payroll figures, so the backend asks for a fresh
// step-up (like the payroll card); the Verify card handles that.

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const card = { backgroundColor: 'var(--bg-card)', border: '1px solid var(--border-color)', borderRadius: 12, boxShadow: 'var(--shadow-sm)' };
const th = { textAlign: 'left', padding: '6px 8px', fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', whiteSpace: 'nowrap', borderBottom: '1px solid var(--border-color)' };
const thNum = { ...th, textAlign: 'right' };
const td = { padding: '4px 8px', borderBottom: '1px solid var(--border-color)', fontSize: 13, verticalAlign: 'top' };
const tdNum = { ...td, textAlign: 'right', fontVariantNumeric: 'tabular-nums' };
// The house status label in the warning color, never color alone (11/11/2026
// Accounting pass, pictures 8 and 12; orange is only for live).
const Warn = ({ children }) => <StatusLabel size="sm" color="var(--warn-fg)" label={<><WarnMark size={11} />{children}</>} />;
// Hours read as H:MM (Neil, 11/04/2026) - the exports keep their numbers.
const hours = (min) => formatHM(min);
const monthKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
const monthLabel = (key) => `${MONTHS[Number(key.slice(5, 7)) - 1]} ${key.slice(0, 4)}`;
const shiftMonth = (key, n) => { const d = new Date(Number(key.slice(0, 4)), Number(key.slice(5, 7)) - 1 + n, 1); return monthKey(d); };

export default function AllocationsTab({ canEdit = false }) {
  const [month, setMonthRaw] = useState(() => monthKey(new Date(new Date().getFullYear(), new Date().getMonth() - 1, 1)));
  const [preview, setPreview] = useState(null);
  const [state, setState] = useState({ loading: false, error: '', stepUp: false });
  const [mapData, setMapData] = useState(null);     // { map, sites, companies }
  const [mapOpen, setMapOpen] = useState(false);
  const [draft, setDraft] = useState(null);         // the mapping as edited
  const [runs, setRuns] = useState(null);
  const [busy, setBusy] = useState('');
  const [mapError, setMapError] = useState('');
  const [kept, setKept] = useState('');            // "Kept" / "Already Kept", a few seconds
  // Item 05 (fix 10/24): the screen is as tall as the window; the mapping,
  // the basis, the entry preview and the runs kept share what the bar leaves,
  // each scrolling in its own card (style.css .acct-fit-stack).
  const [box, setBox] = useState(null);
  const fit = useFitHeight(box);

  const loadMap = useCallback(() => api.getAllocationsMap().then((d) => { setMapError(''); setMapData(d); setDraft(d.map); }).catch((e) => setMapError(e?.message || 'Could not load the account mapping.')), []);
  const loadRuns = useCallback(() => api.getAllocationRuns().then((d) => setRuns(d?.runs || [])).catch(() => setRuns([])), []);
  useEffect(() => { loadMap(); loadRuns(); }, [loadMap, loadRuns]);

  // A month change drops the old month's preview at once, so its lines are
  // never on screen (or kept) under the new month (Oct 17 review).
  const setMonth = (next) => { setPreview(null); setMonthRaw(next); };
  // Only the newest request may land (Oct 17 review): a slow answer for the
  // month just left would otherwise replace the new month's preview.
  const seq = useRef(0);
  const loadPreview = useCallback((m) => {
    const mine = ++seq.current;
    setState({ loading: true, error: '', stepUp: false });
    return api.previewAllocations(m).then((d) => { if (mine !== seq.current) return; setPreview(d); setState({ loading: false, error: '', stepUp: false }); })
      .catch((e) => { if (mine !== seq.current) return; setPreview(null); setState({ loading: false, error: isStepUpRequired(e) ? '' : (e?.message || 'Could not build the preview.'), stepUp: isStepUpRequired(e) }); });
  }, []);
  useEffect(() => { loadPreview(month); }, [month, loadPreview]);
  // 10/23 meeting, item 13: the preview and the runs kept each have their own
  // Sync; the one on screen stays while it reads, the other is not touched.
  const previewSync = useTableSync(useCallback(() => loadPreview(month), [month, loadPreview]));
  const runsSync = useTableSync(loadRuns);
  const [runsBusy, setRunsBusy] = useState(false);

  const unmapped = (preview?.unmapped?.sites?.length || 0) + (preview?.unmapped?.companies?.length || 0);
  const lines = useMemo(() => (preview?.entries || []).flatMap((e) => e.lines.map((l) => ({ ...l, entry: e.description }))), [preview]);

  async function saveMap() {
    setBusy('map');
    try { const d = await api.saveAllocationsMap(draft); setMapData((cur) => ({ ...cur, map: d.map })); setMapOpen(false); loadPreview(month); }
    catch (e) { await dialog.alert(e?.message || 'Could not save the mapping.', { title: 'Mapping' }); }
    setBusy('');
  }
  const setSite = (id, f, v) => setDraft((cur) => ({ ...cur, sites: { ...(cur.sites || {}), [id]: { ...((cur.sites || {})[id] || {}), [f]: v } } }));
  const setCompany = (id, f, v) => setDraft((cur) => ({ ...cur, companies: { ...(cur.companies || {}), [id]: { ...((cur.companies || {})[id] || {}), [f]: v } } }));

  async function keepRun() {
    if (unmapped) { await dialog.alert('Map every work site and company first - some lines have no entity or account.', { title: 'Keep Run' }); return; }
    setBusy('run');
    try {
      // The server rebuilds the run itself; the preview sent is only what the
      // person looked at, and it is refused (409) when the figures moved.
      // The server answers with the run already kept when its lines are the
      // same, so Keep Run and both exports leave ONE run, never a duplicate.
      const r = await api.saveAllocationRun({ month: preview?.month || month, entity: '', preview });
      loadRuns();
      setKept(r?.reused ? 'Already Kept' : 'Kept');
      setTimeout(() => setKept(''), 4000);
      return r;
    } catch (e) {
      if (isStepUpRequired(e)) { const up = await ensureStepUp(); if (up.ok) return keepRun(); }
      else if (e?.status === 409) { loadPreview(month); await dialog.alert(e?.message || 'The figures changed - review the refreshed preview.', { title: 'Keep Run' }); }
      else await dialog.alert(e?.message || 'Could not keep the run.', { title: 'Keep Run' });
    } finally { setBusy(''); }
    return null;
  }
  async function exportRun(id, kind) {
    setBusy(`x-${id}`);
    try { const { blob, filename } = await (kind === 'xlsx' ? api.allocationRunExcel(id) : api.allocationRunCsv(id)); downloadBlob(filename, blob); }
    catch (e) { await dialog.alert(e?.message || 'Could not export.', { title: 'Export' }); }
    setBusy('');
  }
  async function keepAndExport(kind) {
    const r = await keepRun();
    if (r?.id) exportRun(r.id, kind);
  }
  // Held right on the row (Hold to confirm); a refusal shows under the button.
  const removeRun = (r) => api.deleteAllocationRun(r.id);

  return (
    <div ref={setBox} className="acct-fit-stack" data-testid="allocations-stack" style={fit}>
      <ControlBar style={{ ...card, padding: '8px 10px' }}>
        <ValueStepper value={monthLabel(month)} noun="month" minWidth={84} onPrev={() => setMonth((m) => shiftMonth(m, -1))} onNext={() => setMonth((m) => shiftMonth(m, 1))} />
        {/* Item 02, round 3 (UI test 10/24: two lines at 1366, the summary
            pushing Sync, the exports and Keep Run down): the summary shortens
            with "..." (full text in the tooltip); then into More go Account
            Mapping, the two exports, the summary, then Sync. The warnings
            stay on the row, never cut short. */}
        {preview && (
          <BarSummary level={3}>
            {preview.totals.people} people · wages <strong><Amount value={preview.totals.wages} /></strong> · debits <strong><Amount value={preview.totals.debits} /></strong> · credits <strong><Amount value={preview.totals.credits} /></strong>
          </BarSummary>
        )}
        {preview?.leftOut?.length > 0 && (
          <span style={{ fontSize: 13, color: 'var(--text-secondary)' }} title={preview.leftOut.map((p) => `${p.name} (${p.currency})`).join(', ')}>
            {preview.leftOut.length} paid in {[...new Set(preview.leftOut.map((p) => p.currency))].join(', ')} {preview.leftOut.length === 1 ? 'is' : 'are'} not in this entry
          </span>
        )}
        {preview && unmapped > 0 && <Warn>{`${unmapped} Unmapped`}</Warn>}
        <div className="acct-bar-end">
          <BarMore level={4}>
          <SyncButton onSync={previewSync.sync} busy={state.loading && !!preview} syncedAt={previewSync.syncedAt} what="Preview" />
          </BarMore>
          {kept && <span role="status" style={{ fontSize: 13, color: 'var(--ok-fg, #15803d)', display: 'inline-flex', alignItems: 'center', gap: 4 }}><Check size={13} aria-hidden="true" />{kept}</span>}
          {canEdit && <BarMore level={1} active={mapOpen ? 1 : 0}><button type="button" className="secondary-btn" onClick={() => setMapOpen((v) => !v)} aria-expanded={mapOpen} title="Account Mapping" style={{ fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 5 }}><Settings2 size={13} /> <span className="acct-bar-label">Account Mapping</span></button></BarMore>}
          {canEdit && (
            <BarMore level={2}>
            <button type="button" className="secondary-btn" disabled={!!busy || state.loading || preview?.month !== month || !preview?.entries?.length || unmapped > 0} onClick={() => keepAndExport('csv')} style={{ fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 5 }}><Download size={13} /> Export Intacct CSV</button>
            <button type="button" className="secondary-btn" disabled={!!busy || state.loading || preview?.month !== month || !preview?.entries?.length || unmapped > 0} onClick={() => keepAndExport('xlsx')} style={{ fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 5 }}><Download size={13} /> Export Excel</button>
            </BarMore>
          )}
          {canEdit && <button type="button" className="primary-btn" disabled={!!busy || state.loading || preview?.month !== month || !preview?.entries?.length || unmapped > 0} onClick={keepRun} style={{ fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 5 }}><Save size={13} /> {busy === 'run' ? 'Keeping...' : 'Keep Run'}</button>}
        </div>
      </ControlBar>

      {mapOpen && mapError && (
        <div className="acct-stack-card" style={{ ...card, padding: 14 }}>
          <AsyncSection error errorMessage={mapError} onRetry={loadMap} />
        </div>
      )}
      {mapOpen && !mapError && draft && (
        <div className="acct-stack-card" style={{ ...card, padding: 14 }}>
          <h3 style={{ margin: '0 0 4px', fontSize: 15 }}>Account Mapping</h3>
          <p style={{ margin: '0 0 10px', fontSize: 13, color: 'var(--text-secondary)' }}>Each work site is an Intacct entity and the wage expense account its hours are charged to. Each company pays through an entity: its allocation clearing account takes the credit, and its wage account carries anyone with no site hours that month.</p>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
            <label htmlFor="alloc-journal" style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-secondary)' }}>Journal</label>
            <input id="alloc-journal" type="text" value={draft.journal || ''} onChange={(e) => setDraft((cur) => ({ ...cur, journal: e.target.value }))} style={{ ...control, width: 90 }} />
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 14 }}>
            <SideScroll><EdgeTable edges="allocations-tab-1" style={{ borderCollapse: 'collapse', width: '100%' }}>
              <thead><tr><th style={th}>Work Site</th><th style={th}>Entity</th><th style={th}>Wage Account</th></tr></thead>
              <tbody>
                {[...(mapData?.sites || []), { id: '__offsite__', name: 'No location (off site)' }].map((s) => {
                  const isOff = s.id === '__offsite__';
                  const m = isOff ? (draft.offsite || {}) : ((draft.sites || {})[s.id] || {});
                  const set = (f, v) => (isOff ? setDraft((cur) => ({ ...cur, offsite: { ...(cur.offsite || {}), [f]: v } })) : setSite(s.id, f, v));
                  return (
                    <tr key={s.id}>
                      <td style={td}>{s.name}</td>
                      <td style={td}><input type="text" aria-label={`${s.name} entity`} value={m.entity || ''} placeholder="15000" onChange={(e) => set('entity', e.target.value)} style={{ ...control, width: 90 }} /></td>
                      <td style={td}><input type="text" aria-label={`${s.name} wage account`} value={m.account || ''} placeholder="60100" onChange={(e) => set('account', e.target.value)} style={{ ...control, width: 90 }} /></td>
                    </tr>
                  );
                })}
              </tbody>
            </EdgeTable></SideScroll>
            <SideScroll><EdgeTable edges="allocations-tab-2" style={{ borderCollapse: 'collapse', width: '100%' }}>
              <thead><tr><th style={th}>Company (Pays)</th><th style={th}>Entity</th><th style={th}>Clearing Account</th><th style={th}>Wage Account</th></tr></thead>
              <tbody>
                {(mapData?.companies || []).map((c) => {
                  const m = (draft.companies || {})[c.id] || {};
                  return (
                    <tr key={c.id}>
                      <td style={td}>{c.name}</td>
                      <td style={td}><input type="text" aria-label={`${c.name} entity`} value={m.entity || ''} placeholder="12000" onChange={(e) => setCompany(c.id, 'entity', e.target.value)} style={{ ...control, width: 90 }} /></td>
                      <td style={td}><input type="text" aria-label={`${c.name} clearing account`} value={m.account || ''} placeholder="21500" onChange={(e) => setCompany(c.id, 'account', e.target.value)} style={{ ...control, width: 90 }} /></td>
                      <td style={td}><input type="text" aria-label={`${c.name} wage account`} value={m.wageAccount || ''} placeholder="60100" onChange={(e) => setCompany(c.id, 'wageAccount', e.target.value)} style={{ ...control, width: 90 }} /></td>
                    </tr>
                  );
                })}
              </tbody>
            </EdgeTable></SideScroll>
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 12 }}>
            <button type="button" className="secondary-btn" onClick={() => { setDraft(mapData.map); setMapOpen(false); }}>Cancel</button>
            <button type="button" className="primary-btn" disabled={busy === 'map'} onClick={saveMap}>Save Mapping</button>
          </div>
        </div>
      )}

      {state.stepUp ? (
        <StepUpNeeded label="wages by person" onVerified={() => loadPreview(month)} />
      ) : (
        <AsyncSection loading={state.loading && !preview} error={!!state.error} errorMessage={state.error} onRetry={() => loadPreview(month)} skeleton={<SkeletonBlocks count={2} />}>
          {preview && !preview.people.length ? (
            <div style={{ ...card, padding: 24, textAlign: 'center' }}>
              <p style={{ margin: 0, color: 'var(--text-secondary)', fontSize: 14 }}>No wages or site hours in {monthLabel(month)}. Hours come from Time Clock punches at work sites; wages from the payroll card.</p>
            </div>
          ) : preview && (
            <>
              <div className="acct-stack-card" style={card}>
                <h3 style={{ margin: 0, padding: '10px 12px 4px', fontSize: 15 }}>Basis - {formatDate(preview.start)} to {formatDate(preview.end)}</h3>
                <SideScroll><EdgeTable edges="allocations-tab-3" style={{ borderCollapse: 'collapse', width: '100%' }}>
                  <thead><tr><th style={th}>Person</th><th style={th}>Company</th><th style={thNum}>Wages</th><th style={th}>Work Site</th><th style={thNum}>Hours</th><th style={thNum}>Share</th><th style={thNum}>Amount</th><th style={th}>Entity</th><th style={th}>Account</th></tr></thead>
                  <tbody>
                    {preview.people.map((p) => p.sites.map((s, i) => (
                      <tr key={`${p.email}-${i}`}>
                        {i === 0 && <td style={td} rowSpan={p.sites.length}><strong>{p.name}</strong><div style={{ color: 'var(--text-muted)', fontSize: 12 }}>{p.payType === 'fixed' ? 'Salaried' : 'Hourly'}{p.department ? ` · ${p.department}` : ''}</div></td>}
                        {i === 0 && <td style={td} rowSpan={p.sites.length}>{p.companyName || <Warn>No Company</Warn>}</td>}
                        {i === 0 && <td style={tdNum} rowSpan={p.sites.length}><Amount value={p.wages} />{p.currency !== 'USD' ? ` ${p.currency}` : ''}</td>}
                        <td style={td}>{s.workSite}</td>
                        <td style={tdNum}>{hours(s.workedMin)}</td>
                        <td style={tdNum}>{s.share.toFixed(1)}%</td>
                        <td style={tdNum}><Amount value={s.amount} /></td>
                        <td style={td}>{s.entity || <Warn>Unmapped</Warn>}</td>
                        <td style={td}>{s.account || <Warn>Unmapped</Warn>}</td>
                      </tr>
                    )))}
                  </tbody>
                </EdgeTable></SideScroll>
              </div>
              <div className="acct-stack-card" style={card}>
                <h3 style={{ margin: 0, padding: '10px 12px 4px', fontSize: 15 }}>Entry Preview - {preview.entries.length} {preview.entries.length === 1 ? 'entry' : 'entries'}, dated {formatDate(preview.end)}</h3>
                <SideScroll><EdgeTable edges="allocations-tab-4" style={{ borderCollapse: 'collapse', width: '100%' }}>
                  <thead><tr><th style={th}>Entry</th><th style={th}>Account</th><th style={th}>Entity</th><th style={th}>Dept</th><th style={th}>Memo</th><th style={thNum}>Debit</th><th style={thNum}>Credit</th></tr></thead>
                  <tbody>
                    {lines.map((l, i) => (
                      <tr key={i} style={l.mapped ? undefined : { background: 'var(--warn-bg)' }}>
                        <td style={{ ...td, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>{l.entry}</td>
                        <td style={td}>{l.acct_no || <Warn>Unmapped</Warn>}</td>
                        <td style={td}>{l.location_id || <Warn>Unmapped</Warn>}</td>
                        <td style={td}>{l.dept_id}</td>
                        <td style={td}>{l.memo}</td>
                        <td style={tdNum}><Amount value={l.debit} zero="blank" /></td>
                        <td style={tdNum}><Amount value={l.credit} zero="blank" /></td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr>
                      <td style={{ ...td, fontWeight: 700 }} colSpan={5}>Total</td>
                      <td style={{ ...tdNum, fontWeight: 700 }}><Amount value={preview.totals.debits} /></td>
                      <td style={{ ...tdNum, fontWeight: 700 }}><Amount value={preview.totals.credits} /></td>
                    </tr>
                  </tfoot>
                </EdgeTable></SideScroll>
              </div>
            </>
          )}
        </AsyncSection>
      )}

      <div className="acct-stack-card" style={card}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '10px 12px 4px' }}>
          <h3 style={{ margin: 0, fontSize: 15, flex: 1 }}>Runs Kept</h3>
          <SyncButton onSync={() => { setRunsBusy(true); Promise.resolve(runsSync.sync()).finally(() => setRunsBusy(false)); }} busy={runsBusy} syncedAt={runsSync.syncedAt} what="Runs" />
        </div>
        <AsyncSection loading={runs === null} skeleton={<SkeletonBlocks count={1} height={60} />}>
          {!runs?.length ? (
            <p style={{ margin: 0, padding: '8px 12px 14px', color: 'var(--text-secondary)', fontSize: 13 }}>No runs yet. Keep Run saves the preview above so its file can be produced again unchanged.</p>
          ) : (
            <SideScroll><EdgeTable edges="allocations-tab-5" style={{ borderCollapse: 'collapse', width: '100%' }}>
              <thead><tr><th style={th}>Month</th><th style={th}>Kept By</th><th style={th}>When</th><th style={thNum}>People</th><th style={thNum}>Wages</th><th style={thNum}>Debits</th><th style={th}></th></tr></thead>
              <tbody>
                {runs.map((r) => (
                  <tr key={r.id}>
                    <td style={td}>{monthLabel(r.month)}</td>
                    <td style={td}>{r.byName}</td>
                    <td style={td}>{formatDateTime(r.at)}</td>
                    <td style={tdNum}>{r.totals?.people ?? r.people}</td>
                    <td style={tdNum}><Amount value={r.totals?.wages} /></td>
                    <td style={tdNum}><Amount value={r.totals?.debits} /></td>
                    <td style={{ ...td, whiteSpace: 'nowrap', textAlign: 'right' }}>
                      <button type="button" className="secondary-btn" disabled={busy === `x-${r.id}`} onClick={() => exportRun(r.id, 'csv')} style={{ fontSize: 12, marginRight: 6 }}>Intacct CSV</button>
                      <button type="button" className="secondary-btn" disabled={busy === `x-${r.id}`} onClick={() => exportRun(r.id, 'xlsx')} style={{ fontSize: 12, marginRight: 6 }}>Excel</button>
                      {canEdit && <HoldButton size="sm" label="Remove" doneLabel="Removed" holdMs={HOLD_RECORD_MS} ariaLabel={`Remove run ${monthLabel(r.month)}`}
                        fallbackMessage={`Remove the ${monthLabel(r.month)} run kept by ${r.byName}? Nothing was posted, so Intacct is untouched.`}
                        onConfirm={() => removeRun(r)} onDone={loadRuns} />}
                    </td>
                  </tr>
                ))}
              </tbody>
            </EdgeTable></SideScroll>
          )}
        </AsyncSection>
      </div>
    </div>
  );
}
