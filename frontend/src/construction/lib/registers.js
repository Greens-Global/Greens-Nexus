// The registers' facts (Neil, 11/03/2026): how long an RFI or a submittal
// has been out, and whether a row is overdue - from its own dates against
// the jobsite's today (the server's `project.today`). Pure, so the list, the
// sheet and the tests read one rule. `dayDiff` is the module's one "days
// between two days" (the jobs list and the Program table read it too).

export function dayDiff(fromISO, toISO) {
  const a = Date.parse(`${String(fromISO).slice(0, 10)}T00:00:00Z`);
  const b = Date.parse(`${String(toISO).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return Math.round((b - a) / 86400000);
}

const OPEN = {
  rfis: (r) => (r.status || 'open') === 'open',
  submittals: (r) => ['pending', 'submitted'].includes(r.status || 'pending'),
};

// Still waiting on its answer or decision.
export const isOpen = (kind, row) => !!OPEN[kind]?.(row);

const DUE = { rfis: 'dueOn', submittals: 'dueOn' };

export function isOverdue(kind, row, todayISO) {
  const due = row?.[DUE[kind]];
  return !!(due && todayISO && OPEN[kind]?.(row) && String(due).slice(0, 10) < todayISO);
}

// Days an RFI or submittal has been out: from when it went out to when it
// came back - or to today while it is still open. null for a row with no
// start, and one closed with no answer (it is not still aging).
export function daysOpen(kind, row, todayISO) {
  if (!OPEN[kind]) return null;
  const start = row.submittedOn || String(row.createdAt || '').slice(0, 10);
  if (!start) return null;
  const end = OPEN[kind](row) ? todayISO : (kind === 'rfis' ? row.answeredOn : row.returnedOn);
  if (!end) return null;
  const d = dayDiff(start, end);
  return d == null || d < 0 ? null : d;
}

// A file's name as an RFI's subject: "RFI 003 - Slab thickness.pdf" reads
// "RFI 003 - Slab thickness".
export const subjectFromFile = (name) => String(name || '').replace(/\.[A-Za-z0-9]{1,5}$/, '').replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200) || 'Untitled RFI';

export function browserTodayISO() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
