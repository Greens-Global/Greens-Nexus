// Contact Directory helpers (Support > Contact Directory, Oct 2026): pure
// functions the view and its tests share - search, grouping, the reporting
// tree, Teams links, availability styling, vCard and CSV export. No React,
// no network, so each is testable on its own.

// ── Reaching someone ───────────────────────────────────────────────────────
// Official Teams deep links: they open the desktop app when it is installed
// and Teams on the web otherwise. `users=` takes the person's work email.
// Teams links come from the one helper (lib/teamsLinks.js, 11/02/2026); these
// names stay for the directory's callers.
import { teamsChatUrl, teamsCallUrl, teamsVideoUrl } from '../lib/teamsLinks';
import { formatHMWords } from '../lib/hoursText';
import { isTop } from '../components/orgchart/tree';
import { tzOffsetMinutes } from '../lib/worldClockZones';
import { toCsv, downloadCsv } from '../operations/csv';
import { formatPhone, telHref as phoneHref } from '../lib/phone';
export const teamsChat  = (email) => teamsChatUrl(email);
export const teamsCall  = (email) => teamsCallUrl(email);
export const teamsVideo = (email) => teamsVideoUrl(email);
// Email opens Outlook on the web in a new tab (Neil, 10/13): a mailto: link
// handed to a web mail handler replaced the Nexus tab itself.
export const mailto     = (email) => `https://outlook.office.com/mail/deeplink/compose?to=${encodeURIComponent(email)}`;
// A number that is understood dials with its country code (lib/phone.js); `country` is the person's.
export const telHref    = (phone, country = '') => phoneHref(phone, country);

// ── Names and avatars ─────────────────────────────────────────────────────
export const initialsOf = (p) => {
  const a = (p.firstName || p.name || '?').trim();
  const b = (p.lastName || '').trim();
  return `${a[0] || ''}${b[0] || ''}`.toUpperCase() || '?';
};
// Same five hues the People module hands out (HR.jsx AVATAR_HUES), keyed on
// the email so a person keeps one color everywhere in the directory.
const HUES = ['215,75%,45%', '142,60%,35%', '30,80%,48%', '271,60%,48%', '350,65%,48%'];
export const hueOf = (key) => HUES[String(key || '').split('').reduce((n, c) => n + c.charCodeAt(0), 0) % HUES.length];

// ── Availability ──────────────────────────────────────────────────────────
// The server says WHAT (state + label + detail); this says how it looks. The
// dot colors match the app's status palette (tasks/theme.js) rather than
// inventing new ones.
// `ink` is the state said in words, dark enough to read at 12px; `color` the dot on a photo.
export const AVAILABILITY_META = {
  in:        { ink: 'var(--dk-green-ink, #15803d)', color: '#16a34a', tint: 'rgba(22,163,74,0.12)',   short: 'In' },
  break:     { ink: 'var(--dk-amber-ink, #b45309)', color: '#d97706', tint: 'rgba(217,119,6,0.14)',   short: 'Break' },
  out:       { ink: 'var(--muted)', color: '#9ca3af', tint: 'rgba(156,163,175,0.18)', short: 'Out' },
  scheduled: { ink: '#1d4ed8', color: '#2563eb', tint: 'rgba(37,99,235,0.12)',   short: 'Scheduled' },
  partial:   { ink: 'var(--dk-amber-ink, #b45309)', color: '#d97706', tint: 'rgba(217,119,6,0.14)',   short: 'Partly Out' },
  off:       { ink: '#b91c1c', color: '#dc2626', tint: 'rgba(220,38,38,0.12)',   short: 'Off' },
  holiday:   { ink: '#6d28d9', color: '#7c3aed', tint: 'rgba(124,58,237,0.12)',  short: 'Holiday' },
};
export const isOffToday = (p) => ['off', 'holiday'].includes(p?.availability?.state);

