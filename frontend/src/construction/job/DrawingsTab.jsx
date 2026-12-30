// Drawings, the current set (Round Two item 9, Neil, 11/06/2026 - register
// only, no pins): every sheet on the Project with its revision, Current or
// Superseded. A new revision of a sheet number supersedes the one before
// (kept, shown under Show Superseded) and the server bells the crew and the
// managers. The file goes up like every job file (lib/upload.js, the private
// construction-media bucket) and the Egnyte sweep files it under the job's
// Drawings folder; once there, a PDF opens in PDF Tools.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Plus, Upload, X } from 'lucide-react';
import { api } from '../../api';
import { ErrorBanner, SkeletonBlocks } from '../../components/AsyncState';
import { StatusLabel } from '../StateWord';
import NewButton from '../../components/NewButton';
import HoldButton, { HOLD_RECORD_MS } from '../../ui/HoldButton';
import { DateField, Modal } from '../../tasks/components';
import { formatDate } from '../../lib/datetime';
import { isPdfName, openEgnyteInPdfTools } from '../../lib/pdfToolsHandoff';
import { CARD, TONE } from '../ui';
import '../construction.css';
import { sheetFromFileName, useLoad } from '../lib/job';
import LoadingButton from '../../ui/LoadingButton';
import { filesFromPaste, uploadConstructionMedia, validate } from '../lib/upload';

const DISCIPLINES = ['Architectural', 'Structural', 'Civil', 'Mechanical', 'Electrical', 'Plumbing', 'Fire Protection', 'Landscape', 'Other'];
const quiet = { fontSize: 13, color: 'var(--text-secondary)' };

