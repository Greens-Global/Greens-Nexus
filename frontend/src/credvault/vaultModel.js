// Credential Vault - pure helpers behind the rebuilt screen (Oct 14 2026).
// No React, no API: what a row means (health, access, rotation), which rows a
// collection holds, how the list is filtered and sorted, and how a deep link
// (`sub`) is read. Tested in vaultModel.test.js.
import { formatDate, formatTime } from "../lib/datetime";

export const ACCESS_LABEL = {
  admin: "Admin", owner: "Owner", backup: "Backup Owner", head: "Department Head", shared: "Shared With You",
  department: "Your Department", company: "Your Company", group: "Your Group", person: "Shared With You",
  view: "View Only", request: "Request Access",
};
export const audienceKey = (a) => `${a.kind}:${(a.value || "").toLowerCase()}`;

export const DURATIONS = [
  { key: "1h", label: "1 Hour", ms: 3600000 }, { key: "4h", label: "4 Hours", ms: 14400000 },
  { key: "8h", label: "8 Hours", ms: 28800000 }, { key: "24h", label: "24 Hours", ms: 86400000 },
  { key: "7d", label: "7 Days", ms: 7 * 86400000 },
];
export const ROTATION_CHOICES = [60, 90, 180, 365];
export const WARN_DAYS = 10;        // rotation due within this many days = "due soon"
export const EXPIRY_WARN_DAYS = 30;

export const rotationDaysLeft = (c) => (c.rotationMax || 90) - (c.rotatedDays || 0);

// Why a flag is up (11/13/2026: "I did random passwords and this was noted as
// found in a breach"). The check is exact - the very password is on Have I Been
// Pwned's list of leaked ones - and a made-up one is often there too.
export const BREACH_HINT = "This exact password is on public lists of leaked passwords (Have I Been Pwned). Attackers try those first - even one you made up yourself, like a keyboard pattern or a word with numbers. Change it on the site using Generate, then save it here.";
export const SHARED_OUTSIDE_HINT = "This password was shown to someone outside Nexus. Change it on the site and save the new one here once they are done.";
export const WEAK_HINT = "Short or easy to guess. Use 12 or more characters mixing letters, numbers and symbols - Generate makes one.";

/** The owners who did not move it to the trash: one of them, or an admin,
 *  confirms a permanent delete (11/13/2026, routers/credvault._second_owners). */
export function secondOwners(c, by = c.deletedBy) {
  const who = (by || "").toLowerCase();
  return [...new Set([c.owner, c.backupOwner].map((e) => (e || "").toLowerCase()))].filter((e) => e && e !== who);
}

/** The dated things wrong with a credential, worst first. */
export function healthFlags(c) {
  const f = [];
  if (c.breached) f.push({ key: "breached", label: "Found in a Breach", tone: "bad", hint: BREACH_HINT });
  if (c.expiresInDays != null && c.expiresInDays < 0) f.push({ key: "expired", label: "Expired", tone: "bad" });
  if (c.strength === "weak") f.push({ key: "weak", label: "Weak Password", tone: "bad", hint: WEAK_HINT });
  const left = rotationDaysLeft(c);
  if (left < 0) f.push({ key: "overdue", label: `Rotation Overdue ${Math.abs(left)}d`, tone: "bad" });
  if (c.reused) f.push({ key: "reused", label: "Reused Password", tone: "warn" });
  if (c.sharedOutside) f.push({ key: "sharedOutside", label: "Shared Outside", tone: "bad", hint: SHARED_OUTSIDE_HINT });
  if (left >= 0 && left <= WARN_DAYS) f.push({ key: "dueSoon", label: left === 0 ? "Rotation Due Today" : `Rotation Due in ${left}d`, tone: "warn" });
  if (c.expiresInDays != null && c.expiresInDays >= 0 && c.expiresInDays <= EXPIRY_WARN_DAYS) {
    f.push({ key: "expiring", label: c.expiresInDays === 0 ? "Expires Today" : `Expires in ${c.expiresInDays}d`, tone: "warn" });
  }
  return f;
}
export function healthTone(c) {
  const f = healthFlags(c);
  if (f.some((x) => x.tone === "bad")) return "bad";
  if (f.length) return "warn";
  return "ok";
}
export function rotationDueDate(c) {
  return formatDate(new Date(Date.now() + rotationDaysLeft(c) * 86400000));
}

