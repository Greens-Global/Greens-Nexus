// The Job's photo timeline (Neil, 11/03/2026, plan phase 3 "Photos That Stay
// With the Job"). Every photo the job has - the daily logs' (with their
// privacy: another person's draft never shows), the timeline's own, punch Done
// photos and attached Mark Ups - newest first, grouped by the jobsite's day,
// each with who took it, when and where. Filters: a tag, words in the spot or
// caption, one daily log. Pick two photos to make a Before and After pair
// (shown side by side here, in the photo report and the weekly report); Mark
// Up any photo (lib/markup.js - the ONE markup path; the board's "Attach to"
// brings the drawing back here as a new photo beside the original); pick
// photos and pairs for a Photo Report PDF. Add Photos works with no signal:
// the photos wait on the phone and the outbox sends them.
//
// 12/29/2026: adding photos counts them out loud ("3 of 15") and names each
// one that did not go; a photo opens in the shared sheet, where its caption,
// tags and spot are kept and where it can be removed (held) - by the person
// who added it within a day, or by a job manager who says why.
import { useEffect, useMemo, useRef, useState } from 'react';
import { Camera, Columns2, FileDown, PenLine, Search, Tag, MapPin } from 'lucide-react';
import { api } from '../../api';
import { useRole } from '../../contexts/RoleContext';
import { ErrorBanner, SkeletonBlocks } from '../../components/AsyncState';
import { StatusLabel } from '../StateWord';
import SyncState from '../../components/offline/SyncState';
import { DateField, Modal } from '../../tasks/components';
import LoadingButton from '../../ui/LoadingButton';
import HoldButton, { HOLD_RECORD_MS } from '../../ui/HoldButton';
import { dialog } from '../../ui/dialog';
import { formatDate, formatDateTime, formatTimeIn } from '../../lib/datetime';
import { useIsMobile } from '../../lib/useIsMobile';
import { listEntries } from '../../lib/offline/outbox';
import { CARD, TONE } from '../ui';
import Empty from '../Empty';
import { useLoad } from '../lib/job';
import { validate, filesFromPaste } from '../lib/upload';
import { addJobPhoto, loadTimeline } from '../constructionOffline';

const quiet = { fontSize: 13, color: 'var(--text-secondary)' };
const btn = { padding: '7px 12px', fontSize: 13, minHeight: 36 };
const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_BOX = { width: '100%', boxSizing: 'border-box', padding: '9px 13px', border: '1px solid var(--wk-line2)', borderRadius: 10, background: 'var(--card)', fontSize: 13 };
// A photo's date with no time (a Photo Date somebody gave) reads as the day alone.
const hasTime = (at) => String(at || '').includes('T');
const whenTaken = (p, tz) => (hasTime(p.takenAt) ? formatDateTime(p.takenAt, '', tz) : formatDate(p.takenAt, ''));
// A popup is open over the tab (the daily log, a photo, the shared dialog): a
// paste belongs to it, never to the timeline behind it.
const POPUP = '.modal-overlay, .nx-overlay, [role="dialog"][aria-modal="true"]';
const popupOpen = () => typeof document !== 'undefined'
  && [...document.querySelectorAll(POPUP)].some((el) => !el.closest('[inert], [hidden]'));

