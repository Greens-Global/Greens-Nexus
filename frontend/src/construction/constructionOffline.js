// Construction in the field, with or without signal (Neil, 11/03/2026: full
// offline for field work NOW; plan phase 3; guide docs/Offline.md). Every
// field write of the daily log, the photo timeline, the punch list and field
// tickets goes through ONE outbox (lib/offline/outbox.js) with ONE idempotency
// mechanism: the entry's id, made on the phone, is the Idempotency-Key the
// server answers a resend with (backend/idempotency.py). Where a record needs
// an id before the server has seen it (a log started offline, a punch item
// added offline, a field ticket) the SAME id is the record's id, so later
// changes can point at it while it waits.
//
//   fieldWrite(kind, { payload, files, group, id, label })
//     online   -> sent now; no answer -> queued with the same id AND the same
//                 body (a photo already uploaded keeps its upload - never a
//                 second copy), so a write that did land is answered once. One
//                 that carries files is saved on the phone BEFORE it is sent
//                 (outbox.sendNow, 01/01/2027), so an app closed halfway
//                 through an upload loses nothing
//     offline  -> queued; the outbox sends it, in order, when there is signal
//     a group with something still waiting (a log made offline) -> queued,
//                 so the order holds
//   Resolves { result } (sent now) or { queued: entry } (show <SyncState id>).
//
// Reads go through the phone (store.readThrough): the job's schedule (punch
// list), today's log prefill, the photo timeline, the Changes tab, the logs.
// prefetchJob(job) saves them while there is signal.
//
// A daily log that only this phone holds (12/29/2026): its start, edits and
// photos wait in the outbox, and the screens read them back from there
// (localLogs, queuedLogWork) - a second Start for the same job and day opens
// the one already here, never a second empty log whose blank notes would be
// sent over the first one's words.
import { api } from '../api';
import { enqueue, sendNow, isHolding, registerKind, kindHandler, listEntries, getEntry, discardEntry, newOutboxId } from '../lib/offline/outbox';
import { readThrough, getCached, isOffline, OfflineError } from '../lib/offline/store';
import { currentIdentity } from '../lib/offline/identity';
import { formatDate } from '../lib/datetime';
import { uploadConstructionMedia } from './lib/upload';
import { clearFieldDraft, logDraftId } from './lib/fieldDraft';

export const K = {
  LOG_CREATE: 'construction:log-create',
  LOG_PATCH: 'construction:log-patch',
  LOG_MEDIA: 'construction:log-media',
  LOG_SUBMIT: 'construction:log-submit',
  JOB_PHOTO: 'construction:job-photo',
  PUNCH_ADD: 'construction:punch-add',
  PUNCH_DONE: 'construction:punch-done',
  PUNCH_VERIFY: 'construction:punch-verify',
  TICKET: 'construction:field-ticket',
};

const unanswered = (e) => !!e && (e.isNetworkError || !e.status);

// ── Reads through the phone ──────────────────────────────────────────────────
export const loadSchedule = (jobId, opts) => readThrough(`construction:schedule:${jobId}`, () => api.getJobSchedule(jobId), opts);
export const loadPrefill = (jobId, day, opts) => readThrough(`construction:prefill:${jobId}:${day}`, () => api.getLogPrefill(jobId, day), opts);
export const loadTimeline = (jobId, opts) => readThrough(`construction:timeline:${jobId}`, () => api.getJobTimeline(jobId), opts);
export const loadChanges = (jobId, opts) => readThrough(`construction:changes:${jobId}`, () => api.getJobChanges(jobId), opts);
const logsName = (jobId) => `construction:logs:${jobId}`;
export const loadLogs = (jobId, opts) => readThrough(logsName(jobId), () => api.getConstructionLogs(jobId), opts);