function DrawingSheet({ project, base, onClose, onSaved }) {
  const [f, setF] = useState({ sheet: base?.sheetNumber || '', title: base?.title || '', discipline: base?.discipline || '', revision: '', revisionOn: '' });
  const [file, setFile] = useState(null);
  const [over, setOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const inputRef = useRef(null);
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e?.target ? e.target.value : (e || '') }));
  const take = useCallback((files) => {
    const one = Array.from(files || [])[0];
    if (!one) return;
    const why = validate(one, 'drawing');
    setError(why);
    if (!why) setFile(one);
  }, []);
  // Ctrl+V anywhere in the sheet but a text box (the house upload rule).
  useEffect(() => {
    const onPaste = (e) => {
      const t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      const files = filesFromPaste(e);
      if (files.length) { e.preventDefault(); take(files); }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [take]);
  const dirty = !!(file || f.revision || (!base && (f.sheet || f.title)));
  const save = async () => {
    if (busy) return;
    if (!f.sheet.trim() || !f.revision.trim() || !file) { setError('Give the sheet number, the revision and the file.'); return; }
    setBusy(true); setError('');
    const { payload, error: upErr } = await uploadConstructionMedia(file, { projectId: project.id, kind: 'drawing' });
    if (upErr) { setError(upErr); setBusy(false); return; }
    try {
      await api.addJobDrawing(project.id, { sheet_number: f.sheet, title: f.title, discipline: f.discipline, revision: f.revision, revision_on: f.revisionOn, file: payload });
      setBusy(false);
      onSaved();
    } catch (err) { setError(err?.message || 'Could not add that sheet.'); setBusy(false); }
  };
  const input = (k, label, ph = '', extra = {}) => (
    <label className="form-label cj-label" style={{ margin: 0 }}>{label}<input className="form-input" value={f[k]} onChange={set(k)} placeholder={ph} {...extra} /></label>
  );
  return (
    <Modal title={base ? `New Revision of ${base.sheetNumber}` : 'Add Sheet'} onClose={onClose} width={640} isDirty={dirty} onSave={save}>
      <form onSubmit={(e) => { e.preventDefault(); save(); }} aria-label={base ? 'New Revision' : 'Add Sheet'} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {base && <div style={quiet}>Now current: Rev {base.revision}{base.revisionOn ? ` of ${formatDate(base.revisionOn, base.revisionOn)}` : ''}. It is kept as Superseded and the crew and managers are told.</div>}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 10 }}>
          {input('sheet', 'Sheet Number', 'e.g. A-201', { readOnly: !!base })}
          {input('revision', 'Revision', 'e.g. 3')}
          <div><span className="form-label cj-label" style={{ display: 'block' }}>Revision Date</span><DateField value={f.revisionOn} onChange={set('revisionOn')} title="Revision Date" /></div>
          <label className="form-label cj-label" style={{ margin: 0 }}>Discipline
            <select className="form-input" value={f.discipline} onChange={set('discipline')}>
              <option value="">Not Set</option>
              {DISCIPLINES.map((d) => <option key={d} value={d}>{d}</option>)}
            </select>
          </label>
        </div>
        {input('title', 'Title', 'e.g. First Floor Plan')}
        <div onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
          onDrop={(e) => { e.preventDefault(); setOver(false); take(e.dataTransfer?.files); }}
          style={{ border: `1px dashed ${over ? 'var(--color-primary, #16a34a)' : 'var(--border-color)'}`, borderRadius: 8, padding: 16, display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <button type="button" className="secondary-btn" onClick={() => inputRef.current?.click()}><Upload size={14} />Choose File</button>
          <input ref={inputRef} type="file" accept="application/pdf,image/png,image/jpeg" aria-label="Sheet File" style={{ display: 'none' }}
            onChange={(e) => { take(e.target.files); e.target.value = ''; }} />
          <span style={quiet}>{file ? <b style={{ color: 'var(--text-primary)' }}>{file.name}</b> : 'A PDF or a scan of the sheet. Drop it here, choose it, or press Ctrl+V to paste it.'}</span>
        </div>
        {error && <div role="alert" style={{ fontSize: 13, color: 'hsl(var(--color-red))' }}>{error}</div>}
        <div><LoadingButton type="submit" busy={busy} icon={<Plus size={14} />} busyLabel="Uploading…" doneLabel="Added">{base ? 'Add Revision' : 'Add Sheet'}</LoadingButton></div>
      </form>
    </Modal>
  );
}

// Add Sheets (12/29/2026): a drawing set arrives as many files, and one form
// per sheet meant sixty forms for sixty sheets. Every file chosen, dropped or
// pasted becomes one row - its sheet number, title and revision read from the
// file's name, each still the person's to change - and one press adds them
// all, counted as they go. A row that did not go stays, with the reason.
let rowSeq = 0;
function AddSheets({ project, onClose, onSaved, onAdded }) {
  const [rows, setRows] = useState([]);          // [{ key, file, sheet, revision, title }]
  const [all, setAll] = useState({ revision: '', revisionOn: '', discipline: '' });
  const [over, setOver] = useState(false);
  const [going, setGoing] = useState(null);      // { at, of } while the sheets go up
  const [error, setError] = useState('');
  const [failed, setFailed] = useState({});      // row key -> why it did not go
  const inputRef = useRef(null);
  const take = useCallback((files) => {
    const add = [];
    let bad = '';
    for (const f of Array.from(files || [])) {
      const why = validate(f, 'drawing');
      if (why) { bad = `${f.name || 'That file'}: ${why}`; continue; }
      rowSeq += 1;
      add.push({ key: `r${rowSeq}`, file: f, ...sheetFromFileName(f.name) });
    }
    setError(bad);
    if (add.length) setRows((x) => [...x, ...add]);
  }, []);
  // Ctrl+V anywhere in the sheet but a text box (the house upload rule).
  useEffect(() => {
    const onPaste = (e) => {
      const t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      const files = filesFromPaste(e);
      if (files.length) { e.preventDefault(); take(files); }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [take]);
  const patch = (key, p) => setRows((x) => x.map((r) => (r.key === key ? { ...r, ...p } : r)));
  const revOf = (r) => (r.revision || all.revision || '').trim();
  const missing = !rows.length ? 'Choose the sheets\' files.'
    : rows.some((r) => !r.sheet.trim()) ? 'Give every sheet its number.'
      : rows.some((r) => !revOf(r)) ? 'Give the revision - one for all, or on each sheet.' : '';
  const save = async () => {
    if (going || missing) return false;
    setError(''); setFailed({});
    const bad = {};
    const list = rows;
    let done = 0;
    for (let i = 0; i < list.length; i += 1) {
      const r = list[i];
      setGoing({ at: i + 1, of: list.length });
      const { payload, error: upErr } = await uploadConstructionMedia(r.file, { projectId: project.id, kind: 'drawing' });
      if (upErr) { bad[r.key] = upErr; continue; }
      try {
        await api.addJobDrawing(project.id, { sheet_number: r.sheet, title: r.title, discipline: all.discipline, revision: revOf(r), revision_on: all.revisionOn, file: payload });
        done += 1;
      } catch (err) { bad[r.key] = err?.message || 'Could not add that sheet.'; }
    }
    setGoing(null);
    setRows(list.filter((r) => bad[r.key]));
    setFailed(bad);
    if (done) onAdded?.();
    if (Object.keys(bad).length) throw new Error('Some sheets were not added.');
    return () => onSaved();
  };
  const left = Object.keys(failed).length;
  return (
    <Modal title="Add Sheets" onClose={onClose} width={860} isDirty={rows.length > 0} onSave={() => save().then((f) => f && f()).catch(() => {})}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, flexShrink: 0 }} data-add-sheets="">
        <div style={quiet}>Choose every file of the set at once. Each becomes a sheet, its number and title read from the file&apos;s name - change any that are wrong. A sheet number already on the job becomes its new revision.</div>
        <div onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
          onDrop={(e) => { e.preventDefault(); setOver(false); take(e.dataTransfer?.files); }}
          style={{ border: `1px dashed ${over ? 'var(--color-primary, #16a34a)' : 'var(--border-color)'}`, borderRadius: 8, padding: 16, display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <button type="button" className="secondary-btn" disabled={!!going} onClick={() => inputRef.current?.click()}><Upload size={14} />Choose Files</button>
          <input ref={inputRef} type="file" multiple accept="application/pdf,image/png,image/jpeg" aria-label="Sheet Files" style={{ display: 'none' }}
            onChange={(e) => { take(e.target.files); e.target.value = ''; }} />
          <span style={quiet}>PDFs or scans, one sheet each. Drop them here, choose them, or press Ctrl+V to paste one.</span>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 10 }}>
          <label className="form-label cj-label" style={{ margin: 0 }}>Revision for All<input className="form-input" value={all.revision} placeholder="e.g. 0" maxLength={20}
            onChange={(e) => setAll((x) => ({ ...x, revision: e.target.value }))} /></label>
          <div><span className="form-label cj-label" style={{ display: 'block' }}>Revision Date</span><DateField value={all.revisionOn} onChange={(v) => setAll((x) => ({ ...x, revisionOn: v || '' }))} title="Revision Date" /></div>
          <label className="form-label cj-label" style={{ margin: 0 }}>Discipline
            <select className="form-input" value={all.discipline} onChange={(e) => setAll((x) => ({ ...x, discipline: e.target.value }))}>
              <option value="">Not Set</option>
              {DISCIPLINES.map((d) => <option key={d} value={d}>{d}</option>)}
            </select>
          </label>
        </div>
        {rows.map((r) => (
          <div key={r.key} data-sheet-row={r.file.name} style={{ borderTop: '1px solid var(--border-color)', paddingTop: 10 }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(110px, 1fr) minmax(80px, .6fr) minmax(160px, 2fr) auto', gap: 8, alignItems: 'end' }}>
              <label className="form-label cj-label" style={{ margin: 0 }}>Sheet Number<input className="form-input" aria-label={`Sheet Number for ${r.file.name}`} value={r.sheet} maxLength={40} onChange={(e) => patch(r.key, { sheet: e.target.value })} /></label>
              <label className="form-label cj-label" style={{ margin: 0 }}>Revision<input className="form-input" aria-label={`Revision for ${r.file.name}`} value={r.revision} maxLength={20} placeholder={all.revision || ''} onChange={(e) => patch(r.key, { revision: e.target.value })} /></label>
              <label className="form-label cj-label" style={{ margin: 0 }}>Title<input className="form-input" aria-label={`Title for ${r.file.name}`} value={r.title} maxLength={200} onChange={(e) => patch(r.key, { title: e.target.value })} /></label>
              <button type="button" className="secondary-btn" aria-label={`Leave out ${r.file.name}`} disabled={!!going} style={{ padding: 9 }} onClick={() => setRows((x) => x.filter((y) => y.key !== r.key))}><X size={14} /></button>
            </div>
            <div style={{ ...quiet, fontSize: 12, marginTop: 2, overflowWrap: 'anywhere' }}>{r.file.name}</div>
            {failed[r.key] && <div role="alert" style={{ fontSize: 13, color: 'hsl(var(--color-red))' }}>{failed[r.key]}</div>}
          </div>
        ))}
        {error && <div role="alert" style={{ fontSize: 13, color: 'hsl(var(--color-red))' }}>{error}</div>}
        {left > 0 && !going && <div role="alert" style={{ fontSize: 13, color: 'hsl(var(--color-red))' }}>{left === 1 ? '1 sheet was not added - it is still listed above with the reason.' : `${left} sheets were not added - they are still listed above with the reason.`}</div>}
        {going && <div role="status" data-sheets-going="" style={{ fontSize: 13, fontWeight: 600, color: 'var(--wk-live-ink, var(--text-primary))' }}>Adding {going.at} of {going.of}…</div>}
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <LoadingButton onClick={save} disabled={!!missing} icon={<Plus size={14} />} busyLabel="Uploading…" doneLabel="Added">
            {rows.length > 1 ? `Add ${rows.length} Sheets` : 'Add Sheet'}
          </LoadingButton>
          {missing && rows.length > 0 && <span style={quiet}>{missing}</span>}
        </div>
      </div>
    </Modal>
  );
}

export default function DrawingsTab({ project }) {
  const { data, error, reload } = useLoad(() => api.getJobDrawings(project.id), project.id);
  const [showOld, setShowOld] = useState(false);
  const [sheet, setSheet] = useState(null);   // null closed, {} Add Sheet, a drawing = New Revision of it
  if (error) return <ErrorBanner message={error} onRetry={reload} />;
  if (!data) return <SkeletonBlocks count={2} height={56} borderRadius={8} />;
  const all = data.drawings || [];
  const current = all.filter((d) => d.status === 'current');
  const shown = (showOld ? all : current).slice()
    .sort((a, b) => a.sheetNumber.localeCompare(b.sheetNumber, undefined, { numeric: true }) || (a.status === 'current' ? -1 : 1));
  const old = all.length - current.length;
  return (
    <section style={CARD} aria-label="Drawings">
      <div className="cj-line">
        <div className="cj-say">
          {current.length === 0 ? <b>No sheets yet. </b> : <><b>{current.length} current sheet{current.length === 1 ? '' : 's'}</b>{old ? `, ${old} superseded` : ''}. </>}
          Build from the current sheet only - a new revision supersedes the one before and tells the crew and the managers.
        </div>
        {old > 0 && <button type="button" className="secondary-btn" aria-pressed={showOld} onClick={() => setShowOld((v) => !v)}>{showOld ? 'Hide Superseded' : 'Show Superseded'}</button>}
        {data.canEdit && <NewButton items={[{ key: 'sheet', label: 'Sheets' }]} onPick={() => setSheet({})} />}
      </div>
      {shown.map((d) => {
        const live = d.status === 'current';
        return (
          <div key={d.id} data-drawing={d.id} style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', padding: '9px 0', borderTop: '1px solid var(--border-color)', opacity: live ? 1 : 0.7 }}>
            <div style={{ flex: '1 1 240px', minWidth: 0 }}>
              <div style={{ fontSize: 14 }}><b>{d.sheetNumber}</b>{d.title ? ` · ${d.title}` : ''}</div>
              <div style={quiet}>{[`Rev ${d.revision}`, d.revisionOn ? formatDate(d.revisionOn, d.revisionOn) : '', d.discipline].filter(Boolean).join(' · ')}</div>
            </div>
            <StatusLabel size="sm" label={live ? 'Current' : 'Superseded'} color={live ? TONE.green : TONE.slate} />
            {d.fileUrl && <a href={d.fileUrl} target="_blank" rel="noopener noreferrer" className="secondary-btn" style={{ padding: '6px 10px', fontSize: 13 }}>Open File</a>}
            {d.egnytePath && isPdfName(d.egnytePath) && (
              <button type="button" className="secondary-btn" style={{ padding: '6px 10px', fontSize: 13 }}
                onClick={() => openEgnyteInPdfTools({ path: d.egnytePath, name: d.egnytePath.split('/').pop() })}>Open In PDF Tools</button>
            )}
            {data.canEdit && live && (
              <button type="button" className="secondary-btn" style={{ padding: '6px 10px', fontSize: 13 }} onClick={() => setSheet(d)}>New Revision</button>
            )}
            {data.canEdit && (
              <HoldButton label="Remove" ariaLabel={`Remove ${d.sheetNumber} Rev ${d.revision}`} doneLabel="Removed" holdMs={HOLD_RECORD_MS} size="sm"
                onConfirm={() => api.removeJobDrawing(d.id).then(reload)} fallbackMessage="Take this sheet off the register?" />
            )}
          </div>
        );
      })}
      {sheet && sheet.id && <DrawingSheet project={project} base={sheet} onClose={() => setSheet(null)} onSaved={() => { setSheet(null); reload(); }} />}
      {sheet && !sheet.id && <AddSheets project={project} onClose={() => setSheet(null)} onAdded={reload} onSaved={() => { setSheet(null); reload(); }} />}
    </section>
  );
}
