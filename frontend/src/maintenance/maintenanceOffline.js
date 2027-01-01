// Done on a field ticket, with or without signal (01/01/2027): a technician in a
// basement could not mark a preventive ticket done at all, and the photo it
// needs was thrown away with each try. It goes through the phone's ONE outbox
// (lib/offline/outbox.js) like every other field change: the note, the checklist
// and the photos are saved on the phone and sent once when there is signal.
//
// The server closes a ticket once: a second try of one that landed is told it
// is already done, which is the first try's answer - never a second closing.
import { api } from '../api';
import { supabase } from '../lib/supabase';
import { toViewUrl } from '../lib/storageView';
import { putObject } from '../lib/storageUpload';
import { enqueue, sendNow, listEntries, registerKind } from '../lib/offline/outbox';
import { isOffline, readThrough, OfflineError } from '../lib/offline/store';

export const KIND = 'maintenance:finish';

/** One photo into the private ticket-evidence bucket (the same place and the
 *  same address as tickets/evidenceUpload.js); gives up on a dead signal. */
export async function uploadFieldPhoto(file, prefix = 'field') {
  if (!supabase) throw new Error('Storage not configured');
  const ext = (file.name?.split('.').pop() || 'jpg').toLowerCase();
  const path = `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
  await putObject({ bucket: 'ticket-evidence', path, file });
  return toViewUrl(supabase.storage.from('ticket-evidence').getPublicUrl(path).data.publicUrl);
}

/** No answer (no signal, a stalled upload, storage having a bad moment) - not a refusal. */
export const noAnswer = (e) => !!e?.isNetworkError || e?.status >= 500;

const alreadyDone = (e) => e?.status === 409 && /already done/i.test(e?.message || '');

export const finishKind = {
  async send(entry, ctx) {
    const { ticketId, body, tried } = entry.payload;
    const photos = [...(body.photos || [])];
    for (const b of entry.blobs || []) {
      photos.push(await ctx.uploadOnce(b, (file) => uploadFieldPhoto(file, 'finished').catch((e) => {
        throw noAnswer(e) ? e : Object.assign(new Error(`A photo could not be uploaded: ${e?.message || 'refused'}`), { status: 422 });
      })));
    }
    try { return await api.finishMaintenanceWork(ticketId, { ...body, photos }); } catch (e) {
      if (alreadyDone(e) && (tried || entry.attempts > 0)) return { alreadyDone: true };
      throw e;
    }
  },
  classify: (e) => (e?.status === 409 ? 'failed' : null),
  describe: (entry) => ({ title: entry.payload?.title || 'Ticket', detail: 'Marked Done' }),
};
registerKind(KIND, finishKind);

/** Mark a ticket done: `{ result }` when it landed, `{ queued }` when it waits
 *  on the phone. `files` are photos not uploaded yet. Throws the server's refusal. */
export async function finishWork(row, body, files = []) {
  const spec = { kind: KIND, group: `${KIND}:${row.id}`, label: row.codeLabel || 'Ticket', blobs: files,
    payload: { ticketId: row.id, title: [row.codeLabel, row.subject].filter(Boolean).join(' · '), body } };
  if (isOffline()) return { queued: await enqueue(spec) };
  if (files.length) return sendNow(spec);
  try { return { result: await api.finishMaintenanceWork(row.id, body) }; } catch (e) {
    if (!e?.isNetworkError) throw e;
    // It may have landed: the resend's "already done" is then its answer.
    try { return { queued: await enqueue({ ...spec, payload: { ...spec.payload, tried: true } }) }; } catch (q) { if (q instanceof OfflineError) throw e; throw q; }
  }
}

/** { ticketId: entryId } of what waits on this phone. */
export async function waitingDone() {
  const out = {};
  try { for (const e of await listEntries()) if (e.kind === KIND && e.state !== 'sent') out[e.payload.ticketId] = e.id; } catch { /* nothing kept here */ }
  return out;
}

/** My Tickets, kept on the phone. */
export const loadMyWork = (opts) => readThrough('maintenance:my-work', () => api.getMyMaintenanceWork(), opts);
