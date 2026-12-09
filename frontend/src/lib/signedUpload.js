// Every browser upload to Supabase storage goes through here (security fix,
// 12/09/2026). The browser used to write with the PUBLIC anon key, so storage
// had to let anyone holding that key (it ships in the bundle) write into the
// private evidence buckets. Now the API signs ONE upload at a time
// (`POST /storage/upload-url`, routers/storage_uploads.py: signed in, a known
// bucket, the folders that bucket's features use, the type and size caps, the
// record's own check) and the bytes go browser -> Supabase with that token.
//
// Paths and URLs are exactly what they were: the caller still names the path
// (unique, cached immutably - cacheControl 1 year, upsert off) and gets back the
// canonical `.../object/public/<bucket>/<path>` URL it always stored.
//
// Errors carry `.status` (the API's or storage's answer) or `.isNetworkError`
// (no answer), so the offline outbox (lib/offline/outbox.js classify) treats a
// replayed upload as before: a refusal is Not Sent, no signal waits.
import { api } from '../api';
import { supabase, supabaseUrl, supabaseAnonKey } from './supabase';

// Never stored as themselves: a page or script a signed link would render on
// the storage domain. Kept as a plain download instead (the server refuses
// them outright, so this is what keeps an attached .html or .svg working).
const ACTIVE = new Set(['text/html', 'application/xhtml+xml', 'image/svg+xml', 'text/javascript',
  'application/javascript', 'application/x-javascript', 'application/ecmascript', 'text/xml', 'application/xml']);

// A file that arrives with no type (an iPhone .mov, some pastes): its type from
// the extension, so an image bucket does not refuse a real photo.
const BY_EXT = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  heic: 'image/heic', heif: 'image/heif', pdf: 'application/pdf', mp4: 'video/mp4', mov: 'video/quicktime',
  webm: 'video/webm', m4a: 'audio/mp4', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', aac: 'audio/aac',
  csv: 'text/csv', txt: 'text/plain', doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

/** The content type a file is uploaded as. */
export function uploadType(file, contentType) {
  let t = String(contentType || file?.type || '').split(';')[0].trim().toLowerCase();
  if (!t) {
    const ext = String(file?.name || '').split('.').pop().toLowerCase();
    t = BY_EXT[ext] || 'application/octet-stream';
  }
  return ACTIVE.has(t) ? 'application/octet-stream' : t;
}

export const storageReady = () => !!supabase;

const fail = (message, status) => Object.assign(new Error(message || 'Upload failed'),
  status ? { status, statusCode: String(status) } : { isNetworkError: true });

// XHR only for progress events (a 20 MB video otherwise looks frozen) - the
// same signed endpoint and headers uploadToSignedUrl uses.
function putWithProgress(bucket, path, token, body, type, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const where = `${bucket}/${path}`.split('/').map(encodeURIComponent).join('/');
    xhr.open('PUT', `${supabaseUrl}/storage/v1/object/upload/sign/${where}?token=${encodeURIComponent(token)}`);
    xhr.setRequestHeader('authorization', `Bearer ${supabaseAnonKey}`);
    xhr.setRequestHeader('apikey', supabaseAnonKey);
    xhr.setRequestHeader('x-upsert', 'false');
    xhr.setRequestHeader('content-type', type);
    xhr.setRequestHeader('cache-control', 'max-age=31536000');
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) return resolve();
      let msg = `upload failed (${xhr.status})`;
      try { msg = JSON.parse(xhr.responseText).message || msg; } catch { /* not JSON */ }
      reject(fail(msg, xhr.status));
    };
    xhr.onerror = () => reject(fail('upload failed'));
    xhr.send(body);
  });
}

/** Upload one file to `bucket`/`path`. Resolves `{ path, publicUrl }` - the
 *  canonical URL (callers that show it pass it through toViewUrl, as before).
 *  Throws on any refusal or failure. `onProgress(fraction)` is optional. */
export async function uploadSigned(bucket, path, file, { contentType, onProgress } = {}) {
  if (!supabase) throw new Error('File storage is not configured on this build.');
  if (!file) throw new Error('There is no file to upload.');
  const type = uploadType(file, contentType);
  const link = await api.storageUploadUrl(bucket, path, type, file.size || 0);
  if (!link?.token) throw fail('The server did not sign the upload.', 502);
  const at = link.path || path;
  const body = (file.type || '') === type ? file : new File([file], file.name || 'file', { type });
  if (onProgress) {
    await putWithProgress(bucket, at, link.token, body, type, onProgress);
  } else {
    const { error } = await supabase.storage.from(bucket)
      .uploadToSignedUrl(at, link.token, body, { contentType: type, cacheControl: '31536000', upsert: false });
    if (error) throw fail(error.message, Number(error.statusCode || error.status) || 0);
  }
  return { path: at, publicUrl: supabase.storage.from(bucket).getPublicUrl(at).data.publicUrl };
}
