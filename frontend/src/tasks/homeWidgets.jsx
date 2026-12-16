// Tasks Home's sections (Neil, Oct 23 2026 Home pass; Round 3, 12/10/2026:
// "Home that tells you, not a wall of boxes"). No boxes: a section is its
// title - type size and weight - over a hairline, then its rows parted by
// hairlines; no bordered or tinted card, no icon chip, no tile, no pill.
// Numbers are words in a sentence or one quiet line, a state is colored words
// on the row's own line (red only where something is late), and an empty
// section folds to one quiet line. Every chart row still filters the Tasks
// list when clicked. The rules behind the numbers are homeRules.js.
import { Fragment, useState } from 'react';
import { ArrowRight, CheckCircle2, Circle, Repeat } from 'lucide-react';
import { NX, FONT, btn, PRIORITY_META, PRIORITY_ORDER } from './theme';
import { Avatar } from './components';
import ProjectIcon from './ProjectIcon';
import { myTasksFootnote, MY_TASKS_RULE } from '../dashboard/myTasksCount';
import { ago } from './updatesText';
import { dayTitle, twoLetterDay, versusLastWeek, leadParts, daysLate, lateWords } from './homeRules';
import { PriorityMark } from '../components/StatusLabel';
import ProgressTrack, { countTrackState } from '../ui/ProgressTrack';
import { todayISO, taskAssignees } from './lib';
import { FS } from '../lib/typeScale';
import { SECTION_RULE, SECTION_TITLE } from '../lib/sectionLook';

const tint = (hex, a = '1f') => `${hex}${a}`;
const rowRule = (i) => (i === 0 ? 'none' : `1px solid ${NX.border2}`);


/** Every Home section's frame: no box - the title's hairline parts it. */
export function WidgetCard(props) {
  const { style, children } = props;
  // Only the data- and aria- attributes reach the element (`isMobile` is the old frame's).
  const attrs = Object.fromEntries(Object.entries(props).filter(([k]) => k.startsWith('data-') || k.startsWith('aria-')));
  return <section {...attrs} style={{ breakInside: 'avoid', minWidth: 0, ...style }}>{children}</section>;
}

/** The one section title: the title, a count, a quiet line, and the way out,
 *  over a hairline (`rule={false}` where a tab strip under it draws the line). */