/** Rows that are live (not in the trash). */
export const live = (creds) => creds.filter((c) => !c.deletedAt);
export const trashed = (creds) => creds.filter((c) => c.deletedAt);

/** Which collection a row belongs to - the sentence's phrases and the Trash
 *  ("shared" is listLogins' own sharedWithMe). Emails are matched case-blind:
 *  the stored owner and the signed-in address do not always agree. */
export function inCollection(c, key, { myEmail = "" } = {}) {
  if (key === "trash") return !!c.deletedAt;
  if (c.deletedAt) return false;
  if (key === "all") return true;
  const me = (myEmail || "").toLowerCase();
  if (key === "mine") return !!me && ((c.owner || "").toLowerCase() === me || (c.backupOwner || "").toLowerCase() === me);
  if (key === "attention") return c.canReveal && healthFlags(c).length > 0;
  if (key === "nobackup") return c.canEdit && !c.backupOwner;
  return true;
}

export function sortCredentials(rows, col = "name") {
  const rank = { bad: 0, warn: 1, ok: 2 };
  const cmp = {
    name: (a, b) => (a.name || "").localeCompare(b.name || ""),
    dept: (a, b) => (a.dept || "").localeCompare(b.dept || "") || (a.name || "").localeCompare(b.name || ""),
    owner: (a, b) => (a.owner || "").localeCompare(b.owner || ""),
    rotated: (a, b) => (b.rotatedDays || 0) - (a.rotatedDays || 0),
    health: (a, b) => rank[healthTone(a)] - rank[healthTone(b)],
  }[col] || (() => 0);
  return [...rows].sort(cmp);
}

/** A deep link: "approvals" | "personal" | "activity" | "trash" | "cred-<id>" | a collection key. */
export function parseSub(sub) {
  const s = (sub || "").trim();
  if (!s) return { tab: null, credId: null, collection: null };
  if (s.startsWith("cred-")) return { tab: "vault", credId: s.slice(5), collection: null };
  // From the header search (12/11/2026): the login was opened there - show its sign-in card.
  if (s.startsWith("signin-")) return { tab: "vault", credId: null, collection: null, signInId: s.slice(7) };
  // The header's Create menu (Oct 29 2026): the vault with New Credential open.
  if (s === "new") return { tab: "vault", credId: null, collection: null, create: true };
  if (["approvals", "personal", "activity"].includes(s)) return { tab: s, credId: null, collection: null };
  if (["trash", "mine", "shared", "attention", "favorites", "nobackup"].includes(s)) return { tab: "vault", credId: null, collection: s };
  return { tab: "vault", credId: null, collection: null };
}

export function verifiedLabel(untilMs, now = Date.now()) {
  if (!untilMs || untilMs <= now) return "";
  return `Verified until ${formatTime(new Date(untilMs))}`;
}

