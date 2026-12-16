// People > Sync Employee Codes From Intacct (Charmi, Oct 21 2026).
//
// A preview of every person's Nexus code next to their Intacct EMPLOYEEID,
// how they were matched (work email first, then exact name), and what Apply
// would do: Update / Keep / No Match / Conflict. HR ticks the rows to update;
// email matches are ticked by default. The nightly switch per company only
// ever applies work-email matches whose Nexus code is empty or was last set
// by this sync (routers/hr_intacct_codes.py) - everything else waits here.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { api } from '../api';
import { Modal } from '../tasks/components';
import { ModuleActions } from './ModuleTabs';
import { ErrorBanner, SkeletonBlocks, Spinner } from './AsyncState';
import { Switch } from './settings/SettingsUI';
import { formatDateTime } from '../lib/datetime';
import '../people/summaryLine.css';

export const ACTION_META = {
  update:   { label: 'Update',   bg: 'hsla(var(--color-blue),0.1)',    fg: 'hsl(var(--color-blue))' },
  keep:     { label: 'Keep',     bg: 'hsla(var(--color-green),0.1)',   fg: 'hsl(var(--color-green))' },
  no_match: { label: 'No Match', bg: 'var(--mist)',                    fg: 'var(--muted)' },
  conflict: { label: 'Conflict', bg: 'hsla(var(--color-red),0.1)',     fg: 'hsl(var(--color-red))' },
};
const MATCH_LABEL = { email: 'Work Email', name: 'Name', name_company: 'Name + Company' };
const FILTERS = ['all', 'update', 'keep', 'no_match', 'conflict'];

const th = { textAlign: 'left', padding: '8px 10px', fontSize: 12, fontWeight: 700, color: 'var(--muted)', borderBottom: '1px solid var(--line)', whiteSpace: 'nowrap', position: 'sticky', top: 0, background: 'var(--card)' };
const td = { padding: '8px 10px', fontSize: 13, borderBottom: '1px solid var(--line)', verticalAlign: 'top' };
const sub = { display: 'block', fontSize: 12, color: 'var(--muted)', marginTop: 2 };

// The action as a word in its color (12/16/2026, the 11/17 rule: no pill).
function Chip({ action }) {
  const m = ACTION_META[action] || ACTION_META.no_match;
  return <span style={{ fontSize: 13, fontWeight: 600, color: m.fg, whiteSpace: 'nowrap' }}>{m.label}</span>;
}