// Teams presence (Graph availability/activity -> dot color + label), the
// same colors Teams uses so a dot here means what it means there.
const PRESENCE_COLOR = { green: '#16a34a', red: '#dc2626', amber: '#d97706', gray: '#9ca3af', purple: '#a21caf' };
const PRESENCE_BY_AVAILABILITY = {
  Available: ['green', 'Available'], AvailableIdle: ['green', 'Available'],
  Busy: ['red', 'Busy'], BusyIdle: ['red', 'Busy'], DoNotDisturb: ['red', 'Do Not Disturb'],
  Away: ['amber', 'Away'], BeRightBack: ['amber', 'Be Right Back'],
  Offline: ['gray', 'Offline'], PresenceUnknown: ['gray', 'Offline'],
};
const PRESENCE_ACTIVITY_LABEL = {
  InACall: 'On a Call', InAConferenceCall: 'On a Call', InAMeeting: 'In a Meeting', Presenting: 'Presenting',
  UrgentInterruptionsOnly: 'Urgent Only', OffWork: 'Off Work',
};
// {color, label} or null when Graph has nothing for the person.
export function presenceOf(presence) {
  if (!presence?.availability) return null;
  // Automatic replies on wins, as the purple mark does in Teams.
  if (presence.outOfOffice || presence.activity === 'OutOfOffice') return { color: PRESENCE_COLOR.purple, label: 'Out of Office' };
  const [tone, label] = PRESENCE_BY_AVAILABILITY[presence.availability] || ['gray', presence.availability];
  return { color: PRESENCE_COLOR[tone], label: PRESENCE_ACTIVITY_LABEL[presence.activity] || label };
}

// ── Search ────────────────────────────────────────────────────────────────
// Every word typed must match somewhere in the person's name, title,
// department, division, company, office, city or email. "acc dan" finds Dan
// in Accounting; "dan acc" finds the same row. Ranking: a name that STARTS
// with the query wins, then a name containing it, then everything else, each
// band alphabetical - predictable beats clever.
const haystack = (p) => [p.name, p.firstName, p.lastName, p.jobTitle, p.designation, p.department, p.division,
  p.companyName, p.location, p.city, p.state, p.email].filter(Boolean).join(' ').toLowerCase();

export function searchPeople(people, query) {
  const q = (query || '').trim().toLowerCase();
  if (!q) return people;
  const words = q.split(/\s+/).filter(Boolean);
  const hits = people.filter((p) => {
    const h = haystack(p);
    return words.every((w) => h.includes(w));
  });
  const band = (p) => {
    const n = (p.name || '').toLowerCase();
    if (n.startsWith(q)) return 0;
    if (n.split(/\s+/).some((w) => w.startsWith(q))) return 1;
    if (n.includes(q)) return 2;
    return 3;
  };
  return hits
    .map((p) => [band(p), p])
    .sort((a, b) => a[0] - b[0] || a[1].name.localeCompare(b[1].name))
    .map(([, p]) => p);
}

// ── Grouping (Departments lens) ───────────────────────────────────────────
// One list by department, across every company (Neil, 10/13: by department
// only, never split by company), departments A-Z and the people in each A-Z
// by the name as shown. Leads keep their badge, not a place at the top.
export const NO_DEPARTMENT = 'No Department';
const byName = (a, b) => (a.name || '').localeCompare(b.name || '', undefined, { sensitivity: 'base' });
export const byLastName = (a, b) => (a.lastName || a.name).localeCompare(b.lastName || b.name) || a.name.localeCompare(b.name);

export function groupByDepartment(people) {
  // Keyed case-insensitively so "Accounting" in two companies is one group.
  const groups = new Map();
  const shown = new Map();
  for (const p of people) {
    const label = (p.department || '').trim() || NO_DEPARTMENT;
    const key = label.toLowerCase();
    if (!groups.has(key)) { groups.set(key, []); shown.set(key, label); }
    groups.get(key).push(p);
  }
  const none = NO_DEPARTMENT.toLowerCase();
  const keys = [...groups.keys()].sort((a, b) => {
    if (a === none) return 1;
    if (b === none) return -1;
    return a.localeCompare(b);
  });
  return keys.map((key) => ({ name: shown.get(key), people: groups.get(key).sort(byName) }));
}

// ── Reporting tree (Reporting Line lens) ──────────────────────────────────
// Roots are people whose manager is not in the list (no manager, or one the
// viewer cannot see). A manager cycle (A reports to B reports to A) must not
// hang the walk, so each person is placed once and a repeat is a root.
export function buildTree(people) {
  const byEmail = new Map(people.map((p) => [p.email, p]));
  const kids = new Map();
  const roots = [];
  for (const p of people) {
    const m = (p.managerEmail || '').toLowerCase();
    if (m && m !== p.email && byEmail.has(m)) {
      if (!kids.has(m)) kids.set(m, []);
      kids.get(m).push(p);
    } else {
      roots.push(p);
    }
  }
  const seen = new Set();
  const node = (p, depth) => {
    seen.add(p.email);
    const children = (kids.get(p.email) || []).filter((c) => !seen.has(c.email)).sort(byLastName);
    return { person: p, depth, children: children.map((c) => node(c, depth + 1)) };
  };
  const tree = roots.sort(byLastName).map((r) => node(r, 0));
  // Anyone only reachable through a cycle never got placed - surface them.
  for (const p of people) if (!seen.has(p.email)) tree.push(node(p, 0));
  return tree;
}

