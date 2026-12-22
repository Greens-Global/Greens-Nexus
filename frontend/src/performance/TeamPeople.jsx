// Performance > My Team (Neil, 12/21/2026: "this is not just your direct
// reports, although that should be directly at the top"). One list of people:
// the viewer's direct reports, each opening to the people under them, then -
// for a principal - Everyone Else the same way. A row opens the person; Add
// Goal is on the row itself. A column nobody has anything in is not drawn.
import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Plus, Search } from 'lucide-react';
import { Avatar } from '../tasks/components';
import { SkeletonBlocks } from '../components/AsyncState';
import { useIsMobile } from '../lib/useIsMobile';
import { formatDateTime } from '../lib/datetime';
import { Segmented } from './MyNumbers';
import { scoreColor } from './Score';
import { GOAL_STATUS, REVIEW_STAGE, muted } from './lib';
import { buildTree, everyoneUnder, kpiWords, matches, SHOW } from './teamTree';

const low = (s) => String(s || '').toLowerCase();
const people = (n) => `${n} ${n === 1 ? 'person' : 'people'}`;

function GoalWords({ g }) {
  if (!g?.total) return <span className="nx-team-none">No goals yet</span>;
  const parts = [['behind', g.behind], ['at_risk', g.atRisk], ['on_track', g.onTrack], ['done', g.done]].filter(([, n]) => n > 0);
  return (
    <span>
      {g.proposed > 0 && <span style={{ color: 'var(--wk-brand-ink, var(--wk-brand))', fontWeight: 600 }}>{g.proposed} to approve{parts.length ? ', ' : ''}</span>}
      {parts.map(([k, n], i) => (
        <span key={k} style={{ color: k === 'behind' || k === 'at_risk' ? GOAL_STATUS[k].color : 'var(--ink)', fontWeight: k === 'behind' ? 600 : 500 }}>
          {n} {parts.length === 1 && !g.proposed ? (n === 1 ? 'goal ' : 'goals ') : ''}{GOAL_STATUS[k].label.toLowerCase()}{i < parts.length - 1 ? ', ' : ''}
        </span>
      ))}
    </span>
  );
}

// The short words for a number on a row; anything else reads by its own label.
const SHORT = { on_time: 'on time', hours: 'of hours', timesheets: 'sheets on time', tasks_done: 'tasks done', tasks_on_time: 'tasks on time',
  tasks_overdue: 'overdue now', tickets_resolved: 'tickets', ticket_sla: 'replies on time', training: 'training done', no_shows: 'no-shows' };