function Thumb({ p, picked, onPick, onOpen, pairRole, big, tz }) {
  return (
    <div data-photo={p.id} style={{ position: 'relative', borderRadius: 8, overflow: 'hidden', background: 'var(--mist, #eef1f5)',
      border: `2px solid ${picked ? 'var(--wk-brand, #2b45e1)' : 'transparent'}`, aspectRatio: '1 / 1' }}>
      <button type="button" onClick={() => onOpen(p)} aria-label={`Open the photo from ${whenTaken(p, tz)}`}
        style={{ display: 'block', width: '100%', height: '100%', padding: 0, border: 'none', background: 'none', cursor: 'pointer' }}>
        <img src={p.thumbnailUrl || p.url} alt={p.caption || p.locationText || 'Job photo'} loading="lazy"
          style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
      </button>
      {/* On a phone the box is a thumb wide: it was a 13 px target over a photo that opens on a miss. */}
      <label style={{ position: 'absolute', top: big ? 0 : 6, left: big ? 0 : 6, background: 'rgba(255,255,255,.92)', borderRadius: big ? '0 0 8px 0' : 6,
        padding: big ? 0 : '2px 6px', minWidth: big ? 44 : undefined, minHeight: big ? 44 : undefined, justifyContent: 'center',
        display: 'flex', alignItems: 'center', gap: 4, fontSize: 12, cursor: 'pointer' }}>
        <input type="checkbox" checked={picked} onChange={() => onPick(p.id)} aria-label="Pick this photo" style={big ? { width: 20, height: 20 } : undefined} />
        {pairRole && <span style={{ fontWeight: 700, paddingRight: big ? 6 : 0 }}>{pairRole}</span>}
      </label>
      {(p.tags || []).includes('markup') && (
        <span style={{ position: 'absolute', bottom: 6, left: 6 }}><StatusLabel size="sm" label="Mark Up" color={TONE.blue} /></span>
      )}
    </div>
  );
}

