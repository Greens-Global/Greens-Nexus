// Teams deep links, in one place (Frontline Reach, Neil 11/02/2026). Nexus
// has no chat of its own on purpose: Greens runs on Microsoft 365, every
// employee already has Teams, and Nexus posts into it. So wherever a person
// appears, Message and Call open Teams through these links - never a second
// inbox. The directory, My Team, the time sheet nudge, the credential owner
// link and the hover card all used to build these URLs by hand.
//
// The links are the documented https://teams.microsoft.com/l/... form, which
// the Teams desktop and phone apps claim when installed and the web client
// answers otherwise. `message` is prefilled in the compose box, nothing is sent.
const TEAMS = 'https://teams.microsoft.com/l';
const clean = (email) => String(email || '').trim();

export function teamsChatUrl(email, message = '') {
  const base = `${TEAMS}/chat/0/0?users=${encodeURIComponent(clean(email))}`;
  return message ? `${base}&message=${encodeURIComponent(message)}` : base;
}
export const teamsCallUrl = (email) => `${TEAMS}/call/0/0?users=${encodeURIComponent(clean(email))}`;
export const teamsVideoUrl = (email) => `${teamsCallUrl(email)}&withVideo=true`;

/** Who can be reached on Teams: internal staff with a work email. Externals
 *  (B2B guests) are not in the company tenant, and nobody messages themselves.
 *  Takes a person object from any roster (`external` from the Tasks roster,
 *  `isExternal` from the role context, `kind: 'guest'`) or a bare email. */
export function canReachOnTeams(person, myEmail = '') {
  if (!person) return false;
  const p = typeof person === 'string' ? { email: person } : person;
  const email = clean(p.email || p.workEmail);
  if (!email || !email.includes('@')) return false;
  if (p.external || p.isExternal || p.kind === 'guest' || p.kind === 'external') return false;
  if (myEmail && email.toLowerCase() === clean(myEmail).toLowerCase()) return false;
  return true;
}

/** A Teams meeting's chat (Meeting Notes, 11/12/2026): where Teams keeps the
 *  meeting's recording and its own recap - Nexus links there, never copies. */
export const teamsMeetingChatUrl = (threadId) => `${TEAMS}/chat/${encodeURIComponent(String(threadId || '').trim())}/0`;

// Discuss in Teams (Neil, 12/05/2026): ONE group chat about a record - a task
// or a ticket - with the people on it, named after it, the record's link
// already typed. A plain deep link like the ones above: no permission, no
// setup, and nothing is sent until the person presses Send in Teams.
export const TEAMS_GROUP_MAX = 20;

/** Who a chat about a record holds: Nexus People only (an address that is
 * not in People, or an outside guest, cannot be reached on Teams), never
 * yourself, each person once, in the order given. `personById` is a Map of
 * lowercased work email -> person. */
export function teamsGroup(emails, { personById, myEmail = '' } = {}) {
  const seen = new Set();
  const out = [];
  for (const raw of emails || []) {
    const email = clean(raw);
    const key = email.toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const person = personById?.get?.(key);
    if (personById && !person) continue;
    if (!canReachOnTeams(person ? { ...person, email } : email, myEmail)) continue;
    out.push(email);
    if (out.length >= TEAMS_GROUP_MAX) break;
  }
  return out;
}

/** One chat with several people. Teams names the chat `topic` once it holds
 * three people (you and two others); with one other person it is the
 * ordinary 1:1 chat. */
export function teamsGroupChatUrl(emails, topic = '', message = '') {
  const list = (emails || []).map(clean).filter(Boolean).slice(0, TEAMS_GROUP_MAX);
  let url = `${TEAMS}/chat/0/0?users=${list.map(encodeURIComponent).join(',')}`;
  const name = String(topic || '').trim().slice(0, 120);
  if (name && list.length > 1) url += `&topicName=${encodeURIComponent(name)}`;
  return message ? `${url}&message=${encodeURIComponent(message)}` : url;
}

/** "Jordan", "Jordan and Priya", "Jordan, Priya and Marcus", "Jordan, Priya and 3 others". */
export function namesLine(names) {
  const list = names.filter(Boolean);
  if (list.length <= 1) return list[0] || '';
  if (list.length <= 3) return `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
  return `${list.slice(0, 2).join(', ')} and ${list.length - 2} others`;
}

/** The chat a record opens: `{ url, who }`, or null when there is nobody
 * else on the record who can be reached on Teams. `who` is first names. */
export function discussInTeams({ emails, personById, myEmail = '', nameOf, topic = '', link = '' }) {
  const group = teamsGroup(emails, { personById, myEmail });
  if (!group.length) return null;
  const first = (email) => String((nameOf ? nameOf(email) : '') || email).trim().split(/\s+/)[0];
  const subject = String(topic || '').trim();
  const message = [subject, link].filter(Boolean).join(' - ');
  return { url: teamsGroupChatUrl(group, subject, message), who: namesLine(group.map(first)) };
}

export const DISCUSS_HINT = 'Nothing is sent until you press Send.';
