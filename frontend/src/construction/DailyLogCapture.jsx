// Daily Log capture - the worker's two minutes.
//
// Design constraint that drives everything here: someone on a jobsite, on a
// phone, in gloves, in sunlight, on bad LTE. So:
//   - Three big targets, no menus to discover. Camera / Video / Voice.
//   - Uploads start the instant a file is picked, not on Submit. By the time
//     they press Submit the bytes are already gone.
//   - A failed upload is retryable in place and never blocks the others.
//   - Nothing is required. A log of three photos and no typing is valid and is
//     the common case.
//   - The crew can flag the day themselves - Delay, Safety, Issue, Weather
//     (11/03/2026): what a person said counts whether or not any AI ran.
//   - Where the phone is goes with the log when the person allows location
//     (navigator.geolocation) - optional, asked once, never blocks a thing; the
//     server records the advisory geofence check from it.
//   - The log drafts itself (Neil, 11/03/2026, plan phase 3): weather from the
//     jobsite's forecast, crew and hours from today's Time Clock punches at
//     the jobsite (hours only), today's photos, punch items Done / Verified
//     today and the forms filed to the job today - all editable; the person
//     adds what was unusual (dictation), tags the day, and gives each delay
//     its own line (cause, hours lost). One Submit, with their typed name.
//   - It works with no signal: the log, its photos, the edits and the Submit
//     wait in the phone's outbox (constructionOffline) and go out in order;
//     the prefill comes from what the phone saved.
//   - 12/29/2026 (Neil: "do it all as one build"): the sheet is the shared
//     Modal (a dialog with its focus kept inside, the phone's Back and the
//     keyboard handled) and its body is ONE scroller - on a 667 px phone the
//     form used to be a 113 px strip with the signature 750 px down inside
//     it. The signature starts as the person's own name from People, theirs
//     to change (his decision). Every photo goes through the outbox's one
//     write, so a lost answer never makes a second copy. An edit carries only
//     what changed and says which save it follows. Closing saves; a sheet
//     closed with nothing typed and nothing attached discards its draft.
//     Once a Submit waits on the phone the sheet is locked. No boxes.
//   - 01/01/2027: what is typed is kept on the phone as it is typed
//     (lib/fieldDraft.js) until a save takes it, so an app the phone closed -
//     the camera open, a notification tapped - brings it back.
//
// Mobile capture uses the hidden-input `capture="environment"` trick, the same
// pattern as tickets/TicketsView.jsx and tasks/QuickCreateTask.jsx. There is no
// getUserMedia video preview anywhere in this codebase and building one would
// be worse: the OS camera app is faster, better, and already familiar.
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import {
  Camera, Video, Mic, Paperclip, X, Send,
  RotateCcw, Square, Trash2, CheckCircle2, MapPin,
} from 'lucide-react';
import { api } from '../api';
import { validate, kindOf, filesFromPaste } from './lib/upload';
import { formatDate, formatDateTime, formatTime } from '../lib/datetime';
import { useVoiceRecorder, clock, STOP_VOICE_FIRST } from '../lib/voice';
import { useIsMobile } from '../lib/useIsMobile';
import DictateButton from '../components/DictateButton';
import HoldButton, { HOLD_RECORD_MS } from '../ui/HoldButton';
import { dialog } from '../ui/dialog';
import { Modal } from '../tasks/components';
import { ErrorBanner } from '../components/AsyncState';
import { useRole } from '../contexts/RoleContext';
import { DELAY_CAUSES, LOG_TAGS, TAG_COLOR, TONE } from './ui';
import { isOffline, getCached, putCached, getBlob } from '../lib/offline/store';
import SyncState from '../components/offline/SyncState';
import { StatusLabel } from './StateWord';
import { LogDetails } from './LogView';
import { addLogPhoto, discardLog, isStaleLog, staleStamp, loadPrefill, queuedLogWork, saveLogPatch, submitLog } from './constructionOffline';
import { loadFieldDraft, saveFieldDraft, clearFieldDraft, logDraftId } from './lib/fieldDraft';
import { formatHoursWords } from '../lib/hoursText';
import LoadingButton from '../ui/LoadingButton';
import './construction.css';

// The asset's own ticket composer (the desk's own filing) - the same door as
// Report a Problem on the job's fleet row.
const PropertyTicketComposer = lazy(() => import('../asset/components/maintenance/ticketMounts.jsx')
  .then((m) => ({ default: m.PropertyTicketComposer })));

// An Equipment delay offers Report It for a fleet machine on the job (Neil,
// 12/04/2026, construction plan Round Two): it opens a ticket on that machine
// through the asset's own composer - the delay line itself files nothing.
function ReportMachine({ fleet, onReport }) {
  const [pick, setPick] = useState(fleet[0]?.assetId || '');
  const chosen = fleet.find((f) => f.assetId === pick) || fleet[0];
  const link = { background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'var(--accent-primary)', fontSize: 13, fontWeight: 600, fontFamily: 'inherit' };
  return (
    <div data-report-machine="" style={{ display: 'flex', alignItems: 'center', gap: 8, flexBasis: '100%', fontSize: 13, color: 'var(--text-secondary)' }}>
      <span>Machine down?</span>
      {fleet.length > 1 && (
        <select className="form-input" aria-label="Which machine" value={pick} style={{ flex: '0 1 200px', padding: '4px 8px' }}
          onChange={(e) => setPick(e.target.value)}>
          {fleet.map((f) => <option key={f.assetId} value={f.assetId}>{f.name}</option>)}
        </select>
      )}
      <button type="button" style={link} aria-label={`Report a problem with ${chosen.name}`}
        onClick={() => onReport(chosen)}>{fleet.length > 1 ? 'Report It' : `Report It on ${chosen.name}`}</button>
    </div>
  );
}

const HAIR = '1px solid var(--border-color)';
const QUIET = { fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.5 };