// Walks up from a person to the top: [manager, manager's manager, ...].
export function chainUp(person, byEmail, max = 8) {
  const out = [];
  let cur = person;
  const seen = new Set([person.email]);
  while (cur && out.length < max) {
    const m = byEmail.get((cur.managerEmail || '').toLowerCase());
    if (!m || seen.has(m.email)) break;
    out.push(m);
    seen.add(m.email);
    cur = m;
  }
  return out;
}

export const directReports = (person, people) =>
  people.filter((p) => (p.managerEmail || '').toLowerCase() === person.email && p.email !== person.email).sort(byLastName);

// "My team" = my manager, my peers (same manager) and my direct reports.
export function myTeam(me, people) {
  if (!me) return [];
  const mgr = (me.managerEmail || '').toLowerCase();
  return people.filter((p) => p.email !== me.email && (
    p.email === mgr
    || (mgr && (p.managerEmail || '').toLowerCase() === mgr)
    || (p.managerEmail || '').toLowerCase() === me.email));
}

// ── Org Chart lens ────────────────────────────────────────────────────────
// A chart draws the trees; a root with nobody under them is not a tree, it is
// a person who is not connected (no manager on record, or a manager outside
// the companies the viewer can see), and is listed beside the chart instead
// of stretching it one lone card wider. A principal is the top by design
// (orgchart/tree.js isTop), so they are on the chart with or without a team.
export function splitTree(tree) {
  const on = (n) => n.children.length > 0 || isTop(n.person.jobTitle, n.person.managerEmail);
  return {
    trees: tree.filter(on),
    loose: tree.filter((n) => !on(n)).map((n) => n.person),
  };
}

// The functional division a person belongs to: their own tag when they lead
// one, else the nearest tagged manager above them - the same rule People's
// org chart colors by, so a division reads the same on both charts.
export function inheritedDivision(person, byEmail, cache = new Map()) {
  let cur = person;
  const path = [];
  for (let hops = 0; cur && hops < 30; hops++) {
    if (cache.has(cur.email)) { const d = cache.get(cur.email); path.forEach((e) => cache.set(e, d)); return d; }
    const own = (cur.division || '').trim();
    if (own) { path.forEach((e) => cache.set(e, own)); cache.set(cur.email, own); return own; }
    path.push(cur.email);
    const m = byEmail.get((cur.managerEmail || '').toLowerCase());
    if (!m || m.email === cur.email || path.includes(m.email)) break;
    cur = m;
  }
  path.forEach((e) => cache.set(e, ''));
  return '';
}

export const divisionNames = (people) => [...new Set(people.map((p) => (p.division || '').trim()).filter(Boolean))].sort();

// ── Local time ────────────────────────────────────────────────────────────
export function localTimeLabel(timeZone, now = new Date()) {
  try {
    const time = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone }).format(now);
    const zone = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'short' })
      .formatToParts(now).find((x) => x.type === 'timeZoneName')?.value || '';
    return `${time} ${zone}`.trim();
  } catch {
    return '';
  }
}

// Hours apart from the viewer, as "+9h 30m" / "-3h" / '' when the same clock
// (hours and minutes, never "9.5h" - Neil, 11/04/2026).
export function offsetFromViewer(timeZone, now = new Date()) {
  try {
    // Each zone's distance from UTC at this moment, never the day of the
    // month: at noon Pacific on 12/31 India is already on 01/01, and counting
    // days left that row blank (People review, 12/29/2026).
    const diff = tzOffsetMinutes(timeZone, now) - tzOffsetMinutes(Intl.DateTimeFormat().resolvedOptions().timeZone, now);
    if (diff > 14 * 60 || diff < -14 * 60 || diff === 0) return '';
    return formatHMWords(diff, { sign: true, compact: true });
  } catch {
    return '';
  }
}

