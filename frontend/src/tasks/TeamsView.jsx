// Task Module - Teams. Team cards + add/edit modal (name, color, icon, members,
// PROJECTS) + a member-request inbox for admins. A team can serve ANY NUMBER of
// projects, as Asana does it; pinning it to one meant a duplicate card per
// project. Not the project's People-module department, which is set elsewhere.
import { Fragment, useCallback, useMemo, useRef, useState } from 'react';
import {
  Users, X, Trash2, Check, Clock, UserPlus, ChevronRight,
  FolderKanban, ListChecks, Plus,
  Building2, Cpu, HardHat, Cog, Code2, Calculator, Megaphone, Briefcase,
  Wrench, FlaskConical, ShieldCheck, Rocket, PenTool, Landmark, Truck,
  Headphones, HeartPulse,
} from 'lucide-react';
import { NX, FONT, btn, input as inputStyle, STATUS_META, card, chip } from './theme';
import { Avatar, EmptyState, Modal, usePeople, PersonSelect, ChipMultiSelect, useIsMobile, ViewToggle, ExportMenu } from './components';
import { useTasks } from './TasksContext';
import { useTrailCrumbs } from '../components/PageTrail';
import { useRole } from '../contexts/RoleContext';
import { useCanRunTeam } from './canEditTask';
import { useTableColumns, TableHead, ResetColumnsButton, useTableValue } from './tableCols';
import { topLevel, teamProjectIds, taskInProject } from './lib';
import { CalendarView } from './views/extras';
import TaskCreate from './TaskCreate';
import { emailToName } from '../lib/utils';
import AnchoredMenu from '../components/AnchoredMenu';
import ProjectIcon from './ProjectIcon';
import { dialog } from '../ui/dialog';
import { HOLD_MAJOR_MS } from '../ui/HoldButton';

// Curated team icons (keys match the export's deptIcons set).
const DEPT_ICONS = [
  { key: 'building', Icon: Building2 }, { key: 'cpu', Icon: Cpu },
  { key: 'hardhat', Icon: HardHat }, { key: 'cog', Icon: Cog },
  { key: 'code', Icon: Code2 }, { key: 'calculator', Icon: Calculator },
  { key: 'users', Icon: Users }, { key: 'megaphone', Icon: Megaphone },
  { key: 'briefcase', Icon: Briefcase }, { key: 'wrench', Icon: Wrench },
  { key: 'flask', Icon: FlaskConical }, { key: 'shield', Icon: ShieldCheck },
  { key: 'rocket', Icon: Rocket }, { key: 'pen', Icon: PenTool },
  { key: 'landmark', Icon: Landmark }, { key: 'truck', Icon: Truck },
  { key: 'headphones', Icon: Headphones }, { key: 'heart', Icon: HeartPulse },
];
const ICON_MAP = Object.fromEntries(DEPT_ICONS.map((d) => [d.key, d.Icon]));
export function deptIcon(key) { return (key && ICON_MAP[key]) || Building2; }
export { DEPT_ICONS };

export const DEPT_COLORS = [
  '#2563eb', '#0d9488', '#16a34a', '#7c3aed',
  '#d97706', '#dc2626', '#db2777', '#0891b2',
  '#4f46e5', '#ca8a04', '#65a30d', '#475569',
];

