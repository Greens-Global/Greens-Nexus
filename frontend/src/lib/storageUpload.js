// One object to Supabase storage, browser straight to the bucket, over XHR -
// supabase-js exposes no progress, and a 20 MB video otherwise looks frozen.
// Same endpoint, same anon key and same immutable-cache header the client
// sends. Used by storeTaskFile (tasks/lib.js) and the construction uploads.
//
// It never hangs (01/01/2027): an upload that moves no bytes for STALL_MS is
// given up as "no answer" (isNetworkError), so a form's Send and the phone's
// outbox go on and the file is tried again - a signal that died without the
// phone noticing used to hold everything behind it. A slow upload that keeps
// moving is never cut off. `signal` cancels it.
import { supabaseUrl, supabaseAnonKey } from './supabase';

export const STALL_MS = 45000;

const noAnswer = () => Object.assign(new Error('The upload got no answer. Check your signal and try again.'), { isNetworkError: true });

/** Resolves when storage has it. Rejects with { status } when storage said
 *  no, { isNetworkError } when it never answered, { cancelled } on `signal`. */
export function putObject({ bucket, path, file, onProgress, signal, stallMs = STALL_MS }) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let timer;
    let over = false;
    const end = (fn, v) => { if (over) return; over = true; clearTimeout(timer); signal?.removeEventListener?.('abort', cancel); fn(v); };
    const cancel = () => { end(reject, Object.assign(new Error('Canceled.'), { cancelled: true })); xhr.abort(); };
    const alive = () => { clearTimeout(timer); timer = setTimeout(() => { end(reject, noAnswer()); xhr.abort(); }, stallMs); };
    if (signal?.aborted) { end(reject, Object.assign(new Error('Canceled.'), { cancelled: true })); return; }
    signal?.addEventListener?.('abort', cancel);
    xhr.open('POST', `${supabaseUrl}/storage/v1/object/${bucket}/${path}`);
    xhr.setRequestHeader('authorization', `Bearer ${supabaseAnonKey}`);
    xhr.setRequestHeader('apikey', supabaseAnonKey);
    xhr.setRequestHeader('x-upsert', 'false');
    xhr.setRequestHeader('content-type', file.type || 'application/octet-stream');
    xhr.setRequestHeader('cache-control', 'max-age=31536000');   // paths are unique, so the object never changes
    let sent = -1;
    xhr.upload.onprogress = (e) => {
      if (e.loaded !== sent) { sent = e.loaded; alive(); }
      if (e.lengthComputable) onProgress?.(e.loaded / e.total);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) return end(resolve);
      let msg = `upload failed (${xhr.status})`;
      let code;
      try { const body = JSON.parse(xhr.responseText); msg = body.message || msg; code = body.statusCode; } catch { /* not JSON */ }
      // The storage's answer, so a caller can tell a refusal from no signal
      // (field offline, lib/offline/outbox.js classify).
      return end(reject, Object.assign(new Error(msg), { status: xhr.status, statusCode: code }));
    };
    xhr.onerror = () => end(reject, noAnswer());
    xhr.onabort = () => end(reject, noAnswer());
    alive();
    xhr.send(file);
  });
}
