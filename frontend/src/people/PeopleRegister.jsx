// The People register (proposal, 12/27/2026): one row a person across the
// whole page - who they are, where they sit, who they report to, since when,
// and in WORDS what is going on with them - in place of the 330px rail that
// showed twelve names a page. Hairlines between rows, no card, no pill, no
// dot; a heading sorts its column. The row opens the person's own page.
import { useMemo, useState } from 'react';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { formatDate } from '../lib/datetime';
import TierMark from '../components/TierMark';
import { fullName, isExternalPerson, INACTIVE_STATUSES } from './lib';
import './peopleRegister.css';

const fold = (v) => String(v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

// What is going on with a person, as words in the row's own line. The first
// that applies leads; the tone is the words' color, never a box around them.
export function stateWords(e, { checklists = [], pendingRole = null } = {}) {
  const out = [];
  const left = INACTIVE_STATUSES.has(e.status || 'active');
  if (e.deletedAt) out.push({ words: `Removed ${formatDate(e.deletedAt)}`, tone: 'bad' });
  else if (e.status === 'offboarded') {
    const day = [...(e.statusLog || [])].reverse().find(s => s.to === 'offboarded')?.effectiveDate;
    out.push({ words: day ? `Left ${formatDate(day)}` : 'Left' });
  } else if (e.status === 'inactive') out.push({ words: 'Inactive' });
  if (!left && e.scheduledExit?.lastDay) out.push({ words: `Leaving ${formatDate(`${e.scheduledExit.lastDay.slice(0, 10)}T12:00:00`)}`, tone: 'live' });
  if (!left && e.status === 'onboarding') out.push({ words: 'Onboarding' });
  if (!left && e.paperwork) out.push({ words: e.paperwork, tone: 'bad' });
  if (!left && ['in_probation', 'extended'].includes(e.probation?.status) && e.probation?.endDate) {
    out.push({ words: `Probation ends ${formatDate(e.probation.endDate)}`, tone: e.probation.ending ? 'warn' : undefined });
  }
  for (const p of checklists) {
    const done = p.status === 'done' || (p.total > 0 && p.done >= p.total);
    if (!done) out.push({ words: `${p.kindLabel} ${p.done} of ${p.total}${p.overdue > 0 ? `, ${p.overdue} late` : ''}`, tone: p.overdue > 0 ? 'bad' : undefined });
  }
  if (pendingRole) out.push({ words: `Role change to ${pendingRole.toRoleName} ${pendingRole.canDecide ? 'waits on you' : 'waiting'}`, tone: pendingRole.canDecide ? 'warn' : undefined });
  if (!left && isExternalPerson(e) && e.inviteStatus && e.inviteStatus !== 'accepted') out.push({ words: e.inviteStatus === 'failed' ? 'Invitation failed' : 'Invited, not signed in yet', tone: e.inviteStatus === 'failed' ? 'bad' : undefined });
  return out;
}

const COLS = [
  { key: 'name', label: 'Name', get: (e) => fold(fullName(e)) },
  { key: 'department', label: 'Department', get: (e) => fold(e.department) },
  { key: 'company', label: 'Company', get: (e, x) => fold(x.companyOf(e)) },
  { key: 'manager', label: 'Reports To', get: (e, x) => fold(x.managerOf(e)) },
  { key: 'location', label: 'Location', get: (e) => fold(e.location) },
  { key: 'started', label: 'Started', get: (e) => e.startDate || '' },
  { key: 'state', label: 'Status', get: (e, x) => (x.stateOf(e)[0]?.words ? '0' : '1') + fold(fullName(e)) },
];

export default function PeopleRegister({ rows, employees, entityName, checklists = {}, pendingRoles = {}, avatar, onOpen, empty = 'Nobody matches.' }) {
  const [sort, setSort] = useState({ key: 'name', dir: 1 });
  const byEmail = useMemo(() => new Map(employees.filter(p => p.workEmail).map(p => [p.workEmail.toLowerCase(), p])), [employees]);
  const x = useMemo(() => ({
    companyOf: (e) => entityName(e.company) || e.externalCompany || '',
    managerOf: (e) => { const m = byEmail.get((e.managerEmail || '').toLowerCase()); return m ? fullName(m) : ''; },
    stateOf: (e) => stateWords(e, { checklists: checklists[e.id] || [], pendingRole: pendingRoles[e.id] }),
  }), [byEmail, entityName, checklists, pendingRoles]);
  const sorted = useMemo(() => {
    const col = COLS.find(c => c.key === sort.key) || COLS[0];
    return [...rows].sort((a, b) => {
      const va = col.get(a, x), vb = col.get(b, x);
      // A blank sorts last whichever way the column runs.
      if (!va !== !vb) return va ? -1 : 1;
      return va < vb ? -sort.dir : va > vb ? sort.dir : fold(fullName(a)).localeCompare(fold(fullName(b)));
    });
  }, [rows, sort, x]);
  const dash = <span className="ppl-reg-none">-</span>;
  return (
    <div className="ppl-reg" role="table" aria-label="People">
      <div className="ppl-reg-head" role="row">
        {COLS.map(c => (
          <button key={c.key} type="button" role="columnheader" className="ppl-reg-th" aria-sort={sort.key === c.key ? (sort.dir === 1 ? 'ascending' : 'descending') : 'none'}
            onClick={() => setSort(s => ({ key: c.key, dir: s.key === c.key ? -s.dir : 1 }))}>
            {c.label}
            {sort.key === c.key ? (sort.dir === 1 ? <ArrowUp size={12} aria-hidden="true" /> : <ArrowDown size={12} aria-hidden="true" />) : <ArrowUp size={12} className="ppl-reg-ghost" aria-hidden="true" />}
          </button>
        ))}
      </div>
      {!sorted.length && <div className="ppl-reg-empty">{empty}</div>}
      {sorted.map(e => {
        const st = x.stateOf(e);
        return (
          <button key={e.id} type="button" role="row" className="ppl-reg-row" onClick={() => onOpen(e)} data-person={e.id}>
            <span role="cell" className="ppl-reg-who">
              {avatar(e)}
              <span className="ppl-reg-names">
                <span className="ppl-reg-name">{fullName(e)}<TierMark tier={e.tier} /></span>
                <span className="ppl-reg-sub">{e.jobTitle || (isExternalPerson(e) ? 'External' : 'No job title')}{isExternalPerson(e) && e.jobTitle ? ', external' : ''}</span>
              </span>
            </span>
            <span role="cell">{e.department || dash}</span>
            <span role="cell">{x.companyOf(e) || dash}</span>
            <span role="cell">{x.managerOf(e) || dash}</span>
            <span role="cell">{e.location || dash}</span>
            <span role="cell" className="ppl-reg-num">{e.startDate ? formatDate(e.startDate) : dash}</span>
            <span role="cell" className="ppl-reg-state">
              {st.length ? st.slice(0, 2).map((s, i) => <span key={i} className={s.tone ? `tone-${s.tone}` : undefined}>{s.words}</span>) : null}
            </span>
          </button>
        );
      })}
    </div>
  );
}
