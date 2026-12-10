// A person's wired Egnyte folder, as a drop-in panel for the HR person card.
//
// Resolution happens server-side through the wiring registry (slot
// people.person-folder): template -> real-folder name matching -> per-person
// override. This panel renders the outcome AND gives HR the two person-level
// acts as plain buttons - no Wiring tab, no placeholders (Visesh, Aug 10:
// "too hard for a normal HR user"):
//   - Create Folder: provisions the standard set (the person folder and its
//     six subfolders, people.person-subfolders) under the wired location.
//   - Choose Existing Folder: a visual picker; the choice is stored as this
//     person's override, and My Documents follows it automatically.
//
// HR-only by construction: the backend endpoints carry the hr module grant,
// and this folder includes the Confidential subfolder - the employee-facing
// counterpart (My HR) shows this SAME folder with Confidential-named
// subfolders filtered out (people.my-documents-excluded-subfolder-names).
import { useCallback, useEffect, useState } from 'react';
import { FolderPlus, FolderSearch, FolderX, HardDrive } from 'lucide-react';
import { api } from '../api';
import { useRole } from '../contexts/RoleContext';
import EgnyteFolderBrowser from './EgnyteFolderBrowser';
import FolderPickModal from './EgnyteFolderPick';
import { BODY, CARD, HEADING, Loading, Notice, OpenInEgnyte } from './ui';
import { Spinner } from '../components/AsyncState';

export default function EgnytePersonFolder({ email, personName = '' }) {
  const { can } = useRole();
  // Mirrors require_level(2) on the Egnyte write routes.
  const canWrite = can('supervisor');
  const [state, setState] = useState({ loading: true });
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(() => {
    setState({ loading: true });
    api.egnytePersonDocs(email)
      .then(d => setState({ loading: false, ...d }))
      .catch(err => setState({ loading: false, error: err?.message || 'Could not resolve the Egnyte folder.', status: err?.status }));
  }, [email]);
  useEffect(load, [load]);

  const provision = async () => {
    setBusy(true);
    setError('');
    try { setState({ loading: false, ...(await api.egnytePersonProvision(email)) }); }
    catch (e) { setError(e?.message || 'Could not create the folder.'); }
    finally { setBusy(false); }
  };

  const point = async (path) => {
    setPicking(false);
    if (!path) return;
    setBusy(true);
    setError('');
    try { setState({ loading: false, ...(await api.egnytePersonPoint(email, path)) }); }
    catch (e) { setError(e?.message || 'Could not save that folder.'); }
    finally { setBusy(false); }
  };

  if (state.loading) return <Loading label="Finding the Egnyte folder…" />;

  // 503 = Egnyte not connected on this environment - say so in one line, so
  // the Documents tab does not look empty for no reason (Neil, Oct 22 23:48).
  if (state.status === 503) return <Notice tone="warn">Egnyte is not connected here - files cannot be listed or filed right now.</Notice>;

  if (state.error) {
    return (
      <div style={{ ...CARD, padding: 14 }}>
        <div style={{ ...BODY, fontSize: 13 }}>{state.error}</div>
      </div>
    );
  }

  const pickerModal = picking && (
    <FolderPickModal
      title={`Folder for ${personName || email}`}
      hint='Browse to the folder where this person&apos;s documents live - or paste its path or Egnyte link - then press "Use This Folder".'
      onPick={point}
      onClose={() => setPicking(false)}
    />
  );

  if (state.missing) {
    return (
      <div style={{ ...CARD, padding: 16, display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 10 }}>
        <div style={{ ...HEADING, fontSize: 13, display: 'flex', alignItems: 'center', gap: 8 }}>
          <FolderX size={16} /> No Egnyte Folder Yet
        </div>
        <div style={{ ...BODY, fontSize: 13 }}>
          {personName || email} has no documents folder in Egnyte yet. Create one in the standard
          location, or choose a folder that already exists.
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <button type="button" className="primary-btn" disabled={busy} onClick={provision} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            {busy ? <Spinner size={13} /> : <FolderPlus size={13} />} Create Folder
          </button>
          <button type="button" className="secondary-btn" disabled={busy} onClick={() => setPicking(true)} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <FolderSearch size={13} /> Choose Existing Folder
          </button>
        </div>
        <div style={{ ...BODY, fontSize: 12, color: 'var(--wk-faint)' }}>
          Create Folder makes the person folder with its six folders inside: Employment Documents, Paystubs &amp; Compensation, Timesheets &amp; Attendance, Performance Reviews, Training &amp; Certificates and Internal &amp; Confidential.
        </div>
        {error && <Notice tone="error" onDismiss={() => setError('')}>{error}</Notice>}
        {pickerModal}
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <div style={{ ...BODY, fontSize: 12, display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <HardDrive size={13} style={{ flexShrink: 0 }} />
          <span style={{ fontFamily: 'ui-monospace, monospace', fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{state.folder}</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          <button type="button" className="secondary-btn" disabled={busy} onClick={() => setPicking(true)} title="Point this person at a different Egnyte folder" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <FolderSearch size={13} /> Change
          </button>
          <OpenInEgnyte url={state.webUrl} label="Open in Egnyte" />
        </div>
      </div>
      {error && <Notice tone="error" onDismiss={() => setError('')}>{error}</Notice>}
      <EgnyteFolderBrowser initialPath={state.folder} rootPath={state.folder} canWrite={canWrite} rootLabel={personName || 'Person folder'} />
      {pickerModal}
    </div>
  );
}
