// Task Module - a person's page. Who they are, the work they hold, and where
// they belong: the three things anyone opening a colleague's name wants.
//
// This replaced routing a person straight into the task workspace with an
// assignee filter. That answered "their tasks" and nothing else - no name, no
// role, no teams, and a 12-column grid where a reader wanted a summary. The
// workspace is still one click away ("View All Tasks"), which is the right home
// for filtering and bulk edits.
import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, CheckCircle2, ChevronRight, Circle, XCircle, FolderKanban, Users, AlertTriangle, Plus, Mail, X, CalendarClock } from 'lucide-react';
import { api } from '../api';
import { NX, FONT, btn, card, chip, isMissed } from './theme';
import { Avatar, EmptyState, useIsMobile } from './components';
import AsyncSection from '../components/AsyncState';
import TaskCreate from './TaskCreate';
import TaskDetailDrawer from './TaskDetailDrawer';
import { formatDate } from '../lib/datetime';
import DueBadge from './DueBadge';
import TaskTitle from './TaskTitle';
import { todayISO } from './lib';

// Two of these are relative to the VIEWER, not the person being looked at:
// "what did I give them" and "where do we overlap" are the questions you open
// somebody's page to answer, and neither is visible from their task list alone.
const TABS = [
  { key: 'assigned',             label: 'All' },
  { key: 'assignedByYou',        label: 'Assigned By You' },
  { key: 'created',              label: 'Assigned By Them' },
  { key: 'collaboratingWithYou', label: 'Collaborating With You' },
];

// A guest is a real distinction here, not decoration: Asana collaborators sync
// in as guests long before HR has a record, and "why does this person have no
// job title" is answered by the badge rather than by asking someone.
// Rows drawn at a time; Show More adds the next batch (Oct 27 2026 - the
// server sends each list whole now, it used to stop at 25 silently).
const PAGE = 25;

const IDENTITY_META = {
  guest:    { label: 'Guest',    color: NX.amber },
  external: { label: 'External', color: NX.dim },
};