function PhotoSheet({ photo, project, canEdit, canReview, me, tz, onClose, onSaved }) {
  const [tags, setTags] = useState((photo.tags || []).join(', '));
  const [where, setWhere] = useState(photo.locationText || '');
  const [caption, setCaption] = useState(photo.caption || '');
  const [day, setDay] = useState(photo.day || '');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [openedAt] = useState(() => Date.now());
  const save = async () => {
    setBusy('save'); setError('');
    try {
      await api.updateMediaMeta(photo.id, { tags: tags.split(',').map((t) => t.trim()).filter(Boolean), location_text: where, caption: caption.trim(),
        ...(day && day !== photo.day ? { taken_on: day } : {}) });
    } catch (e) { setError(e.message || 'Could not save that.'); setBusy(''); throw e; }
    setBusy('');
    return () => onSaved();
  };
  const markUp = async () => {
    setBusy('markup'); setError('');
    try {
      const { openMarkup } = await import('../../lib/markup');
      await openMarkup({
        imageUrl: photo.url, mimeType: photo.mimeType || 'image/jpeg', name: photo.caption || 'Job photo',
        source: { kind: 'construction_media', id: photo.id, label: `${project.name} photo`,
          url: `/construction/project:${project.id}:photos` },
      });
    } catch (e) { setError(e.message || 'Could not open Mark Up.'); setBusy(''); }
  };
  // Who may take it off the timeline (the server holds the same lines): the
  // person who added a job photo, for a day; after that, or for a photo that
  // came with a daily log, a job manager who says why. The record keeps it.
  const mine = !!me && String(photo.uploadedBy || '').toLowerCase() === me;
  const added = Date.parse(photo.uploadedAt || '') || 0;
  const own = mine && !photo.dailyLogId && added > 0 && openedAt - added < DAY_MS;
  const askWhy = async () => {
    setError('');
    const ok = await dialog.prompt('Why is this photo being removed? It stays on the job\'s record with your reason.', {
      title: 'Remove Photo', confirmText: 'Remove Photo', doneText: 'Removed', required: true, hold: true, holdMs: HOLD_RECORD_MS,
      onConfirm: (reason) => api.removeConstructionMedia(photo.id, String(reason || '').trim()),
    });
    if (ok) onSaved();
  };
  const dirty = canEdit && (tags !== (photo.tags || []).join(', ') || where !== (photo.locationText || '') || caption !== (photo.caption || '') || day !== (photo.day || ''));
  return (
    <Modal title="Photo" onClose={onClose} width={760} isDirty={dirty} onSave={() => save().then((done) => done()).catch(() => {})}>
      <div style={{ ...quiet, flexShrink: 0, marginBottom: 10 }}>
        {[photo.uploadedByName || '', whenTaken(photo, tz), photo.logDate ? `Daily log ${formatDate(photo.logDate, photo.logDate)}` : 'Job photo'].filter(Boolean).join(' · ')}
      </div>
      {error && <ErrorBanner message={error} onRetry={() => setError('')} />}
      <div className="nx-fill" style={{ minHeight: 200, display: 'flex', justifyContent: 'center', background: 'var(--mist, #eef1f5)', borderRadius: 10, overflow: 'hidden' }}>
        <img src={photo.url} alt={photo.caption || 'Job photo'} style={{ maxWidth: '100%', maxHeight: '60vh', objectFit: 'contain' }} />
      </div>
      {canEdit && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 10, marginTop: 12, flexShrink: 0 }}>
          <label className="form-label cj-label" style={{ gridColumn: '1 / -1' }}>Caption
            <input className="form-input" value={caption} maxLength={300} onChange={(e) => setCaption(e.target.value)} placeholder="What the photo shows" />
          </label>
          <label className="form-label cj-label">Tags
            <input className="form-input" value={tags} onChange={(e) => setTags(e.target.value)} placeholder="before, slab, north wall" />
          </label>
          <label className="form-label cj-label">Where
            <input className="form-input" value={where} onChange={(e) => setWhere(e.target.value)} placeholder="e.g. Grid C-4" />
          </label>
          <div>
            <span className="form-label cj-label" style={{ display: 'block' }}>Photo Date</span>
            <DateField value={day} onChange={(v) => setDay(v || photo.day || '')} max={project.today || ''} title="Photo Date" style={DATE_BOX} />
          </div>
        </div>
      )}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginTop: 12, flexShrink: 0 }}>
        {own && (
          <HoldButton label="Remove Photo" doneLabel="Removed" holdMs={HOLD_RECORD_MS} size="sm"
            onConfirm={() => api.removeConstructionMedia(photo.id).then(onSaved)}
            fallbackMessage="Remove this photo from the job? It stays on the job's record." />
        )}
        {!own && canReview && <button type="button" className="secondary-btn" data-photo-remove="" onClick={askWhy} disabled={!!busy}>Remove Photo</button>}
        <span style={{ flex: 1 }} />
        <button type="button" className="secondary-btn" onClick={markUp} disabled={!!busy}><PenLine size={14} />{busy === 'markup' ? 'Opening…' : 'Mark Up'}</button>
        {canEdit && <LoadingButton onClick={save} disabled={!dirty || busy === 'markup'}>Save</LoadingButton>}
      </div>
    </Modal>
  );
}