function PersonRow({ p, depth = 0, team = 0, open = false, onToggle, onOpen, onAddGoal, cols, phone, showManager = false }) {
  const first = (p.name || '').split(' ')[0];
  const numbers = p.numbers || [];
  // The name is the row's button and covers the whole row (::after); the two
  // actions stand above it - never a button inside a button.
  return (
    <div className="nx-team-row" data-person={p.email} style={{ gridTemplateColumns: cols.template }}>
      <span className="nx-team-who" style={{ paddingLeft: depth * (phone ? 18 : 34) }}>
        <Avatar email={p.email} name={p.name} size={depth ? 28 : 34} card={false} />
        <span style={{ minWidth: 0 }}>
          <button type="button" className="nx-team-name" onClick={() => onOpen(p)}>{p.name}</button>
          <span className="nx-team-sub">
            {[p.title || p.department, showManager && p.managerName ? `Reports to ${p.managerName}` : ''].filter(Boolean).join(' · ')}
          </span>
          {phone && <span className="nx-team-sub"><GoalWords g={p.goals} /></span>}
        </span>
      </span>
      <span className="nx-team-cell">
        {team > 0 && (
          <button type="button" className="nx-team-toggle" aria-expanded={open} onClick={onToggle}
            aria-label={`${open ? 'Hide' : 'Show'} ${first}'s team, ${people(team)}`}>
            {phone ? team : `Team of ${team}`}{open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
          </button>
        )}
      </span>
      {!phone && (
        <span className="nx-team-cell">
          {numbers.length ? numbers.map((n, i) => (
            <span key={n.key} title={n.label}>{i > 0 && <span className="nx-team-dot" aria-hidden="true"> · </span>}<b>{n.display}</b> {SHORT[n.key] || n.label}</span>
          )) : <span className="nx-team-none">{p.numbers ? 'No numbers yet' : ''}</span>}
        </span>
      )}
      {!phone && cols.kpi && <span className="nx-team-cell">{kpiWords(p.kpis) || <span className="nx-team-none">None yet</span>}</span>}
      {!phone && <span className="nx-team-cell"><GoalWords g={p.goals} /></span>}
      {!phone && cols.score && <span className="nx-team-cell" style={{ fontWeight: 700, color: scoreColor(p.score) }}>{p.score ?? '-'}</span>}
      {!phone && cols.review && <span className="nx-team-cell">{p.review ? <b style={{ fontWeight: 500 }}>{REVIEW_STAGE[p.review.stage]?.label || p.review.stage}</b> : '-'}</span>}
      {!phone && cols.one && <span className="nx-team-cell">{p.nextOneOnOne?.at ? (p.nextOneOnOne.label || formatDateTime(p.nextOneOnOne.at)) : <span className="nx-team-none">None booked</span>}</span>}
      <button type="button" className="nx-team-add" onClick={() => onAddGoal(p)} aria-label={`Add a goal for ${p.name}`}>
        <Plus size={14} />{phone ? '' : 'Add Goal'}
      </button>
    </div>
  );
}

function Branch({ list, kids, opened, toggle, depth = 0, seen = new Set(), ...row }) {
  return list.map((p) => {
    const em = low(p.email);
    if (seen.has(em)) return null;
    const next = new Set(seen).add(em);
    const team = everyoneUnder(kids, em).length;
    const open = opened.has(em);
    return (
      <div key={em}>
        <PersonRow p={p} depth={depth} team={team} open={open} onToggle={() => toggle(em)} {...row} />
        {open && team > 0 && <Branch list={kids.get(em) || []} kids={kids} opened={opened} toggle={toggle} depth={depth + 1} seen={next} {...row} />}
      </div>
    );
  });
}

// A section's title and its count, on the same grid as the rows under it, so
// the column words stand over their columns.
function Head({ title, note, cols, phone }) {
  return (
    <div className="nx-team-head" style={{ gridTemplateColumns: cols.template }}>
      <span className="nx-team-title"><h3>{title}</h3><span>{note}</span></span>
      {!phone && <><span>This Quarter</span>{cols.kpi && <span>KPIs</span>}<span>Goals</span>{cols.score && <span>Score</span>}{cols.review && <span>Review</span>}{cols.one && <span>Next 1:1</span>}</>}
    </div>
  );
}

// `everyone`: the viewer sees past their own line. `actions` ends the first
// line (the + New button); `lead` starts it (the Me / My Team switch).
export default function TeamPeople({ rows, me, everyone = false, lead = null, actions = null, onOpen, onAddGoal }) {
  const phone = useIsMobile('(max-width: 760px)');
  const [q, setQ] = useState('');
  const [show, setShow] = useState('all');
  const [opened, setOpened] = useState(() => new Set());
  const tree = useMemo(() => buildTree(rows || [], me), [rows, me]);
  const toggle = (em) => setOpened((s) => { const n = new Set(s); if (n.has(em)) n.delete(em); else n.add(em); return n; });

  const all = (rows || []).filter((p) => low(p.email) !== low(me));
  const picks = SHOW.map((s) => ({ ...s, n: all.filter(s.test).length })).filter((s) => s.key === 'all' || s.n > 0);
  const picked = SHOW.find((s) => s.key === show) || SHOW[0];
  const flat = q.trim() || show !== 'all';
  const found = flat ? all.filter((p) => picked.test(p) && matches(p, q)) : [];
  const has = (k) => all.some(k);
  const cols = { kpi: has((p) => p.kpis?.total > 0), score: has((p) => p.score != null), review: has((p) => p.review), one: has((p) => p.nextOneOnOne?.at) };
  cols.template = phone ? 'minmax(0, 1fr) auto auto' : ['minmax(210px, 1.35fr)', '112px', 'minmax(0, 1.5fr)', cols.kpi && 'minmax(96px, .7fr)', 'minmax(110px, .8fr)',
    cols.score && '60px', cols.review && 'minmax(0, .8fr)', cols.one && 'minmax(0, .9fr)', '104px'].filter(Boolean).join(' ');
  const row = { onOpen, onAddGoal, cols, phone };
  const under = tree.under.size - tree.direct.length;
  const rest = all.length - tree.under.size;
  const mineFirst = [...found].sort((a, b) => {
    const rank = (p) => (low(p.manager) === low(me) ? 0 : tree.under.has(low(p.email)) ? 1 : 2);
    return rank(a) - rank(b) || a.name.localeCompare(b.name);
  });

  return (
    <section aria-label="My Team" style={{ minWidth: 0 }}>
      <div className="nx-team-bar">
        {lead}
        <label className="nx-team-search">
          <Search size={15} aria-hidden="true" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={everyone ? 'Find anyone' : 'Find someone on your team'} aria-label="Find someone" />
        </label>
        {picks.length > 1 && <Segmented label="Show" value={show} onChange={setShow}
          options={picks.map((s) => ({ key: s.key, label: `${s.label} ${s.n}` }))} />}
        <span className="nx-team-new">{actions}</span>
      </div>
      {!rows ? <SkeletonBlocks count={5} height={52} /> : flat ? (
        <>
          <Head cols={cols} phone={phone} title={people(found.length).replace(/^./, (c) => c.toUpperCase())} note={mineFirst.some((p) => low(p.manager) === low(me)) && found.length > 1 ? 'Your direct reports first' : ''} />
          {mineFirst.map((p) => <PersonRow key={p.email} p={p} showManager {...row} />)}
          {!found.length && <div style={{ ...muted, padding: '14px 0' }}>Nobody matches.</div>}
        </>
      ) : (
        <>
          <Head cols={cols} phone={phone} title="Direct Reports" note={under > 0 ? `${people(tree.direct.length)}, ${under} more on their teams` : people(tree.direct.length)} />
          {tree.direct.length ? <Branch list={tree.direct} kids={tree.kids} opened={opened} toggle={toggle} {...row} />
            : <div style={{ ...muted, padding: '14px 0' }}>Nobody reports to you in Nexus People.</div>}
          {everyone && rest > 0 && (
            <>
              <Head cols={cols} phone={phone} title="Everyone Else" note={`${people(rest)}, by who they report to`} />
              <Branch list={tree.others} kids={tree.kids} opened={opened} toggle={toggle} {...row} />
            </>
          )}
        </>
      )}
    </section>
  );
}
