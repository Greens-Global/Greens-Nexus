// The property's new size, offered at close out (Neil, 12/04/2026, plan
// https://claude.ai/artifact/42b1pfYfdYoDoRzycPSDBX, item 9). A closed-out
// project with units or square feet of its own offers them to its property
// in Asset Management - one quiet line under the stage offer, to a job
// manager who may edit Asset Management (the server decides). The figures
// are a suggestion the person can change before Save ("1,204 plus the job's
// 108"): a job can be the whole building or an addition. Save goes through
// Asset Management's own save as that person, with an Activity Log line its
// Undo works on; Not Now is kept on the job. Nothing changes by itself.
import { useEffect, useState } from 'react';
import { api } from '../../api';
import { dialog } from '../../ui/dialog';

const btn = {
  background: 'none', border: 'none', padding: 0, cursor: 'pointer', fontFamily: 'inherit', fontSize: 13,
  fontWeight: 600, color: 'var(--wk-brand-ink, #2b45e1)',
};
const PARTS = [['units', 'Units', 'units'], ['squareFeet', 'Square Feet', 'square_feet']];
const n = (v) => Number(v || 0).toLocaleString('en-US');
const whole = (s) => { const x = Number(String(s).replace(/[,\s]/g, '')); return Number.isInteger(x) && x >= 0 ? x : null; };

export default function FactsOffer({ jobId, closedOut = false }) {
  const [offer, setOffer] = useState(null);
  const [vals, setVals] = useState({});
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState('');
  useEffect(() => {
    let live = true;
    setDone('');
    if (!closedOut) { setOffer(null); return undefined; }
    api.getJobPropertyFacts(jobId).then((r) => {
      if (!live) return;
      const o = r?.offer || null;
      setOffer(o);
      setVals(Object.fromEntries(PARTS.filter(([k]) => o?.[k]).map(([k]) => [k, n(o[k].suggest)])));
    }).catch(() => { if (live) setOffer(null); });
    return () => { live = false; };
  }, [jobId, closedOut]);

  const decide = async (action) => {
    const body = { action };
    if (action === 'save') {
      for (const [k, label, field] of PARTS) {
        if (!offer[k]) continue;
        const v = whole(vals[k]);
        if (v == null) { dialog.alert(`${label} is a whole number.`); return; }
        body[field] = v;
      }
    }
    setBusy(true);
    try {
      await api.decideJobPropertyFacts(jobId, body);
      if (action === 'save') setDone(`${offer.propertyName || 'The property'} is updated in Asset Management.`);
      setOffer(null);
    } catch (e) {
      dialog.alert(e?.message || 'Could not change the property.');
    } finally { setBusy(false); }
  };

  if (done) return <div data-facts-offer="" role="status" style={{ fontSize: 13, color: 'var(--text-secondary)' }}>{done}</div>;
  if (!offer) return null;
  return (
    <div data-facts-offer="" style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 13, color: 'var(--text-secondary)' }}>
      <span>Update {offer.propertyName || 'the property'} in Asset Management with what this job built?</span>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: '6px 18px' }}>
        {PARTS.filter(([k]) => offer[k]).map(([k, label]) => (
          <label key={k} style={{ display: 'inline-flex', alignItems: 'baseline', gap: 6 }}>
            {label} {n(offer[k].now)} to
            <input className="form-input" aria-label={label} inputMode="numeric" value={vals[k] ?? ''}
              onChange={(e) => setVals((x) => ({ ...x, [k]: e.target.value }))}
              style={{ width: 110, padding: '3px 8px', fontSize: 13 }} />
            <span style={{ fontSize: 12 }}>({offer[k].how})</span>
          </label>
        ))}
      </div>
      <div style={{ display: 'flex', gap: 14 }}>
        <button type="button" style={btn} disabled={busy} onClick={() => decide('save')}>Save to the Property</button>
        <button type="button" style={{ ...btn, color: 'var(--text-secondary)', fontWeight: 500 }} disabled={busy} onClick={() => decide('decline')}>Not Now</button>
      </div>
    </div>
  );
}