export default function PhotosTab({ project }) {
  const { myEmail } = useRole() || {};
  const me = String(myEmail || '').toLowerCase();
  const [savedAt, setSavedAt] = useState('');
  const { data, error, reload } = useLoad(() => { setSavedAt(''); return loadTimeline(project.id, { onCache: setSavedAt }); }, project.id);
  const [tag, setTag] = useState('');
  const [q, setQ] = useState('');
  const [logId, setLogId] = useState('');
  const [picked, setPicked] = useState([]);
  const [pickedPairs, setPickedPairs] = useState([]);
  const [open, setOpen] = useState(null);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  const [queued, setQueued] = useState([]);       // photos taken with no signal: { entryId, preview }
  const [adding, setAdding] = useState(null);     // { at, of } while photos go up, one at a time
  const [failed, setFailed] = useState([]);       // [{ name, why }] - every photo that did not go, by name
  const [addTag, setAddTag] = useState('');
  const [addWhere, setAddWhere] = useState('');
  const [addDay, setAddDay] = useState('');       // Photo Date for the photos being added; '' = the date in each photo
  const camRef = useRef(null);
  const libRef = useRef(null);
  const isMobile = useIsMobile();

  // Photos taken with no signal and still on this phone come back with the
  // tab (they used to leave the screen when it was left).
  useEffect(() => {
    let live = true;
    Promise.resolve().then(() => listEntries()).then((all) => {
      if (!live) return;
      const waiting = (all || []).filter((e) => e.group === `construction:photos:${project.id}` && e.state !== 'sent');
      if (waiting.length) setQueued((x) => [...waiting.filter((e) => !x.some((y) => y.entryId === e.id)).map((e) => ({ entryId: e.id, preview: '' })), ...x]);
    }).catch(() => { /* nothing kept on this phone */ });
    return () => { live = false; };
  }, [project.id]);

  const photos = useMemo(() => {
    const term = q.trim().toLowerCase();
    return (data?.photos || []).filter((p) => (!tag || (p.tags || []).includes(tag))
      && (!logId || p.dailyLogId === logId)
      && (!term || `${p.locationText || ''} ${p.caption || ''} ${p.description || ''}`.toLowerCase().includes(term)));
  }, [data, tag, q, logId]);
  const byId = useMemo(() => Object.fromEntries((data?.photos || []).map((p) => [p.id, p])), [data]);
  const days = useMemo(() => {
    const out = [];
    for (const p of photos) {
      const d = p.day || String(p.takenAt || '').slice(0, 10);
      if (!out.length || out[out.length - 1].day !== d) out.push({ day: d, photos: [] });
      out[out.length - 1].photos.push(p);
    }
    return out;
  }, [photos]);
  const pairs = (data?.pairs || []).filter((pr) => byId[pr.beforeId] && byId[pr.afterId]);
  // A photo or a pair that has left the job since it was picked is not picked.
  const livePicked = picked.filter((id) => byId[id]);
  const livePairs = pickedPairs.filter((id) => pairs.some((pr) => pr.id === id));
  // Before is the earlier photo, whatever order they were ticked in.
  const roleOf = (id) => {
    if (livePicked.length !== 2 || !livePicked.includes(id)) return '';
    const [a, b] = livePicked.map((x) => String(byId[x]?.takenAt || ''));
    return (id === livePicked[0]) === (a <= b) ? 'Before' : 'After';
  };
  const togglePick = (id) => setPicked((x) => (x.includes(id) ? x.filter((y) => y !== id) : [...x, id]));

  const makePair = async () => {
    if (livePicked.length !== 2) return;
    const [a, b] = livePicked.map((id) => byId[id]);
    const [before, after] = String(a.takenAt) <= String(b.takenAt) ? [a, b] : [b, a];
    setBusy('pair'); setMsg('');
    try { await api.makePhotoPair(project.id, { before_media_id: before.id, after_media_id: after.id }); setPicked([]); reload(); }
    catch (e) { setMsg(e.message || 'Could not make the pair.'); }
    setBusy('');
  };
  const unpair = async (id) => {
    try { await api.removePhotoPair(id); reload(); } catch (e) { setMsg(e.message || 'Could not take the pair apart.'); }
  };
  const report = async () => {
    setMsg('');
    try {
      const { blob, filename } = await api.photoReportPdf(project.id, { media_ids: livePicked, pair_ids: livePairs, title: `${project.name} Photo Report` });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = filename; a.click();
      URL.revokeObjectURL(url);
    } catch (e) { setMsg(e.message || 'Could not make the photo report.'); throw e; }
  };
  // One at a time, said as it goes: "Adding 3 of 15". A phone on a jobsite
  // takes a minute over a batch, and with nothing on screen people picked the
  // same photos again. Every photo that did not go is named with the reason.
  const addingRef = useRef(false);
  const addFiles = async (files) => {
    const list = Array.from(files || []);
    if (!list.length || addingRef.current) return;
    addingRef.current = true;
    setMsg(''); setFailed([]);
    const bad = [];
    for (let i = 0; i < list.length; i += 1) {
      const f = list[i];
      setAdding({ at: i + 1, of: list.length });
      const why = validate(f);
      if (why) { bad.push({ name: f.name || `Photo ${i + 1}`, why }); continue; }
      try {
        const out = await addJobPhoto(project, f, {
          tags: addTag.split(',').map((t) => t.trim()).filter(Boolean), location_text: addWhere.trim(), ...(addDay ? { taken_on: addDay } : {}),
        });
        if (out?.queued) setQueued((x) => [...x, { entryId: out.queued.id, preview: URL.createObjectURL(f) }]);
      } catch (e) { bad.push({ name: f.name || `Photo ${i + 1}`, why: e.message || 'Could not add that photo.' }); }
    }
    addingRef.current = false;
    setAdding(null); setFailed(bad);
    reload();
  };

  // Ctrl+V adds a pasted picture (the house rule for every image upload) - on the
  // whole tab, so nobody has to click a box first; a text field keeps its own
  // paste, and so does a popup that is open over the tab (the daily log has its
  // own paste: the picture used to be added twice, once here as a job photo).
  const addRef = useRef(addFiles);
  useEffect(() => { addRef.current = addFiles; });
  const canAdd = !!data?.canAdd;
  useEffect(() => {
    if (!canAdd) return undefined;
    const onPaste = (e) => {
      const t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      if (popupOpen()) return;
      const files = filesFromPaste(e);
      if (files.length) { e.preventDefault(); addRef.current(files); }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [canAdd]);

  if (error) return <ErrorBanner message={error} onRetry={reload} />;
  if (!data) return <SkeletonBlocks count={2} height={160} borderRadius={12} />;
  const anyPicked = livePicked.length > 0 || livePairs.length > 0;

  return (
    <div>
      {savedAt && <div style={{ ...quiet, marginBottom: 10 }}>Opened from this phone (saved {formatDateTime(savedAt, '')}).</div>}
      {data.canAdd && (
        <section style={{ ...CARD, display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'flex-end' }} aria-label="Add Photos">
          <label className="form-label cj-label" style={{ flex: '1 1 160px', margin: 0 }}>Tags
            <input className="form-input" value={addTag} onChange={(e) => setAddTag(e.target.value)} placeholder="before, after, slab" />
          </label>
          <label className="form-label cj-label" style={{ flex: '1 1 160px', margin: 0 }}>Where
            <input className="form-input" value={addWhere} onChange={(e) => setAddWhere(e.target.value)} placeholder="e.g. North wall" />
          </label>
          <div style={{ flex: '0 1 170px' }}>
            <span className="form-label cj-label" style={{ display: 'block' }}>Photo Date</span>
            <DateField value={addDay} onChange={(v) => setAddDay(v || '')} max={project.today || ''} placeholder="From Each Photo" title="Photo Date" style={DATE_BOX} />
          </div>
          <button className="primary-btn" disabled={!!adding} onClick={() => camRef.current?.click()} style={{ minHeight: isMobile ? 44 : 40 }}><Camera size={16} />{isMobile ? 'Take Photos' : 'Add Photos'}</button>
          {isMobile && <button type="button" className="secondary-btn" disabled={!!adding} onClick={() => libRef.current?.click()} style={{ minHeight: 44 }}>Pick From This Phone</button>}
          <input ref={libRef} type="file" accept="image/*" multiple hidden data-photo-library=""
            onChange={(e) => { addFiles(e.target.files); e.target.value = ''; }} />
          <input ref={camRef} type="file" accept="image/*" capture={isMobile ? 'environment' : undefined} multiple hidden
            onChange={(e) => { const fs = e.target.files; addFiles(fs); e.target.value = ''; }} />
          {adding && <div role="status" data-photo-adding="" style={{ width: '100%', fontSize: 13, fontWeight: 600, color: 'var(--wk-live-ink, var(--text-primary))' }}>Adding {adding.at} of {adding.of}…</div>}
          {!adding && !isMobile && <div style={{ ...quiet, width: '100%' }}>Or press Ctrl+V to paste a picture.</div>}
          {!adding && <div style={{ ...quiet, width: '100%' }}>{addDay ? `Every photo you add now is dated ${formatDate(addDay, addDay)}.`
            : 'Each photo keeps the date it was taken. One with no date inside gets today\'s - for older photos, set Photo Date first.'}</div>}
          {failed.length > 0 && (
            <div role="alert" data-photo-failed="" style={{ width: '100%', fontSize: 13, color: 'hsl(var(--color-red))' }}>
              {failed.length === 1 ? '1 photo was not added.' : `${failed.length} photos were not added.`}
              {failed.map((x, i) => <div key={`${x.name}:${i}`}>{x.name}: {x.why}</div>)}
            </div>
          )}
          {queued.length > 0 && (
            <div style={{ width: '100%', display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {queued.map((x) => (
                <div key={x.entryId} style={{ display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'flex-start' }}>
                  {x.preview ? <img src={x.preview} alt="Waiting to send" style={{ width: 64, height: 64, objectFit: 'cover', borderRadius: 6 }} />
                    : <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>A photo on this phone</span>}
                  <SyncState id={x.entryId} />
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {(data.photos || []).length > 0 && <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 12 }}>
        <span style={{ position: 'relative', flex: '1 1 200px' }}>
          <Search size={14} style={{ position: 'absolute', left: 10, top: 11, color: 'var(--text-secondary)' }} aria-hidden="true" />
          <input className="form-input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Where or caption" aria-label="Search the photos"
            style={{ paddingLeft: 30, width: '100%' }} />
        </span>
        <select className="form-input" value={tag} onChange={(e) => setTag(e.target.value)} aria-label="Tag" style={{ width: 150 }}>
          <option value="">Every Tag</option>
          {(data.tags || []).map((t) => <option key={t} value={t}>{t}</option>)}
        </select>
        <select className="form-input" value={logId} onChange={(e) => setLogId(e.target.value)} aria-label="Daily log" style={{ width: 170 }}>
          <option value="">Every Daily Log</option>
          {(data.logs || []).map((l) => <option key={l.id} value={l.id}>{formatDate(l.logDate, l.logDate)}</option>)}
        </select>
      </div>}

      {anyPicked && (
        <div role="toolbar" aria-label="Picked photos" style={{ background: 'var(--bg-card)', borderRadius: 10, boxShadow: 'var(--shadow-md)', marginBottom: 12, padding: '10px 14px', display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap',
          position: 'sticky', top: 8, zIndex: 3 }}>
          <span style={{ fontWeight: 600, fontSize: 14 }}>
            {livePicked.length} photo{livePicked.length === 1 ? '' : 's'}{livePairs.length ? `, ${livePairs.length} pair${livePairs.length === 1 ? '' : 's'}` : ''} picked
          </span>
          <span style={{ flex: 1 }} />
          <button className="secondary-btn" style={btn} disabled={livePicked.length !== 2 || !!busy} onClick={makePair}
            title={livePicked.length !== 2 ? 'Pick exactly two photos - the earlier one is Before' : ''}><Columns2 size={14} />Make Before and After</button>
          <LoadingButton style={btn} disabled={!!busy} onClick={report} icon={<FileDown size={14} />} busyLabel="Making…" doneLabel="Made">Photo Report</LoadingButton>
          <button className="secondary-btn" style={btn} onClick={() => { setPicked([]); setPickedPairs([]); }}>Clear</button>
        </div>
      )}
      {msg && <div role="alert" style={{ fontSize: 13, color: 'hsl(var(--color-red))', marginBottom: 10 }}>{msg}</div>}

      {pairs.length > 0 && (
        <section style={CARD} aria-label="Before and After">
          <h3 style={{ fontSize: 15, marginBottom: 10, display: 'flex', alignItems: 'center', gap: 8 }}><Columns2 size={16} />Before and After</h3>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: 12 }}>
            {pairs.map((pr) => {
              const b = byId[pr.beforeId], a = byId[pr.afterId];
              const on = pickedPairs.includes(pr.id);
              return (
                <div key={pr.id} data-pair={pr.id} style={{ border: `1px solid ${on ? 'var(--wk-brand, #2b45e1)' : 'var(--border-color)'}`, borderRadius: 10, padding: 8 }}>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                    {[['Before', b], ['After', a]].map(([w, p]) => (
                      <figure key={w} style={{ margin: 0 }}>
                        <img src={p.thumbnailUrl || p.url} alt={`${w}: ${p.locationText || 'job photo'}`} style={{ width: '100%', aspectRatio: '4 / 3', objectFit: 'cover', borderRadius: 6, display: 'block' }} />
                        <figcaption style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}><b>{w}</b> · {formatDate(p.day || p.takenAt, '')}</figcaption>
                      </figure>
                    ))}
                  </div>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 6 }}>
                    <label style={{ fontSize: 12, display: 'flex', alignItems: 'center', gap: 4, minHeight: isMobile ? 44 : undefined }}>
                      <input type="checkbox" checked={on} onChange={() => setPickedPairs((x) => (on ? x.filter((y) => y !== pr.id) : [...x, pr.id]))} />
                      Pick
                    </label>
                    <span style={{ flex: 1, fontSize: 12, color: 'var(--text-secondary)' }}>{pr.caption || a.locationText || b.locationText || ''}</span>
                    <button type="button" className="secondary-btn" style={{ padding: '3px 8px', fontSize: 12, minHeight: isMobile ? 44 : undefined }} onClick={() => unpair(pr.id)}>Take Apart</button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {days.length === 0 ? (
        <div style={CARD}><Empty icon={Camera} title="No photos yet" hint="Photos arrive with the daily logs, punch items marked Done, and Add Photos above." /></div>
      ) : days.map((d) => (
        <section key={d.day} style={CARD} aria-label={formatDate(d.day, d.day)}>
          <h3 style={{ fontSize: 15, marginBottom: 10 }}>{formatDate(d.day, d.day)} <span style={quiet}>· {d.photos.length} photo{d.photos.length === 1 ? '' : 's'}</span></h3>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(120px, 1fr))', gap: 8 }}>
            {d.photos.map((p) => (
              <div key={p.id} style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 }}>
                <Thumb p={p} picked={picked.includes(p.id)} onPick={togglePick} onOpen={setOpen} pairRole={roleOf(p.id)} big={isMobile} tz={data.timeZone} />
                <div style={{ fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.35, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {[hasTime(p.takenAt) ? formatTimeIn(p.takenAt, data.timeZone, '') : '', p.uploadedByName].filter(Boolean).join(' · ')}
                </div>
                {(p.locationText || (p.tags || []).length > 0) && (
                  <div style={{ fontSize: 12, color: 'var(--text-secondary)', display: 'flex', gap: 6, overflow: 'hidden', whiteSpace: 'nowrap' }}>
                    {p.locationText && <span style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}><MapPin size={10} aria-hidden="true" />{p.locationText}</span>}
                    {(p.tags || []).filter((t) => t !== 'markup').slice(0, 2).map((t) => <span key={t} style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}><Tag size={10} aria-hidden="true" />{t}</span>)}
                  </div>
                )}
              </div>
            ))}
          </div>
        </section>
      ))}

      {open && (
        <PhotoSheet photo={open} project={project} canEdit={data.canAdd || data.canReview} canReview={!!data.canReview} me={me} tz={data.timeZone}
          onClose={() => setOpen(null)} onSaved={() => { setOpen(null); reload(); }} />
      )}
    </div>
  );
}
