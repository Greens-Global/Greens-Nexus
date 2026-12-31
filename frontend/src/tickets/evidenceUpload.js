// Ticket evidence upload - the PRIVATE ticket-evidence bucket (CLAUDE.md:
// evidence buckets are private; the stored URL is canonical and opened through
// /files/view). Shared by the ticket form, the drawer and the Property
// Walkthrough's per-line photos. Unique paths, cached immutably.
import { supabase } from '../lib/supabase';
import { toViewUrl } from '../lib/storageView';
import { checkMedia, mediaKind, withType } from '../lib/voice';

// The Supabase project's upload limit (Storage > Settings; the bucket sets
// none of its own). Change the two together.
const STORAGE_MAX = 250 * 1024 * 1024;
const tooBig = (size) => `That file is ${(size / 1024 / 1024).toFixed(1)} MB. The limit is 250 MB - send a smaller file, or share a link to it`;

export async function uploadTicketEvidence(input, prefix = 'file') {
  if (!supabase) throw new Error('Storage not configured');
  // A voice note keeps the voice note limit (lib/voice.js). Everything else
  // is checked against storage's own limit BEFORE anything is sent: a phone
  // clip a hair over it used to upload and then be refused in storage's words.
  if (mediaKind(input) === 'audio') { const bad = checkMedia(input); if (bad) throw new Error(bad); }
  if (input.size > STORAGE_MAX) throw new Error(tooBig(input.size));
  const file = withType(input);
  const ext = (file.name.split('.').pop() || 'dat').toLowerCase();
  const path = `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
  const { data, error } = await supabase.storage.from('ticket-evidence')
    .upload(path, file, { contentType: file.type || 'application/octet-stream', upsert: false, cacheControl: '31536000' });
  if (error || !data) {
    if (/maximum allowed size|too large/i.test(error?.message || '')) {
      // Storage said no under our own number (its limit was lowered): no figure to quote.
      throw new Error(`That file is ${(file.size / 1024 / 1024).toFixed(1)} MB, which is over the upload limit - send a smaller file, or share a link to it`);
    }
    throw new Error(error?.message || 'Upload failed');
  }
  return toViewUrl(supabase.storage.from('ticket-evidence').getPublicUrl(data.path).data.publicUrl);
}
