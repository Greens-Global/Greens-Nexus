import { useState, useEffect } from 'react';
import { api } from '../api';
import { SkeletonBlocks } from './AsyncState';
import { SettingRow } from './settings/SettingsUI';
import { PersonSelect, usePeople } from '../tasks/components';

// Settings > Hiring & Onboarding > Offboarding Handover (12/05/2026, the
// integration pass): who a leaver's open work goes to when the Offboard form
// names nobody and they have no supervisor. It was one address written in the
// code; that address is still the default, shown here by name, until someone
// picks another person. A picker saves on change (Settings saves one way).
// The rule - the person named, else the supervisor, else this backstop - is
// the server's (routers/task_projects.py resolve_handover_target).
export default function OffboardHandoverSettings({ toastOk, toastErr }) {
  const [saved, setSaved] = useState(null);   // { email, effective, effectiveName, isDefault, canEdit }
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const people = usePeople();
  useEffect(() => {
    let on = true;
    api.offboardHandover()
      .then((d) => { if (on) setSaved(d); })
      .catch((e) => { if (on) setErr(e?.message || 'Could not load who takes over a leaver\'s work.'); });
    return () => { on = false; };
  }, [attempt]);

  const pick = async (email) => {
    if ((email || '') === (saved?.email || '')) return;
    setBusy(true);
    try {
      const d = await api.offboardHandoverSave(email || '');
      setSaved(d);
      toastOk?.(d?.email ? `${d.effectiveName} now takes over a leaver's work when nobody else is named.` : 'Back to the default.');
    } catch (e) { toastErr?.(e?.message || 'Could not save that.'); }
    setBusy(false);
  };

  if (err) {
    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 13, color: 'hsl(var(--color-red))', padding: '12px 18px' }}>
        <span style={{ flex: 1 }}>{err}</span>
        <button className="secondary-btn" onClick={() => { setErr(''); setAttempt((n) => n + 1); }}>Retry</button>
      </div>
    );
  }
  if (!saved) return <SkeletonBlocks count={1} height={56} borderRadius={10} />;
  return (
    <div data-testid="offboard-handover-settings">
      <SettingRow title="Who Takes Over"
        desc="When someone is offboarded, their open tasks go to the person named on the Offboard form, else to their supervisor. This is who takes them when neither is there, so no work is left on an account that no longer signs in.">
        <div style={{ maxWidth: 360 }}>
          <PersonSelect value={saved.email || null} onChange={(v) => pick(v || '')} people={people} disabled={busy || !saved.canEdit}
            noneLabel={`The Default (${saved.isDefault ? saved.effectiveName : 'the organization\'s own'})`}
            placeholder={`The Default (${saved.effectiveName})`} ariaLabel="Who takes over a leaver's work" />
        </div>
        {!saved.canEdit && <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 6 }}>HR for every company changes this.</div>}
      </SettingRow>
    </div>
  );
}
