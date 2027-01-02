// What is typed in the field, kept on the phone as it is typed (01/01/2027):
// a Daily Log and a Field Ticket lived on the screen alone, and a phone that
// closed the app - the camera open, another app, a tapped notification - took
// the notes, the photos and the customer's signature with it. Same shape as a
// form's draft (forms/formDraft.js): one per person and record on this
// device, photos in the phone's one blob store under `draft:<id>`. Nothing is
// kept while acting as someone, like the outbox. It goes once the record is
// sent (or safe in the outbox), and after 14 days, like the photos with it.
import { currentIdentity } from '../../lib/offline/identity';

// A daily log's own name here: the job, the day and whose it is - the id a log
// started with no signal changes when the server answers.
export const logDraftId = (log, projectId = '') => `${log.projectId || projectId}:${log.logDate || ''}:${String(log.authorEmail || '').toLowerCase()}`;

const MAX_AGE_MS = 14 * 24 * 3600 * 1000;
const who = () => { const me = currentIdentity(); return me && !me.actAs ? me.email : ''; };
const keyOf = (kind, id) => { const me = who(); return me ? `nexus.fieldDraft.${me}.${kind}.${id}` : ''; };

/** { ...fields, savedAt } as kept, or null. */
export function loadFieldDraft(kind, id) {
  const key = keyOf(kind, id);
  if (!key) return null;
  try {
    const d = JSON.parse(localStorage.getItem(key) || 'null');
    if (!d || typeof d !== 'object') return null;
    if (Date.now() - Date.parse(d.savedAt || 0) > MAX_AGE_MS) { localStorage.removeItem(key); return null; }
    return d;
  } catch { return null; }
}

export function saveFieldDraft(kind, id, fields) {
  const key = keyOf(kind, id);
  if (!key) return;
  try { localStorage.setItem(key, JSON.stringify({ ...fields, savedAt: new Date().toISOString() })); } catch { /* storage blocked or full: the screen still has it */ }
}

export function clearFieldDraft(kind, id) {
  const key = keyOf(kind, id);
  if (!key) return;
  try { localStorage.removeItem(key); } catch { /* storage blocked */ }
}