// Settings > Time & Pay > Intacct Nightly Sync (Oct 23): the switch per
// company and the last run. `company` (Settings' scope picker) shows one.
// The sync modal below shows it too. `embedded` (Settings) drops the heading:
// the group card already carries it (Oct 25: one title per setting).
// A load that failed says so with Retry - never "no companies" (Nov 2026).
// Each switch saves on click with a toast and goes back on a refusal.
export function IntacctNightlySync({ company = '', embedded = false, toastOk, toastErr }) {
  const [settings, setSettings] = useState(null);
  const [loadErr, setLoadErr] = useState('');
  const [saving, setSaving] = useState('');   // the company id whose switch is saving
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setLoadErr('');
    api.intacctCodesSettings()
      .then(s => { if (live) setSettings({ companies: [], lastRun: {}, ...(s || {}) }); })
      .catch(() => { if (live) setLoadErr('The nightly sync settings could not be loaded right now.'); });
    return () => { live = false; };
  }, [attempt]);
  const setNightly = async (c, on) => {
    setSaving(c.id);
    setSettings(s => ({ ...s, companies: s.companies.map(x => x.id === c.id ? { ...x, nightly: on } : x) }));
    try {
      await api.setIntacctCodesNightly(c.id, on);
      toastOk?.(`Nightly sync ${on ? 'on' : 'off'} for ${c.name}.`);
    } catch (e) {
      setSettings(s => ({ ...s, companies: s.companies.map(x => x.id === c.id ? { ...x, nightly: !on } : x) }));
      toastErr?.(e?.message || 'Could not save the setting.');
    } finally { setSaving(''); }
  };
  const last = settings?.lastRun || {};
  const companies = (settings?.companies || []).filter(c => !company || c.id === company);
  return (
    <div>
      {!embedded && <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 4 }}>Automatic Nightly Sync</div>}
      <p style={{ fontSize: 13, color: 'var(--muted)', margin: '0 0 8px' }}>
        Once a night, for the companies switched on: fills or updates codes only for work email matches whose Nexus code is empty or was set by this sync. Everything else waits for HR to review on People &gt; Tools &gt; Employee Codes From Intacct.
      </p>
      {loadErr && !settings && <ErrorBanner message={loadErr} onRetry={() => setAttempt(n => n + 1)} />}
      {!settings && !loadErr && <SkeletonBlocks count={1} height={36} />}
      {settings && companies.length === 0 && (
        <div style={{ fontSize: 13, color: 'var(--muted)' }}>{company ? 'This company is not set up for the Intacct sync yet.' : 'No companies set up yet.'}</div>
      )}
      {/* One row per company (the Settings row look): its name, the shared switch. */}
      <div>
        {companies.map((c, i) => (
          <label key={c.id} className="nx-set-row-main" htmlFor={`intacct-nightly-${c.id}`}
            style={{ padding: '10px 0', borderTop: i ? '1px solid var(--line)' : 'none' }}>
            <span className="nx-set-row-text"><span className="nx-set-row-title">{c.name}</span></span>
            <span className="nx-set-row-control">
              {saving === c.id && <Spinner size={12} />}
              <Switch id={`intacct-nightly-${c.id}`} label={`Nightly Sync for ${c.name}`} checked={!!c.nightly}
                disabled={saving === c.id} onChange={(on) => setNightly(c, on)} />
            </span>
          </label>
        ))}
      </div>
      {last.at && (
        <div style={{ fontSize: 12, color: last.ok ? 'var(--muted)' : 'hsl(var(--color-red))', marginTop: 8 }}>
          Last run {formatDateTime(last.at)}: {last.ok
            ? `${last.applied || 0} updated, ${last.review || 0} waiting for review`
            : `nothing changed - ${last.error || 'Intacct could not be read'}`}
        </div>
      )}
    </div>
  );
}