export function WidgetHeader({ title, count, sub, action, onTitle, rule = true, style }) {
  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: 10, minWidth: 0,
      minHeight: 32, paddingBottom: rule ? 8 : 0, marginBottom: rule ? 4 : 8,
      borderBottom: rule ? SECTION_RULE : 'none', ...style,
    }}>
      <h2 style={{ margin: 0, fontSize: SECTION_TITLE, fontWeight: 700, letterSpacing: '-0.01em', color: NX.ink, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>
        {onTitle ? (
          <button type="button" onClick={onTitle} className="nx-sec-title" style={{ margin: 0, padding: 0, border: 'none', background: 'transparent', cursor: 'pointer', fontFamily: FONT, font: 'inherit', color: 'inherit' }}>{title}</button>
        ) : title}
      </h2>
      {count != null && <span style={{ fontSize: FS.body, color: NX.faint, fontVariantNumeric: 'tabular-nums', flexShrink: 0 }}>{count}</span>}
      {sub && <span style={{ fontSize: FS.label, color: NX.faint, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>{sub}</span>}
      <span style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
        {action && (typeof action === 'object' && action.label
          ? <ViewAll label={action.label} onClick={action.onClick} />
          : action)}
      </span>
    </div>
  );
}

export function ViewAll({ label = 'View All', onClick }) {
  return (
    <button type="button" onClick={onClick} style={{ ...btn('ghost'), padding: '2px 4px', fontSize: FS.body, fontWeight: 600, color: NX.blueInk, gap: 4 }}>
      {label} <ArrowRight size={13} />
    </button>
  );
}

/** An empty section's one quiet line. */
const empty = (text) => <p data-home-quiet style={{ margin: 0, padding: '8px 0 2px', fontSize: FS.body, color: NX.faint }}>{text}</p>;

// ── The sentence that leads Home ────────────────────────────────────────────
// Round 3 (12/10/2026): the four tiles and the boxed line that replaced them
// (12/09/2026) are one sentence at the top of the page - "5 need you now: 2
// due today, nothing overdue, 3 more this week. 3 things you handed off are
// late." The head is the dashboard's own number (Oct 23 2026); at a desk
// each phrase is still the button its tile was (it switches the Tasks list,
// the one in force in green), and the handed-off clause takes you to Waiting
// On Others. Late words are red. On a phone the sentence is plain words.
const TITLES = {
  overdue: 'Show overdue tasks',
  today: 'Show tasks due today',
  week: 'Show tasks due in the next 7 days',
  soon: 'Show tasks due in the next 30 days',
  inProgress: 'Show tasks in progress',
};

// `actions`: the module's buttons at the end of the line - Customize, Manage
// and + New on a computer (Neil 11/10/2026: the bar above held nothing else,
// so it cost a row), the one "..." menu on a phone.
export function LeadLine({ counts, focus, handedLate = 0, onPick, onHanded, active, actions = null, interactive = true, isMobile = false }) {
  const { head, phrases, handed } = leadParts(counts, focus.focus, handedLate);
  const note = myTasksFootnote({ my_open_tasks_undated: focus.undated, my_open_tasks_recurring: focus.recurring });
  const quietBtn = { display: 'inline', padding: 0, border: 'none', background: 'none', cursor: 'pointer', font: 'inherit', fontFamily: FONT, textAlign: 'left' };
  const num = (n, color) => <span style={{ fontWeight: 600, color, fontVariantNumeric: 'tabular-nums' }}>{n}</span>;
  const phrase = (p) => {
    const on = interactive && active === p.pick;
    const color = on ? NX.green : p.late ? NX.redInk : NX.dim;
    const words = <>{p.n > 0 && <>{num(p.n, on ? NX.green : p.late ? NX.redInk : NX.ink)} </>}<span>{p.text}</span></>;
    if (!interactive) return <span style={{ color }}>{words}</span>;
    return (
      <button type="button" onClick={() => onPick(p.pick)} title={TITLES[p.pick]} aria-pressed={on} className="nx-home-tile"
        style={{ ...quietBtn, color, fontWeight: on ? 600 : 'inherit' }}>{words}</button>
    );
  };
  const handedWords = handed && <>{num(handed.n, NX.ink)} {handed.text} <span style={{ color: NX.redInk, fontWeight: 600 }}>{handed.late}</span>.</>;
  return (
    <div data-home-lead style={{ display: 'flex', alignItems: isMobile ? 'flex-start' : 'center', gap: 12, marginBottom: isMobile ? 16 : 28, minWidth: 0 }}>
      <p style={{ flex: 1, minWidth: 0, margin: 0, fontSize: isMobile ? FS.title : FS.section, lineHeight: 1.45, color: NX.dim }}>
        <strong style={{ color: NX.ink, fontWeight: 600 }} title={`${MY_TASKS_RULE}, or repeating and due`}>{head}</strong>
        {': '}
        {phrases.map((p, i) => <Fragment key={p.pick}>{i > 0 ? ', ' : ''}{phrase(p)}</Fragment>)}
        {'.'}
        {handed && ' '}
        {handed && (interactive && onHanded
          ? <button type="button" onClick={onHanded} title="Show the late tasks you handed off" style={{ ...quietBtn, color: NX.dim }}>{handedWords}</button>
          : <span>{handedWords}</span>)}
        {note ? <span style={{ fontSize: FS.body, color: NX.faint, whiteSpace: 'nowrap' }}>{' '}{note}</span> : null}
      </p>
      {actions && <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>{actions}</div>}
    </div>
  );
}

// ── A task row (the Tasks list, My Day) ─────────────────────────────────────
export function TaskLine({ t, due, dueTone, projectName, project, parentTitle, recurring, compact, onOpen, onToggle }) {
  const prio = t.priority === 'urgent' || t.priority === 'high' ? PRIORITY_META[t.priority] : null;
  return (
    <div data-task-row data-task-line={t.id} onClick={() => onOpen(t.id)} className="nx-row-hover" role="button" tabIndex={0} aria-label={`Open ${t.title}`}
      onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onOpen(t.id); } }}
      style={{ display: 'flex', alignItems: 'center', gap: 8, borderTop: `1px solid ${NX.border2}`, padding: '8px 6px', margin: '0 -6px', borderRadius: 6, fontSize: FS.body, cursor: 'pointer', minWidth: 0 }}>
      {onToggle && (
        <button type="button" onClick={(e) => { e.stopPropagation(); onToggle(t); }} aria-label={t.completed ? 'Mark Incomplete' : 'Mark Complete'} title={t.completed ? 'Mark Incomplete' : 'Mark Complete'}
          style={{ ...btn('ghost'), padding: 0, color: t.completed ? NX.green : NX.faint, flexShrink: 0 }}>
          {t.completed ? <CheckCircle2 size={16} /> : <Circle size={16} />}
        </button>
      )}
      <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: t.completed ? NX.faint : NX.ink, textDecoration: t.completed ? 'line-through' : 'none' }}>{t.title}</span>
        {parentTitle && <span style={{ fontSize: FS.label, color: NX.faint, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>in {parentTitle}</span>}
      </span>
      {recurring && <Repeat size={13} aria-label="Repeats" style={{ color: NX.faint, flexShrink: 0 }} />}
      {prio && <span role="img" aria-label={`${prio.label} priority`} title={`${prio.label} priority`} style={{ display: 'inline-flex', flexShrink: 0 }}><PriorityMark priority={t.priority} size={13} color={prio.color} /></span>}
      {project && (
        <span title={projectName} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, maxWidth: compact ? 'none' : 140, minWidth: 0, flexShrink: 1, fontSize: FS.label, color: NX.faint }}>
          <ProjectIcon project={project} size={12} fallbackColor={NX.purple} />
          {!compact && <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{projectName}</span>}
        </span>
      )}
      {due && <span style={{ fontSize: FS.label, fontWeight: 600, color: dueTone || NX.dim, flexShrink: 0, whiteSpace: 'nowrap' }}>{due}</span>}
    </div>
  );
}