/** Save what the field needs for this job while there is signal (quietly). */
const prefetched = new Map();
const PREFETCH_EVERY_MS = 5 * 60 * 1000;
export async function prefetchJob(job, { logs = true } = {}) {
  if (!job?.id || isOffline()) return;
  // Once a job every few minutes: the screens call this on every visit, and
  // the rate limiter counts every read.
  const last = prefetched.get(job.id) || 0;
  if (Date.now() - last < PREFETCH_EVERY_MS) return;
  prefetched.set(job.id, Date.now());
  await new Promise((r) => setTimeout(r, 1500));   // after the screen's own reads
  const day = job.today || '';
  // `logs: false`: the screen asking reads the logs itself - not a second time here.
  for (const load of [() => loadSchedule(job.id), () => loadPrefill(job.id, day), () => loadTimeline(job.id),
    () => loadChanges(job.id), ...(logs ? [() => loadLogs(job.id)] : [])]) {
    try { await load(); } catch { /* the next visit tries again */ }
    if (isOffline()) break;
  }
}

// ── Photos: uploaded once, the upload's answer kept on the entry ─────────────
async function uploadPayload(ctx, blobId, projectId) {
  const raw = await ctx.uploadOnce(blobId, async (file) => {
    const { payload, error } = await uploadConstructionMedia(file, { projectId });
    // A file the rules refuse is an answer (Not Sent with the reason); a
    // failed upload is not - the outbox tries again. Storage that is not set
    // up, or that refuses the upload, is an answer too (12/14/2026: a missing
    // bucket left a job photo "Waiting to Send" forever with its reason
    // dropped); Retry sends it once storage is fixed.
    if (error) throw Object.assign(new Error(error), /not supported|limit is|empty|cannot be read|not set up|row-level security|unauthorized|maximum allowed size/i.test(error) ? { status: 422 } : {});
    return JSON.stringify(payload);
  });
  try { return JSON.parse(raw); } catch { return { url: raw }; }
}

// One file's upload answer: the one a first try already got (kept on the
// entry when that try's send got no answer, so the resend is the same body
// under the same key), else uploaded once by the outbox.
async function uploadAt(ctx, e, i, projectId) {
  const kept = e.payload.uploaded?.[i];
  if (kept) { try { return JSON.parse(kept); } catch { /* upload it again */ } }
  return uploadPayload(ctx, e.blobs[i], projectId);
}
const hasFile = (e, i) => !!(e.blobs?.[i] || e.payload.uploaded?.[i]);

const idOf = (ctx, entry) => (entry.payload.createId && ctx.result(entry.payload.createId)?.id) || entry.payload.logId;

// A 409 on an edit is one of two answers: the log was submitted since (no
// more edits - Not Sent, in the server's words), or somebody else saved it
// since this edit was made (Keep Mine / Use Theirs). The second carries the
// saved log: `detail = { message, modifiedAt, log }`. A person's own earlier
// saves never conflict - the server compares who saved last.
const STALE_LOG = /someone else changed/i;
export const isStaleLog = (err) => err?.status === 409
  && (!!(err?.body?.modifiedAt || err?.detail?.modifiedAt) || STALE_LOG.test(err?.message || ''));
/** The `modifiedAt` the server holds now, from a stale-save answer. */
export const staleStamp = (err) => err?.body?.modifiedAt || err?.detail?.modifiedAt || '';

