import { useEffect, useState } from 'react';
import { api } from '../api';
import { COUNTRIES, countryName } from '../lib/countries';
import { useDraft } from '../lib/useDraft';
import { useGroupDirty } from '../lib/groupDirty';
import { SkeletonBlocks } from './AsyncState';
import { SettingRow } from './settings/SettingsUI';
import SaveRow from './SaveRow';
import { WantedDocsList, namedDocs } from './hiring/WantedDocs';

// Settings > Hiring & Onboarding > Documents We Need From Them (12/22/2026):
// the list a new offer starts from, one per country. Whoever makes the offer
// still changes it for that person; an offer already made keeps its own.
export default function DocumentsWantedSettings({ toastOk, toastErr }) {
  const [saved, setSaved] = useState(null);          // { lists, canEdit }
  const [err, setErr] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let on = true;
    api.documentsWanted().then(d => on && setSaved(d)).catch(e => on && setErr(e?.message || 'Could not load the document lists.'));
    return () => { on = false; };
  }, [attempt]);
  if (err) {
    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 13, color: 'hsl(var(--color-red))', padding: '12px 18px' }}>
        <span style={{ flex: 1 }}>{err}</span>
        <button className="secondary-btn" onClick={() => { setErr(''); setAttempt(n => n + 1); }}>Retry</button>
      </div>
    );
  }
  if (!saved) return <SkeletonBlocks count={2} height={56} borderRadius={10} />;
  return <Lists saved={saved} onSaved={setSaved} toastOk={toastOk} toastErr={toastErr} />;
}

function Lists({ saved, onSaved, toastOk, toastErr }) {
  const { draft, patch, dirty, reset } = useDraft(saved.lists || {});
  const [busy, setBusy] = useState(false);
  useGroupDirty(dirty);
  const can = saved.canEdit;
  const save = async () => {
    setBusy(true);
    try {
      onSaved(await api.documentsWantedSave(Object.fromEntries(Object.entries(draft).map(([k, rows]) => [k, namedDocs(rows)]))));
      toastOk?.('Document lists saved. New offers start from them.');
    } catch (e) { toastErr?.(e?.message || 'Could not save the document lists.'); }
    setBusy(false);
  };
  return (
    <div data-testid="documents-wanted-settings">
      {Object.entries(draft).map(([code, rows]) => (
        <SettingRow key={code} title={countryName(code)} desc={`What a hire who works in ${countryName(code)} uploads before signing their hiring packet.`}>
          <WantedDocsList rows={rows} disabled={busy || !can} onChange={next => patch({ [code]: next })} />
        </SettingRow>
      ))}
      <SettingRow htmlFor="dw-country" title="Another Country" desc="A country with no list asks for nothing until the person making the offer adds it."
        control={(
          <select id="dw-country" className="form-input" value="" disabled={busy || !can} onChange={e => patch({ [e.target.value]: [] })}>
            <option value="">Add a country...</option>
            {COUNTRIES.filter(c => !draft[c.code]).map(c => <option key={c.code} value={c.code}>{c.name}</option>)}
          </select>
        )} />
      {can ? <SaveRow dirty={dirty} busy={busy} onSave={save} onDiscard={reset} style={{ margin: '0 18px 14px' }} />
        : <div style={{ fontSize: 12, color: 'var(--muted)', padding: '0 18px 14px' }}>HR for every company changes these lists.</div>}
    </div>
  );
}