// What the log was drafted from (construction_field.prefill) - shown, so the
// person can see where each number came from and fix what is wrong. Plain
// lines under a fold, no box.
function DraftedFrom({ pre, savedAt, folded, today }) {
  if (!pre) return null;
  const done = pre.punch?.done || [];
  const verified = pre.punch?.verified || [];
  return (
    <details data-drafted-from="" open={!folded} style={{ padding: '10px 0', borderBottom: HAIR }}>
      <summary style={{ cursor: 'pointer', fontWeight: 600, fontSize: 13 }}>{today ? 'Drafted From Today' : 'Drafted From That Day'}</summary>
      {savedAt && <div style={QUIET}>From this phone (saved {formatDateTime(savedAt, '')}).</div>}
      <div style={QUIET}><b>Weather:</b> {pre.weather?.text ? `${pre.weather.text} (forecast)` : 'No forecast for this jobsite - type it in.'}</div>
      <div style={QUIET}><b>Crew:</b> {pre.crew?.count ? `${pre.crew.count} ${pre.crew.count === 1 ? 'person' : 'people'} punched in here, ${formatHoursWords(pre.crew.hours, { compact: true })}` : `No Time Clock punches at this jobsite ${today ? 'yet today' : 'that day'}.`}
        {(pre.crew?.people || []).length > 0 && ` (${pre.crew.people.map((p) => `${p.name || p.email} ${formatHoursWords(p.hours, { compact: true })}`).join(', ')})`}</div>
      {(pre.photos || []).length > 0 && (
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', margin: '6px 0' }} aria-label="Photos from that day">
          {pre.photos.slice(0, 12).map((p) => <img key={p.id} src={p.thumbnailUrl || p.url} alt={p.caption || 'Photo from that day'} style={{ width: 44, height: 44, objectFit: 'cover', borderRadius: 6 }} />)}
          <span style={QUIET}>{pre.photos.length} photo{pre.photos.length === 1 ? '' : 's'} on the job {today ? 'today' : 'that day'}</span>
        </div>
      )}
      {(done.length > 0 || verified.length > 0) && (
        <div style={QUIET}><b>Punch:</b> {[done.length ? `${done.length} done (${done.map((d) => d.title).join(', ')})` : '', verified.length ? `${verified.length} verified` : ''].filter(Boolean).join('; ')}</div>
      )}
      {(pre.forms || []).length > 0 && (
        <div style={QUIET}><b>Forms:</b> {pre.forms.map((f) => `${f.title}${f.submittedByName ? ` by ${f.submittedByName}` : ''} at ${formatTime(f.submittedAt, '')}`).join('; ')}</div>
      )}
    </details>
  );
}

// Where the phone is, if the person allows it - one quick, low-power fix,
// never waited on: a jobsite with no signal or a "no" files the log anyway.
function usePhoneLocation() {
  const [fix, setFix] = useState(null);
  useEffect(() => {
    const geo = typeof navigator !== 'undefined' ? navigator.geolocation : null;
    if (!geo || typeof geo.getCurrentPosition !== 'function') return undefined;
    let live = true;
    try {
      geo.getCurrentPosition(
        (pos) => { if (live && pos?.coords) setFix({ lat: pos.coords.latitude, lng: pos.coords.longitude, acc: pos.coords.accuracy }); },
        () => { /* refused or unavailable: the log files without it */ },
        { enableHighAccuracy: false, timeout: 15000, maximumAge: 300000 },
      );
    } catch { /* a browser that throws here simply has no location */ }
    return () => { live = false; };
  }, []);
  return fix;
}

// The person's own name as People has it (Neil, 12/29/2026: the signature
// starts as the person's own name, still theirs to change). The job's own
// names first (the server sends everyone their own), then who punched in,
// then the curated People directory - never a name made up from the address.
// What was found is kept on the phone, so it is there with no signal.
const MY_NAME = 'construction:my-name';
const lower = (v) => String(v || '').toLowerCase();
function useMyName(project, myEmail, pre) {
  const [found, setFound] = useState('');
  const onJob = (myEmail && ((project.names || {})[myEmail]
    || (pre?.crew?.people || []).find((p) => lower(p.email) === myEmail)?.name)) || '';
  useEffect(() => {
    if (!myEmail) return undefined;
    if (onJob) { putCached(MY_NAME, onJob); return undefined; }
    let live = true;
    (async () => {
      const kept = await getCached(MY_NAME);
      if (live && kept?.data) setFound(String(kept.data));
      if (isOffline()) return;
      try {
        const list = await api.getPeopleDirectory?.();
        const hit = (Array.isArray(list) ? list : []).find((p) => lower(p?.email) === myEmail);
        if (hit?.name) { if (live) setFound(hit.name); putCached(MY_NAME, hit.name); }
      } catch { /* the box stays theirs to type */ }
    })();
    return () => { live = false; };
  }, [myEmail, onJob]);
  return onJob || found;
}

// One row per file the worker picked, tracked client-side until the server has
// a media row for it. `status` drives the whole strip:
//   uploading -> the bytes are in flight
//   done      -> storage has it AND the server registered it
//   queued    -> kept on this phone; the outbox sends it (SyncState says how far)
//   error     -> retryable in place; the file stays in the list
const newItem = (file) => ({
  key: `${file.name}-${file.size}-${file.lastModified}-${Math.random().toString(16).slice(2)}`,
  file, kind: kindOf(file), status: 'uploading', error: '', media: null, preview: '',
});

function Tile({ icon: Icon, label, onClick, disabled, danger, compact }) {
  return (
    <button type="button" onClick={onClick} disabled={disabled}
      style={{
        flex: 1, minWidth: compact ? 0 : 96, display: 'flex', flexDirection: 'column', alignItems: 'center',
        justifyContent: 'center', gap: compact ? 6 : 8, padding: compact ? '12px 4px' : '20px 8px', borderRadius: 14, cursor: 'pointer',
        border: `1px solid ${danger ? 'hsl(var(--color-red))' : 'var(--border-color)'}`,
        backgroundColor: 'var(--bg-card)',
        color: danger ? 'hsl(var(--color-red))' : 'var(--text-primary)',
        opacity: disabled ? 0.5 : 1, fontFamily: 'inherit', fontSize: 13, fontWeight: 600,
      }}>
      <Icon size={compact ? 22 : 26} />{label}
    </button>
  );
}