// ── Waiting On Others (Round 3, 12/10/2026) ─────────────────────────────────
// The LATE tasks the person handed to someone else (lib.waitingOnOthers, the
// one rule My Tasks' Waiting On Others view reads too): the title, who it is
// with, and how late in red words. Drawn only when there are some; See All
// opens My Tasks on that view.
const WAITING_SHOWN = 5;
export function WaitingOnOthersSection({ rows, nameOf, onOpen, onSeeAll, today = todayISO(), isMobile }) {
  if (!rows?.length) return null;
  const withWhom = (t) => {
    const people = taskAssignees(t);
    const first = nameOf?.(people[0]) || people[0] || '';
    return people.length > 1 ? `${first} and ${people.length - 1} more` : first;
  };
  return (
    <WidgetCard data-home-waiting aria-label="Waiting On Others">
      <WidgetHeader title="Waiting On Others" count={rows.length}
        action={onSeeAll ? { label: 'See All', onClick: onSeeAll } : null} />
      {rows.slice(0, WAITING_SHOWN).map(({ task: t }, i) => (
        <div key={t.id} data-waiting-row={t.id} role="button" tabIndex={0} aria-label={`Open ${t.title}`} className="nx-row-hover"
          onClick={() => onOpen(t.id)}
          onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onOpen(t.id); } }}
          style={{
            display: 'flex', flexDirection: isMobile ? 'column' : 'row', alignItems: isMobile ? 'stretch' : 'center', gap: isMobile ? 2 : 12,
            borderTop: rowRule(i), padding: '8px 6px', margin: '0 -6px', borderRadius: 6, fontSize: FS.body, cursor: 'pointer', minWidth: 0,
          }}>
          <span style={{ flex: 1, minWidth: 0, color: NX.ink, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t.title}</span>
          <span style={{ flexShrink: 0, fontSize: FS.label, color: NX.dim, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {withWhom(t)}{' - '}<span style={{ color: NX.redInk, fontWeight: 600 }}>{lateWords(daysLate(t.dueOn, today))}</span>
          </span>
        </div>
      ))}
      {rows.length > WAITING_SHOWN && (
        <div style={{ paddingTop: 6, fontSize: FS.label, color: NX.faint }}>{rows.length - WAITING_SHOWN} more under See All</div>
      )}
    </WidgetCard>
  );
}