/** "1h 05m" above an hour, "04:32" below. */
export function timeLeft(ms) {
  const left = Math.max(0, ms);
  const h = Math.floor(left / 3600000), m = Math.floor((left % 3600000) / 60000), s = Math.floor((left % 60000) / 1000);
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/** A date input's "YYYY-MM-DD" as a LOCAL day (new Date(iso) would read it as UTC midnight). */
export function localDay(iso, endOfDay = false) {
  const [y, m, d] = (iso || "").split("-").map(Number);
  if (!y || !m || !d) return null;
  return endOfDay ? new Date(y, m - 1, d, 23, 59, 59, 999).getTime() : new Date(y, m - 1, d).getTime();
}

export function logMatches(e, { query = "", action = "All", from = "", to = "" }) {
  if (action !== "All" && e.action !== action) return false;
  const lo = localDay(from), hi = localDay(to, true);
  if (lo && e.ts && e.ts < lo) return false;
  if (hi && e.ts && e.ts > hi) return false;
  const q = query.trim().toLowerCase();
  if (q && !`${e.actor} ${e.cred} ${e.dept} ${e.action}`.toLowerCase().includes(q)) return false;
  return true;
}

export const FAVORITES_KEY = "nexus:vault-favorites";
export function readFavorites() {
  try { return new Set(JSON.parse(localStorage.getItem(FAVORITES_KEY) || "[]")); } catch { return new Set(); }
}
export function writeFavorites(set) {
  try { localStorage.setItem(FAVORITES_KEY, JSON.stringify([...set])); } catch { /* private mode */ }
}

// ── Recently Used (Oct 29 2026) ─────────────────────────────────────────────
export const RECENT_KEY = "nexus:vault-recent";
export const RECENT_MAX = 8;
export function readRecents() {
  try { const v = JSON.parse(localStorage.getItem(RECENT_KEY) || "[]"); return Array.isArray(v) ? v : []; } catch { return []; }
}
export function noteRecent(id, list = readRecents()) {
  const next = [id, ...list.filter((x) => x !== id)].slice(0, RECENT_MAX);
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(next)); } catch { /* private mode */ }
  return next;
}
/** "dcc.godaddy.com" from a link; "" when there is none. */
export function siteOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return ""; }
}
/** The audit export: one row per department over the rows I can read the health of. */
export function healthByDept(rows) {
  const liveRows = rows.filter((c) => !c.deletedAt);
  const depts = [...new Set(liveRows.map((c) => c.dept || "Other"))].sort((a, b) => a.localeCompare(b));
  return depts.map((d) => {
    const mine = liveRows.filter((c) => (c.dept || "Other") === d);
    const known = mine.filter((c) => c.canReveal);
    const has = (key) => known.filter((c) => healthFlags(c).some((f) => f.key === key)).length;
    return { dept: d, total: mine.length, breached: has("breached"), weak: has("weak"), reused: has("reused"), overdue: has("overdue"),
      expiring: has("expiring") + has("expired"), noBackup: mine.filter((c) => !c.backupOwner).length,
      critical: mine.filter((c) => c.tier === "Critical").length };
  });
}
/** The audit export: who can open what, one row per login - never a password. */
export function auditRows(rows, nameOf = (e) => e) {
  return rows.filter((c) => !c.deletedAt).map((c) => ({
    Name: c.name, Department: c.dept || "", Type: c.type, Tier: c.tier,
    Owner: nameOf(c.owner), "Backup Owner": c.backupOwner ? nameOf(c.backupOwner) : "",
    "Who Can Open": (c.audiences || []).map((a) => `${a.kind === "person" ? nameOf(a.value) : a.label}${a.level === "view" ? " (view only)" : ""}`).join("; ") || (c.tier === "Critical" ? "Owners and admins" : `Everyone in ${c.dept || "its department"}`),
    "Shared Right Now": Math.max(0, (c.sharedWith || 1) - 1),
    "Last Rotated": c.rotatedAt ? formatDate(c.rotatedAt) : "", "Rotate Every (days)": c.rotationMax || 90,
    Expires: c.expiresAt ? formatDate(c.expiresAt) : "",
    Health: c.canReveal ? (healthFlags(c).map((f) => f.label).join(", ") || "Healthy") : "",
  }));
}

// ── One list (Neil, 11/18/2026) ─────────────────────────────────────────────
// Passwords is a Dashboard tab with ONE list: search is the filter, the
// sentence above the list is the menu (its phrases are the old collections),
// and a row carries its state as words. Nothing here reads the API.

/** A flag as words for the row's own line: "rotation 12 days overdue". */
export function flagWords(f, c) {
  const days = (n) => `${n} day${n === 1 ? "" : "s"}`;
  const left = rotationDaysLeft(c);
  switch (f.key) {
    case "breached": return "found in a breach";
    case "expired": return "expired";
    case "weak": return "weak password";
    case "overdue": return `rotation ${days(Math.abs(left))} overdue`;
    case "reused": return "reused password";
    case "sharedOutside": return "shared outside";
    case "dueSoon": return left === 0 ? "rotation due today" : `rotation due in ${days(left)}`;
    case "expiring": return c.expiresInDays === 0 ? "expires today" : `expires in ${days(c.expiresInDays)}`;
    default: return (f.label || "").toLowerCase();
  }
}

/** Everything a search may find a login by - never a password. The six
 *  filters this replaced (company, department, location, type, tier, owner)
 *  are all words in here, so "operations critical" still narrows to them. */