// The typed half of a log as the sheet holds it, and as the server takes it.
const cleanDelays = (delays) => delays.filter((d) => d.cause).map((d) => ({ cause: d.cause, hours: Number(d.hours) || 0, note: d.note || '' }));
const cleanSubs = (subs) => subs.filter((x) => String(x.name || '').trim()).map((x) => ({ name: x.name.trim(), headcount: Number(x.headcount) || 0, hours: Number(x.hours) || 0 }));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const shownOf = (log) => ({
  notes: log.notes || '', crew: log.crewSize || '', hours: log.hoursWorked || '', tags: log.tags || [],
  weather: log.weather || '', temp: log.temperatureF || '', delays: log.delays || [], subs: log.subs || [],
});
// A waiting edit, as the fields it changes on the sheet.
const fromPatch = (p) => ({
  ...('notes_raw' in p ? { notes: p.notes_raw || '' } : {}), ...('crew_size' in p ? { crew: p.crew_size || '' } : {}),
  ...('hours_worked' in p ? { hours: p.hours_worked || '' } : {}), ...('tags' in p ? { tags: p.tags || [] } : {}),
  ...('weather' in p ? { weather: p.weather || '' } : {}), ...('temperature_f' in p ? { temp: p.temperature_f || '' } : {}),
  ...('delays' in p ? { delays: p.delays || [] } : {}), ...('subs' in p ? { subs: p.subs || [] } : {}),
});