// ── The kinds (kinds.js loads this module for any of them) ───────────────────
const handlers = {
  [K.LOG_CREATE]: {
    send: (e, ctx) => api.startConstructionLog(e.payload.projectId, e.payload.body, { headers: ctx.headers }),
    describe: (e) => ({ title: 'Daily Log', detail: `Started ${formatDate(e.payload.body?.log_date, '')}`.trim() }),
  },
  [K.LOG_PATCH]: {
    // The edit says which save of the log it was made on top of
    // (`expected_modified_at`): the one the screen held, or - for an edit
    // queued behind this phone's own earlier write - that write's answer.
    send: (e, ctx) => {
      const prev = e.payload.prevId ? ctx.result(e.payload.prevId) : null;
      const patch = prev?.modifiedAt ? { ...e.payload.patch, expected_modified_at: prev.modifiedAt } : e.payload.patch;
      return api.updateConstructionLog(idOf(ctx, e), patch, { headers: ctx.headers });
    },
    // A log submitted since (on another phone) takes no more edits: an answer.
    classify: (err) => (err?.status === 409 && !isStaleLog(err) ? 'failed' : null),
    // Keep Mine: this edit goes again, on top of what the server holds now
    // (its `modifiedAt`, from the refusal).
    rebase: (payload, server) => {
      const patch = { ...(payload.patch || {}) };
      if (server?.modifiedAt) patch.expected_modified_at = server.modifiedAt; else delete patch.expected_modified_at;
      return { ...payload, prevId: '', patch };
    },
    describe: () => ({ title: 'Daily Log', detail: 'Notes and conditions' }),
  },
  [K.LOG_MEDIA]: {
    async send(e, ctx) {
      const payload = await uploadAt(ctx, e, 0, e.payload.projectId);
      return api.createConstructionMedia(idOf(ctx, e), { ...payload, ...(e.payload.meta || {}) }, { headers: ctx.headers });
    },
    classify: (err) => (err?.status === 409 ? 'failed' : null),
    describe: () => ({ title: 'Daily Log', detail: 'Photo' }),
  },
  [K.LOG_SUBMIT]: {
    async send(e, ctx) {
      try {
        return await api.submitConstructionLogSigned(idOf(ctx, e), e.payload.signedName, { headers: ctx.headers });
      } catch (err) {
        // Submitted already (the answer was lost, then the key expired): done.
        if (err?.status === 409 && /already (submitted|processed|approved)/i.test(err.message || '')) return { alreadySubmitted: true };
        throw err;
      }
    },
    classify: (err) => (err?.status === 409 ? 'failed' : null),
    describe: () => ({ title: 'Daily Log', detail: 'Submit' }),
  },
  [K.JOB_PHOTO]: {
    async send(e, ctx) {
      const payload = await uploadAt(ctx, e, 0, e.payload.projectId);
      return api.addJobMedia(e.payload.projectId, { ...payload, ...(e.payload.meta || {}), id: e.id }, { headers: ctx.headers });
    },
    describe: () => ({ title: 'Job Photo', detail: '' }),
  },
  [K.PUNCH_ADD]: {
    send: (e, ctx) => api.addPunchItemQueued(e.payload.jobId, e.payload.body, { headers: ctx.headers }),
    describe: (e) => ({ title: 'Punch Item', detail: e.payload.body?.title || '' }),
  },
  [K.PUNCH_DONE]: {
    async send(e, ctx) {
      const photo = hasFile(e, 0) ? await uploadAt(ctx, e, 0, e.payload.jobId) : null;
      return api.setPunchDoneWithPhoto(e.payload.taskId, e.payload.done, photo, { headers: ctx.headers });
    },
    describe: (e) => ({ title: 'Punch Item', detail: e.payload.done ? 'Marked Done' : 'Not Done' }),
  },
  [K.PUNCH_VERIFY]: {
    send: (e, ctx) => api.setPunchVerifiedQueued(e.payload.taskId, e.payload.verified, { headers: ctx.headers }),
    describe: (e) => ({ title: 'Punch Item', detail: e.payload.verified ? 'Verified' : 'Unverified' }),
  },
  [K.TICKET]: {
    async send(e, ctx) {
      const { jobId, body, photoCount = 0 } = e.payload;
      const urls = [];
      for (let i = 0; i < photoCount; i += 1) urls.push((await uploadAt(ctx, e, i, jobId)).url);
      const signature = hasFile(e, photoCount) ? (await uploadAt(ctx, e, photoCount, jobId)).url : '';
      return api.createFieldTicket(jobId, { ...body, id: e.id, photo_urls: [...(body.photo_urls || []), ...urls],
        ...(signature ? { signature_url: signature } : {}) }, { headers: ctx.headers });
    },
    describe: (e) => ({ title: 'Field Ticket', detail: (e.payload.body?.description || '').slice(0, 60) }),
  },
};
/** Register every construction kind (at import; again after a test reset). */
export function registerConstructionKinds() { Object.entries(handlers).forEach(([k, h]) => registerKind(k, h)); }
registerConstructionKinds();