export default function PersonView({ email, name, onBack, onOpenProject, onViewAllTasks }) {
  const isMobile = useIsMobile();
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  const [reload, setReload] = useState(0);
  const [tab, setTab] = useState('assigned');
  const [statusFilter, setStatusFilter] = useState(null); // null | 'open' | 'overdue' | 'completed'
  const [openId, setOpenId] = useState(null);
  const [creating, setCreating] = useState(null);

  useEffect(() => {
    let live = true;
    setData(null); setErr('');
    api.getPersonProfile(email)
      .then((d) => { if (live) setData(d); })
      .catch((e) => { if (live) setErr(e.message || 'Could not load this person.'); });
    return () => { live = false; };
  }, [email, reload]);
  // The page as it is now, read again behind what is on screen: after a task
  // was opened (and perhaps changed) or one was assigned from here.
  const current = useRef(email);
  useEffect(() => { current.current = email; }, [email]);
  const refresh = () => api.getPersonProfile(email)
    .then((d) => { if (current.current === email) setData(d); })
    .catch(() => {});

  const person = data?.person;
  const identity = IDENTITY_META[person?.identityType];
  const today = todayISO();
  const allRows = data?.tasks?.[tab] || [];
  // The rollup cards count the ASSIGNED bucket specifically (backend
  // person_profile) - clicking one jumps to All, so the number clicked is the
  // number listed. The filter then CASCADES (Sagar, Oct 27): every tab below
  // shows and counts only the matching tasks, and switching tabs keeps it -
  // it used to clear on a tab click and leave the counts unfiltered.
  // A Cubby team's task counts for whoever finished it, not for everyone on
  // the team (`teamsWork`): listed under All, in none of the three figures.
  const matches = (t) => (!statusFilter ? true : t.teamsWork ? false
    : statusFilter === 'completed' ? t.completed && !isMissed(t)
      : statusFilter === 'overdue' ? (!t.completed && t.dueOn && t.dueOn < today)
        : !t.completed); // 'open'
  const rows = allRows.filter(matches);
  // Completed work sits in its own collapsed section at the BOTTOM, the way the
  // task list groups it (DEFAULT_COLLAPSED in views/richlist.jsx) - a person
  // with 24 finished tasks was pushing their open ones off the screen with work
  // that is already done (Neil, Sept 7). Filtering explicitly TO completed
  // (clicking the Completed stat) shows them as the main list instead, since
  // that is the whole of what was asked for.
  const showingCompletedOnly = statusFilter === 'completed';
  // Cubby's tasks stand in a section of their own (Neil, 12/14/2026), so what
  // this person has besides them is seen first. Folded while there is other
  // work to show.
  const openRows = showingCompletedOnly ? rows : rows.filter((t) => !t.completed && !t.cubbyTaskId);
  const cubbyRows = showingCompletedOnly ? [] : rows.filter((t) => !t.completed && t.cubbyTaskId);
  const [cubbyPick, setCubbyPick] = useState(null);
  const cubbyOpen = cubbyPick ?? openRows.length === 0;
  const [cubbyShown, setCubbyShown] = useState(PAGE);
  const doneRows = showingCompletedOnly ? [] : rows.filter((t) => t.completed);
  const missedCount = doneRows.filter(isMissed).length;
  const [doneOpen, setDoneOpen] = useState(false);
  const [shown, setShown] = useState(PAGE);
  // A new list starts from its first batch again.
  useEffect(() => { setShown(PAGE); setCubbyShown(PAGE); setCubbyPick(null); }, [tab, statusFilter, email]);
  const listed = [...openRows, ...(doneOpen ? doneRows : [])];
  const more = listed.length - shown;
  // The rollup counts the same rows the list shows - the ASSIGNED bucket,
  // overdue by the viewer's own today - so a number clicked is the number
  // listed (the server's stats used its own clock and a capped list).
  const assignedRows = data?.tasks?.assigned?.filter((t) => !t.teamsWork);
  const stats = !assignedRows ? (data?.stats || {}) : {
    open: assignedRows.filter((t) => !t.completed).length,
    overdue: assignedRows.filter((t) => !t.completed && t.dueOn && t.dueOn < today).length,
    // A Missed occurrence is closed, not done (639 of them in production).
    completed: assignedRows.filter((t) => t.completed && !isMissed(t)).length,
  };

  const pickStat = (key) => {
    setTab('assigned');
    setStatusFilter((f) => (f === key ? null : key));
  };
  const title = person?.displayName || person?.name || name || email;
  const taskRow = (t, i) => {
    const overdue = !t.completed && t.dueOn && t.dueOn < todayISO();
    return (
    <div key={t.id} onClick={() => setOpenId(t.id)} className="stack-table-row nx-row-hover"
      style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 16px', borderBottom: `1px solid ${NX.border2}`, cursor: 'pointer',
        // Banded like every task list (MyTasksView's NX.zebra) - Sagar, Oct 27.
        background: i % 2 === 1 ? NX.zebra : 'transparent' }}>
      {isMissed(t)
        ? <XCircle size={16} aria-label="Missed" style={{ color: NX.faint, flexShrink: 0 }} />
        : t.completed
        ? <CheckCircle2 size={16} style={{ color: NX.green, flexShrink: 0 }} />
        : <Circle size={16} style={{ color: NX.faint, flexShrink: 0 }} />}
      <span style={{
        flex: 1, minWidth: 0, fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        color: t.completed ? NX.faint : NX.ink, textDecoration: t.completed ? 'line-through' : 'none',
      }}><TaskTitle task={t} /></span>
      {t.projectName && !isMobile && (
        // Room for a full project name (Sagar, Oct 27 - 160px cut them mid-word):
        // block display so a really long one ends in a visible '...', the whole
        // name on hover, and a gap before the date.
        <span title={t.projectName} style={{ ...chip(NX.dim, NX.border2), display: 'inline-block', flexShrink: 0, maxWidth: 300, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', marginRight: 6 }}>{t.projectName}</span>
      )}
      {t.dueOn && (
        <span style={{ fontSize: 12, color: overdue ? NX.redInk : NX.faint, flexShrink: 0, fontWeight: overdue ? 700 : 500 }}>
          {formatDate(t.dueOn)}
        </span>
      )}
      <DueBadge count={t.dueExtensionCount} compact />
    </div>
    );
  };

  return (
    <div style={{ fontFamily: FONT, color: NX.ink, height: '100%', overflow: 'auto', background: NX.canvas }}>
      {/* Header - avatar, name, the facts underneath, actions right */}
      <div style={{ background: NX.surface, borderBottom: `1px solid ${NX.border}`, padding: isMobile ? '14px 14px 16px' : '20px 28px 22px' }}>
        <button onClick={onBack} style={{ ...btn('ghost'), padding: '4px 8px', marginBottom: 10, color: NX.dim }}>
          <ArrowLeft size={15} /> Back
        </button>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: isMobile ? 14 : 18, flexWrap: 'wrap' }}>
          <Avatar email={email} name={title} size={isMobile ? 56 : 76} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <h1 style={{ margin: 0, fontSize: isMobile ? 18 : 24, fontWeight: 800, letterSpacing: '-0.02em' }}>{title}</h1>
              {identity && <span style={chip(identity.color, `${identity.color}1a`)}>{identity.label}</span>}
              {person?.status && person.status !== 'active' && (
                <span style={chip(NX.dim, NX.border2)}>{person.status}</span>
              )}
            </div>
            {person?.jobTitle && (
              <div style={{ fontSize: 13, color: NX.dim, marginTop: 3 }}>
                {person.jobTitle}{person.department ? ` · ${person.department}` : ''}
              </div>
            )}
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, color: NX.faint, marginTop: 6 }}>
              <Mail size={13} />
              <a href={`mailto:${email}`} style={{ color: NX.faint }}>{email}</a>
              {person?.location && <span>· {person.location}</span>}
            </div>
            {person && !person.inDirectory && (
              <div style={{ fontSize: 12, color: NX.faint, marginTop: 6 }}>
                Not in the Nexus people directory - their work still shows below.
              </div>
            )}
          </div>
          <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
            <button style={btn('primary')} onClick={() => setCreating({ assigneeId: email })}>
              <Plus size={15} /> Assign Task
            </button>
          </div>
        </div>

        {/* Rollup - open / overdue / done, the shape of their load at a glance,
            and a filter for the Tasks list below: click one to see just those
            (click again to clear it). */}
        {data && (
          <div style={{ display: 'flex', gap: isMobile ? 10 : 18, marginTop: 16, flexWrap: 'wrap' }}>
            {[
              { key: 'open', label: 'Open', value: stats.open, color: NX.ink },
              { key: 'overdue', label: 'Overdue', value: stats.overdue, color: stats.overdue ? NX.red : NX.ink },
              { key: 'completed', label: 'Completed', value: stats.completed, color: NX.ink },
            ].map((s) => {
              const active = statusFilter === s.key;
              return (
                <button key={s.key} onClick={() => pickStat(s.key)} title={`Show ${s.label.toLowerCase()} tasks`} style={{
                  border: `1px solid ${active ? NX.primary : 'transparent'}`,
                  background: active ? (NX.hover || NX.border2) : 'transparent',
                  borderRadius: 10, padding: isMobile ? '4px 8px' : '5px 12px', cursor: 'pointer',
                  fontFamily: FONT, textAlign: 'left', transition: 'background-color .12s ease, border-color .12s ease',
                }}>
                  <div style={{ fontSize: 18, fontWeight: 800, color: s.color, lineHeight: 1.1 }}>{s.value}</div>
                  <div style={{ fontSize: 11, color: NX.faint, textTransform: 'uppercase', letterSpacing: '.06em', marginTop: 2 }}>{s.label}</div>
                </button>
              );
            })}
          </div>
        )}
      </div>

      <AsyncSection loading={!data && !err} error={!!err} errorMessage={err}
        onRetry={() => setReload((n) => n + 1)}>
        <div style={{
          display: 'grid', gap: 14, padding: isMobile ? 12 : 18,
          gridTemplateColumns: isMobile ? '1fr' : 'minmax(0, 2fr) minmax(240px, 1fr)',
          alignItems: 'start',
        }}>
          {/* Tasks */}
          <div style={{ ...card, padding: 0, overflow: 'hidden' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, padding: '12px 16px 0', flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <div style={{ fontSize: 15, fontWeight: 700 }}>Tasks</div>
                {statusFilter && (
                  <button onClick={() => setStatusFilter(null)}
                    style={{ ...chip(NX.primary, NX.hover || NX.border2), border: 'none', cursor: 'pointer', fontFamily: FONT }}>
                    {statusFilter[0].toUpperCase() + statusFilter.slice(1)} only <X size={11} style={{ marginLeft: 3 }} />
                  </button>
                )}
              </div>
              <button style={{ ...btn('outline'), fontSize: 13, padding: '5px 10px' }} onClick={onViewAllTasks}>View All Tasks</button>
            </div>
            <div className="scroll-tabs" style={{ display: 'flex', gap: 2, padding: '8px 12px 0', overflowX: 'auto' }}>
              {TABS.map((t) => (
                <button key={t.key} onClick={() => setTab(t.key)} style={{
                  ...btn('ghost'), padding: '6px 10px', borderRadius: 0, whiteSpace: 'nowrap', fontSize: 13,
                  color: tab === t.key ? NX.ink : NX.dim, fontWeight: tab === t.key ? 700 : 500,
                  borderBottom: `2px solid ${tab === t.key ? NX.ink : 'transparent'}`,
                }}>
                  {t.label}
                  <span style={{ marginLeft: 6, fontSize: 12, color: NX.faint }}>{(data?.tasks?.[t.key] || []).filter(matches).length}</span>
                </button>
              ))}
            </div>
            <div style={{ borderTop: `1px solid ${NX.border}` }}>
              {rows.length === 0 ? (
                <div style={{ padding: '26px 16px', textAlign: 'center', fontSize: 13, color: NX.faint }}>
                  {statusFilter ? `No ${statusFilter} tasks here.` : 'Nothing here.'}
                </div>
              ) : listed.slice(0, shown).map(taskRow)}
              {more > 0 && (
                <button onClick={() => setShown((n) => n + PAGE)} className="nx-menu-row"
                  style={{
                    display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, width: '100%',
                    padding: '10px 16px', border: 'none', background: 'transparent', cursor: 'pointer',
                    fontFamily: FONT, fontSize: 13, fontWeight: 700, color: NX.primaryInk,
                    borderTop: `1px solid ${NX.border2}`,
                  }}>
                  Show {Math.min(more, PAGE)} More <span style={{ fontWeight: 600, color: NX.faint }}>· {more} left</span>
                </button>
              )}
              {cubbyRows.length > 0 && (
                <button onClick={() => setCubbyPick(!cubbyOpen)} className="nx-menu-row" aria-expanded={cubbyOpen}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 8, width: '100%', textAlign: 'left',
                    padding: '10px 16px', border: 'none', background: 'transparent', cursor: 'pointer',
                    fontFamily: FONT, fontSize: 13, fontWeight: 700, color: NX.dim,
                    borderTop: `1px solid ${NX.border2}`,
                  }}>
                  <ChevronRight size={14} style={{ color: NX.faint, transform: cubbyOpen ? 'rotate(90deg)' : 'none', transition: 'transform 0.12s' }} />
                  From Cubby
                  <span style={{ fontWeight: 600, color: NX.faint }}>{cubbyRows.length}</span>
                </button>
              )}
              {cubbyOpen && cubbyRows.slice(0, cubbyShown).map(taskRow)}
              {cubbyOpen && cubbyRows.length > cubbyShown && (
                <button onClick={() => setCubbyShown((n) => n + PAGE)} className="nx-menu-row"
                  style={{ width: '100%', padding: '10px 16px', border: 'none', background: 'transparent', cursor: 'pointer',
                    fontFamily: FONT, fontSize: 13, fontWeight: 700, color: NX.primaryInk }}>
                  Show {Math.min(cubbyRows.length - cubbyShown, PAGE)} More Cubby Tasks
                </button>
              )}
              {doneRows.length > 0 && (
                <button onClick={() => setDoneOpen((o) => !o)} className="nx-menu-row"
                  aria-expanded={doneOpen}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 8, width: '100%', textAlign: 'left',
                    padding: '10px 16px', border: 'none', background: 'transparent', cursor: 'pointer',
                    fontFamily: FONT, fontSize: 13, fontWeight: 700, color: NX.dim,
                    borderTop: `1px solid ${NX.border2}`,
                  }}>
                  <ChevronRight size={14} style={{ color: NX.faint, transform: doneOpen ? 'rotate(90deg)' : 'none', transition: 'transform 0.12s' }} />
                  {doneRows.length > missedCount && <>Completed
                    <span style={{ fontWeight: 600, color: NX.faint }}>{doneRows.length - missedCount}</span></>}
                  {missedCount > 0 && <>Missed
                    <span style={{ fontWeight: 600, color: NX.faint }}>{missedCount}</span></>}
                </button>
              )}
            </div>
          </div>

          {/* Deadline record + Projects + Teams */}
          <div style={{ display: 'grid', gap: 14 }}>
            {data?.deadlineRecord && <DeadlineRecord record={data.deadlineRecord} onOpen={setOpenId} />}
            <SideCard title="Projects" icon={FolderKanban} empty="No projects yet."
              items={data?.projects || []}
              onPick={(p) => onOpenProject?.(p.id)} />
            <SideCard title="Teams" icon={Users} empty="Not on a team."
              items={data?.teams || []} />
          </div>
        </div>
      </AsyncSection>

      {openId && <TaskDetailDrawer taskId={openId} onClose={() => { setOpenId(null); refresh(); }} />}
      {creating && <TaskCreate defaults={creating} onClose={() => { setCreating(null); refresh(); }} />}
    </div>
  );
}