// ── Projects at Risk (key 'urgent', was "Urgent Tasks") ─────────────────────
export function ProjectsAtRiskWidget({ rows, onOpenProject, onViewAll, isMobile }) {
  return (
    <WidgetCard isMobile={isMobile}>
      <WidgetHeader title="Projects at Risk" count={rows.length || null} action={{ label: 'View All', onClick: onViewAll }} />
      {rows.length === 0 ? empty('None of your projects has overdue or due-soon work.') : (
        <div style={{ display: 'flex', flexDirection: 'column' }}>
          {rows.map(({ p, overdue, dueWeek, total, done }, i) => {
            const pct = total ? Math.round((done / total) * 100) : 0;
            return (
              <button key={p.id} type="button" onClick={() => onOpenProject(p.id)} className="nx-menu-row"
                style={{ ...btn('ghost'), display: 'block', width: '100%', padding: '8px 6px', margin: '0 -6px', textAlign: 'left', borderRadius: 6, border: 'none', borderTop: rowRule(i), lineHeight: 1.4, boxSizing: 'content-box' }}>
                <span style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 6, fontSize: FS.body, minWidth: 0 }}>
                  <ProjectIcon project={p} size={14} fallbackColor={NX.purple} />
                  <span style={{ fontWeight: 600, color: NX.ink, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, minWidth: 0 }}>{p.name}</span>
                  {/* The state as words on the row's own line - red for late, never a pill. */}
                  <span style={{ fontSize: FS.label, whiteSpace: 'nowrap', color: NX.dim }}>
                    {overdue > 0 && <span style={{ color: NX.redInk, fontWeight: 600 }}>{overdue} overdue</span>}
                    {overdue > 0 && dueWeek > 0 && ' - '}
                    {dueWeek > 0 && <span>{dueWeek} due this week</span>}
                  </span>
                </span>
                <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <ProgressTrack size="sm" value={total ? done / total : 0}
                    state={countTrackState({ done, total, dueISO: p.dueOn, todayISO: todayISO(), complete: p.status === 'completed' })}
                    label={`${p.name} tasks done`} valueText={`${done} of ${total} done (${pct}%)`} style={{ flex: 1 }} />
                  <span style={{ fontSize: FS.label, color: NX.faint, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>{done}/{total} done</span>
                </span>
              </button>
            );
          })}
        </div>
      )}
    </WidgetCard>
  );
}

