import { useState, useEffect } from 'react';
import { api } from '../api';
import { useGroupDirty } from '../lib/groupDirty';
import { SkeletonBlocks } from './AsyncState';
import { SettingRow } from './settings/SettingsUI';
import SaveRow from './SaveRow';

// Settings > Hiring & Onboarding > Employee Handbook (Neil, 12/02/2026): the
// handbook's FOLDER, never a file - a file keeps being the old handbook after a
// new one is issued. Its Egnyte path lists the files inside My Documents; a
// share link opens Egnyte in a new tab. Who sees it, and whether Nexus can
// open the folder, are the server's rules (employee_handbook.py).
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
      toastOk?.(d?.url ? 'Employee Handbook folder saved.' : 'Employee Handbook removed.');
    } catch (e) { toastErr?.(e?.message || 'Could not save the Employee Handbook folder.'); }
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
      <SettingRow htmlFor="employee-handbook-url" title="Handbook Folder"
        desc="The handbook's folder in Egnyte, not one file, so a new handbook shows up by itself. Paste the folder's Egnyte path (it starts with /Shared) or its address from the Egnyte web app, and its files are listed in Workday > My Documents and open inside Nexus. A share link (https://) works too, but opens Egnyte in a new tab. Only California employees see it; contractors, and employees in any other state or country, do not. Leave it empty to show nothing.">
        <input id="employee-handbook-url" className="form-input" type="text" placeholder="/Shared/..." style={{ width: '100%' }}
          value={url} disabled={busy || !saved.canEdit} onChange={(e) => setUrl(e.target.value)} />
        {!saved.canEdit && <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 6 }}>HR for every company changes this link.</div>}
      </SettingRow>
      {saved.canEdit && <SaveRow dirty={dirty} busy={busy} onSave={save} onDiscard={() => setUrl(saved.url || '')} style={{ margin: '0 18px 14px' }} />}
    </div>
  );
}
