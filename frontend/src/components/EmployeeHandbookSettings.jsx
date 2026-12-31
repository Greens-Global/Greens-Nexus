import { useState, useEffect, useRef } from 'react';
import { api } from '../api';
import { useGroupDirty } from '../lib/groupDirty';
import { SkeletonBlocks } from './AsyncState';
import { SettingRow } from './settings/SettingsUI';
import SaveRow from './SaveRow';
import { dialog } from '../ui/dialog';
import { goKb, readAsDataUrl } from '../kb/lib';

// Settings > Hiring & Onboarding > Employee Handbook (Neil, 12/02/2026): the
// handbook's FOLDER, never a file - a file keeps being the old handbook after a
// new one is issued. Its Egnyte path lists the files inside My Documents; a
// share link opens Egnyte in a new tab. Who sees it, and whether Nexus can
// open the folder, are the server's rules (employee_handbook.py).
// The handbook kept in Nexus itself (Pranshu, 12/31/2026). Its text comes in
// once, from a file HR holds (Word, PDF, or the prepared one) - never from the
// code, which is not private. A later file comes in through the editor's Import.
function NexusHandbook({ toastErr }) {
  const [book, setBook] = useState(null);
  const [err, setErr] = useState(false);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef(null);
  const load = () => { setErr(false); api.kbHandbook().then(setBook).catch(() => setErr(true)); };
  useEffect(load, []);
  const pick = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setBusy(true);
    try {
      const { readHandbookFile } = await import('../kb/handbook/importHandbook');
      const uploadImage = async (bytes, type) => {
        try { return (await api.kbUploadMedia(await readAsDataUrl(new Blob([bytes], { type })), 'pages')).url; } catch { return ''; }   // counted, and said below
      };
      const { title, summary, blocks, warnings } = await readHandbookFile(file, { uploadImage });
      await api.kbLoadHandbook({ title, summary, blocks });
      await dialog.alert(['Nobody else sees it until it is saved and approved.', ...warnings].join(' '), { title: 'Handbook Loaded' });   // a toast would go with this screen
      goKb('page', book.id);
    } catch (x) { toastErr?.(x?.message || 'Could not load the handbook.'); }
    setBusy(false);
  };
  if (err) return <SettingRow title="Handbook in Nexus" desc="Could not load it."><button type="button" className="secondary-btn" onClick={load}>Retry</button></SettingRow>;
  if (!book?.can_edit) return null;
  const live = book.status === 'approved';
  const state = !book.exists ? 'Nothing is loaded yet.' : live ? `Employees read version ${book.version}.` : 'Loaded, not published yet.';
  const waiting = book.revision_status === 'in_review' ? ' A change is waiting for a Super Administrator to approve it.' : '';
  return (
    <SettingRow title="Handbook in Nexus"
      desc={`${state}${waiting} HR writes it and a Super Administrator approves it. Save changes the words. Save and Get Acknowledged also asks every California employee to sign.${live ? ' For a new Word file or PDF, open it, click Edit, then File > Import a File.' : ''}`}>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
        <input ref={fileRef} type="file" accept=".docx,.pdf,.json" hidden aria-label="Handbook file" onChange={pick} />
        {!live && !book.revision_status && <button type="button" className="secondary-btn" disabled={busy} onClick={() => fileRef.current?.click()}>{busy ? 'Loading...' : book.exists ? 'Load Another File' : 'Load From a File'}</button>}
        {live && <button type="button" className="secondary-btn" onClick={() => goKb('signatures', book.id)}>Who Signed</button>}
        {book.exists && <button type="button" className="secondary-btn" onClick={() => goKb('page', book.id)}>Open</button>}
      </div>
    </SettingRow>
  );
}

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
      <NexusHandbook toastErr={toastErr} />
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