// How this person does against deadlines (Neil, Sep 24): "if you have someone
// that is always late on tasks or keeps extending, that should be a management
// alert - using data, not a random opinion". Facts, not a score; the backend
// (task_due.person_record) only sends it to a manager or the person themselves.
function DeadlineRecord({ record: r, onOpen }) {
  const stats = [
    { label: 'On Time', value: r.onTimePct == null ? '-' : `${r.onTimePct}%`,
      color: r.onTimePct == null ? NX.faint : r.onTimePct >= 85 ? NX.green : r.onTimePct >= 70 ? NX.amber : NX.redInk,
      hint: `${r.completedWithDueDate - r.completedLate} of ${r.completedWithDueDate} dated tasks finished by their due date` },
    { label: 'Finished Late', value: r.completedLate, color: r.completedLate ? NX.amber : NX.ink },
    { label: 'Overdue Now', value: r.openOverdue, color: r.openOverdue ? NX.red : NX.ink },
    { label: 'Extensions', value: r.totalExtensions, color: r.totalExtensions ? NX.amber : NX.ink,
      hint: `${r.totalExtensions} extensions across ${r.tasksExtended} tasks - ${r.selfExtensions} made by this person` },
  ];
  return (
    <div style={{ ...card, padding: 0, overflow: 'hidden' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 7, padding: '12px 16px 10px', fontSize: 15, fontWeight: 700 }}>
        <CalendarClock size={15} style={{ color: NX.dim }} /> Deadline Record
        <span style={{ marginLeft: 'auto', fontSize: 12, color: NX.faint, fontWeight: 500 }}>Last {r.windowDays} days</span>
      </div>
      <div style={{ borderTop: `1px solid ${NX.border}`, padding: '12px 16px', display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 10 }}>
        {stats.map((s) => (
          <div key={s.label} title={s.hint}>
            <div style={{ fontSize: 18, fontWeight: 800, color: s.color, lineHeight: 1.1 }}>{s.value}</div>
            <div style={{ fontSize: 11, color: NX.faint, textTransform: 'uppercase', letterSpacing: '.06em', marginTop: 2 }}>{s.label}</div>
          </div>
        ))}
      </div>
      {r.flags.length > 0 && (
        <div style={{ borderTop: `1px solid ${NX.border2}`, padding: '10px 16px', display: 'grid', gap: 5 }}>
          {r.flags.map((f) => (
            <div key={f} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, color: NX.redInk, fontWeight: 600 }}>
              <AlertTriangle size={13} style={{ flexShrink: 0 }} /> {f}
            </div>
          ))}
        </div>
      )}
      {r.awaitingConfirmation > 0 && (
        <div style={{ borderTop: `1px solid ${NX.border2}`, padding: '8px 16px', fontSize: 12, color: NX.dim }}>
          {r.awaitingConfirmation} due date{r.awaitingConfirmation === 1 ? '' : 's'} not yet confirmed
        </div>
      )}
      {r.mostExtended.length > 0 && (
        <div style={{ borderTop: `1px solid ${NX.border2}` }}>
          <div style={{ padding: '9px 16px 3px', fontSize: 11, color: NX.faint, textTransform: 'uppercase', letterSpacing: '.06em' }}>Most Extended</div>
          {r.mostExtended.map((t) => (
            <div key={t.id} onClick={() => onOpen(t.id)} className="nx-row-hover"
              style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '7px 16px', cursor: 'pointer' }}>
              <span style={{ flex: 1, minWidth: 0, fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                color: t.completed ? NX.faint : NX.ink, textDecoration: t.completed ? 'line-through' : 'none' }}>{t.title}</span>
              <DueBadge count={t.extensions} compact />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function SideCard({ title, icon: Icon, items, empty, onPick }) {
  return (
    <div style={{ ...card, padding: 0, overflow: 'hidden' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 7, padding: '12px 16px 10px', fontSize: 15, fontWeight: 700 }}>
        <Icon size={15} style={{ color: NX.dim }} /> {title}
        <span style={{ marginLeft: 'auto', fontSize: 12, color: NX.faint, fontWeight: 600 }}>{items.length}</span>
      </div>
      <div style={{ borderTop: `1px solid ${NX.border}` }}>
        {items.length === 0 ? (
          <div style={{ padding: '16px', fontSize: 13, color: NX.faint, textAlign: 'center' }}>{empty}</div>
        ) : items.map((it) => (
          <div key={it.id} onClick={() => onPick?.(it)}
            style={{ display: 'flex', alignItems: 'center', gap: 9, padding: '9px 16px', borderBottom: `1px solid ${NX.border2}`, cursor: onPick ? 'pointer' : 'default' }}
            onMouseEnter={(e) => { if (onPick) e.currentTarget.style.background = NX.hover; }}
            onMouseLeave={(e) => { if (onPick) e.currentTarget.style.background = 'transparent'; }}>
            <span style={{ width: 9, height: 9, borderRadius: 3, background: it.color || NX.blue, flexShrink: 0 }} />
            <span style={{ fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{it.name}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
