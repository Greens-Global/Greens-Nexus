// What a new hire has typed in the details form, kept while they look a number
// up in another app (phone review, 01/01/2027: a phone drops the page it is
// not showing, and every answer went with it). This browser tab only, gone
// once it is sent. An answer that could do harm on a borrowed phone - a
// Social Security or ID number, a bank account, a date of birth, anything the
// packet marks private - is never kept: only that it was answered, so the
// form can ask for it again.
const KEY = 'nexus:intake:';
const PRIVATE = /ssn|social sec|passport|licen[sc]e|aadhaar|aadhar|\bpan\b|\buan\b|permanent account|birth|\bdob\b|bank|account|routing|ifsc|iban|swift|\btin\b|\bein\b|tax|visa|alien|uscis|\bi-?9[45]?\b|\bid\b|identi|number|pin\b|password|medical|health|blood|allerg|disab|signature/i;
const words = (s) => String(s || '').replace(/[_.]+/g, ' ');

/** Is the answer to this question one that is never kept? `f`: { key, label, type, sensitive, last4 }. */
export function isPrivateAnswer(f, value = '') {
  if (f.sensitive || f.last4) return true;
  if (f.type === 'phone') return false;
  if (PRIVATE.test(words(f.key)) || PRIVATE.test(words(f.label))) return true;
  return String(value).replace(/\D/g, '').length >= 9;      // a long number, whatever the question is called
}

// The link's token is the key to the form, so the tab keeps only a mark of it.
function markOf(token) {
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (const c of String(token)) { const n = c.charCodeAt(0); a = Math.imul(a ^ n, 2654435761); b = Math.imul(b ^ n, 1597334677); }
  return (a >>> 0).toString(36) + (b >>> 0).toString(36);
}

/** `own`: the packet's questions, whose answers are in values.answers. The standard ones are kept but the date of birth. */
export function keepIntake(token, values, sameAddress, own) {
  const { dob, answers = {}, ...plain } = values;
  delete plain.address;                       // printed from its parts, by the server
  const kept = {}, again = dob ? ['dob'] : [];
  for (const f of own) {
    const v = answers[f.key];
    if (!f.key || v == null || v === '') continue;
    if (isPrivateAnswer(f, v)) again.push(f.key); else kept[f.key] = v;
  }
  try { sessionStorage.setItem(KEY + markOf(token), JSON.stringify({ plain, answers: kept, again, sameAddress })); } catch { /* private browsing: nothing is kept */ }
}
/** { plain, answers, again, sameAddress } or null. `again`: the questions that were answered and not kept. */
export function keptIntake(token) {
  try { return JSON.parse(sessionStorage.getItem(KEY + markOf(token)) || 'null'); } catch { return null; }
}
export function dropIntake(token) {
  try { sessionStorage.removeItem(KEY + markOf(token)); } catch { /* nothing kept */ }
}