// ── Completed This Week ─────────────────────────────────────────────────────
export function CompletedWeekWidget({ weeks, onOpen, isMobile }) {
  const max = Math.max(1, ...weeks.days.map((d) => d.n));
  return (
    <WidgetCard isMobile={isMobile}>
      <WidgetHeader title="Completed This Week" count={`${weeks.total} task${weeks.total === 1 ? '' : 's'}`} />
      {weeks.total === 0 && weeks.lastWeek === 0 ? empty('Nothing completed in the last 7 days.') : (
        <>
          <div role="button" tabIndex={0} title="Show what you completed in the last 7 days" aria-label="Show what you completed in the last 7 days"
            onClick={onOpen} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(); } }}
            style={{ display: 'flex', gap: 10, alignItems: 'flex-end', height: 96, cursor: 'pointer', marginTop: 8 }}>
            {weeks.days.map((d) => (
              <div key={d.iso} title={`${dayTitle(d.iso)}: ${d.n} completed`}
                style={{ flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', alignItems: 'center', gap: 5, height: '100%' }}>
                {d.n > 0 && <span style={{ fontSize: FS.label, fontWeight: 700, color: NX.green, fontVariantNumeric: 'tabular-nums' }}>{d.n}</span>}
                <div style={{ width: '100%', maxWidth: 26, height: d.n === 0 ? 3 : Math.max(10, Math.round((d.n / max) * 66)), borderRadius: 99, background: d.n === 0 ? NX.border2 : tint(NX.green, 'b3') }} />
              </div>
            ))}
          </div>
          <div style={{ display: 'flex', gap: 10, marginTop: 6 }}>
            {weeks.days.map((d) => <span key={d.iso} style={{ flex: 1, textAlign: 'center', fontSize: FS.meta, color: NX.faint }}>{twoLetterDay(d.iso)}</span>)}
          </div>
          <div style={{ marginTop: 10, fontSize: FS.label, color: NX.faint }}>{versusLastWeek(weeks.total, weeks.lastWeek)}</div>
        </>
      )}
    </WidgetCard>
  );
}

// ── Week Ahead ──────────────────────────────────────────────────────────────
// One line a day (Round 3: the seven day tiles went) - the day in words and
// what is due, each line showing that day in the Tasks list.
const dayWords = (d, i) => (i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : dayTitle(d.iso));
export function WeekAheadWidget({ days, onPickDay, isMobile }) {
  const any = days.some((d) => d.n > 0);
  return (
    <WidgetCard isMobile={isMobile}>
      <WidgetHeader title="Week Ahead" sub={any ? 'Open tasks due each day' : null} />
      {!any ? empty('Nothing due in the next 7 days.') : days.map((d, i) => (
        <button key={d.iso} type="button" onClick={() => onPickDay(d.iso)} title={`${dayTitle(d.iso)}: ${d.n} due - show them`}
          aria-label={`${dayTitle(d.iso)}: ${d.n} due`} className="nx-menu-row"
          style={{ ...btn('ghost'), display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12, width: '100%', padding: '7px 6px', margin: '0 -6px', borderRadius: 6, border: 'none', borderTop: rowRule(i), lineHeight: 1.4, boxSizing: 'content-box', fontSize: FS.body }}>
          <span style={{ color: d.today ? NX.ink : NX.dim, fontWeight: d.today ? 600 : 500 }}>{dayWords(d, i)}</span>
          <span style={{ color: d.n > 0 ? NX.ink : NX.faint, fontWeight: d.n > 0 ? 600 : 400, fontVariantNumeric: 'tabular-nums' }}>{d.n > 0 ? `${d.n} due` : 'Nothing due'}</span>
        </button>
      ))}
    </WidgetCard>
  );
}

// ── By Priority ─────────────────────────────────────────────────────────────
// Priority is a signal (Neil, Oct 14 2026): Urgent red, High amber, the rest slate.
export function ByPriorityWidget({ counts, open, onPick, isMobile }) {
  const max = Math.max(1, ...PRIORITY_ORDER.map((p) => counts[p] || 0));
  return (
    <WidgetCard isMobile={isMobile}>
      <WidgetHeader title="By Priority" count={`${open} open`} />
      {open === 0 ? empty('No open tasks.') : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, paddingTop: 8 }}>
          {PRIORITY_ORDER.map((p) => {
            const n = counts[p] || 0;
            const m = PRIORITY_META[p];
            return (
              <button key={p} type="button" onClick={() => onPick(p)} title={`Show your open ${m.label} priority tasks`}
                style={{ ...btn('ghost'), display: 'flex', alignItems: 'center', gap: 10, fontSize: FS.body, padding: '2px 0', width: '100%' }}>
                <span style={{ width: 62, color: NX.dim, textAlign: 'left', flexShrink: 0 }}>{m.label}</span>
                <span style={{ flex: 1, height: 9, borderRadius: 6, background: NX.border2, overflow: 'hidden' }}>
                  <span style={{ display: 'block', height: '100%', width: `${Math.round((n / max) * 100)}%`, minWidth: n > 0 ? 10 : 0, borderRadius: 6, background: m.color }} />
                </span>
                <span style={{ fontWeight: 700, color: NX.ink, fontVariantNumeric: 'tabular-nums', width: 22, textAlign: 'right' }}>{n}</span>
              </button>
            );
          })}
        </div>
      )}
    </WidgetCard>
  );
}