// ── One write, now or later ──────────────────────────────────────────────────
async function groupWaiting(group) {
  if (!group) return false;
  if (isHolding(group)) return true;
  try {
    return (await listEntries()).some((x) => x.group === group && ['pending', 'sending', 'parked'].includes(x.state));
  } catch { return false; }
}

/** See the file's header. `files` are File/Blob objects (photos, a signature). */
export async function fieldWrite(kind, { payload, files = [], group = '', id = '', label = '', after = [] }) {
  const entryId = id || newOutboxId();
  // What this try already uploaded, by the file's place in `files`.
  const uploaded = {};
  const queue = () => {
    const sentAll = files.length > 0 && files.every((_, i) => uploaded[i]);
    return enqueue({
      id: entryId, kind, group: group || kind, label, after,
      payload: Object.keys(uploaded).length ? { ...payload, uploaded } : payload,
      // A file whose bytes are already in storage is not kept on the phone again.
      blobs: sentAll ? [] : files,
    }).then((entry) => ({ queued: entry }));
  };
  if (isOffline() || await groupWaiting(group)) return queue();
  if (files.length) {
    try { return await sendNow({ id: entryId, kind, group: group || kind, label, after, payload, blobs: files }); } catch (e) {
      // This browser cannot keep it (private browsing, Act As, a full phone):
      // it goes straight from the screen, as below.
      if (!(e instanceof OfflineError)) throw e;
    }
  }
  const handler = kindHandler(kind);
  const direct = { id: entryId, kind, payload, blobs: files.map((_, i) => `direct:${i}`) };
  // What the writes this one follows answered: a log started on this phone
  // may have landed under ANOTHER id (the server already held the day's
  // draft), and an edit says which save it follows.
  const known = {};
  for (const ref of [payload?.createId, payload?.prevId].filter(Boolean)) {
    try { known[ref] = (await getEntry(ref))?.result ?? null; } catch { known[ref] = null; }
  }
  const ctx = {
    idempotencyKey: entryId,
    headers: { 'Idempotency-Key': entryId },
    uploadOnce: async (blobId, upload) => {
      const i = Number(String(blobId).split(':')[1]);
      if (!uploaded[i]) uploaded[i] = await upload(files[i]);
      return uploaded[i];
    },
    result: (ref) => known[ref] ?? null,
    uploadedUrl: () => null,
  };
  try {
    return { result: await handler.send(direct, ctx) };
  } catch (e) {
    if (!unanswered(e)) throw e;
    // This browser cannot keep it (private browsing, Act As): the person sees
    // the send's own failure and keeps what they typed on screen.
    try { return await queue(); } catch (q) { if (q instanceof OfflineError) throw e; throw q; }
  }
}

// ── The daily log ────────────────────────────────────────────────────────────
const logGroup = (logId) => `construction:log:${logId}`;

const WAITING = ['pending', 'sending', 'parked'];
const myEmail = () => { try { return String(currentIdentity()?.email || '').toLowerCase(); } catch { return ''; } };

// The edits still waiting for a log, laid over each other in the order they
// were made (an edit carries only what changed).
const foldEdits = (edits) => Object.assign({}, ...edits.map((x) => x.payload?.patch || {}));

// What a log made on this phone shows: what it was drafted from, then the
// edits still waiting to send.
function localFrom(create, entries) {
  const { projectId, body = {}, shown = null } = create.payload || {};
  const from = shown || body;
  const p = foldEdits(entries.filter((x) => x.kind === K.LOG_PATCH && x.payload?.logId === create.id && x.state !== 'sent'));
  return {
    id: create.id, projectId, logDate: body.log_date || '', status: 'draft', local: true, createEntryId: create.id,
    authorEmail: myEmail(),
    notes: p.notes_raw ?? '', weather: p.weather ?? from.weather ?? '',
    temperatureF: p.temperature_f ?? from.temperature_f ?? 0, crewSize: p.crew_size ?? from.crew_size ?? 0,
    hoursWorked: p.hours_worked ?? from.hours_worked ?? 0, tags: p.tags || [], delays: p.delays || from.delays || [],
    subs: p.subs || [], weatherSource: from.weather_source || '', prefill: from.prefill || {},
  };
}