export function loginHaystack(c, nameOf = (e) => e) {
  const flags = c.canReveal && !c.deletedAt ? healthFlags(c).map((f) => `${f.label} ${flagWords(f, c)}`).join(" ") : "";
  return [c.name, c.username, c.dept, c.siteName, c.companyName, ...(c.companyNames || []), c.url, c.note, c.type, c.tier,
    c.owner, nameOf(c.owner), c.backupOwner, c.backupOwner ? nameOf(c.backupOwner) : "", ACCESS_LABEL[c.access], flags]
    .filter(Boolean).join(" ").toLowerCase();
}
/** Every word typed is found somewhere on the login. */
export function matchesQuery(c, query, nameOf) {
  const words = (query || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = loginHaystack(c, nameOf);
  return words.every((w) => hay.includes(w));
}

/** The companies a login is filed under, by name: its home company and every
 *  company its company / department rows name. `cos` = { id: name }. */
export function companyNamesOf(c, cos = {}) {
  const ids = new Set(c.companyId ? [c.companyId] : []);
  for (const a of c.audiences || []) {
    if (a.kind === "company") { if (!a.value) return ["All Companies"]; ids.add(a.value); }
    else if (a.kind === "department" && String(a.value).includes(":")) ids.add(String(a.value).split(":")[0]);
  }
  return [...ids].map((id) => cos[id]).filter(Boolean);
}

// ── Narrow to one value (Ankush, 12/08/2026) ────────────────────────────────
// Search stays the filter (Neil, 11/18/2026), with Department also a picker on
// the first line (Neil, 12/18/2026 - deptCounts). What it
// gains: while you type, the departments, companies, owners, locations, types
// and tiers that match are offered under the box, each with its count; picking
// one narrows the list to EXACTLY that value, so "IT" no longer also finds
// "Reddit" and "HR" no longer finds "Chrome".
export const FACET_LABEL = { dept: "Department", company: "Company", owner: "Owner", site: "Location", type: "Type", tier: "Tier" };
/** What a login can be narrowed by: [{ kind, value, label }]. */
export function facetsOn(c, nameOf = (e) => e) {
  return [
    c.dept && { kind: "dept", value: c.dept, label: c.dept },
    ...(c.companyNames?.length ? c.companyNames : c.companyName ? [c.companyName] : []).map((n) => ({ kind: "company", value: n, label: n })),
    c.owner && { kind: "owner", value: c.owner.toLowerCase(), label: nameOf(c.owner) },
    c.siteName && { kind: "site", value: c.siteName, label: c.siteName },
    c.type && { kind: "type", value: c.type, label: c.type },
    c.tier && { kind: "tier", value: c.tier, label: c.tier },
  ].filter(Boolean);
}
/** What is picked: one value per kind at most (a department and a company
 *  from the pickers on the first line, or what was offered under the search).
 *  Kept as null (nothing), one pick, or a list of picks when there are several,
 *  so a single pick reads exactly as it always has. */
export const picksOf = (facet) => (!facet ? [] : Array.isArray(facet) ? facet : [facet]);
export const packPicks = (list) => (!list.length ? null : list.length === 1 ? list[0] : list);
export const pickOf = (facet, kind) => picksOf(facet).find((f) => f.kind === kind) || null;
/** `facet` with `pick` in place of any pick of the same kind - or that kind taken off when `pick` has no value. */
export const withPick = (facet, kind, pick = null) => packPicks([...picksOf(facet).filter((f) => f.kind !== kind), ...(pick?.value ? [{ kind, value: pick.value, label: pick.label || pick.value }] : [])]);
// A login open to every company is in every company's list.
const matchesPick = (c, p, nameOf) => facetsOn(c, nameOf).some((f) => f.kind === p.kind && (f.value === p.value || (p.kind === "company" && f.value === "All Companies")));
export const inFacet = (c, facet, nameOf) => picksOf(facet).every((p) => matchesPick(c, p, nameOf));
/** The values that match what is typed, the ones starting with it first, then the most used. */
export function suggestFacets(rows, query, nameOf, max = 6) {
  const q = (query || "").trim().toLowerCase();
  if (!q) return [];
  const found = new Map();
  for (const c of live(rows)) {
    for (const f of facetsOn(c, nameOf)) {
      const key = `${f.kind}:${f.value}`;
      found.set(key, { ...f, count: (found.get(key)?.count || 0) + 1 });
    }
  }
  const rank = (f) => (f.label.toLowerCase().startsWith(q) ? 0 : 1);
  return [...found.values()]
    .filter((f) => f.label.toLowerCase().split(/[\s@._-]+/).some((w) => w.startsWith(q)) || f.label.toLowerCase().startsWith(q))
    .sort((a, b) => rank(a) - rank(b) || b.count - a.count || a.label.localeCompare(b.label))
    .slice(0, max);
}

/** Every department on the logins in sight, A to Z, with how many (Neil,
 *  12/18/2026: "make the UI easy to filter the departments at the top"). */
export function deptCounts(rows) {
  const n = new Map();
  for (const c of live(rows)) if (c.dept) n.set(c.dept, (n.get(c.dept) || 0) + 1);
  return [...n.entries()].map(([value, count]) => ({ value, count })).sort((a, b) => a.value.localeCompare(b.value));
}

/** Every company on the logins in sight, A to Z, with how many - a login open to
 *  every company counts in each. The Company picker stands only when there are
 *  two or more (Neil, 12/18/2026). */
export function companyCounts(rows) {
  const n = new Map();
  let everywhere = 0;
  for (const c of live(rows)) {
    const names = c.companyNames?.length ? c.companyNames : c.companyName ? [c.companyName] : [];
    if (names.includes("All Companies")) { everywhere += 1; continue; }
    for (const name of new Set(names)) n.set(name, (n.get(name) || 0) + 1);
  }
  return [...n.entries()].map(([value, count]) => ({ value, count: count + everywhere })).sort((a, b) => a.value.localeCompare(b.value));
}

/** The department the list opens on (Neil, 12/18/2026: "The default department
 *  that the person [is in] it should probably be opened up"; "Yes to all three").
 *  The last pick made in this browser wins ("" = All Departments; a department
 *  no longer in sight = All). With none: the person's own department when they
 *  can open a login in it - an Administrator and a Super Administrator (`wide`)
 *  open on All Departments. "" = All Departments. */
export const DEPT_PICK_KEY = "nexus:vault-dept";
export function defaultDept(rows, { stored = null, mine = "", wide = false } = {}) {
  const all = deptCounts(rows).map((d) => d.value);
  if (all.length < 2) return "";
  const find = (v, list) => list.find((d) => d.toLowerCase() === String(v || "").trim().toLowerCase()) || "";
  if (stored !== null) return find(stored, all);
  if (wide) return "";
  return find(mine, deptCounts(live(rows).filter((c) => c.canReveal)).map((d) => d.value));
}
/** The pick is kept per person in this browser (a department's name, nothing secret). */
export function readDeptPick(email) {
  try { const v = localStorage.getItem(`${DEPT_PICK_KEY}:${String(email || "").toLowerCase()}`); return v === null ? null : v; } catch { return null; }
}
export function writeDeptPick(email, value) {
  try { localStorage.setItem(`${DEPT_PICK_KEY}:${String(email || "").toLowerCase()}`, value || ""); } catch { /* private mode */ }
}

export const LIST_VIEWS = ["all", "mine", "shared", "attention", "nobackup", "trash"];
export const SORTS = [["name", "Name"], ["dept", "Department"], ["owner", "Owner"], ["rotated", "Oldest Rotation"], ["health", "Needs Attention First"]];
const sharedWithMe = (c) => c.access === "shared" || c.access === "person";
const inView = (c, view, myEmail) => (view === "shared" ? !c.deletedAt && sharedWithMe(c) : inCollection(c, view, { myEmail }));

/** The sentence above the list: how many of each, over what the API returned. */
export function sentenceCounts(rows, myEmail = "") {
  const liveRows = live(rows);
  return {
    open: liveRows.filter((c) => c.canReveal).length,
    mine: liveRows.filter((c) => inView(c, "mine", myEmail)).length,
    shared: liveRows.filter(sharedWithMe).length,
    attention: liveRows.filter((c) => inView(c, "attention", myEmail)).length,
    nobackup: liveRows.filter((c) => inView(c, "nobackup", myEmail)).length,
    locked: liveRows.filter((c) => !c.canReveal).length,
    trash: trashed(rows).length,
  };
}

/** The list itself. With nothing typed, no phrase picked and the usual sort it
 *  reads Favorites, Recently Used, All (a row in one group only); anything
 *  else is one flat list. `locked` = logins that exist but are not mine to
 *  open; they follow the search and show only on the whole list. `facet` =
 *  one value picked under the search box ({ kind, value }). Sorted by
 *  department, the list reads as one titled group per department. */
export function listLogins(rows, { view = "all", query = "", favorites = new Set(), recents = [], sort = "name", myEmail = "", nameOf, facet = null } = {}) {
  const hit = (c) => matchesQuery(c, query, nameOf) && inFacet(c, facet, nameOf);
  const by = sortCredentials;
  if (view === "trash") return { sections: [{ key: "trash", title: "", rows: by(trashed(rows).filter(hit), sort) }], locked: [], flat: true };
  const liveRows = live(rows).filter(hit);
  const locked = view === "all" ? by(liveRows.filter((c) => !c.canReveal), "name") : [];
  const open = liveRows.filter((c) => (view === "all" ? c.canReveal : inView(c, view, myEmail)));
  // No folding (Neil, 12/11/2026, change 4 of https://claude.ai/artifact/3GVvLWvsR87pzy46Bzrz7s):
  // the page opens on the logins themselves, A to Z, like Google's and Apple's password lists -
  // the 12/09 one-line-per-department fold hid every login behind a click. A department is
  // still one search or one heading away, and Sort by Department reads as titled groups.
  const byDept = () => {
    const depts = [...new Set(open.map((c) => c.dept || ""))].sort((a, b) => (a ? 0 : 1) - (b ? 0 : 1) || a.localeCompare(b));
    return depts.map((d) => {
      const mine = by(open.filter((c) => (c.dept || "") === d), "name");
      return { key: `dept:${d}`, title: d || "No Department", dept: d, rows: mine, attention: mine.filter((c) => inView(c, "attention", myEmail)).length };
    });
  };
  if (sort === "dept") return { sections: byDept(), locked, flat: true };
  if (view !== "all" || query.trim() || facet || sort !== "name") {
    return { sections: [{ key: "flat", title: "", rows: by(open, view === "attention" && sort === "name" ? "health" : sort) }], locked, flat: true };
  }
  const seen = new Set();
  const take = (c) => { seen.add(c.id); return c; };
  const favs = by(open.filter((c) => favorites.has(c.id)), "name").map(take);
  const recent = recents.map((id) => open.find((c) => c.id === id && !seen.has(c.id))).filter(Boolean).map(take);
  const rest = by(open.filter((c) => !seen.has(c.id)), "name");
  return {
    sections: [{ key: "favorites", title: "Favorites", rows: favs }, { key: "recent", title: "Recently Used", rows: recent },
      { key: "all", title: favs.length || recent.length ? "All" : "", rows: rest }].filter((s) => s.rows.length),
    locked, flat: false,
  };
}

/** Export for an Audit: what rotates next, soonest first - the old Rotates
 *  Next card, in full; like the card, only the logins the person can open. */
export function rotationRows(rows, nameOf = (e) => e) {
  return rows.filter((c) => !c.deletedAt && c.canReveal)
    .map((c) => ({ c, left: rotationDaysLeft(c) }))
    .sort((a, b) => a.left - b.left)
    .map(({ c, left }) => ({
      Name: c.name, Department: c.dept || "", Owner: nameOf(c.owner),
      "Last Rotated": c.rotatedAt ? formatDate(c.rotatedAt) : "", "Rotate Every (days)": c.rotationMax || 90,
      "Due": rotationDueDate(c), "Days Left": left,
    }));
}

// The sign-in card (SignInCard, 12/11/2026): like Safari, a weak or leaked password says so as it is used.
/** What the card says about a weak or leaked password, or nothing. */
export function signInWarning(cred) {
  if (!cred?.canReveal) return "";
  const keys = healthFlags(cred).map((f) => f.key);
  if (keys.includes("breached")) return "This password was found in a data breach. Change it once you are signed in.";
  if (keys.includes("weak")) return "This password is weak. Change it once you are signed in.";
  return "";
}