// ── Export ────────────────────────────────────────────────────────────────
// vCard 3.0 - what Outlook, iOS and Android all import. Values are escaped
// per RFC 6350 (commas, semicolons, backslashes, newlines).
const vEsc = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/,/g, '\\,').replace(/;/g, '\\;');
export function vCardOf(p) {
  const lines = [
    'BEGIN:VCARD', 'VERSION:3.0',
    `N:${vEsc(p.lastName)};${vEsc(p.firstName)};;;`,
    `FN:${vEsc(p.name)}`,
  ];
  if (p.companyName || p.department) lines.push(`ORG:${vEsc(p.companyName)};${vEsc(p.department)}`);
  if (p.jobTitle) lines.push(`TITLE:${vEsc(p.jobTitle)}`);
  if (p.email) lines.push(`EMAIL;TYPE=INTERNET,WORK:${p.email}`);
  // Numbers go out the one way they are shown (Neil, 12/29/2026), with the country code a contact app can dial.
  const tel = (n) => vEsc(formatPhone(n, p.country));
  if (p.officePhone) lines.push(`TEL;TYPE=WORK,VOICE:${tel(p.officePhone)}`);
  if (p.mobile) lines.push(`TEL;TYPE=CELL,VOICE:${tel(p.mobile)}`);
  (p.otherPhones || []).forEach((x) => lines.push(`TEL;TYPE=${{ 'Work Mobile': 'CELL,WORK', 'Direct Line': 'WORK', Home: 'HOME' }[x.kind] || 'CELL'},VOICE:${tel(x.number)}`));
  if (p.city || p.state || p.country) lines.push(`ADR;TYPE=WORK:;;;${vEsc(p.city)};${vEsc(p.state)};;${vEsc(p.country)}`);
  if (p.photoUrl) lines.push(`PHOTO;VALUE=URI:${p.photoUrl}`);
  if (p.timeZone) lines.push(`TZ:${p.timeZone}`);
  lines.push(`REV:${new Date().toISOString()}`, 'END:VCARD');
  return lines.join('\r\n') + '\r\n';
}

// The CSV goes through the one guarded writer (operations/csv.js, People
// review, 12/29/2026): a cell that starts with = + - @ gets an apostrophe in
// front so a spreadsheet never runs it as a formula, and the file starts with
// the mark that makes Excel read accents. A mobile kept as "+919876543210" is
// such a cell: it is written '+919876543210, every digit as stored.
// A number is written the one way it is shown (Neil, 12/29/2026:
// "+1 (760) 555-0101"), so a number that is understood starts with "+" and
// carries that apostrophe; one that is not stays as stored.
export const CSV_COLUMNS = [
  ['Name', (p) => p.name], ['Title', (p) => p.jobTitle], ['Department', (p) => p.department],
  ['Company', (p) => p.companyName], ['Email', (p) => p.email], ['Work Phone', (p) => formatPhone(p.officePhone, p.country)],
  ['Mobile', (p) => formatPhone(p.mobile, p.country)], ['Other Numbers', (p) => (p.otherPhones || []).map((x) => `${x.kind} ${formatPhone(x.number, p.country)}`).join('; ')], ['Reports To', (p) => p.managerName], ['Office', (p) => p.location],
  ['City', (p) => p.city], ['State', (p) => p.state], ['Country', (p) => p.country],
];
const csvHead = () => CSV_COLUMNS.map(([h]) => h);
const csvRows = (people) => people.map((p) => CSV_COLUMNS.map(([, f]) => f(p)));
export const csvOf = (people) => `${toCsv(csvHead(), csvRows(people))}\r\n`;
export const downloadDirectoryCsv = (filename, people) => downloadCsv(filename, csvHead(), csvRows(people));

export function downloadText(filename, text, type = 'text/plain') {
  const blob = new Blob([text], { type: `${type};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export const safeFileName = (s) => String(s || 'contact').replace(/[^\w.-]+/g, '_');

// ── Pinned contacts (per browser; a convenience, not shared state) ───────
const PIN_KEY = 'nexus-directory-pins';
export function readPins() {
  try { return JSON.parse(localStorage.getItem(PIN_KEY) || '[]').filter((x) => typeof x === 'string'); } catch { return []; }
}
export function writePins(pins) {
  try { localStorage.setItem(PIN_KEY, JSON.stringify(pins)); } catch { /* private mode */ }
}