/** The daily logs only this phone holds for a job (their start has not
 *  reached the server yet), newest first - Daily Logs lists them. */
export async function localLogs(projectId) {
  let entries = [];
  try { entries = await listEntries(); } catch { return []; }
  return entries
    .filter((x) => x.kind === K.LOG_CREATE && x.payload?.projectId === projectId && WAITING.includes(x.state))
    .map((x) => localFrom(x, entries))
    .sort((a, b) => String(b.logDate).localeCompare(String(a.logDate)));
}

/** What still waits on the phone for one log: its edits as one (`patch`;
 *  `prevId` - the entry the next edit follows), its photos and a Submit. */
export async function queuedLogWork(log) {
  let entries = [];
  try { entries = await listEntries(); } catch { /* none */ }
  const mine = entries.filter((x) => x.group === logGroup(log.id) && x.state !== 'sent');
  const edits = mine.filter((x) => x.kind === K.LOG_PATCH);
  const last = edits.length ? edits[edits.length - 1] : null;
  const submit = mine.find((x) => x.kind === K.LOG_SUBMIT && WAITING.includes(x.state));
  return {
    patch: edits.length ? foldEdits(edits) : null,
    prevId: last?.id || (log.local ? log.createEntryId || '' : ''),
    photos: mine.filter((x) => x.kind === K.LOG_MEDIA).map((x) => ({ entryId: x.id, blobId: x.blobs?.[0] || '' })),
    submit: submit?.id || '',
  };
}

// The person's own draft for the day in the list this phone saved.
async function savedDraft(projectId, day) {
  const me = myEmail();
  if (!me) return null;
  try {
    const hit = await getCached(logsName(projectId));
    return (hit?.data || []).find((l) => l.logDate === day && l.status === 'draft' && String(l.authorEmail || '').toLowerCase() === me) || null;
  } catch { return null; }
}

/** Start the log for `day` (the jobsite's own date - today, or a day that is
 *  owed). Online: the server drafts it (its prefill). With no answer: the
 *  log this phone already holds for the job and day when there is one, else
 *  a log made here from the phone's saved prefill, sent when there is signal.
 *  `prefill` is that saved prefill, or a function that reads it - asked only
 *  when the server did not answer, so a start never waits on a second read. */
export async function startLog(project, day, prefill) {
  let entries = [];
  try { entries = await listEntries(); } catch { /* this browser keeps nothing */ }
  const held = entries.find((x) => x.kind === K.LOG_CREATE && x.payload?.projectId === project.id
    && x.payload?.body?.log_date === day && WAITING.includes(x.state));
  if (held) return localFrom(held, entries);
  const logId = `log-${newOutboxId()}`;
  const body = { id: logId, log_date: day };
  let first = null;
  if (!isOffline()) {
    try { return await api.startConstructionLog(project.id, body, { headers: { 'Idempotency-Key': logId } }); } catch (e) { if (!unanswered(e)) throw e; first = e; }
  }
  const saved = await savedDraft(project.id, day);
  if (saved) return saved;
  const pre = await Promise.resolve().then(() => (typeof prefill === 'function' ? prefill() : prefill)).catch(() => null) || null;
  const crew = pre?.crew || {};
  const w = pre?.weather || null;
  const shown = {
    weather: w?.text || '', temperature_f: w?.temperatureF ?? null, crew_size: crew.count || null,
    hours_worked: crew.hours || null, weather_source: w ? 'forecast' : '', delays: pre?.suggestedDelays || [],
    prefill: pre ? { at: new Date().toISOString(), weather: w, crew: { count: crew.count || 0, hours: crew.hours || 0 },
      photos: (pre.photos || []).map((p) => p.id), punchDone: (pre.punch?.done || []).map((p) => p.id),
      punchVerified: (pre.punch?.verified || []).map((p) => p.id), forms: (pre.forms || []).map((f) => f.id) } : null,
  };
  let entry;
  try {
    // A start that was sent and got no answer goes again as the SAME request
    // (one key, one body - the server drafts it when it lands); a start made
    // with no signal carries what the phone drafted it from.
    entry = await enqueue({ id: logId, kind: K.LOG_CREATE, group: logGroup(logId), label: 'Daily Log',
      payload: { projectId: project.id, body: first ? body : { ...body, ...shown }, shown } });
  } catch (q) {
    if (first && q instanceof OfflineError) throw first;   // this browser cannot keep it: the send's own failure
    throw q;
  }
  return localFrom(entry, [entry]);
}