export default function DailyLogCapture({ log, project, onClose, onSubmitted }) {
  const [items, setItems] = useState([]);
  const [notes, setNotes] = useState(log.notes || '');
  const [crew, setCrew] = useState(log.crewSize || '');
  const [hours, setHours] = useState(log.hoursWorked || '');
  const [tags, setTags] = useState(log.tags || []);
  const [weather, setWeather] = useState(log.weather || '');
  const [temp, setTemp] = useState(log.temperatureF || '');
  const [weatherTyped, setWeatherTyped] = useState(false);
  const [delays, setDelays] = useState(log.delays || []);
  const [subs, setSubs] = useState(log.subs || []);
  // What the server (or an edit still waiting on this phone) already holds:
  // an edit sends only what differs from it, so a field nobody touched is
  // never written over somebody else's words.
  const [base, setBase] = useState(() => shownOf(log));
  // Which save the next edit follows: the log's `modifiedAt` as last
  // answered, or the edit still waiting on this phone.
  const follow = useRef({ stamp: log.modifiedAt || '', prevId: log.local ? log.createEntryId || '' : '' });
  const gpsSent = useRef(false);
  // What an app closed mid-log left typed on this phone: laid over the log
  // (and over its own waiting edits) once, then kept up to date.
  const draftId = logDraftId(log, project.id);
  const [leftover] = useState(() => loadFieldDraft('log', draftId));
  const [restored, setRestored] = useState(false);
  const filedRef = useRef(false);   // submitted: nothing is kept after that
  // The job's own subs (Round Two item 7) as the names to pick from.
  const [jobSubs, setJobSubs] = useState([]);
  useEffect(() => {
    let live = true;
    Promise.resolve().then(() => api.getJobSubs?.(project.id))
      .then((d) => { if (live) setJobSubs(d?.subs || []); })
      .catch(() => {});
    return () => { live = false; };
  }, [project.id]);
  // The fleet machines on the job, for an Equipment delay's Report It. A
  // phone with no signal simply does not offer it.
  const [fleet, setFleet] = useState([]);
  const [reporting, setReporting] = useState(null);
  useEffect(() => {
    let live = true;
    Promise.resolve().then(() => api.getJobEquipment?.(project.id))
      .then((d) => { if (live) setFleet((d?.fleet || []).filter((f) => f.assetId)); })
      .catch(() => {});
    return () => { live = false; };
  }, [project.id]);
  const [signedName, setSignedName] = useState(log.signedName || '');
  const signedTouched = useRef(!!log.signedName);
  const [pre, setPre] = useState(null);
  const [preSaved, setPreSaved] = useState('');
  const [queuedSubmit, setQueuedSubmit] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  // Closing: the sheet is out of the way while its words are saved, and comes
  // back with the reason if the save was refused.
  const [leaving, setLeaving] = useState(false);
  // The files already on the log: 'loading' | 'ok' | 'error'.
  const [filed, setFiled] = useState(log.local ? 'ok' : 'loading');
  const [filedTry, setFiledTry] = useState(0);
  const fix = usePhoneLocation();
  const { myEmail } = useRole() || {};
  const isMobile = useIsMobile();
  const myName = useMyName(project, lower(myEmail), pre);
  useEffect(() => {
    if (signedTouched.current || !myName) return;
    setSignedName((cur) => cur || myName);
  }, [myName]);
  const toggleTag = (k) => setTags((t) => (t.includes(k) ? t.filter((x) => x !== k) : [...t, k]));
  const camRef = useRef(null);
  const vidRef = useRef(null);
  const fileRef = useRef(null);
  const today = !project.today || log.logDate === project.today;

  // What the log drafts itself from (the phone's copy with no signal).
  useEffect(() => {
    let live = true;
    loadPrefill(project.id, log.logDate, { onCache: (at) => { if (live) setPreSaved(at); } })
      .then((p) => { if (live) setPre(p); })
      .catch(() => { /* no prefill: the log is still the person's to fill */ });
    return () => { live = false; };
  }, [project.id, log.logDate]);

  // What still waits on this phone for the log (a save made with no signal,
  // photos, a Submit): the sheet opens on it, never on an empty copy.
  useEffect(() => {
    let live = true;
    const made = [];
    (async () => {
      const work = await queuedLogWork(log).catch(() => null);
      if (!live) return;
      const put = (f) => {
        if ('notes' in f) setNotes(f.notes);
        if ('crew' in f) setCrew(f.crew);
        if ('hours' in f) setHours(f.hours);
        if ('tags' in f) setTags(f.tags);
        if ('weather' in f) setWeather(f.weather);
        if ('temp' in f) setTemp(f.temp);
        if ('delays' in f) setDelays(f.delays);
        if ('subs' in f) setSubs(f.subs);
      };
      const putLeftover = () => {
        if (leftover && !work?.submit) {
          put(leftover.fields || {});
          if (leftover.weatherTyped) setWeatherTyped(true);
          if (leftover.signedName) { signedTouched.current = true; setSignedName(leftover.signedName); }
          // It was typed on top of THAT save: somebody else's since is a choice, never written over.
          if (leftover.stamp) follow.current = { ...follow.current, stamp: leftover.stamp };
        }
        setRestored(true);
      };
      if (!work) { putLeftover(); return; }
      if (work.prevId) follow.current = { ...follow.current, prevId: work.prevId };
      if (work.patch) {
        const f = fromPatch(work.patch);
        setBase((b) => ({ ...b, ...f }));
        put(f);
      }
      putLeftover();
      if (work.submit) setQueuedSubmit(work.submit);
      const waiting = [];
      for (const ph of work.photos) {
        const file = ph.blobId ? await getBlob(ph.blobId).catch(() => null) : null;
        const kind = file ? kindOf(file) : '';
        let preview = '';
        if (file && kind === 'photo' && typeof URL !== 'undefined' && URL.createObjectURL) { preview = URL.createObjectURL(file); made.push(preview); }
        waiting.push({ key: `q-${ph.entryId}`, file: null, kind, status: 'queued', entryId: ph.entryId, error: '', media: null, preview });
      }
      if (live && waiting.length) setItems((prev) => [...prev.filter((x) => !waiting.some((w) => w.entryId === x.entryId)), ...waiting]);
    })();
    return () => { live = false; made.forEach((u) => { try { URL.revokeObjectURL(u); } catch { /* gone */ } }); };
  }, [log, leftover]);

  // Kept as it is typed: only what differs from the last save, and nothing at
  // all once a save (or a Submit waiting on the phone) holds it.
  useEffect(() => {
    if (!restored || filedRef.current) return;
    const now = { notes, crew, hours, tags, weather, temp, delays, subs };
    const fields = Object.fromEntries(Object.entries(now).filter(([k, v]) => !same(v, base[k])));
    const name = signedTouched.current && signedName.trim() ? signedName : '';
    if (queuedSubmit || (!Object.keys(fields).length && !name)) { clearFieldDraft('log', draftId); return; }
    saveFieldDraft('log', draftId, { fields, weatherTyped, signedName: name, stamp: follow.current.stamp });
  }, [restored, notes, crew, hours, tags, weather, temp, delays, subs, base, signedName, weatherTyped, queuedSubmit, draftId]);

  // Media already attached (the worker backgrounded the app and came back, or
  // a manager bounced the log back for more). A log made on this phone with
  // no signal has none on the server yet. A read that failed says so: an
  // empty strip would read as "nothing on this log".
  useEffect(() => {
    if (log.local) return undefined;
    let live = true;
    api.getConstructionMedia(log.id)
      .then((rows) => {
        if (!live) return;
        const have = (rows || []).map((m) => ({
          key: m.id, file: null, kind: m.kind, status: 'done', error: '',
          media: m, preview: m.thumbnailUrl || m.url,
        }));
        setItems((prev) => [...have, ...prev.filter((x) => !have.some((h) => h.key === x.key))]);
        setFiled('ok');
      })
      .catch(() => { if (live) setFiled(isOffline() ? 'ok' : 'error'); });
    return () => { live = false; };
  }, [log.id, log.local, filedTry]);

  const patch = useCallback((key, next) => {
    setItems((prev) => prev.map((it) => (it.key === key ? { ...it, ...next } : it)));
  }, []);

  // Every file goes through the ONE field write (constructionOffline): sent
  // now when there is signal, under the key a resend would carry; kept on
  // this phone when the send gets no answer - never a second copy.
  const upload = useCallback(async (item) => {
    patch(item.key, { status: 'uploading', error: '' });
    try {
      const out = await addLogPhoto(log, project, item.file);
      if (out?.queued) patch(item.key, { status: 'queued', entryId: out.queued.id, error: '' });
      else patch(item.key, { status: 'done', media: out.result, preview: out.result?.url || item.preview });
    } catch (e) { patch(item.key, { status: 'error', error: e.message || 'Could not attach that file.' }); }
  }, [log, project, patch]);

  const add = useCallback((files) => {
    const picked = Array.from(files || []).filter(Boolean);
    if (!picked.length) return;
    const rejected = picked.map((f) => ({ f, why: validate(f) })).filter((r) => r.why);
    if (rejected.length) setError(rejected[0].why);
    const accepted = picked.filter((f) => !validate(f));
    const fresh = accepted.map((f) => ({ ...newItem(f), preview: kindOf(f) === 'photo' && typeof URL !== 'undefined' && URL.createObjectURL ? URL.createObjectURL(f) : '' }));
    setItems((prev) => [...prev, ...fresh]);
    // Sequential, not parallel: eight concurrent uploads on jobsite LTE is how
    // you get eight timeouts instead of eight files. Same reasoning as
    // egnyte/EgnyteUpload.jsx's deliberate for-loop.
    (async () => { for (const it of fresh) await upload(it); })();
  }, [upload]);

  // Window-level paste so the worker never has to click into a drop zone first.
  // Skips form fields so Ctrl+V still pastes text into the notes box.
  const locked = !!queuedSubmit;
  useEffect(() => {
    if (locked) return undefined;
    const onPaste = (e) => {
      const t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      const files = filesFromPaste(e);
      if (files.length) { e.preventDefault(); add(files); }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [add, locked]);

  // ── Voice note ────────────────────────────────────────────────────────────
  // The shared recorder (lib/voice.js, Oct 30 2026): one microphone even on a
  // double tap, 15 minutes at most, and the mic is released when the log
  // closes mid-recording. The clip joins the strip like any picked file.
  const voice = useVoiceRecorder((file) => add([file]));
  const recording = voice.recording;
  const startVoice = () => { setError(''); voice.start(); };
  const stopVoice = voice.stop;
  const notesRef = useRef(null);

  // A file not yet on the server just leaves the strip.
  const drop = (item) => setItems((prev) => prev.filter((i) => i.key !== item.key));

  // A file already filed is evidence (11/03/2026): it is removed by a press
  // and hold (HoldButton), and someone else's only with a reason on the
  // record - the server refuses one in front of a reviewer, and the refusal
  // shows under the button.
  const removeFiled = async (item) => {
    const by = String(item.media?.uploadedBy || '').toLowerCase();
    const mine = !myEmail || !by || by === String(myEmail).toLowerCase();
    if (mine) {
      await api.deleteConstructionMedia(item.media.id);
    } else {
      const reason = await dialog.prompt('Why is this file being removed? The reason goes on the record.', {
        title: 'Remove a File', confirmText: 'Remove', required: true, placeholder: 'e.g. Wrong jobsite',
      });
      if (!reason) throw new Error('Not removed - a reason is needed.');
      await api.removeConstructionMedia(item.media.id, reason);
    }
    drop(item);
  };

  const pending = items.filter((i) => i.status === 'uploading').length;
  const failed = items.filter((i) => i.status === 'error').length;
  // Distinct reasons, not one line per file: eight photos failing for the same
  // reason is one problem, and eight identical red lines buries it.
  const failedReasons = [...new Set(
    items.filter((i) => i.status === 'error').map((i) => i.error).filter(Boolean),
  )];
  const attached = items.filter((i) => i.status === 'done' || i.status === 'queued').length;
  // A voice note still recording: Submit and Save & Close wait for Stop - the
  // clip is only kept once it is stopped.
  const canSubmit = !submitting && !pending && !recording && !locked && (attached > 0 || notes.trim().length > 0) && signedName.trim().length > 1;
  // What still stands between this log and Submit, in words (a phone shows no hover tip).
  const missing = !(attached > 0 || notes.trim().length > 0) ? 'Add a photo or a note to submit'
    : signedName.trim().length <= 1 ? 'Type your name at the bottom to sign' : '';

  // The typed half of the log, as what CHANGED since the last save. Media
  // uploads itself the moment it is picked; notes, crew and hours only exist
  // in component state until this is sent.
  const changes = () => {
    const b = base;
    const out = {};
    if (notes !== b.notes) out.notes_raw = notes;
    if (!same(tags, b.tags)) out.tags = tags;
    if (weather !== b.weather) out.weather = weather;
    if (weatherTyped && (weather !== b.weather || String(temp) !== String(b.temp))) out.weather_source = 'typed';
    if (String(temp) !== String(b.temp) && temp !== '' && temp !== null) out.temperature_f = Number(temp);
    if (!same(cleanDelays(delays), cleanDelays(b.delays))) out.delays = cleanDelays(delays);
    if (!same(cleanSubs(subs), cleanSubs(b.subs))) out.subs = cleanSubs(subs);
    // A number that was cleared is saved as none - it used to come back.
    if (String(crew) !== String(b.crew)) out.crew_size = Number(crew) || 0;
    if (String(hours) !== String(b.hours)) out.hours_worked = Number(hours) || 0;
    return out;
  };
  const dirty = !locked && Object.keys(changes()).length > 0;

  // Send what changed (nothing when nothing did). An edit says which save it
  // follows; when somebody else saved the log since, the person chooses.
  const save = async () => {
    const what = changes();
    if (fix && !gpsSent.current) Object.assign(what, { gps_latitude: fix.lat, gps_longitude: fix.lng, gps_accuracy_m: fix.acc || 0 });
    if (!Object.keys(what).length) return null;
    const { stamp, prevId } = follow.current;
    let out;
    try {
      out = await saveLogPatch(log, stamp ? { ...what, expected_modified_at: stamp } : what, { prevId });
    } catch (e) {
      if (!isStaleLog(e)) throw e;
      const mine = await dialog.confirm('Someone else saved this log after you opened it. Save yours over theirs?', {
        title: 'Keep Your Changes?', confirmText: 'Keep Mine', cancelText: 'Keep Editing',
      });
      if (!mine) throw new Error('Not saved - someone else changed this log. What you typed is still here.', { cause: e });
      // Keep Mine: on top of what the server holds now.
      out = await saveLogPatch(log, staleStamp(e) ? { ...what, expected_modified_at: staleStamp(e) } : what);
    }
    // A save kept on this phone still follows the stamp the sheet holds (a
    // person's own earlier saves never conflict); one that landed gives the new one.
    follow.current = out?.queued ? { stamp, prevId: out.queued.id } : { stamp: out?.result?.modifiedAt || '', prevId: '' };
    setBase({ notes, crew, hours, tags, weather, temp, delays, subs });
    clearFieldDraft('log', draftId);      // here too: a sheet that closes now never draws again
    if (fix) gpsSent.current = true;
    return out;
  };

  // Nothing typed and nothing attached on a draft that was never sent in:
  // closing discards it (12/29/2026) - an accidental Start used to leave an
  // empty draft behind for good.
  const empty = log.status === 'draft' && !log.submittedAt && filed === 'ok' && items.length === 0
    && !notes.trim() && !base.notes && !dirty;

  // Every way out saves first (the X, Save & Close, Escape, a click outside,
  // the phone's Back): a close that drops what was typed is the worst failure
  // this screen has. A save that is refused brings the sheet back, open, with
  // the reason - the worker never retypes anything.
  const closeSheet = async () => {
    if (submitting || leaving) return;
    if (locked) { onSubmitted(); return; }
    if (recording) { setError(STOP_VOICE_FIRST); return; }
    setLeaving(true); setError('');
    try {
      // Asked of the outbox itself, not of what the sheet has drawn so far: a
      // photo or an edit still waiting on this phone is never thrown away.
      const waiting = empty ? await queuedLogWork(log).catch(() => null) : null;
      if (empty && waiting && !waiting.patch && !waiting.photos.length && !waiting.submit) {
        await discardLog(log).catch(() => false);   // an empty draft it could not remove just stays
      } else await save();
      onClose();
    } catch (e) {
      setLeaving(false);
      setError(e.message || 'Could not save this log. Your notes are still here - try again.');
    }
  };

  // For the Submit button: what it gets back runs once its check has been seen.
  const submit = async () => {
    if (!canSubmit) return false;
    setSubmitting(true); setError('');
    try {
      // Notes and conditions are saved before submit, because submit freezes the
      // log - PATCH after that is a 409 by design.
      await save();
      const out = await submitLog(log, signedName.trim());
      // Saved on this phone: it goes out when there is signal, in order.
      if (out?.queued) { setQueuedSubmit(out.queued.id); setSubmitting(false); return false; }
      filedRef.current = true;
      clearFieldDraft('log', draftId);
      return () => onSubmitted();
    } catch (e) {
      setSubmitting(false);
      setError(e.message || 'Could not submit the log.');
      throw e;
    }
  };

  if (leaving) return null;

  const status = recording ? STOP_VOICE_FIRST
    : pending > 0 ? `Uploading ${pending}…`
    : failed > 0 ? `${attached} attached, ${failed} failed`
    : missing || `${attached > 0 ? `${attached} attached. ` : ''}Signing as ${signedName.trim()}`;

  const header = (titleId, requestClose) => (
    <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, padding: '14px 20px', borderBottom: HAIR, flexShrink: 0 }}>
      <div style={{ minWidth: 0 }}>
        <div id={titleId} style={{ fontSize: 15, fontWeight: 700, color: 'var(--text-primary)' }}>Daily Log</div>
        <div style={{ ...QUIET, marginTop: 2 }}>{project.name} &middot; {formatDate(log.logDate, log.logDate)}</div>
      </div>
      {/* Saves too. An X that discards what was typed is the same data loss
          as a Save & Close that does not save. On a phone the close lives in
          the bar at the bottom, within thumb reach. */}
      {!isMobile && (
        <button className="secondary-btn" onClick={requestClose} disabled={submitting || recording} data-nx-asks=""
          style={{ padding: 8 }} title={recording ? STOP_VOICE_FIRST : locked ? 'Close' : 'Save and close'} aria-label={locked ? 'Close' : 'Save and close'}><X size={16} /></button>
      )}
    </div>
  );

  const footer = (requestClose) => (locked ? (
    <button data-nx-keeps="" className="primary-btn" onClick={onSubmitted}>Done</button>
  ) : (
    <>
      {isMobile && (
        <button className="secondary-btn" onClick={requestClose} disabled={submitting || recording} data-nx-asks=""
          style={{ padding: 10, minWidth: 44, minHeight: 44 }} title={recording ? STOP_VOICE_FIRST : 'Save and close'}
          aria-label="Save and close"><X size={18} /></button>
      )}
      <div data-dl-status="" role="status" style={{ flex: 1, minWidth: 90, fontSize: 13, color: 'var(--text-secondary)' }}>{status}</div>
      {!isMobile && (
        <button className="secondary-btn" onClick={requestClose} disabled={submitting || recording} data-nx-asks="">Save &amp; Close</button>
      )}
      {/* No inline background: .primary-btn already carries var(--pine) and
          dims itself at :disabled. */}
      <LoadingButton onClick={submit} disabled={!canSubmit} icon={<Send size={15} />} busyLabel="Submitting…" doneLabel="Submitted"
        title={recording ? STOP_VOICE_FIRST : pending ? 'Wait for uploads to finish' : missing}>
        Submit
      </LoadingButton>
    </>
  ));

  return (
    <Modal title="Daily Log" onClose={closeSheet} width={720} asks isDirty={dirty} header={header} footer={footer}
      footerStyle={{ justifyContent: 'flex-start', gap: 12 }}>
      {/* Sent back: the reviewer's question, where the answer gets written. */}
      {log.status === 'needs_info' && log.reviewNote && (
        <p data-review-note="" style={{ margin: '0 0 10px', fontSize: 13, lineHeight: 1.5 }}>
          <StatusLabel size="sm" label="Sent Back" color={TONE.red} /> <strong>{log.reviewedByName || 'Your manager'} asks:</strong> {log.reviewNote}
        </p>
      )}

      {locked ? (
        <div data-dl-locked="">
          <div role="status" style={{ display: 'flex', gap: 10, alignItems: 'baseline', flexWrap: 'wrap', padding: '4px 0 12px' }}>
            <b style={{ fontSize: 15 }}>Saved on This Phone</b>
            <span style={{ flex: 1, minWidth: 180, ...QUIET }}>The log, its photos and your signature go out when there is signal. Nothing more is needed here.</span>
            <SyncState id={queuedSubmit} />
          </div>
          <LogDetails withMedia={false} names={project.names}
            log={{ ...log, notes, weather, temperatureF: Number(temp) || 0, crewSize: Number(crew) || 0, hoursWorked: Number(hours) || 0,
              delays: cleanDelays(delays), subs: cleanSubs(subs), signedName: signedName.trim(), signedAt: '', geofenceOk: undefined }} />
          {attached > 0 && <div className="cj-row"><span className="cj-row-main cj-quiet">{attached} photo{attached === 1 ? '' : 's'} or file{attached === 1 ? '' : 's'} attached.</span></div>}
        </div>
      ) : (
        <>
        {restored && leftover && <p role="status" style={{ ...QUIET, margin: '0 0 8px' }}>What you typed on this phone {formatDateTime(leftover.savedAt, '')} is back.</p>}
        <DraftedFrom pre={pre} savedAt={preSaved} folded={isMobile} today={today} />

        {(error || voice.error) && (
          <div style={{ marginTop: 12 }}>
            <ErrorBanner message={error || voice.error} retryLabel="Dismiss" onRetry={() => { setError(''); voice.setError(''); }} />
          </div>
        )}

        <div style={{ display: 'flex', gap: isMobile ? 8 : 10, marginTop: 14, flexWrap: isMobile ? 'nowrap' : 'wrap', flexShrink: 0 }}>
          <Tile compact={isMobile} icon={Camera} label="Photo" onClick={() => camRef.current?.click()} disabled={recording} />
          <Tile compact={isMobile} icon={Video} label="Video" onClick={() => vidRef.current?.click()} disabled={recording} />
          {recording
            ? <Tile compact={isMobile} icon={Square} label="Stop" onClick={stopVoice} danger />
            : <Tile compact={isMobile} icon={Mic} label="Voice" onClick={startVoice} />}
          <Tile compact={isMobile} icon={Paperclip} label="File" onClick={() => fileRef.current?.click()} disabled={recording} />
        </div>

        {recording && (
          <div style={{ marginTop: 12, textAlign: 'center', fontSize: 13, color: 'hsl(var(--color-red))', fontWeight: 600 }}>
            Recording {clock(voice.seconds)} - tap Stop when you are done
          </div>
        )}

        {/* capture="environment" opens the rear camera straight into the OS
            camera app on a phone, and degrades to a normal file picker on
            desktop - no branching needed. File opens the phone's library. */}
        <input ref={camRef} type="file" accept="image/*" capture="environment" multiple hidden
          onChange={(e) => { add(e.target.files); e.target.value = ''; }} />
        <input ref={vidRef} type="file" accept="video/*" capture="environment" hidden
          onChange={(e) => { add(e.target.files); e.target.value = ''; }} />
        <input ref={fileRef} type="file" accept="image/*,video/*,audio/*" multiple hidden
          onChange={(e) => { add(e.target.files); e.target.value = ''; }} />

        <div style={{ marginTop: 16, flexShrink: 0 }}>
          {filed === 'error' && (
            <div className="cj-row" role="alert">
              <span className="cj-row-main cj-bad">The files already on this log could not be read.</span>
              <button type="button" className="cj-link" onClick={() => { setFiled('loading'); setFiledTry((n) => n + 1); }}>Try Again</button>
            </div>
          )}
          {items.length === 0 ? (
            <p style={{ textAlign: 'center', color: 'var(--text-secondary)', fontSize: 13, padding: '14px 0', margin: 0 }}>
              {isMobile ? 'Nothing attached yet. Take a photo or record a clip.' : 'Nothing attached yet. Take a photo, record a clip, or press Ctrl+V to paste one.'}
            </p>
          ) : (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(96px, 1fr))', gap: 10 }}>
              {items.map((it) => (
                <div key={it.key} data-capture-item={it.key} style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 }}>
                <div style={{
                  position: 'relative', aspectRatio: '1', borderRadius: 10, overflow: 'hidden',
                  border: `1px solid ${it.status === 'error' ? 'hsl(var(--color-red))' : 'var(--border-color)'}`,
                  backgroundColor: 'var(--bg-primary)', display: 'flex', alignItems: 'center',
                  justifyContent: 'center', flexDirection: 'column', gap: 4,
                }}>
                  {it.kind === 'photo' && it.preview
                    ? <img src={it.preview} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                    : <>{it.kind === 'video' ? <Video size={22} /> : it.kind === 'audio' ? <Mic size={22} /> : <Paperclip size={22} />}
                       <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>{it.kind || 'file'}</span></>}

                  {it.status === 'uploading' && (
                    <div style={{
                      position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center',
                      backgroundColor: 'rgba(0,0,0,.55)', color: '#fff', fontSize: 11, fontWeight: 600,
                    }}>Uploading&hellip;</div>
                  )}
                  {it.status === 'error' && (
                    <div title={it.error} style={{
                      position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', gap: 6,
                      alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(0,0,0,.6)', color: '#fff', padding: 6,
                    }}>
                      <span style={{ fontSize: 11, textAlign: 'center', lineHeight: 1.25 }}>Failed</span>
                      <button type="button" onClick={() => upload(it)} aria-label="Try this file again"
                        style={{ background: 'none', border: '1px solid #fff', borderRadius: 6, color: '#fff', padding: '6px 10px', minHeight: 32, fontSize: 12, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        <RotateCcw size={12} />Retry
                      </button>
                    </div>
                  )}
                  {it.status === 'done' && (
                    <CheckCircle2 size={14} style={{ position: 'absolute', top: 4, left: 4, color: 'hsl(var(--color-green))', backgroundColor: '#fff', borderRadius: '50%' }} />
                  )}
                  {it.status === 'queued' && (
                    <span style={{ position: 'absolute', bottom: 4, left: 4, right: 4 }}><SyncState id={it.entryId} /></span>
                  )}
                  {!it.media && it.status !== 'queued' && (
                    <button type="button" onClick={() => drop(it)} title="Remove" aria-label="Remove this file"
                      style={{ position: 'absolute', top: 2, right: 2, width: 32, height: 32, background: 'rgba(0,0,0,.55)', border: 'none', borderRadius: 8, color: '#fff', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
                      <Trash2 size={14} />
                    </button>
                  )}
                </div>
                {it.media && (
                  <HoldButton label="Remove" doneLabel="Removed" holdMs={HOLD_RECORD_MS} size="sm"
                    ariaLabel={`Remove this ${it.kind || 'file'}`} onConfirm={() => removeFiled(it)}
                    fallbackMessage="Remove this file from the log?" style={{ width: '100%', justifyContent: 'center' }} />
                )}
                </div>
              ))}
            </div>
          )}

          {failedReasons.length > 0 && (
            <div role="alert" style={{ marginTop: 10, fontSize: 13, lineHeight: 1.45 }}>
              <strong className="cj-bad">{failed === 1 ? '1 file did not attach.' : `${failed} files did not attach.`}</strong>
              {failedReasons.map((r) => (
                <div key={r} style={{ color: 'var(--text-secondary)' }}>{r}</div>
              ))}
            </div>
          )}

          {/* The crew's words as text (Oct 30 2026): a voice note is never
              transcribed (AI is off), so the mic types the notes instead. */}
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 16 }}>
            <label className="form-label cj-label" htmlFor="dl-notes" style={{ margin: 0 }}>Notes (optional)</label>
            <DictateButton target={notesRef} title="Say the Notes" />
          </div>
          <textarea id="dl-notes" ref={notesRef} className="form-input" rows={3} value={notes} onChange={(e) => setNotes(e.target.value)}
            placeholder="Anything the photos do not show - or tap the mic and say it" style={{ resize: 'vertical', fontFamily: 'inherit' }} />

          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 1fr)', gap: 12, marginTop: 12, alignItems: 'end' }}>
            <div>
              <label className="form-label cj-label" htmlFor="dl-weather">Weather {log.weatherSource === 'forecast' && !weatherTyped && weather ? <StatusLabel size="sm" label="From the Forecast" color={TONE.slate} /> : null}</label>
              <input id="dl-weather" className="form-input" value={weather} onChange={(e) => { setWeather(e.target.value); setWeatherTyped(true); }}
                placeholder="e.g. Clear, high 75°F" />
            </div>
            <div>
              <label className="form-label cj-label" htmlFor="dl-temp">Temperature (°F)</label>
              <input id="dl-temp" className="form-input" type="number" inputMode="decimal" value={temp ?? ''}
                onChange={(e) => { setTemp(e.target.value); setWeatherTyped(true); }} placeholder="e.g. 68" />
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, marginTop: 12 }}>
            <div>
              <label className="form-label cj-label" htmlFor="dl-crew">Crew Size</label>
              <input id="dl-crew" className="form-input" type="number" inputMode="numeric" min="0" max="999" value={crew}
                onChange={(e) => setCrew(e.target.value)} placeholder="e.g. 6" />
            </div>
            <div>
              <label className="form-label cj-label" htmlFor="dl-hours">Hours Worked</label>
              <input id="dl-hours" className="form-input" type="number" inputMode="decimal" min="0" step="0.5" value={hours}
                onChange={(e) => setHours(e.target.value)} placeholder="e.g. 8" />
            </div>
          </div>

          {/* The crew's own flags (11/03/2026): one tap each, the reviewer
              sees them first and the dashboard counts them. */}
          <div style={{ marginTop: 14 }}>
            <div className="form-label cj-label" id="dl-flags">Flag {today ? 'Today' : 'the Day'}</div>
            <div role="group" aria-labelledby="dl-flags" style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {LOG_TAGS.map((t) => {
                const on = tags.includes(t.key);
                return (
                  <button key={t.key} type="button" aria-pressed={on} onClick={() => toggleTag(t.key)}
                    style={{
                      minHeight: 40, padding: '8px 14px', borderRadius: 8, cursor: 'pointer', fontFamily: 'inherit',
                      fontSize: 13, fontWeight: 600,
                      border: `1px solid ${on ? TAG_COLOR[t.key] : 'var(--border-color)'}`,
                      background: 'var(--bg-card)',
                      color: on ? TAG_COLOR[t.key] : 'var(--text-primary)',
                    }}>
                    {on ? <CheckCircle2 size={14} style={{ verticalAlign: -2, marginRight: 4 }} /> : null}{t.label}
                  </button>
                );
              })}
            </div>
          </div>
          {/* One line per delay (11/03/2026): the weekly report adds the hours
              by cause - a weather-delay summary from what the crew wrote. */}
          <div style={{ marginTop: 14 }} data-delays="">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span className="form-label cj-label" style={{ margin: 0 }}>Delays</span>
              <button type="button" className="secondary-btn" style={{ padding: '6px 10px', fontSize: 13 }}
                onClick={() => setDelays((d) => [...d, { cause: 'weather', hours: '', note: '' }])}>Add Delay</button>
            </div>
            {delays.length === 0 && <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 4 }}>No delays {today ? 'today' : 'that day'}.</div>}
            {delays.map((d, i) => (
              <div key={i} style={{ display: 'flex', gap: 8, marginTop: 6, flexWrap: 'wrap' }}>
                <select className="form-input" aria-label="What caused it" value={d.cause} style={{ flex: '1 1 130px' }}
                  onChange={(e) => setDelays((x) => x.map((y, j) => (j === i ? { ...y, cause: e.target.value } : y)))}>
                  {DELAY_CAUSES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                </select>
                <input className="form-input" aria-label="Hours lost" type="number" min="0" max="24" step="0.25" inputMode="decimal" placeholder="Hours lost"
                  value={d.hours} style={{ flex: '0 1 110px' }}
                  onChange={(e) => setDelays((x) => x.map((y, j) => (j === i ? { ...y, hours: e.target.value } : y)))} />
                <input className="form-input" aria-label="What happened" placeholder="What happened" value={d.note || ''} style={{ flex: '2 1 160px' }}
                  onChange={(e) => setDelays((x) => x.map((y, j) => (j === i ? { ...y, note: e.target.value } : y)))} />
                <button type="button" className="secondary-btn" aria-label="Remove this delay" style={{ padding: 8, minWidth: 40, minHeight: 40 }}
                  onClick={() => setDelays((x) => x.filter((_, j) => j !== i))}><Trash2 size={14} /></button>
                {d.cause === 'equipment' && fleet.length > 0 && <ReportMachine fleet={fleet} onReport={setReporting} />}
              </div>
            ))}
            {reporting && (
              <Suspense fallback={null}>
                <PropertyTicketComposer property={{ id: reporting.assetId, name: reporting.name }} onClose={() => setReporting(null)} />
              </Suspense>
            )}
          </div>

          {/* Subs on site (Round Two, 11/05/2026): one line per subcontractor -
              sub manpower is the number a delay claim is argued with. */}
          <div style={{ marginTop: 14 }} data-subs="">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span className="form-label cj-label" style={{ margin: 0 }}>Subs On Site</span>
              <button type="button" className="secondary-btn" style={{ padding: '6px 10px', fontSize: 13 }}
                onClick={() => setSubs((x) => [...x, { name: '', headcount: '', hours: '' }])}>Add Sub</button>
            </div>
            {subs.length === 0 && <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 4 }}>No subcontractors on site {today ? 'today' : 'that day'}.</div>}
            <datalist id="subs-on-job">{jobSubs.map((j) => <option key={j.vendorId} value={j.name} />)}</datalist>
            {subs.map((x, i) => (
              <div key={i} style={{ display: 'flex', gap: 8, marginTop: 6, flexWrap: 'wrap' }}>
                <input className="form-input" aria-label="Subcontractor" placeholder="Subcontractor" value={x.name || ''} style={{ flex: '2 1 160px' }} list="subs-on-job"
                  onChange={(e) => setSubs((all) => all.map((y, j) => (j === i ? { ...y, name: e.target.value } : y)))} />
                <input className="form-input" aria-label="People on site" type="number" min="0" max="500" step="1" inputMode="numeric" placeholder="People"
                  value={x.headcount} style={{ flex: '0 1 100px' }}
                  onChange={(e) => setSubs((all) => all.map((y, j) => (j === i ? { ...y, headcount: e.target.value } : y)))} />
                <input className="form-input" aria-label="Sub hours" type="number" min="0" step="0.25" inputMode="decimal" placeholder="Hours"
                  value={x.hours} style={{ flex: '0 1 100px' }}
                  onChange={(e) => setSubs((all) => all.map((y, j) => (j === i ? { ...y, hours: e.target.value } : y)))} />
                <button type="button" className="secondary-btn" aria-label="Remove this sub" style={{ padding: 8, minWidth: 40, minHeight: 40 }}
                  onClick={() => setSubs((all) => all.filter((_, j) => j !== i))}><Trash2 size={14} /></button>
              </div>
            ))}
          </div>

          <div style={{ marginTop: 14 }}>
            <label className="form-label cj-label" htmlFor="dl-sign">Sign With Your Name</label>
            <input id="dl-sign" className="form-input" value={signedName} onChange={(e) => { signedTouched.current = true; setSignedName(e.target.value); }}
              placeholder="Type your full name to sign this log" autoComplete="name" />
          </div>

          {fix && (
            <div style={{ marginTop: 10, fontSize: 12, color: 'var(--text-secondary)', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <MapPin size={12} />Your location goes with this log.
            </div>
          )}
        </div>
        </>
      )}
    </Modal>
  );
}