// `inline` (Neil, 12/16/2026): drawn in place on People > Tools - Apply ends
// the first line - instead of as a sheet.
export default function IntacctEmployeeCodes({ onClose, onApplied, toastOk, toastErr, inline = false }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [picked, setPicked] = useState({});        // employeeId -> intacctCode
  const [filter, setFilter] = useState('all');
  const [applying, setApplying] = useState(false);
  const [result, setResult] = useState(null);

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const out = await api.intacctCodesPreview();
      setData(out);
      // Email matches are the confident ones - ticked by default.
      setPicked(Object.fromEntries((out.rows || []).filter(r => r.action === 'update' && r.matchBy === 'email').map(r => [r.employeeId, r.intacctCode])));
    } catch (e) {
      setError(e?.message || 'Could not read Intacct. Nothing was changed.');
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const rows = useMemo(() => (data?.rows || []).filter(r => filter === 'all' || r.action === filter), [data, filter]);
  const updatable = useMemo(() => (data?.rows || []).filter(r => r.action === 'update'), [data]);
  const count = Object.keys(picked).length;

  const toggle = (r) => setPicked(p => {
    const next = { ...p };
    if (next[r.employeeId]) delete next[r.employeeId]; else next[r.employeeId] = r.intacctCode;
    return next;
  });
  const pickAll = (on) => setPicked(on ? Object.fromEntries(updatable.map(r => [r.employeeId, r.intacctCode])) : {});

  const apply = async () => {
    if (!count) return;
    setApplying(true);
    try {
      const out = await api.intacctCodesApply(Object.entries(picked).map(([employeeId, code]) => ({ employeeId, code })));
      setResult(out);
      if (out.applied?.length) {
        toastOk?.(`Updated ${out.applied.length} employee code${out.applied.length === 1 ? '' : 's'} from Intacct.`);
        onApplied?.();
      }
      if (out.skipped?.length) toastErr?.(`${out.skipped.length} row${out.skipped.length === 1 ? ' was' : 's were'} not changed - see the list below.`);
      await load();
    } catch (e) {
      toastErr?.(e?.message || 'Could not apply the codes. Nothing was changed.');
    } finally {
      setApplying(false);
    }
  };


  const footer = (
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, width: '100%', flexWrap: 'wrap' }}>
      <span style={{ fontSize: 13, color: 'var(--muted)' }}>{count} selected</span>
      <div style={{ display: 'flex', gap: 8 }}>
        <button className="secondary-btn" onClick={onClose}>Close</button>
        <button className="primary-btn" onClick={apply} disabled={!count || applying || loading}>
          {applying ? 'Applying...' : `Apply ${count || ''}`.trim()}
        </button>
      </div>
    </div>
  );

  const intro = 'Matched by work email first, then by exact name (and company when two people share a name). Nothing changes until you apply it, and every change is recorded in the audit log.';
  const body = (
    <>
      {inline ? (
        <>
          {/* Apply ends the page's first line (one line under the tabs). */}
          <ModuleActions>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, order: 1, marginLeft: 'auto' }}>
              <span style={{ fontSize: 13, color: 'var(--muted)' }}>{count} selected</span>
              <button className="primary-btn" onClick={apply} disabled={!count || applying || loading}>
                {applying ? 'Applying...' : `Apply ${count || ''}`.trim()}
              </button>
            </div>
          </ModuleActions>
          <p style={{ fontSize: 13, color: 'var(--muted)', margin: '0 0 12px', lineHeight: 1.5 }}>{intro}</p>
        </>
      ) : (
        <p style={{ fontSize: 13, color: 'var(--muted)', margin: '0 0 12px' }}>{intro}</p>
      )}

      {data?.source === 'ledger' && (
        <div style={{ color: 'var(--dk-amber-ink, #b45309)', fontSize: 13, lineHeight: 1.5, marginBottom: 12 }}>
          <strong>Source: {data.sourceLabel || 'Ledger codes, names only'}.</strong> Nexus is not connected to Intacct on this server, so only the employee codes on the ledger are shown and people are matched by name. Check each row before applying.
        </div>
      )}
      {data && data.source !== 'ledger' && (
        <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 12 }}>
          Source: {data.sourceLabel || 'Intacct (direct)'} - work email, name, status and location read from Intacct.
        </div>
      )}

      {loading && !data && <SkeletonBlocks count={3} height={56} />}
      {error && <div style={{ marginBottom: 12 }}><ErrorBanner message={error} onRetry={load} /></div>}

      {data && (
        <>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
            {/* The counts are the filter: one sentence, the phrase in force pressed. */}
            <div className="nx-sum" role="tablist" aria-label="Filter rows">
              {FILTERS.map((f, i) => {
                const n = f === 'all' ? (data.rows || []).length : (data.counts?.[f] || 0);
                return (
                  <span key={f} className="nx-sum-part">
                    {i > 0 && <span className="nx-sum-sep" aria-hidden="true"> - </span>}
                    <button type="button" role="tab" aria-selected={filter === f} aria-pressed={filter === f} className="nx-sum-btn" onClick={() => setFilter(f)}
                      style={filter === f ? { fontWeight: 600, color: 'var(--ink)' } : undefined}>
                      {f === 'all' ? `${n} people` : `${n} ${ACTION_META[f].label.toLowerCase()}`}
                    </button>
                  </span>
                );
              })}
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <button className="secondary-btn" onClick={() => pickAll(count < updatable.length)} disabled={!updatable.length}>
                {count < updatable.length ? 'Select All Updates' : 'Clear Selection'}
              </button>
              <button className="secondary-btn" onClick={load} disabled={loading} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <RefreshCw size={13} /> Refresh
              </button>
            </div>
          </div>

          <div className="nx-fill" style={inline ? { overflow: 'auto' } : { border: '1px solid var(--line)', borderRadius: 10, overflow: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontFamily: 'Inter,sans-serif' }}>
              <thead>
                <tr>
                  <th style={{ ...th, width: 34 }} aria-label="Select" />
                  <th style={th}>Nexus Person</th>
                  <th style={th}>Current Code</th>
                  <th style={th}>Intacct Code</th>
                  <th style={th}>Match By</th>
                  <th style={th}>Action</th>
                </tr>
              </thead>
              <tbody>
                {rows.length === 0 && (
                  <tr><td colSpan={6} style={{ ...td, color: 'var(--muted)', textAlign: 'center', padding: 24 }}>No people in this view.</td></tr>
                )}
                {rows.map(r => (
                  <tr key={r.employeeId}>
                    <td style={td}>
                      {r.action === 'update' && (
                        <input type="checkbox" aria-label={`Update ${r.name}`} checked={!!picked[r.employeeId]} onChange={() => toggle(r)} />
                      )}
                    </td>
                    <td style={td}>
                      <span style={{ fontWeight: 600 }}>{r.name}</span>
                      <span style={sub}>{[r.workEmail, r.companyName].filter(Boolean).join(' - ')}</span>
                    </td>
                    <td style={{ ...td, fontFamily: 'ui-monospace,monospace' }}>{r.currentCode || <span style={{ color: 'var(--muted)' }}>None</span>}</td>
                    <td style={td}>
                      {r.intacctCode ? (
                        <>
                          <span style={{ fontFamily: 'ui-monospace,monospace' }}>{r.intacctCode}</span>
                          <span style={sub}>{[r.intacctName, r.intacctStatus, r.intacctLocation].filter(Boolean).join(' - ')}</span>
                        </>
                      ) : <span style={{ color: 'var(--muted)' }}>-</span>}
                    </td>
                    <td style={td}>{MATCH_LABEL[r.matchBy] || '-'}</td>
                    <td style={td}>
                      <Chip action={r.action} />
                      {r.action === 'update' && r.replacesNexusCode && <span style={sub}>Replaces {r.currentCode}, set in Nexus</span>}
                      {r.reason && r.action !== 'update' && <span style={sub}>{r.reason}</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {result?.skipped?.length > 0 && (
            <div style={{ marginTop: 12, fontSize: 13 }}>
              <div style={{ fontWeight: 700, marginBottom: 4 }}>Not Changed</div>
              <ul style={{ margin: 0, paddingLeft: 18, color: 'var(--muted)' }}>
                {result.skipped.map(s => <li key={s.employeeId}>{s.name || s.employeeId}: {s.reason}</li>)}
              </ul>
            </div>
          )}

          {data.notInNexus?.length > 0 && (
            <details style={{ marginTop: 12, fontSize: 13 }}>
              <summary style={{ cursor: 'pointer', fontWeight: 600 }}>In Intacct, Not Matched in Nexus ({data.notInNexus.length})</summary>
              <ul style={{ margin: '6px 0 0', paddingLeft: 18, color: 'var(--muted)' }}>
                {data.notInNexus.map(n => <li key={n.employeeId}>{n.employeeId} - {[n.name, n.email, n.status].filter(Boolean).join(' - ')}</li>)}
              </ul>
            </details>
          )}
        </>
      )}

      <div style={{ marginTop: 18, paddingTop: 14, borderTop: '1px solid var(--line)' }}>
        <IntacctNightlySync toastOk={toastOk} toastErr={toastErr} />
      </div>
    </>
  );
  if (inline) return <div>{body}</div>;
  return (
    <Modal title="Sync Employee Codes From Intacct" onClose={onClose} footer={footer} minHeight="60vh">
      {body}
    </Modal>
  );
}
