// The People register's rules (Neil, 12/27/2026: "build round 1, go with all
// your recommendations"). ONE place for what a row says, how the list sorts
// and what the sentence counts - the screen draws, it never works these out.
import { formatDate } from '../lib/datetime';
import { formatPhone } from '../lib/phone';
import { fullName, isExternalPerson, isGone as gone } from './lib';

// Search text: lowercased with accents folded, so "jose" finds Jose with an accent.
export const fold = (v) => String(v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

const day = (iso) => formatDate(`${String(iso).slice(0, 10)}T12:00:00`);

/** What is going on with a person, as words for the row's own line - the
 *  most pressing first. `tone` colors the WORDS (bad = red, warn = amber,
 *  live = the live accent); nothing is said about someone with nothing going
 *  on. `open` names what the words open: 'role' (the waiting role change) or
 *  'checklists' (the person's Checklists tab). */
export function stateWords(e, { checklists = [], pendingRole = null } = {}) {
  const out = [];
  const left = gone(e);
  if (e.deletedAt) out.push({ key: 'removed', words: `Removed ${formatDate(e.deletedAt)}` });
  else if (e.status === 'offboarded') {
    // The status log is newest first (the server inserts at 0), so the first
    // match is the latest time they left (People review, 12/29/2026).
    const last = (e.statusLog || []).find(s => s.to === 'offboarded')?.effectiveDate;
    out.push({ key: 'left', words: last ? `Left ${day(last)}` : 'Left' });
  } else if (e.status === 'inactive') out.push({ key: 'inactive', words: 'Inactive' });
  else if (e.status === 'staged') out.push({ key: 'staged', words: 'Staged, not released' });
  if (left || e.deletedAt) return out;
  if (pendingRole) {
    out.push({ key: 'role', open: 'role', tone: pendingRole.canDecide ? 'warn' : undefined,
      words: `Role change to ${pendingRole.toRoleName || 'a new role'} ${pendingRole.canDecide ? 'waits on you' : 'awaiting approval'}` });
  }
  if (e.scheduledExit?.lastDay) out.push({ key: 'leaving', tone: 'live', words: `Leaving ${day(e.scheduledExit.lastDay)}` });
  if (e.paperwork) out.push({ key: 'paperwork', tone: 'bad', words: e.paperwork });
  if (e.status === 'onboarding') out.push({ key: 'onboarding', words: 'Onboarding' });
  for (const p of checklists) {
    const done = p.status === 'done' || (p.total > 0 && p.done >= p.total);
    if (done) continue;
    out.push({ key: `cl-${p.checklistId}`, open: 'checklists', tone: p.overdue > 0 ? 'bad' : undefined,
      words: `${p.kindLabel} ${p.done} of ${p.total}${p.overdue > 0 ? `, ${p.overdue} late` : ''}` });
  }
  if (['in_probation', 'extended'].includes(e.probation?.status) && e.probation?.endDate) {
    out.push({ key: 'probation', tone: e.probation.ending ? 'warn' : undefined, words: `Probation ends ${day(e.probation.endDate)}` });
  }
  if (isExternalPerson(e) && e.inviteStatus === 'failed') out.push({ key: 'invite', tone: 'bad', words: 'Invitation failed' });
  return out;
}

/** The second line under a name: the job title, and "external" said in words. */
export function subLine(e) {
  const ext = isExternalPerson(e);
  if (e.jobTitle) return ext ? `${e.jobTitle}, external` : e.jobTitle;
  return ext ? 'External' : 'No job title';
}

/** Lookups a row and a sort both read: the company's name, the manager's name, the state words. */
export function registerLookups({ people = [], entityName = () => '', checklists = {}, pendingRoles = {} }) {
  const byEmail = new Map(people.filter(p => p.workEmail).map(p => [p.workEmail.toLowerCase(), p]));
  return {
    companyOf: (e) => entityName(e.company) || e.externalCompany || '',
    managerOf: (e) => { const m = byEmail.get((e.managerEmail || '').toLowerCase()); return m ? fullName(m) : ''; },
    stateOf: (e) => stateWords(e, { checklists: checklists[e.id] || [], pendingRole: pendingRoles[e.id] || null }),
  };
}

export const COLUMNS = [
  { key: 'name', label: 'Name', get: (e) => fold(fullName(e)) },
  { key: 'department', label: 'Department', get: (e) => fold(e.department) },
  { key: 'company', label: 'Company', get: (e, x) => fold(x.companyOf(e)) },
  { key: 'manager', label: 'Reports To', get: (e, x) => fold(x.managerOf(e)) },
  { key: 'location', label: 'Location', get: (e) => fold(e.location) },
  { key: 'started', label: 'Started', get: (e) => e.startDate || '' },
  // Status sorts the people with something going on to the top, the pressing ones first.
  { key: 'state', label: 'Status', get: (e, x) => { const s = x.stateOf(e); return s.length ? `${{ bad: 0, warn: 1, live: 2 }[s[0].tone] ?? 3}` : ''; } },
];

export const DEFAULT_SORT = { key: 'name', dir: 1 };

/** The rows in the order the register shows them. A blank sorts last
 *  whichever way the column runs; ties fall back to the name. */
export function sortPeople(rows, sort, x, extra = null) {
  const col = (sort?.key === 'extra' && extra ? { get: (e) => fold(extra.get(e)) } : COLUMNS.find(c => c.key === sort?.key)) || COLUMNS[0];
  const dir = sort?.dir === -1 ? -1 : 1;
  const byName = (a, b) => fold(fullName(a)).localeCompare(fold(fullName(b)));
  return [...rows].sort((a, b) => {
    const va = col.get(a, x), vb = col.get(b, x);
    if (!va !== !vb) return va ? -1 : 1;
    return va < vb ? -dir : va > vb ? dir : byName(a, b);
  });
}

/** What the sentence counts: everyone the search and the two pickers leave,
 *  split the ways the list can be narrowed. A phrase at zero is not said.
 *  `keep` is any other filter the list applies (the More Details field), so
 *  a phrase never counts someone the list would not show. */
export function sentenceCounts(all, { search = '', companies = [], departments = [], keep = null } = {}) {
  const q = fold(search.trim());
  const base = all.filter(e => {
    if (typeof keep === 'function' && !keep(e)) return false;
    if (companies.length && !companies.includes(e.company)) return false;
    if (departments.length && !departments.includes((e.department || '').trim())) return false;
    return !q || [fullName(e), e.workEmail, e.employeeCode, e.jobTitle, e.department, e.externalCompany].some(v => fold(v).includes(q));
  });
  const cur = base.filter(e => !gone(e));
  const prob = (test) => cur.filter(e => test(e.probation)).length;
  return {
    current: cur.length,
    employee: cur.filter(e => !isExternalPerson(e) && e.employmentType !== 'contractor').length,
    contractor: cur.filter(e => !isExternalPerson(e) && e.employmentType === 'contractor').length,
    external: cur.filter(isExternalPerson).length,
    onboarding: cur.filter(e => e.status === 'onboarding').length,
    probation: prob(p => ['in_probation', 'extended'].includes(p?.status)),
    probationEnding: prob(p => !!p?.ending),
    probationPassed: prob(p => p?.status === 'passed'),
    probationPast: prob(p => p?.status === 'past'),
    probationRemoved: prob(p => p?.status === 'removed'),
    leaving: cur.filter(e => e.scheduledExit).length,
    paperwork: cur.filter(e => e.paperwork).length,
    inactive: base.filter(gone).length,
  };
}

/** Where a person stands in the list they were opened from, and the way to the next. */
export function walkOf(list, id, open) {
  const i = list.findIndex(e => e.id === id);
  if (i === -1) return null;
  return { index: i, total: list.length, onPrev: i > 0 ? () => open(list[i - 1].id) : null, onNext: i < list.length - 1 ? () => open(list[i + 1].id) : null };
}

/** The list on screen as CSV text: who they are and how to reach them - never pay. */
export function peopleCsv(rows, x, statusLabel) {
  // A cell a spreadsheet would run as a formula (it starts with = + - @) gets
  // an apostrophe in front, the rule of operations/csv.js - a number shown
  // with its country code starts with "+" (Neil, 12/29/2026).
  const cell = (v) => {
    let s = String(v ?? '');
    if (/^[=+\-@\t\r]/.test(s) && !/^-?\d[\d,]*(\.\d+)?%?$/.test(s)) s = `'${s}`;
    return `"${s.replace(/"/g, '""')}"`;
  };
  const head = ['Name', 'Job Title', 'Department', 'Company', 'Reports To', 'Work Email', 'Mobile Phone', 'Location', 'Start Date', 'Status'];
  return [head, ...rows.map(e => [fullName(e), e.jobTitle, e.department, x.companyOf(e), x.managerOf(e), e.workEmail, formatPhone(e.phone, e.workCountry || e.country), e.location,
    e.startDate ? formatDate(e.startDate) : '', statusLabel(e)])].map(r => r.map(cell).join(',')).join('\n');
}

// A person's address inside People: hr-p:<id>.
export const personSub = (id) => `hr-p:${id}`;
export const personOfSub = (sub) => String(sub || '').match(/^hr-p:(.+)$/)?.[1] || '';