export default function TeamsView({ onNavigate, actions }) {
  const store = useTasks();
  const { teams, projects, memberRequests, tasks, nameOf, teamName, deleteTeam, decideMemberRequest } = store;
  const canRun = useCanRunTeam(store);
  const { can } = useRole();
  const mayDecide = !!can?.('administrator');   // member requests (the server's level 4)
  const [editing, setEditing] = useState(null); // team object, or {} for new, or null
  const [detailId, setDetailId] = useState(null);
  const isMobile = useIsMobile();
  // List by default, same as Projects/Portfolios/Templates, and stored per user
  // rather than per browser so the choice follows the person.
  const [view, setView] = useTableValue('teams', 'view', 'list');

  // Stable across renders: TeamList sorts by project count inside a useMemo
  // keyed on this, so a fresh function each render would re-sort every row on
  // every keystroke elsewhere in the tree.
  const projectsOf = useCallback((team) => teamProjectIds(team)
    .map((id) => projects.find((p) => p.id === id))
    .filter(Boolean), [projects]);

  const taskCountByTeam = useMemo(() => {
    const m = {};
    for (const t of tasks) if (t.teamId) m[t.teamId] = (m[t.teamId] || 0) + 1;
    return m;
  }, [tasks]);

  const pending = useMemo(
    () => memberRequests.filter((r) => (r.status || 'pending') === 'pending'),
    [memberRequests],
  );

  // A-Z, case-insensitively - the same comparison the Projects and Portfolios
  // lists use, so "apex" and "Apex" sort together rather than in two blocks.
  const sortedTeams = useMemo(
    () => [...teams].sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'en', { sensitivity: 'base' })),
    [teams],
  );

  // Edit Team opens from the list and from a team's own page.
  const teamModal = editing && (
    <TeamModal
      team={editing.id ? editing : null}
      onClose={() => setEditing(null)}
      onDelete={editing.id ? () => dialog.confirm(`Delete "${editing.name}"? It goes to the Recycle Bin and can be restored from there. Its tasks and projects stay.`, { title: 'Delete Team?', hold: true, holdMs: HOLD_MAJOR_MS, confirmText: 'Delete Team', doneText: 'Deleted', onConfirm: async () => { await deleteTeam(editing.id); setEditing(null); } }) : null}
    />
  );

  if (detailId) {
    const team = teams.find((d) => d.id === detailId);
    if (!team) { setDetailId(null); return null; }
    return (
      <>
        <TeamDetail
          team={team} teamProjects={projectsOf(team)}
          onBack={() => setDetailId(null)}
          onEdit={canRun(team) ? () => setEditing(team) : null} onNavigate={onNavigate} actions={actions}
        />
        {teamModal}
      </>
    );
  }

  return (
    <div style={{ fontFamily: FONT, color: NX.ink, height: '100%', display: 'flex', flexDirection: 'column', minHeight: 0, background: NX.canvas }}>
      {/* Toolbar - creating a new team is a Manage-only action (Manage → Teams);
          this page is for browsing/editing existing ones. */}
      {/* One line, like Projects and Portfolios (12/09/2026): the top header
          already says Teams, so a computer draws no title or sentence here. */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: isMobile ? '12px 12px 10px' : '16px 24px', borderBottom: `1px solid ${NX.border}`, flexWrap: 'wrap', background: NX.surface, flexShrink: 0 }}>
        {isMobile && <div style={{ fontSize: 18, fontWeight: 800, letterSpacing: '-0.02em' }}>Teams</div>}
        {/* Right-hand cluster - see ProjectsView for why the group, and not
            ResetColumnsButton, carries the auto margin. */}
        <div style={{ display: 'flex', alignItems: 'center', gap: isMobile ? 8 : 14, marginLeft: 'auto', flexShrink: 0 }}>
          <ExportMenu
            title="Teams" subtitle={`${sortedTeams.length} teams`}
            filenameBase="teams" rows={sortedTeams}
            columns={[
              { header: 'Team', width: 24, get: (t) => t.name },
              { header: 'Members', width: 10, get: (t) => (t.memberIds || []).length },
              { header: 'Member Emails', width: 34, get: (t) => (t.memberIds || []).join(', ') },
              { header: 'Projects', width: 32, get: (t) => projectsOf(t).map((p) => p.name).join(', ') },
              { header: 'Tasks', width: 10, get: (t) => taskCountByTeam[t.id] || 0 },
            ]}
          />
          {!isMobile && view === 'list' && <ResetColumnsButton />}
          <ViewToggle view={view} onChange={setView} isMobile={isMobile} />
          {/* The module's Manage / Create (views/Tasks.jsx), on a computer. */}
          {actions && <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>{actions(null)}</div>}
        </div>
      </div>

      <div className="nx-scroll nx-gutter" style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: '16px 16px 76px' }}>
        {/* Member request inbox */}
        {pending.length > 0 && (
          <div style={{ background: NX.surface, border: `1px solid ${NX.border}`, borderRadius: 12, marginBottom: 18 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '11px 14px', borderBottom: `1px solid ${NX.border2}`, fontSize: 13, fontWeight: 700 }}>
              <Clock size={15} style={{ color: NX.amber }} />
              Member requests
              <span style={{ color: NX.faint, fontWeight: 600 }}>{pending.length}</span>
            </div>
            <div>
              {pending.map((r) => {
                const isRemove = r.kind === 'remove';
                return (
                  <div key={r.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 14px', borderBottom: `1px solid ${NX.border2}` }}>
                    <Avatar email={r.userId} name={nameOf(r.userId)} size={30} />
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                        <span style={{ fontSize: 13, fontWeight: 600, color: NX.ink }}>{nameOf(r.userId)}</span>
                        <span style={{
                          display: 'inline-flex', padding: '2px 8px', borderRadius: 5, fontSize: 11, fontWeight: 700,
                          color: isRemove ? NX.redInk : NX.green, background: isRemove ? 'rgba(220,38,38,0.15)' : 'rgba(22,163,74,0.15)',
                        }}>{isRemove ? 'Remove' : 'Add'}</span>
                      </div>
                      <div style={{ fontSize: 12, color: NX.faint, marginTop: 1 }}>
                        {isRemove ? 'Removal' : 'Invite'} for {teamName(r.teamId) || 'a team'}
                        {r.requestedById ? ` · requested by ${nameOf(r.requestedById)}` : ''}
                      </div>
                    </div>
                    {!mayDecide && <span style={{ flexShrink: 0, fontSize: 12, color: NX.faint }}>Waiting for an Administrator</span>}
                    {mayDecide && <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexShrink: 0 }}>
                      <button onClick={() => decideMemberRequest(r.id, 'approved').catch((e) => dialog.alert(e?.message || 'The request could not be decided.'))}
                        style={{ ...btn('ghost'), color: NX.green, background: 'rgba(22,163,74,0.15)', padding: '6px 10px' }}>
                        <Check size={14} />Approve
                      </button>
                      <button onClick={() => decideMemberRequest(r.id, 'rejected').catch((e) => dialog.alert(e?.message || 'The request could not be decided.'))}
                        style={{ ...btn('ghost'), color: NX.dim, padding: '6px 10px' }}>
                        <X size={14} />Deny
                      </button>
                    </div>}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Teams - list or card grid */}
        {teams.length === 0 ? (
          <EmptyState icon={Users} title="No Teams Yet" hint="Create a team to group members and their work." />
        ) : (
          view === 'list' ? (
            <TeamList
              teams={sortedTeams} projectsOf={projectsOf} nameOf={nameOf}
              taskCountByTeam={taskCountByTeam} isMobile={isMobile}
              onOpen={(id) => setDetailId(id)}
            />
          ) : (
            // alignItems:start stops a card from stretching to the tallest one
            // in its row. That was survivable when projects wrapped into 3-4
            // lines; with one per row, Accounting's 20 projects would have left
            // every other card in that row as an empty white column.
            <div style={{ display: 'grid', gap: 14, alignItems: 'start', gridTemplateColumns: 'repeat(auto-fill, minmax(min(300px, 100%), 1fr))' }}>
              {sortedTeams.map((d) => (
                <TeamCard key={d.id} team={d} teamProjects={projectsOf(d)} nameOf={nameOf} taskCount={taskCountByTeam[d.id] || 0} onOpen={() => setDetailId(d.id)} />
              ))}
            </div>
          )
        )}
      </div>

      {teamModal}
    </div>
  );
}

// ── List ─────────────────────────────────────────────────────────────────────
// Team | Members | Projects | Tasks, in the same bordered-card table the
// Projects and Portfolios lists use (zebra bands, hover restoring to the row's
// own band rather than to transparent, so an odd row does not flash lighter on
// mouse-out). Mobile drops to name + a counts line, because four columns on a
// phone leaves nothing legible in any of them.
// Mobile: name on one line, the counts beneath it. Four columns on a phone
// leaves nothing legible in any of them.
const TEAM_LIST_COLS = '1fr';
// Desktop columns in grid order, with the sort key each header drives. Team and
// Projects are elastic; Members and Tasks are fixed until someone drags them.
const TEAM_LIST_COLS_WIDE = [
  { key: 'team',     label: 'Team',     sort: 'team',     template: 'minmax(0,2fr)' },
  { key: 'members',  label: 'Members',  sort: 'members',  width: 150 },
  { key: 'projects', label: 'Projects', sort: 'projects', template: 'minmax(0,2fr)' },
  { key: 'tasks',    label: 'Tasks',    sort: 'tasks',    width: 90 },
];
// A-Z by name, so the header shows what the list is actually doing rather than
// leaving the order implicit. Stable identity: a fresh object each render would
// re-run consumers' memos.
const TEAMS_DEFAULT_SORT = { key: 'team', dir: 'asc' };

// ── List ─────────────────────────────────────────────────────────────────────
// Team | Members | Projects | Tasks, in the same bordered-card table the
// Projects and Portfolios lists use, on the same column kit (tableCols): drag a
// header to move a column, drag its right edge to resize, click it to sort.
// Zebra bands, with hover restoring to the row's own band rather than to
// transparent so an odd row does not flash lighter on mouse-out.
// "Ask for approval" on your own team, and Approve / Send back for a manager
// looking at a pending one. Both live here so the two halves of the workflow
// cannot describe it differently.
export function TeamApprovalAction({ team }) {
  const { requestTeamApproval, decideTeamApproval, myEmail } = useTasks();
  const { canAccessModule } = useRole();
  const [busy, setBusy] = useState('');
  const st = team?.approvalStatus || 'approved';
  if (st === 'approved') return null;

  const isMine = (team.createdById || '').toLowerCase() === (myEmail || '').toLowerCase();
  const isManager = !!canAccessModule?.('tasks', 'manager', 'owner');   // a Tasks Owner too

  const run = async (fn, key) => {
    setBusy(key);
    try { await fn(); } catch (e) { dialog.alert(e?.message || 'That did not work.'); } finally { setBusy(''); }
  };

  if (isManager && st === 'pending') {
    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
        <button disabled={!!busy} onClick={() => run(() => decideTeamApproval(team.id, 'approved'), 'a')}
          title="Make this a workspace team - its members get access through the team from now on"
          style={{ ...btn('primary'), padding: '6px 10px', fontSize: 12 }}>
          {busy === 'a' ? 'Approving…' : 'Approve team'}
        </button>
        <button disabled={!!busy} onClick={() => run(() => decideTeamApproval(team.id, 'rejected'), 'r')}
          title="Leave it as the creator's personal team"
          style={{ ...btn('outline'), padding: '6px 10px', fontSize: 12, color: NX.dim }}>
          Send back
        </button>
      </div>
    );
  }
  if (isMine && st === 'personal') {
    return (
      <button disabled={!!busy} onClick={() => run(() => requestTeamApproval(team.id), 'q')}
        title="Ask a manager to make this a workspace team"
        style={{ ...btn('outline'), padding: '6px 10px', fontSize: 12, flexShrink: 0 }}>
        {busy === 'q' ? 'Sending…' : 'Ask for approval'}
      </button>
    );
  }
  return null;
}

// Personal / pending / approved, at a glance. Approved teams get NO chip -
// that is the normal state and a badge on every row would be noise.
export function TeamStatusChip({ team }) {
  const st = team?.approvalStatus || 'approved';
  if (st === 'approved') return null;
  const meta = st === 'pending'
    ? { label: 'Awaiting Approval', color: NX.amber || '#d97706' }
    : { label: 'Personal', color: NX.dim };
  return (
    <span title={st === 'pending'
      ? 'A manager has been asked to make this a workspace team'
      : 'Only you can see this team. Its members get individual project access until it is approved.'}
      style={{ ...chip(meta.color, NX.border2), flexShrink: 0, whiteSpace: 'nowrap' }}>
      {meta.label}
    </span>
  );
}

export function TeamList({ teams, projectsOf, nameOf, taskCountByTeam, isMobile, onOpen }) {
  const [sort, setSort] = useTableValue('teams', 'sort', TEAMS_DEFAULT_SORT);
  const { cols: listCols, template, startResize, resetWidth, autofitWidth, widths, wrapRef, dragProps } =
    useTableColumns({ table: 'teams', cols: TEAM_LIST_COLS_WIDE });
  const cols = isMobile ? TEAM_LIST_COLS : 'var(--nx-grid)';

  // Counts are what the numeric columns sort by; the name sorts
  // case-insensitively, so "apex" and "Apex" land together rather than in two
  // blocks. `null` sort is the order `teams` arrives in (A-Z from the parent),
  // which is where a third click on a header returns to.
  const rows = useMemo(() => {
    if (isMobile || !sort?.key) return teams;
    const val = (t) => {
      switch (sort.key) {
        case 'members':  return (t.memberIds || []).length;
        case 'projects': return projectsOf(t).length;
        case 'tasks':    return taskCountByTeam[t.id] || 0;
        default:         return (t.name || '').toLowerCase();
      }
    };
    const dir = sort.dir === 'desc' ? -1 : 1;
    return teams.slice().sort((a, b) => {
      const x = val(a), y = val(b);
      if (typeof x === 'number' && typeof y === 'number') return (x - y) * dir;
      return String(x).localeCompare(String(y), 'en', { sensitivity: 'base' }) * dir;
    });
  }, [teams, sort, isMobile, projectsOf, taskCountByTeam]);

  return (
    <div ref={wrapRef} style={{ ...card, padding: 0, overflow: 'hidden', '--nx-grid': template }}>
      {!isMobile && (
        <div style={{
          display: 'grid', gridTemplateColumns: cols, gap: 12, alignItems: 'center',
          padding: '9px 16px', borderBottom: `1px solid ${NX.border}`, background: NX.surface2,
          fontSize: 12, fontWeight: 700, letterSpacing: '.04em', textTransform: 'uppercase', color: NX.faint,
        }}>
          {listCols.map((c) => (
            <TableHead key={c.key} label={c.label} sortKey={c.sort} sort={sort} setSort={setSort}
              drag={dragProps(c.key, !c.fixed)}
              onResizeStart={startResize(c.key, widths[c.key] ?? c.width ?? 150)}
              onResizeReset={() => resetWidth(c.key)}
              onResizeAutofit={() => autofitWidth(c.key)} />
          ))}
        </div>
      )}
      {rows.map((team, idx) => {
        const Icon = deptIcon(team.icon);
        const color = team.color || NX.blue;
        const members = team.memberIds || [];
        const teamProjects = projectsOf(team);
        const taskCount = taskCountByTeam[team.id] || 0;
        const shownMembers = members.slice(0, 5);
        const extraMembers = members.length - shownMembers.length;
        const shownProjects = teamProjects.slice(0, 3);
        const extraProjects = teamProjects.length - shownProjects.length;
        const rowBg = idx % 2 === 1 ? NX.zebra : 'transparent';
        return (
          <div key={team.id} onClick={() => onOpen(team.id)} className="nx-row-hover"
            style={{
              display: 'grid', gridTemplateColumns: cols,
              gap: isMobile ? 6 : 12, alignItems: 'center',
              padding: isMobile ? '11px 12px' : '10px 16px', borderBottom: `1px solid ${NX.border2}`,
              cursor: 'pointer', background: rowBg,
            }}>

            {/* Cells are keyed and rendered in the HEADER's order, not in source
                order - once columns can be dragged, a row that renders them in a
                fixed sequence puts every value under the wrong heading. Mobile
                has no header to follow, so it renders the name cell plus a
                counts line instead. */}
            {isMobile ? (
              <>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                  <span style={{ width: 26, height: 26, borderRadius: 8, flexShrink: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: `${color}1f`, color }}>
                    <Icon size={14} />
                  </span>
                  <span title={team.name} style={{ minWidth: 0, fontSize: 13, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{team.name}</span>
                </div>
                <div style={{ fontSize: 12, color: NX.faint }}>
                  {members.length} member{members.length === 1 ? '' : 's'}
                  {' · '}{teamProjects.length} project{teamProjects.length === 1 ? '' : 's'}
                  {' · '}{taskCount} task{taskCount === 1 ? '' : 's'}
                </div>
              </>
            ) : listCols.map((c) => <Fragment key={c.key}>{({
              team: (
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                  <span style={{ width: 26, height: 26, borderRadius: 8, flexShrink: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: `${color}1f`, color }}>
                    <Icon size={14} />
                  </span>
                  <span title={team.name} style={{ minWidth: 0, fontSize: 13, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{team.name}</span>
                  {/* Says whose team this is and how far along it is. Without
                      it, a personal team looks identical to a real one while
                      behaving completely differently - nobody else can see it,
                      and its access is individual rather than team-wide. */}
                  <TeamStatusChip team={team} />
                </div>
              ),
              members: (
                <div style={{ display: 'flex', alignItems: 'center', minWidth: 0 }}>
                  {members.length === 0
                    ? <span style={{ fontSize: 12, color: NX.faint }}>-</span>
                    : (
                      <Fragment>
                        {shownMembers.map((email) => (
                          <span key={email} style={{ marginRight: -6, border: `2px solid ${NX.surface}`, borderRadius: '50%', display: 'inline-flex' }}>
                            <Avatar email={email} name={nameOf(email)} size={24} card={false} />
                          </span>
                        ))}
                        {extraMembers > 0 && <span style={{ marginLeft: 10, fontSize: 12, fontWeight: 600, color: NX.dim }}>+{extraMembers}</span>}
                      </Fragment>
                    )}
                </div>
              ),
              projects: (
                <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0, overflow: 'hidden' }}>
                  {teamProjects.length === 0
                    ? <span style={{ fontSize: 12, color: NX.faint }}>-</span>
                    : shownProjects.map((pr) => (
                        <span key={pr.id} title={pr.name} style={{ ...chip(NX.dim, NX.border2), flexShrink: 0, maxWidth: 150, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', display: 'inline-block' }}>{pr.name}</span>
                      ))}
                  {extraProjects > 0 && (
                    <span title={teamProjects.map((pr) => pr.name).join(', ')} style={{ ...chip(NX.dim, NX.border2), flexShrink: 0 }}>+{extraProjects}</span>
                  )}
                </div>
              ),
              tasks: <span style={{ fontSize: 13, color: NX.dim }}>{taskCount}</span>,
            })[c.key]}</Fragment>)}
          </div>
        );
      })}
    </div>
  );
}

function TeamCard({ team, teamProjects, nameOf, taskCount, onOpen }) {
  const Icon = deptIcon(team.icon);
  const color = team.color || NX.blue;
  const members = team.memberIds || [];
  const shown = members.slice(0, 6);
  const extra = members.length - shown.length;
  // Same cap-and-count as the Teammates stack below: a team with 20+ projects
  // (Accounting, Development, IT...) turned every card into a full-length
  // project list, so cards in the same grid row ended up wildly different
  // heights. Capped at 6 with a "+N more" pill instead of a nested scroll
  // area inside the card - the whole card already opens the team's full
  // detail (onOpen), so "+N more" needs no click handler of its own.
  const shownProjects = teamProjects.slice(0, 6);
  const extraProjects = teamProjects.length - shownProjects.length;
  return (
    <div onClick={onOpen} style={{ background: NX.surface, border: `1px solid ${NX.border}`, borderRadius: 14, padding: 16, cursor: 'pointer', transition: 'border-color 0.13s' }}
      onMouseEnter={(e) => { e.currentTarget.style.borderColor = NX.primary; }}
      onMouseLeave={(e) => { e.currentTarget.style.borderColor = NX.border; }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
        <span style={{ width: 42, height: 42, borderRadius: 12, flexShrink: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: `${color}1a`, color }}>
          <Icon size={21} />
        </span>
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ fontSize: 15, fontWeight: 700, color: NX.ink, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{team.name}</div>
          {/* Members · projects · tasks. The project count belongs in the count
              line even though the names are listed right below it: a long team
              scrolls its list past the fold, and "4 projects" is the number you
              compare between teams without counting rows. */}
          <div style={{ fontSize: 12, color: NX.faint, marginTop: 2 }}>
            {members.length} member{members.length === 1 ? '' : 's'}
            {' · '}{teamProjects.length} project{teamProjects.length === 1 ? '' : 's'}
            {' · '}{taskCount} task{taskCount === 1 ? '' : 's'}
          </div>
          {/* One chip per project, ONE PER ROW - a team shared across several
              shows them all here, which is what tells two same-named teams apart
              at a glance. Deliberately a column rather than a wrapping row: side
              by side, two short names share a line and the eye has to scan in
              two directions to be sure it has seen every project. A long list
              costs vertical space and scrolling, which is the trade Neil asked
              for. alignItems:flex-start keeps each pill hugging its own name
              instead of stretching to the card's width. */}
          <div style={{ marginTop: 4, display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 4 }}>
            {teamProjects.length === 0 ? (
              <span style={{ display: 'inline-flex', fontSize: 11, fontWeight: 600, color: NX.faint, background: NX.surface2, borderRadius: 999, padding: '2px 8px' }}>
                No project
              </span>
            ) : (
              <>
                {shownProjects.map((p) => (
                  <span key={p.id} title={p.name} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, maxWidth: '100%', fontSize: 11, fontWeight: 600, color: NX.dim, background: NX.surface2, borderRadius: 999, padding: '2px 8px' }}>
                    <ProjectIcon project={p} size={11} fallbackColor={NX.dim} />
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.name}</span>
                  </span>
                ))}
                {extraProjects > 0 && (
                  <span style={{ display: 'inline-flex', fontSize: 11, fontWeight: 600, color: NX.faint, padding: '2px 8px' }}>
                    +{extraProjects} more project{extraProjects === 1 ? '' : 's'}
                  </span>
                )}
              </>
            )}
          </div>
        </div>
      </div>
      <div style={{ marginTop: 14 }}>
        <div style={{ fontSize: 13, fontWeight: 600, color: NX.dim, marginBottom: 7 }}>Teammates</div>
        {members.length === 0 ? (
          <div style={{ fontSize: 13, color: NX.faint }}>No members yet.</div>
        ) : (
          <div style={{ display: 'flex', alignItems: 'center' }}>
            {shown.map((email) => (
              <span key={email} style={{ marginRight: -6, border: `2px solid ${NX.surface}`, borderRadius: '50%', display: 'inline-flex' }}>
                <Avatar email={email} name={nameOf(email)} size={28} />
              </span>
            ))}
            {extra > 0 && (
              <span style={{ marginLeft: 10, fontSize: 12, fontWeight: 600, color: NX.dim }}>+{extra}</span>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export function TeamModal({ team, onClose, onDelete, personal = false }) {
  const { createTeam, updateTeam, projects } = useTasks();
  const people = usePeople();
  const nameOfLocal = (email) => people.find((p) => p.email === email)?.name || emailToName(email);

  const [name, setName] = useState(team?.name || '');
  const [projectIds, setProjectIds] = useState(() => teamProjectIds(team));
  const [color, setColor] = useState(team?.color || DEPT_COLORS[0]);
  const [icon, setIcon] = useState(team?.icon || 'building');
  // See ProjectsView.jsx's ProjectModal for why: autoFocus on the first field
  // of a vh-sized Modal + mobile Chrome's keyboard-open scroll behavior can
  // scroll fields below it out of view.
  const isMobile = useIsMobile();
  const [members, setMembers] = useState(team?.memberIds || []);
  const [saving, setSaving] = useState(false);
  // Compared against the loaded snapshot rather than tracked per-handler -
  // this form has too many independent controls (color swatches, icon grid,
  // member add/remove) to flag dirty at each call site without missing one.
  const initial = useMemo(() => ({
    name: team?.name || '', projectIds: teamProjectIds(team), color: team?.color || DEPT_COLORS[0],
    icon: team?.icon || 'building', members: team?.memberIds || [],
  }), [team]);
  const dirty = name !== initial.name || color !== initial.color || icon !== initial.icon
    || JSON.stringify(projectIds) !== JSON.stringify(initial.projectIds)
    || JSON.stringify(members) !== JSON.stringify(initial.members);

  const addMember = (email) => {
    if (!email) return;
    setMembers((m) => (m.includes(email) ? m : [...m, email]));
  };
  const removeMember = (email) => setMembers((m) => m.filter((e) => e !== email));

  const canSave = name.trim() && !saving;
  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    // `personal` only matters on CREATE, and only the Teams screen sends it -
    // Manage makes real teams. The server forces it on for a non-manager
    // whatever we send, so this is the intent, not the enforcement.
    const payload = { name: name.trim(), project_ids: projectIds, color, icon, memberIds: members,
      // The lists this form opened with: what somebody else added since stays.
      ...(team ? { base_project_ids: initial.projectIds, base_member_emails: initial.members } : { personal }) };
    try {
      if (team) await updateTeam(team.id, payload);
      else await createTeam(payload);
      onClose();
    } catch (e) {
      setSaving(false);
      dialog.alert(e?.message || 'Could not save the team.');
    }
  };

  return (
    <Modal
      title={team ? 'Edit Team' : 'Create a Team'}
      onClose={onClose}
      isDirty={dirty}
      onSave={canSave ? save : undefined}
      footer={(
        <>
          {onDelete && (
            <button onClick={onDelete} style={{ ...btn('ghost'), color: NX.redInk, marginRight: 'auto' }}>
              <Trash2 size={15} />Delete
            </button>
          )}
          <button onClick={onClose} style={btn('outline')}>Cancel</button>
          <button onClick={save} disabled={!canSave} style={{ ...btn('primary'), opacity: !canSave ? 0.55 : 1 }}>
            {team ? 'Save Changes' : 'Create Team'}
          </button>
        </>
      )}
    >
      {/* Name */}
      <label style={labelStyle}>Name</label>
      <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. QA Team" autoFocus={!isMobile} style={inputStyle} />

      {/* Projects - optional and MANY. A team can stand alone, or serve any
          number of projects (here, or from each project's own Teams picker). */}
      <label style={{ ...labelStyle, marginTop: 16 }}>Projects (optional)</label>
      {projects.length === 0 ? (
        <div style={{ fontSize: 13, color: NX.faint }}>No projects yet.</div>
      ) : (
        /* A searchable dropdown, not an inline checkbox list - workspaces carry
           dozens of projects, and the scrolling list pushed Color/Icon/Members
           down and made finding one project a scroll-and-scan job. */
        <ChipMultiSelect value={projectIds} onChange={setProjectIds} placeholder="Select projects…"
          options={projects.map((p) => ({ id: p.id, label: p.name }))} />
      )}

      {/* Color */}
      <label style={{ ...labelStyle, marginTop: 16 }}>Color</label>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {DEPT_COLORS.map((c) => (
          <button key={c} type="button" onClick={() => setColor(c)} title={c} style={{
            width: 26, height: 26, borderRadius: 8, background: c, cursor: 'pointer',
            border: color === c ? `2px solid ${NX.ink}` : '2px solid transparent',
            display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          }}>
            {color === c && <Check size={14} style={{ color: '#fff' }} />}
          </button>
        ))}
      </div>

      {/* Icon */}
      <label style={{ ...labelStyle, marginTop: 16 }}>Icon</label>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {DEPT_ICONS.map(({ key, Icon }) => (
          <button key={key} type="button" onClick={() => setIcon(key)} title={key} style={{
            width: 36, height: 36, borderRadius: 9, cursor: 'pointer',
            display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
            border: `1px solid ${icon === key ? color : NX.border}`,
            background: icon === key ? `${color}1a` : NX.surface,
            color: icon === key ? color : NX.dim,
          }}>
            <Icon size={18} />
          </button>
        ))}
      </div>

      {/* Members */}
      <label style={{ ...labelStyle, marginTop: 16 }}>Members</label>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 7, marginBottom: members.length ? 10 : 0 }}>
        {members.map((email) => (
          <span key={email} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, background: NX.surface2, border: `1px solid ${NX.border}`, borderRadius: 999, padding: '3px 6px 3px 3px', fontSize: 13 }}>
            <Avatar email={email} name={nameOfLocal(email)} size={20} />
            <span style={{ color: NX.ink }}>{nameOfLocal(email)}</span>
            <button onClick={() => removeMember(email)} title="Remove" style={{ ...btn('ghost'), padding: 1, color: NX.faint }}>
              <X size={13} />
            </button>
          </span>
        ))}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <UserPlus size={15} style={{ color: NX.faint, flexShrink: 0 }} />
        <div style={{ flex: 1 }}>
          <PersonSelect value={null} onChange={addMember} people={people.filter((p) => !members.includes(p.email))} placeholder="Add member…" />
        </div>
      </div>
    </Modal>
  );
}

const labelStyle = { display: 'block', fontSize: 13, fontWeight: 600, color: NX.dim, marginBottom: 6 };

// ── Team detail - Overview / Members / All work / Calendar ──────────────────
const DETAIL_TABS = [
  { key: 'overview', label: 'Overview' },
  { key: 'members', label: 'Members' },
  { key: 'work', label: 'All Work' },
  { key: 'calendar', label: 'Calendar' },
];

function TeamDetail({ team, teamProjects, onBack, onEdit, onNavigate, actions }) {
  // The page trail names the list above this team (TASKS / TEAMS).
  useTrailCrumbs([{ label: 'Teams', onClick: onBack }], onBack);
  const { tasks, nameOf } = useTasks();
  const [tab, setTab] = useState('overview');
  const Icon = deptIcon(team.icon);
  const color = team.color || NX.blue;
  const members = team.memberIds || [];
  // Same definition the card's count uses (tasks carrying this team's id), so
  // the number doesn't change when you click into a team.
  const taskCount = useMemo(() => tasks.filter((t) => t.teamId === team.id).length, [tasks, team.id]);

  return (
    <div style={{ fontFamily: FONT, color: NX.ink, height: '100%', display: 'flex', flexDirection: 'column', minHeight: 0, background: NX.surface }}>
      {/* Header */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '18px 20px 0' }}>
        <span style={{ width: 44, height: 44, borderRadius: 14, flexShrink: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: `${color}1a`, color }}>
          <Icon size={22} />
        </span>
        <div style={{ minWidth: 0, flex: 1 }}>
          {onEdit ? (
            <button onClick={onEdit} style={{ ...btn('ghost'), padding: 0, display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 24, fontWeight: 700, color: NX.ink }} title="Edit Team">
              {team.name}
            </button>
          ) : <div style={{ fontSize: 24, fontWeight: 700, color: NX.ink }}>{team.name}</div>}
          {/* Matches TeamCard's count line exactly - the single-project case used
              to name the project here instead of counting, so the same team read
              differently depending on which screen you were on. The names are on
              the Overview tab's Projects card either way. */}
          <div style={{ fontSize: 12, color: NX.faint }}>
            {members.length} member{members.length === 1 ? '' : 's'}
            {' · '}{teamProjects.length} project{teamProjects.length === 1 ? '' : 's'}
            {' · '}{taskCount} task{taskCount === 1 ? '' : 's'}
          </div>
        </div>
        {/* The ask. Only on a team that is still the creator's own - approval
            is what turns individual grants into team access. */}
        <TeamApprovalAction team={team} />
        <MemberStack members={members} nameOf={nameOf} />
        {actions && <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>{actions(null)}</div>}
      </div>

      {/* Tabs */}
      <div className="scroll-tabs" style={{ display: 'flex', alignItems: 'center', gap: 4, marginTop: 14, padding: '0 20px', borderBottom: `1px solid ${NX.border}`, overflowX: 'auto', flexShrink: 0 }}>
        {DETAIL_TABS.map((t) => (
          <button key={t.key} onClick={() => setTab(t.key)} style={{
            display: 'flex', alignItems: 'center', padding: '10px 12px', whiteSpace: 'nowrap',
            border: 'none', background: 'transparent', cursor: 'pointer',
            borderBottom: `2px solid ${tab === t.key ? NX.primary : 'transparent'}`,
            fontSize: 14, fontWeight: 600, fontFamily: FONT, color: tab === t.key ? NX.ink : NX.dim,
          }}>{t.label}</button>
        ))}
      </div>

      {/* Body */}
      <div className="nx-scroll nx-gutter" style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: '20px 20px 76px' }}>
        {tab === 'overview' && <TeamOverviewTab team={team} teamProjects={teamProjects} onSeeMembers={() => setTab('members')} onNavigate={onNavigate} />}
        {tab === 'members' && <TeamMembersTab team={team} />}
        {tab === 'work' && <TeamWorkTab teamProjects={teamProjects} tasks={tasks} onNavigate={onNavigate} />}
        {tab === 'calendar' && <TeamCalendarTab teamProjects={teamProjects} tasks={tasks} onNavigate={onNavigate} />}
      </div>
    </div>
  );
}

function MemberStack({ members, nameOf }) {
  const shown = members.slice(0, 5);
  const extra = members.length - shown.length;
  return (
    <div style={{ display: 'flex', alignItems: 'center' }}>
      {shown.map((email) => (
        <span key={email} style={{ marginLeft: -8, border: `2px solid ${NX.surface}`, borderRadius: '50%', display: 'inline-flex' }}>
          <Avatar email={email} name={nameOf(email)} size={30} />
        </span>
      ))}
      {extra > 0 && (
        <span style={{ marginLeft: 4, width: 30, height: 30, borderRadius: '50%', background: NX.surface2, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: 11, fontWeight: 700, color: NX.dim, border: `2px solid ${NX.surface}` }}>+{extra}</span>
      )}
    </div>
  );
}

function TeamOverviewTab({ team, teamProjects, onSeeMembers, onNavigate }) {
  const isMobile = useIsMobile();
  const store = useTasks();
  const { tasks, nameOf } = store;
  const canRun = useCanRunTeam(store);
  const members = team.memberIds || [];
  const shown = members.slice(0, 8);
  const [addOpen, setAddOpen] = useState(false);
  const addRef = useRef(null);
  const people = usePeople();

  const taskCountFor = (pid) => tasks.filter((t) => taskInProject(t, pid)).length;

  return (
    <div>
      {/* No hero banner here: the team's icon, color, name and counts are all
          in the header right above the tabs, so a 112px tinted band added
          nothing and read as a panel that had failed to load (Sagar, Aug 26). */}
      {/* A phone stacks the two cards - the side column crushed Projects to a sliver. */}
      <div style={{ display: 'grid', gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : '1fr 320px', gap: 16 }}>
        {/* Projects - a team can serve several; change the set via Edit Team. */}
        <div style={{ border: `1px solid ${NX.border}`, borderRadius: 16, background: NX.surface, padding: 16, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 15, fontWeight: 700, marginBottom: 12 }}>
            <FolderKanban size={16} style={{ color: NX.faint }} /> Projects
            {teamProjects.length > 1 && <span style={{ fontSize: 12, fontWeight: 600, color: NX.faint }}>{teamProjects.length}</span>}
          </div>
          {teamProjects.length === 0 ? (
            <p style={{ fontSize: 13, color: NX.faint }}>This team isn't part of a project yet. Assign it from Edit Team, or from a project's own Teams list.</p>
          ) : teamProjects.map((project) => {
            const n = taskCountFor(project.id);
            return (
              <button key={project.id} onClick={() => onNavigate && onNavigate({ projectId: project.id })}
                style={{ display: 'flex', alignItems: 'center', gap: 8, border: `1px solid ${NX.border}`, borderRadius: 10, padding: '10px 12px', marginBottom: 8, background: 'transparent', cursor: 'pointer', textAlign: 'left', width: '100%' }}
                onMouseEnter={(e) => { e.currentTarget.style.borderColor = NX.primary; e.currentTarget.style.background = NX.hover; }}
                onMouseLeave={(e) => { e.currentTarget.style.borderColor = NX.border; e.currentTarget.style.background = 'transparent'; }}>
                <span style={{ width: 28, height: 28, borderRadius: 8, flexShrink: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: NX.surface2, color: NX.faint }}><ProjectIcon project={project} size={14} fallbackColor={NX.faint} /></span>
                <span style={{ flex: 1, minWidth: 0, fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{project.name}</span>
                <span style={{ fontSize: 12, color: NX.faint, flexShrink: 0 }}>{n} task{n === 1 ? '' : 's'}</span>
                <ChevronRight size={15} style={{ color: NX.faint, flexShrink: 0 }} />
              </button>
            );
          })}
        </div>

        {/* Members */}
        <div style={{ border: `1px solid ${NX.border}`, borderRadius: 16, background: NX.surface, padding: 16, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
            <div style={{ fontSize: 15, fontWeight: 700 }}>Members</div>
            <button onClick={onSeeMembers} style={{ ...btn('ghost'), padding: 0, fontSize: 12, fontWeight: 600, color: NX.primaryInk }}>View all {members.length}</button>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, position: 'relative' }}>
            {shown.map((email) => <Avatar key={email} email={email} name={nameOf(email)} size={40} />)}
            {canRun(team) && <span ref={addRef}>
              <button onClick={() => setAddOpen((o) => !o)} title="Add Member" aria-haspopup="dialog" aria-expanded={addOpen} style={{
                width: 40, height: 40, borderRadius: '50%', border: `1px dashed ${NX.border}`, background: 'transparent',
                color: NX.dim, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer',
              }}><UserPlus size={16} /></button>
              {/* A tap in PersonSelect's own portaled list still counts as inside. */}
              <AnchoredMenu anchorRef={addRef} open={addOpen} onClose={() => setAddOpen(false)} align="end" role="dialog" aria-label="Add Member"
                style={{ width: 220, background: NX.surface, border: `1px solid ${NX.border}`, borderRadius: 10, boxShadow: '0 12px 32px rgba(0,0,0,0.16)', padding: 8 }}>
                <AddMemberInline team={team} people={people.filter((p) => !members.includes(p.email))} onDone={() => setAddOpen(false)} />
              </AnchoredMenu>
            </span>}
          </div>
          {members.length === 0 && <p style={{ marginTop: 8, fontSize: 12, color: NX.faint }}>No members yet.</p>}
        </div>
      </div>
    </div>
  );
}

const sayRefused = (e) => dialog.alert(e?.message || 'The team could not be changed.');

function AddMemberInline({ team, people, onDone, addButton = false }) {
  const { updateTeam } = useTasks();
  const add = (email) => {
    if (!email) return;
    updateTeam(team.id, { memberIds: [...(team.memberIds || []), email], base_member_emails: team.memberIds || [] }).catch(sayRefused);
    onDone();
  };
  return addButton
    ? <PersonSelect value={null} onChange={add} people={people} placeholder="Add member…" addButton />
    : <PersonSelect value={null} onChange={add} people={people} placeholder="Add member…" />;
}

function TeamMembersTab({ team }) {
  const store = useTasks();
  const { nameOf, updateTeam } = store;
  const canRun = useCanRunTeam(store);
  const people = usePeople();
  const members = team.memberIds || [];
  const remove = async (email) => { if (await dialog.confirm(`Remove ${nameOf(email)} from ${team.name}?`, { title: 'Remove Member', confirmText: 'Remove', danger: true })) updateTeam(team.id, { memberIds: members.filter((e) => e !== email), base_member_emails: members }).catch(sayRefused); };

  return (
    <div style={{ maxWidth: 640, margin: '0 auto' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
        <div style={{ fontSize: 15, fontWeight: 700 }}>{members.length} member{members.length === 1 ? '' : 's'}</div>
        {canRun(team) && <div style={{ width: 220 }}><AddMemberInline team={team} people={people.filter((p) => !members.includes(p.email))} onDone={() => {}} addButton /></div>}
      </div>
      <div style={{ border: `1px solid ${NX.border}`, borderRadius: 16, background: NX.surface, overflow: 'hidden' }}>
        {members.map((email) => (
          <div key={email} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '10px 14px', borderBottom: `1px solid ${NX.border2}` }}>
            <Avatar email={email} name={nameOf(email)} size={34} />
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ fontSize: 14, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{nameOf(email)}</div>
              <div style={{ fontSize: 12, color: NX.faint, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{email}</div>
            </div>
            {canRun(team) && <button onClick={() => remove(email)} title="Remove From Team" style={{ ...btn('ghost'), padding: '5px 8px', color: NX.dim, fontSize: 12 }}><X size={13} />Remove</button>}
          </div>
        ))}
        {members.length === 0 && <div style={{ padding: 24, textAlign: 'center', fontSize: 13, color: NX.faint }}>No members yet. Add teammates to give them access to this team.</div>}
      </div>
    </div>
  );
}

// One collapsible section per project the team serves - a shared team's work
// stays grouped by where it happens instead of collapsing into one flat list.
function TeamWorkTab({ teamProjects, tasks, onNavigate }) {
  if (teamProjects.length === 0) {
    return <EmptyState icon={FolderKanban} title="No Project Yet" hint="Edit this team to assign it to a project and see its work here." />;
  }
  return (
    <div style={{ display: 'grid', gap: 12 }}>
      {teamProjects.map((project) => (
        <ProjectWorkSection key={project.id} project={project} tasks={tasks} onNavigate={onNavigate} />
      ))}
    </div>
  );
}

function ProjectWorkSection({ project, tasks, onNavigate }) {
  const { statusMeta } = useTasks();   // the company's own statuses too, by name
  const projectTasks = useMemo(() => topLevel(tasks.filter((t) => taskInProject(t, project.id))), [project, tasks]);
  const [open, setOpen] = useState(true);
  // Add straight into the section you are looking at. Creating a task from here
  // used to mean opening the project, then Create, then picking the project back
  // out of a list of ~90 - and the answer was on screen the whole time. The
  // project is passed as BOTH the default and the lock, exactly as the module
  // bar's Create does for a drilled-in project, so the modal cannot be saved
  // against a different one by accident.
  const [adding, setAdding] = useState(false);

  return (
    <div style={{ border: `1px solid ${NX.border}`, borderRadius: 14, background: NX.surface, overflow: 'hidden' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '11px 14px', borderBottom: open ? `1px solid ${NX.border2}` : 'none' }}>
        <button onClick={() => setOpen((o) => !o)} style={{ ...btn('ghost'), padding: 0, display: 'flex', alignItems: 'center', gap: 8, flex: 1, minWidth: 0, justifyContent: 'flex-start' }}>
          <ChevronRight size={15} style={{ color: NX.faint, transform: open ? 'rotate(90deg)' : 'none', transition: 'transform 0.12s' }} />
          <ProjectIcon project={project} size={14} fallbackColor={NX.faint} />
          <span style={{ fontSize: 14, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{project.name}</span>
          <span style={{ fontSize: 12, color: NX.faint }}>{projectTasks.length} task{projectTasks.length === 1 ? '' : 's'}</span>
        </button>
        <button onClick={() => setAdding({ projectId: project.id })} title={`Add a task to ${project.name}`}
          style={{ ...btn('ghost'), padding: '4px 8px', fontSize: 12, fontWeight: 600, color: NX.dim, flexShrink: 0 }}>
          <Plus size={14} />Task
        </button>
        <button onClick={() => onNavigate && onNavigate({ projectId: project.id })} style={{ ...btn('ghost'), padding: '4px 8px', fontSize: 12, fontWeight: 600, color: NX.primaryInk }}>Open Project</button>
      </div>
      {open && (
        projectTasks.length === 0 ? (
          <div style={{ padding: '12px 14px', fontSize: 12, color: NX.faint }}>No tasks in this project.</div>
        ) : (
          <div>
            {projectTasks.map((t) => {
              const meta = (statusMeta || STATUS_META)[t.status] || { label: t.status, color: NX.dim, tint: NX.border2 };
              return (
                <div key={t.id} onClick={() => onNavigate && onNavigate({ projectId: project.id })} className="nx-row-hover" style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 14px', borderBottom: `1px solid ${NX.border2}`, cursor: 'pointer' }}>
                  <ListChecks size={14} style={{ color: NX.faint, flexShrink: 0 }} />
                  <span style={{ flex: 1, minWidth: 0, fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t.title}</span>
                  <span style={{ fontSize: 11, fontWeight: 600, padding: '2px 8px', borderRadius: 999, color: meta.color, background: meta.tint }}>{meta.label}</span>
                </div>
              );
            })}
          </div>
        )
      )}
      {adding && (
        <TaskCreate defaults={adding} lockedProjectId={project.id}
          onClose={() => setAdding(false)} />
      )}
    </div>
  );
}

function TeamCalendarTab({ teamProjects, tasks, onNavigate }) {
  // One calendar across every project the team serves.
  const ids = teamProjects.map((p) => p.id);
  const teamTasks = topLevel(tasks.filter((t) => ids.some((id) => taskInProject(t, id))));
  return <CalendarView tasks={teamTasks} onOpen={(id) => { const t = tasks.find((x) => x.id === id); if (t) onNavigate && onNavigate({ projectId: t.projectId }); }} />;
}