const logPayload = (log, extra) => ({ logId: log.id, createId: log.createEntryId || '', ...extra });

/** `prevId`: the queued write this edit follows (queuedLogWork), so its
 *  `expected_modified_at` is that write's answer, not an older one. */
export const saveLogPatch = (log, patch, { prevId = '' } = {}) => fieldWrite(K.LOG_PATCH, {
  payload: logPayload(log, { patch, prevId }), group: logGroup(log.id), label: 'Daily Log',
});
export const addLogPhoto = (log, project, file, meta = {}) => fieldWrite(K.LOG_MEDIA, {
  payload: logPayload(log, { projectId: project.id, meta }), files: [file], group: logGroup(log.id), label: 'Daily Log Photo',
});
export const submitLog = (log, signedName) => fieldWrite(K.LOG_SUBMIT, { payload: logPayload(log, { signedName }), group: logGroup(log.id), label: 'Daily Log' });

/** Throw a draft away: what waits on the phone for it goes, and a draft the
 *  server holds is removed there (its author, never submitted). True when it
 *  is gone; false when the server's copy has to wait for signal. */
export async function discardLog(log) {
  clearFieldDraft('log', logDraftId(log));      // what was typed on this phone and not saved
  let entries = [];
  try { entries = await listEntries(); } catch { /* none */ }
  const made = log.createEntryId ? entries.find((x) => x.id === log.createEntryId) || await getEntry(log.createEntryId).catch(() => null) : null;
  const waiting = entries.filter((x) => x.group === logGroup(log.id) && x.state !== 'sent');
  // Last made first, so nothing is left waiting on an entry that went.
  for (const x of waiting.slice().reverse()) await discardEntry(x.id);
  const onServer = log.local ? (made?.state === 'sent' ? made.result?.id || log.id : '') : log.id;
  if (!onServer) return true;
  if (isOffline()) return false;
  await api.discardConstructionLog(onServer);
  return true;
}

// ── Job photos, punch, field tickets ─────────────────────────────────────────
export const addJobPhoto = (project, file, meta = {}) => fieldWrite(K.JOB_PHOTO, {
  payload: { projectId: project.id, meta }, files: [file], group: `construction:photos:${project.id}`, label: 'Job Photo',
});
const punchGroup = (jobId) => `construction:punch:${jobId}`;
export const addPunch = (jobId, body) => fieldWrite(K.PUNCH_ADD, { id: body.id, payload: { jobId, body }, group: punchGroup(jobId), label: 'Punch Item' });
export const markPunchDone = (jobId, taskId, done, photo) => fieldWrite(K.PUNCH_DONE, {
  payload: { jobId, taskId, done }, files: photo ? [photo] : [], group: punchGroup(jobId), label: 'Punch Item',
});
export const markPunchVerified = (jobId, taskId, verified) => fieldWrite(K.PUNCH_VERIFY, {
  payload: { jobId, taskId, verified }, group: punchGroup(jobId), label: 'Punch Item',
});
/** A field ticket, photos and the customer's signature with it. */
export const sendFieldTicket = (jobId, id, body, photos = [], signature = null) => fieldWrite(K.TICKET, {
  id, payload: { jobId, body, photoCount: photos.length }, files: [...photos, ...(signature ? [signature] : [])],
  group: `construction:ticket:${id}`, label: 'Field Ticket',
});
