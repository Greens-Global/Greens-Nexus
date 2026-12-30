// The subs who worked on a property's construction jobs, under its Vendors in
// Asset Management (Neil, 12/04/2026, construction plan
// https://claude.ai/artifact/42b1pfYfdYoDoRzycPSDBX). READ ONLY: one row per
// Intacct vendor - its trades, the jobs here it was on and its papers' state
// (vendor_compliance's one rule, on the server). It reads
// GET /construction/properties/{id}/subs, which counts only jobs the caller
// may read and answers 404 for a property they may not see - both read as
// nothing here. The papers are kept on the job's Subs tab or the vendor's
// Compliance tab in Accounting, never on this list; a job name opens the job.
//
// The look (11/17 rule): a heading, hairline rows, the state as colored words.
import { useEffect, useState } from 'react';
import { api } from '../api';
import { PAPERS } from '../construction/ui';

// The four states in Construction's own words (construction/ui.js PAPERS -
// the job's Subs tab says them the same way); Papers Current stays quiet here.
const STATE = { ...PAPERS, ok: [PAPERS.ok[0], 'var(--text-secondary)'] };
const openJob = (id) => window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'ops', sub: `project:${id}` } }));
const link = { background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'var(--accent-primary)', fontSize: 13, fontFamily: 'inherit' };

export default function PropertySubs({ propertyId }) {
  const [state, setState] = useState({ id: null, subs: [] });
  useEffect(() => {
    let live = true;
    if (!propertyId) return undefined;
    Promise.resolve().then(() => api.getPropertySubs(propertyId))
      .then((d) => { if (live) setState({ id: propertyId, subs: d?.subs || [] }); })
      .catch(() => { if (live) setState({ id: propertyId, subs: [] }); });
    return () => { live = false; };
  }, [propertyId]);
  const subs = state.id === propertyId ? state.subs : [];
  if (!subs.length) return null;
  return (
    <section aria-label="Subs from construction jobs" data-property-subs="" style={{ margin: '24px 0 0' }}>
      <h3 style={{ margin: 0, fontSize: 15, fontWeight: 600, color: 'var(--text-primary)' }}>Subs From Construction Jobs</h3>
      <div style={{ fontSize: 13, color: 'var(--text-secondary)', margin: '2px 0 6px' }}>
        Read only - their papers are kept on the job&apos;s Subs tab or the vendor&apos;s Compliance tab in Accounting.
      </div>
      {subs.map((s) => {
        const [words, color] = STATE[s.compliance?.state] || STATE.ok;
        return (
          <div key={s.vendorId} data-property-sub={s.vendorId} style={{ padding: '8px 0', borderTop: '1px solid var(--border-color)', fontSize: 13 }}>
            <div style={{ display: 'flex', gap: 10, alignItems: 'baseline', flexWrap: 'wrap' }}>
              <b style={{ color: 'var(--text-primary)' }}>{s.name}</b>
              {s.trades?.length > 0 && <span style={{ color: 'var(--text-secondary)' }}>{s.trades.join(', ')}</span>}
              <span title={(s.compliance?.issues || []).join(' ') || undefined}
                style={{ marginLeft: 'auto', color, fontWeight: color === 'var(--text-secondary)' ? 400 : 600 }}>{words}</span>
            </div>
            <div style={{ color: 'var(--text-secondary)', marginTop: 2 }}>
              {(s.jobs || []).map((j, i) => (
                <span key={`${j.id}-${i}`}>
                  {i > 0 && ' · '}
                  {j.onJob ? 'On ' : 'Was on '}
                  <button type="button" style={link} onClick={() => openJob(j.id)}>{j.name || 'a job'}</button>
                </span>
              ))}
            </div>
            {(s.compliance?.issues || []).length > 0 && s.compliance.state !== 'ok' && (
              <div style={{ color: 'var(--text-secondary)', marginTop: 2 }}>{s.compliance.issues.join(' ')}</div>
            )}
          </div>
        );
      })}
    </section>
  );
}
