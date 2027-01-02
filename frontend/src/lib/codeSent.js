// "A code was sent" outlives the page (phone review, 01/01/2027): an emailed
// code is read in the mail app, and coming back reloads the page - which used
// to offer only Send Code, and a new code makes the one just read useless.
// Kept for the browser tab only, and only what the page already shows: where
// it went and when. Never the code, never the link's token.
const KEY = 'nexus:code-sent:';
const LIVE_MS = 10 * 60000;   // a code works for ten minutes

export function rememberCodeSent(what, sent) {
  try { sessionStorage.setItem(KEY + what, JSON.stringify({ channel: sent.channel || '', to: sent.to || '', at: Date.now() })); } catch { /* private browsing: the link below the button still works */ }
}
/** What was sent in the last ten minutes: { channel, to } or null. */
export function recallCodeSent(what) {
  try {
    const got = JSON.parse(sessionStorage.getItem(KEY + what) || 'null');
    return got && Date.now() - got.at < LIVE_MS ? { channel: got.channel, to: got.to } : null;
  } catch { return null; }
}
export function forgetCodeSent(what) {
  try { sessionStorage.removeItem(KEY + what); } catch { /* nothing kept */ }
}
