import { useState, useEffect } from 'react';
import { api } from '../api';
import { useGroupDirty } from '../lib/groupDirty';
import { SkeletonBlocks } from './AsyncState';
import { SettingRow } from './settings/SettingsUI';
import SaveRow from './SaveRow';

// Settings > Hiring & Onboarding > Employee Handbook (Neil, 12/02/2026): the
// one link California employees open from Workday > My Documents. The FOLDER's
// link, never a file's - a file link keeps opening the old handbook after a
// new one is issued. Who sees it is the server's rule (employee_handbook.py).
export default function EmployeeHandbookSettings({ toastOk, toastErr }) {
  const [saved, setSaved] = useState(null);   // { url, canEdit }
  const [url, setUrl] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let on = true;
    api.employeeHandbook()
      .then((d) => { if (on) { setSaved(d); setUrl(d?.url || ''); } })
      .catch((e) => { if (on) setErr(e?.message || 'Could not load the Employee Handbook link.'); });
    return () => { on = false; };
  }, [attempt]);
  const dirty = !!saved && url.trim() !== (saved.url || '');
  useGroupDirty(dirty);

  const save = async () => {
    setBusy(true);
    try {
      const d = await api.employeeHandbookSave(url.trim());
      setSaved(d);
      setUrl(d?.url || '');
      toastOk?.(d?.url ? 'Employee Handbook link saved.' : 'Employee Handbook link removed.');
    } catch (e) { toastErr?.(e?.message || 'Could not save the Employee Handbook link.'); }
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
    <div data-testid="employee-handbook-settings">
      <SettingRow htmlFor="employee-handbook-url" title="Handbook Link"
        desc="The link to the handbook's folder, not to one file, so a new handbook shows up by itself. California employees see it as Employee Handbook in Workday > My Documents; contractors, and employees in any other state or country, do not. Leave it empty to show nothing.">
        <input id="employee-handbook-url" className="form-input" type="url" inputMode="url" placeholder="https://" style={{ width: '100%' }}
          value={url} disabled={busy || !saved.canEdit} onChange={(e) => setUrl(e.target.value)} />
        {!saved.canEdit && <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 6 }}>HR for every company changes this link.</div>}
      </SettingRow>
      {saved.canEdit && <SaveRow dirty={dirty} busy={busy} onSave={save} onDiscard={() => setUrl(saved.url || '')} style={{ margin: '0 18px 14px' }} />}
    </div>
  );
}