// ── My Day ──────────────────────────────────────────────────────────────────
export function MyDayWidget({ myDay, onOpenTask, onToggle, onOpenMyDay, isMobile }) {
  const total = myDay.total || 0;
  const done = myDay.done?.length || 0;
  const next = (myDay.open || []).slice(0, 3);
  return (
    <WidgetCard isMobile={isMobile}>
      <WidgetHeader title="My Day" count={total ? `${done} of ${total} done` : null} action={{ label: 'Open My Day', onClick: onOpenMyDay }} />
      {myDay.status === 'loading' && !total ? <span className="skel" style={{ display: 'block', height: 40, marginTop: 8 }} /> : !total ? (
        empty('Nothing on My Day yet. Add tasks from any list\'s More Actions menu, or pick from the suggestions on the My Day tab.')
      ) : (
        <>
          <ProgressTrack value={total ? done / total : 0} label="My Day progress" valueText={`${done} of ${total} done`} style={{ margin: '8px 0' }} />
          {next.length === 0 ? empty('All done for today.') : next.map((t) => (
            <TaskLine key={t.id} t={t} onOpen={onOpenTask} onToggle={onToggle} compact />
          ))}
        </>
      )}
    </WidgetCard>
  );
}

// ── Team Workload (key 'team_members', was "Team Members") ─────────────────
const WORKLOAD_SHOWN = 8;
export function TeamWorkloadWidget({ rows, nameOf, me, onOpenPerson, isMobile }) {
  const [all, setAll] = useState(false);
  const shown = all ? rows : rows.slice(0, WORKLOAD_SHOWN);
  const max = Math.max(1, ...rows.map((r) => r.open));
  return (
    <WidgetCard isMobile={isMobile}>
      {/* Counted from the tasks the viewer can open - a teammate's private
          work is not in it, so the hint says so. */}
      <WidgetHeader title="Team Workload" count={rows.length || null} sub="Counts the tasks you can see" />
      {rows.length === 0 ? empty('No teammates yet. Join a team under Teams to see its workload here.') : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, paddingTop: 4 }}>
          {shown.map((r) => (
            <button key={r.email} type="button" onClick={() => onOpenPerson(r.email)} className="nx-menu-row"
              title={`${r.open} open, ${r.overdue} overdue, ${r.week} due this week (of the tasks you can see) - open their tasks`}
              style={{ ...btn('ghost'), display: 'flex', alignItems: 'center', gap: 10, width: '100%', padding: '6px', margin: '0 -6px', borderRadius: 8, textAlign: 'left', boxSizing: 'content-box' }}>
              <Avatar email={r.email} name={nameOf(r.email)} size={28} />
              <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
                <span style={{ fontSize: FS.body, fontWeight: 600, color: NX.ink, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {nameOf(r.email) || r.email}{r.email === me ? ' (You)' : ''}
                </span>
                <span style={{ height: 5, borderRadius: 99, background: NX.border2, overflow: 'hidden', display: 'flex' }}>
                  <span style={{ width: `${(r.overdue / max) * 100}%`, background: NX.red }} />
                  <span style={{ width: `${(r.week / max) * 100}%`, background: NX.amber }} />
                  <span style={{ width: `${((r.open - r.overdue - r.week) / max) * 100}%`, background: tint(NX.teal, '80') }} />
                </span>
              </span>
              <span style={{ fontSize: FS.label, color: NX.faint, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums', textAlign: 'right' }}>
                {r.open} open{r.overdue > 0 && <span style={{ color: NX.redInk, fontWeight: 600 }}> · {r.overdue} overdue</span>}
              </span>
            </button>
          ))}
          {rows.length > WORKLOAD_SHOWN && (
            <button type="button" onClick={() => setAll((v) => !v)} style={{ ...btn('ghost'), alignSelf: 'flex-start', fontSize: FS.body, color: NX.blueInk, padding: '4px 0' }}>
              {all ? 'Show Fewer' : `Show All (${rows.length})`}
            </button>
          )}
        </div>
      )}
    </WidgetCard>
  );
}

// ── Teams ───────────────────────────────────────────────────────────────────
export function TeamsWidget({ teams, projects, onViewAll, isMobile }) {
  return (
    <WidgetCard isMobile={isMobile}>
      <WidgetHeader title="Teams" count={teams.length || null} action={{ label: 'View All', onClick: onViewAll }} />
      {teams.length === 0 ? empty('You\'re not part of any team yet.') : (
        <div style={{ display: 'flex', flexDirection: 'column' }}>
          {teams.map((d, i) => {
            const proj = d.projectId ? projects.find((p) => p.id === d.projectId) : null;
            const n = (d.memberIds || []).length;
            return (
              <button key={d.id} type="button" onClick={onViewAll} className="nx-menu-row"
                style={{ ...btn('ghost'), display: 'block', width: '100%', padding: '8px 6px', margin: '0 -6px', borderRadius: 6, border: 'none', borderTop: rowRule(i), lineHeight: 1.4, textAlign: 'left', boxSizing: 'content-box' }}>
                <span style={{ display: 'block', fontSize: FS.body, fontWeight: 600, color: NX.ink, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.name}</span>
                <span style={{ display: 'block', fontSize: FS.label, color: NX.faint }}>{n} member{n === 1 ? '' : 's'}{proj ? ` · ${proj.name}` : ''}</span>
              </button>
            );
          })}
        </div>
      )}
    </WidgetCard>
  );
}

// ── Notifications (no longer offered in Add Widgets; kept for those who have it)
export function NotificationsWidget({ notifications, onOpen, isMobile }) {
  const rows = (notifications || []).slice(0, 6);
  const unread = (notifications || []).filter((n) => !n.read).length;
  return (
    <WidgetCard isMobile={isMobile}>
      <WidgetHeader title="Notifications" count={unread ? `${unread} unread` : null} />
      {rows.length === 0 ? empty('You\'re all caught up.') : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, paddingTop: 4 }}>
          {rows.map((n) => (
            <button key={n.id} type="button" onClick={() => onOpen(n)} className="nx-menu-row"
              style={{ ...btn('ghost'), display: 'flex', alignItems: 'flex-start', gap: 8, width: '100%', padding: '6px', margin: '0 -6px', borderRadius: 8, textAlign: 'left', boxSizing: 'content-box' }}>
              <span aria-label={n.read ? undefined : 'Unread'} style={{ width: 7, height: 7, borderRadius: '50%', marginTop: 6, flexShrink: 0, background: n.read ? 'transparent' : NX.blue }} />
              <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
                <span style={{ fontSize: FS.body, fontWeight: n.read ? 500 : 600, color: NX.ink }}>{n.title}</span>
                {/* pre-line: a grouped notice (a followed project's day) is one line per event. */}
                {n.body && <span style={{ fontSize: FS.label, color: NX.dim, whiteSpace: 'pre-line' }}>{n.body}</span>}
              </span>
              {n.createdAt && <span style={{ fontSize: FS.label, color: NX.faint, whiteSpace: 'nowrap', flexShrink: 0 }}>{ago(n.createdAt)}</span>}
            </button>
          ))}
        </div>
      )}
    </WidgetCard>
  );
}
