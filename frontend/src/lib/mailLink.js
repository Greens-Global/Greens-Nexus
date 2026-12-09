// An email's Approve / Reject link (12/09/2026, Neil: a decision needs a
// Microsoft sign-in click). The Daily Briefing's plain links no longer
// decide anything: the server sends the browser to
// /dashboard/approvals?mailLink=<token> (routers/briefing_actions.py), the
// app signs the person in the normal way, and then:
//
//   GET /briefing-actions/open  answers ONLY the person the email went to -
//                               anyone else gets a 403 that names them
//                               ("This link was sent to ... Sign in as them
//                               to act on it.") - with the Approvals rows
//                               the link names;
//   approvals/focus.js          opens that request in Approvals, where the
//                               person decides with Approvals' own buttons.
//
// Nothing is decided here. Like lib/appLaunch.js the address is read ONCE
// when this module loads - before sign-in can send the browser to Microsoft
// and back - kept for this tab (sessionStorage, ten minutes) and taken off
// the address, so a reload or a copied address never opens it again.
import { api as realApi } from '../api';
import { openApproval as realOpenApproval } from '../approvals/focus';
import { dialog } from '../ui/dialog';

const KEY = 'nx-mail-link';
const MAX_AGE_MS = 10 * 60 * 1000;
const PARAM = 'mailLink';

/** Read the link off the address, keep it for this tab and clean the address. */
export function captureMailLink(win = typeof window !== 'undefined' ? window : null, now = Date.now()) {
  if (!win) return '';
  let url;
  try { url = new URL(win.location.href); } catch { return ''; }
  const token = url.searchParams.get(PARAM) || '';
  if (!token) return '';
  try { win.sessionStorage.setItem(KEY, JSON.stringify({ token, at: now })); } catch { /* storage off: the link is lost, the app still opens */ }
  url.searchParams.delete(PARAM);
  try { win.history.replaceState(win.history.state, '', `${url.pathname}${url.search}${url.hash}`); } catch { /* only read here */ }
  return token;
}

/** The link waiting in this tab - handed over once - or ''. */
export function takeMailLink(win = typeof window !== 'undefined' ? window : null, now = Date.now()) {
  if (!win) return '';
  let raw;
  try {
    raw = win.sessionStorage.getItem(KEY);
    if (raw) win.sessionStorage.removeItem(KEY);
  } catch { return ''; }
  if (!raw) return '';
  try {
    const v = JSON.parse(raw);
    return v && typeof v.token === 'string' && now - Number(v.at) <= MAX_AGE_MS ? v.token : '';
  } catch { return ''; }
}

/** Signed in: open the request the waiting link names, or say why not.
 *  `deps` is for tests. Resolves to what happened: 'opened' | 'decided' |
 *  'refused' | '' (no link). */
export async function openMailLink(deps) {
  const token = takeMailLink();
  if (!token) return '';
  const { api, openApproval, alert } = deps || DEPS;
  try {
    const r = await api.mailLinkOpen(token);
    if (r?.decided) {
      openApproval('', r.group || '');
      alert(r.decided);
      return 'decided';
    }
    openApproval(r?.keys || [], r?.group || '');
    return 'opened';
  } catch (err) {
    const detail = typeof err?.detail === 'string' && err.detail ? err.detail : 'This link could not be opened. Open Approvals to find the request.';
    alert(detail);
    return 'refused';
  }
}

const DEPS = { api: realApi, openApproval: realOpenApproval, alert: (msg) => dialog.alert(msg, { title: 'Approvals' }) };

captureMailLink();
