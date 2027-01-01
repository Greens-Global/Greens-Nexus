// Tasks view - shell for the ported Task Module. Mounts the module's data
// provider and reproduces the export's chrome inside the Nexus shell:
//   • module tabs Home · Tasks · Projects · Portfolios · Teams - export's NexusModuleTabs
//     (the second tab was "My Tasks" until Oct 13 2026, Neil; its key stays 'mine')
//   • a Manage button for admin-only settings, plus a slot the active
//     sub-view can portal its own page-level control into (Home's Customize)
// Sub-view is driven by the host's activeSub/onSubChange so it round-trips through
// the URL like other Nexus modules. See docs/Task-Module-Migration-Plan.md.
// Tickets used to live here behind a Task | Ticket toggle - it's now its own
// top-level module (views/Tickets.jsx), so this file is Task-only.
import { useEffect, useRef, useState } from 'react';
import { takePendingOpen } from '../lib/pendingOpen';
import { PERSON_TASKS_KIND, TASKS_PERSON_PAGE } from '../lib/personTasksNav';
import { Home, CheckCircle2, FolderKanban, Briefcase, Users, Settings } from 'lucide-react';
import TasksWorkspace from '../tasks/TasksWorkspace';
import HomeView from '../tasks/HomeView';
import MyTasksView from '../tasks/MyTasksView';
import ProjectsView from '../tasks/ProjectsView';
import PortfoliosView from '../tasks/PortfoliosView';
import TemplatesView from '../tasks/TemplatesView';
import TeamsView from '../tasks/TeamsView';
import ManageView from '../tasks/ManageView';
import CreateMenu from '../tasks/CreateMenu';
import RunningTimerChip from '../tasks/RunningTimerChip';
import { useIsMobile } from '../tasks/components';
import { useRole } from '../contexts/RoleContext';
import { NX, FONT, btn as btnStyle } from '../tasks/theme';
import ModuleTabs, { useNarrow } from '../components/ModuleTabs';
import GuidedTour from '../components/GuidedTour';
import TaskDetailDrawer from '../tasks/TaskDetailDrawer';
import TasksLoading, { TasksLoadFailed } from '../tasks/TasksLoading';
import { firstLoadFailed } from '../tasks/taskStore';
import { useTasks } from '../tasks/TasksContext';
import PersonView from '../tasks/PersonView';
import { EMPTY_FILTER, taskIdFromUrl, projectIdFromUrl } from '../tasks/lib';
import { buildTaskTourSteps } from '../tasks/taskTourSteps';
import { api } from '../api';
import { registerTour } from '../lib/tours';
import PageTrail from '../components/PageTrail';

// Tour id this module reports to the server (routers/user_tours.py). "Seen"
// is per person, not per browser or machine - see GET/POST /tours.
const TASK_TOUR_ID = 'task';

// Module tabs - matches the export's NexusModuleTabs exactly (no "All tasks").
// Templates has no tab of its own (moved under Projects, Aug 27) - it's reached
// via the "Templates" entry point on the Projects screen instead.
const MODULE_TABS = [
  // Named Overview (Neil, 12/28/2026: "the home page of tasks ... should also be
  // renamed to Overview"); the key and the address stay `home`.
  { key: 'home', label: 'Overview', icon: Home },
  { key: 'mine', label: 'Tasks', icon: CheckCircle2 },
  { key: 'projects', label: 'Projects', icon: FolderKanban },
  { key: 'portfolios', label: 'Portfolios', icon: Briefcase },
  { key: 'teams', label: 'Teams', icon: Users },
];
// Task-mode subs. 'tasks' (a drilled-in project's task list) and 'templates'
// (reached from Projects) have no module tab of their own.
const TASK_SUBS = ['home', 'mine', 'projects', 'portfolios', 'templates', 'teams', 'tasks'];
// What the floating "+" makes on each screen: the thing that screen is a list
// of. A "+" on the Projects page that opened a task picker was the confusing
// part - the button is where your thumb already is when you're looking at the
// list you want to add to (Sagar, Sept 1 2026). The full menu is always a
// click away in the bar's "+ Create".
// Home and Teams were deliberately absent (Sagar, Sept 2 2026): Home's bar
// already carries Create next to Customize and Manage, and a team is made from
// Manage, not from the browsing screen.
// Home gained a "+" (Sagar, Sept 28 2026): at phone width that bar is down to
// Manage alone (inlineCreate below), which left Home - the screen the module
// opens on - with no way to create a task at all.
const FAB_CREATES = {
  home: 'task', mine: 'task', tasks: 'task',
  projects: 'project', portfolios: 'portfolio', templates: 'template',
  // Teams gained a "+" (Neil, Sept 9), reversing "a team is made from Manage"
  // (Sagar, Sept 2). What changed is that a team made HERE is personal - it is
  // visible only to its creator and grants individual project access until a
  // manager approves it - so it no longer needs the admin screen to be safe.
  teams: 'team',
};
const DEFAULT_SUB = 'home';
// The pages that draw the module's buttons themselves on a computer. My
// Tasks joined them (Neil, 12/08/2026: "tighten this up where it doesn't take
// another line") - Manage and + New sit beside its Export and Row Colors.
const PAGE_ACTION_SUBS = ['home', 'projects', 'portfolios', 'teams', 'mine', 'tasks'];
const ALL_SUBS = [...TASK_SUBS, 'manage'];

function SubView({ sub, projectId, returnTo, onNavigate, onExitManage, pageActions, homeBar }) {
  switch (sub) {
    case 'home':       return <HomeView onNavigate={onNavigate} actions={pageActions} ownsBar={!!homeBar} onManage={homeBar?.onManage} />;
    case 'mine':       return <MyTasksView onOpenTask={(id) => onNavigate('open-task', id)} onNavigate={onNavigate} actions={pageActions} />;
    /* Back returns to wherever the drill-in STARTED (Home widgets link into
       projects too) - a hardcoded 'projects' stranded people who came from
       Home with a back button that went somewhere they'd never been. */
    case 'tasks':      return <TasksWorkspace lockedProjectId={projectId} onBack={() => onNavigate(returnTo || 'projects')} actions={pageActions} />;
    case 'projects':   return <ProjectsView onNavigate={onNavigate} actions={pageActions} />;
    case 'portfolios': return <PortfoliosView onNavigate={onNavigate} actions={pageActions} />;
    /* Building a project from a template drills straight into it, the same
       way Projects does - the point of the click is the new project. */
    case 'templates':  return <TemplatesView onNavigate={onNavigate} />;
    case 'teams':      return <TeamsView onNavigate={onNavigate} actions={pageActions} />;
    case 'manage':     return <ManageView onExit={onExitManage} />;
    default:           return <HomeView onNavigate={onNavigate} actions={pageActions} ownsBar={!!homeBar} onManage={homeBar?.onManage} />;
  }
}

export default function Tasks({ activeSub, onSubChange, onNavigate }) {
  const { canAccessModule, myEmail } = useRole();
  // The Manage tab is an admin surface - restricted to manage access
  // (Manager / Administrator / Super Administrator, or an Owner grant on Tasks - Oct 15
  // 2026, the server's auth.module_owner_acts_as). Others can neither open it
  // nor land on it via a stale URL/sub.
  const canManage = !!canAccessModule?.('tasks', 'manager', 'owner');
  const requested = ALL_SUBS.includes(activeSub) ? activeSub : DEFAULT_SUB;
  const sub = (requested === 'manage' && !canManage) ? DEFAULT_SUB : requested;
  const isMobile = useIsMobile();
  // Until the first task data is in, every sub-view would render from an
  // empty store ("0 Tasks", "No Tasks") - see TasksLoading.jsx.
  const tasksStore = useTasks();
  const { loading } = tasksStore;
  // A first load that could not be read is not an empty module (12/16/2026).
  const loadFailed = firstLoadFailed(tasksStore);
  const [tour, setTour] = useState(false);
  // Seeded from ?project=<id> (a followed project's email - see the effect
  // below), so the link lands inside that project.
  // A project asked for from another module (a property's page, Operations - tasks/openTask.js openTaskProject).
  const [projectId, setProjectId] = useState(() => projectIdFromUrl() || takePendingOpen('task-project') || null);
  // Came in for something - a page by its address (/tasks/mine), a task, a
  // project, a person, search results: the first-run tour waits for a plain
  // visit, since its first step goes to Overview (phone review, 01/01/2027).
  // The first render's answer, before any view takes ?task= off the address.
  const cameFor = useRef(requested !== DEFAULT_SUB || !!taskIdFromUrl() || !!projectId);
  const [searchTaskId, setSearchTaskId] = useState(null);   // task opened from header search
  const [person, setPerson] = useState(null);               // { email, name } from header search
  const [personTasks, setPersonTasks] = useState(false);    // their page -> the full workspace
  const [searchAll, setSearchAll] = useState('');          // header search "see all" -> workspace with the query
  // Where a project drill-in should return to - the sub the user was on when
  // they entered ('home' from the Home widgets, 'projects' from Projects).
  const [returnSub, setReturnSub] = useState('projects');
  // A person opened from header search sits ON TOP of whichever sub-view was
  // active (see the render below) - switching module tabs used to change
  // `sub` underneath it while the person's page kept showing, so My Tasks/
  // Projects/etc. looked broken from there. Any tab jump exits it first.
  const go = (key) => {
    if (person) { setPerson(null); setPersonTasks(false); }
    if (searchAll) setSearchAll('');   // a tab click leaves the search results
    return onSubChange ? onSubChange(key) : undefined;
  };

  // First plain visit runs the tour on its own; after that it is the button
  // only. Not seen = still offered on the next plain visit.
  // Held until myEmail resolves, otherwise the check would race the identity
  // load. "Seen" is read from the server (per person, not per browser) - see
  // routers/user_tours.py.
  useEffect(() => {
    if (!myEmail) return;
    let cancelled = false;
    api.getToursSeen()
      .then(({ seen }) => { if (!cancelled && !seen?.[TASK_TOUR_ID] && !cameFor.current) setTour(true); })
      .catch(() => { /* can't confirm "seen" - skip the auto-tour rather than risk nagging on every flaky load */ });
    return () => { cancelled = true; };
  }, [myEmail]);

  const closeTour = () => {
    setTour(false);
    // Written on close, not on finish: someone who dismisses it has decided,
    // and re-offering it on their next visit would be nagging. Best-effort -
    // a failed write just means the tour offers itself again next login.
    api.markTourSeen(TASK_TOUR_ID).catch(() => {});
  };

  // Header search lands here. The drawer is hosted at THIS level rather than
  // inside a sub-view so a result opens the same way from every tab - and this
  // component already sits inside TasksProvider, which the drawer needs.
  // `nexus:tasks-person` is the person result, and it opens a real page for
  // them (PersonView) rather than the task workspace filtered by assignee -
  // that answered "their tasks" and nothing else, with no name, role or teams.
  useEffect(() => {
    // `handled`: tells a sender (tasks/openTask.js) the module took it, so it need not navigate here.
    const openTask = (e) => {
      const id = e.detail?.taskId;
      if (!id) return;
      cameFor.current = true;
      setSearchTaskId(id); e.detail.handled = true;
      // Served live - drop the note the sender left for a later mount, or
      // coming back to Tasks within its 30 seconds reopened a closed task.
      takePendingOpen('task');
    };
    const openPerson = (e) => {
      const email = e.detail?.email;
      if (email) cameFor.current = true;
      if (email) { setPerson({ email, name: e.detail?.name || email, fromOutside: !!e.detail?.fromOutside }); setPersonTasks(false); }
      takePendingOpen(PERSON_TASKS_KIND);   // served live - drop the note for a later mount
    };
    // Header search "and N more": the dropdown caps at 20, so the full result
    // set lives here - the workspace with the same words in its search box.
    const openSearch = (e) => { const q = (e.detail?.q || '').trim(); if (q) { cameFor.current = true; setSearchAll(q); } takePendingOpen('tasks-search'); };   // served live - drop the note
    // Fired by the profile dropdown's "Tour" row (TopHeader), shown only while
    // the Task module is the active view.
    const openTour = () => setTour(true);
    window.addEventListener('nexus:open-task', openTask);
    // Lazy module: on a first visit the bell's event fired before this mounted,
    // so it also left the id behind. See lib/pendingOpen.js.
    const pending = takePendingOpen('task');
    if (pending) setSearchTaskId(pending);
    // A person picked in the header search before this lazy module mounted
    // (lib/personTasksNav.js).
    const who = takePendingOpen(PERSON_TASKS_KIND);
    if (who?.email) { setPerson({ email: who.email, name: who.name || who.email, fromOutside: !!who.fromOutside }); setPersonTasks(false); }
    // Header search "See all N tasks" picked before this lazy module mounted.
    const allFor = takePendingOpen('tasks-search');
    if (allFor) setSearchAll(allFor);
    if (pending || who?.email || allFor) cameFor.current = true;
    window.addEventListener('nexus:tasks-person', openPerson);
    window.addEventListener('nexus:tasks-search', openSearch);
    window.addEventListener('nexus:tasks-tour', openTour);
    const unTour = registerTour('tasks', 'Tasks', openTour);   // the Help panel's Take the Tour (lib/tours.js)
    return () => {
      window.removeEventListener('nexus:open-task', openTask);
      window.removeEventListener('nexus:tasks-person', openPerson);
      window.removeEventListener('nexus:tasks-search', openSearch);
      window.removeEventListener('nexus:tasks-tour', openTour);
      unTour();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onManage = sub === 'manage';
  // A person opened from search OUTSIDE Tasks reads as their own page: the
  // module's tab strip stays hidden and Back goes back to where the search
  // was made (Sagar, Oct 27 - lib/personTasksNav.js). Opened from inside
  // Tasks it keeps the strip, as before.
  const personFromOutside = !!person?.fromOutside;
  // Phones show the module tabs in MobileNav's bottom bar - tell it too.
  useEffect(() => {
    window.dispatchEvent(new CustomEvent(TASKS_PERSON_PAGE, { detail: { outside: personFromOutside } }));
  }, [personFromOutside]);
  useEffect(() => () => window.dispatchEvent(new CustomEvent(TASKS_PERSON_PAGE, { detail: { outside: false } })), []);

  // A task created from the Create menu / floating + inherits the screen's
  // context - scoped to the project you've drilled into, like Asana.
  const taskDefaults = (sub === 'tasks' && projectId) ? { projectId } : {};
  // My Tasks and a project's task workspace render their own floating MobileTaskBar.
  const hasMobileBar = sub === 'mine' || sub === 'tasks';
  // "+ Create" sits in the bar next to Manage on every screen, not just Home -
  // the whole module's create menu, reachable wherever you are. Phones don't
  // get it: that bar is down to Manage alone at phone width, and the floating
  // "+" is the better shape for a thumb anyway.
  const inlineCreate = !isMobile;
  // On a computer these pages draw the module's buttons in their own first
  // line - Home's tile box, the Projects / Portfolios / Teams headers (Neil,
  // 11/10/2026: the bar held nothing else once the tabs went up to the top
  // header, so it cost a row). The bar stays mounted, hidden - its ModuleTabs
  // is what publishes the tabs to the top header.
  const narrow = useNarrow();
  const actionsInPage = PAGE_ACTION_SUBS.includes(sub) && !narrow && !person && !personTasks;
  // A phone draws no bar over Home (Round 3, 12/10/2026): Customize and
  // Manage took a row of their own before anything else, so Home ends its
  // first line with the timer and ONE "..." menu holding both, by name.
  const homeOwnsBar = isMobile && !person && !personTasks && (sub === 'home' || !ALL_SUBS.includes(sub));
  // ...and on a phone the floating "+" makes this page's own thing (see
  // FAB_CREATES). Computers have no floating button (Neil, 11/02/2026).
  const fabCreate = FAB_CREATES[sub] || '';

  // Bottom-right corner, stacked: Report a Bug sits on the floor, the create
  // "+" rides above it. Derived from one base so a change to either offset
  // cannot slide them into each other - they overlapped for exactly that
  // reason before, each carrying its own hand-tuned number.
  const bugBottom = isMobile ? (hasMobileBar ? 84 : 14) + (onManage ? 0 : 64) : 14;
  const fabBottom = bugBottom + 46;

  // Sub-view navigation. A project drill-in (from Projects) targets the generic
  // task list locked to that project; a within-module tab jump switches sub.
  const subNavigate = (a, b) => {
    if (a && typeof a === 'object' && a.projectId) {
      setProjectId(a.projectId);
      setReturnSub(TASK_SUBS.includes(sub) && sub !== 'tasks' ? sub : 'projects');
      return go('tasks');
    }
    if (a === 'open-task') return; // handled inside views via their own drawer
    if (a === 'tasks' && b) return go(b);
    if (ALL_SUBS.includes(a)) return go(a);
    return onNavigate ? onNavigate(a, b) : undefined;
  };

  // A project link (?project=<id>, Oct 22 2026): the "You follow <Project>"
  // line in a followed project's email opens the project itself, where its
  // Follow button turns the emails off. projectId is seeded from it above;
  // here the module moves to the project's task list and the parameter is
  // taken off the URL so a refresh does not drill in again.
  useEffect(() => {
    if (!projectIdFromUrl()) return;
    try {
      const url = new URL(window.location.href);
      url.searchParams.delete('project');
      window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
    } catch { /* the drill-in below still happens */ }
    onSubChange?.('tasks');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The module's buttons: the running timer, the sub-view's own controls
  // (`pageControls` - Home's Customize, or the portal slot for them), Manage,
  // then Create. Drawn in the bar, or in Home's tile box on a computer.
  const barActions = (pageControls) => (
    <>
      <RunningTimerChip />
      {pageControls}
      {/* Outside the tab strip's own scroller, so it cannot scroll away on
          a narrow window the way Manage used to. */}
      {canManage && (
        <button data-tour="task-manage" className="nx-iconbtn" onClick={() => go('manage')} title="Manage"
          style={{ ...btnStyle('outline'), flexShrink: 0 }}>
          <Settings size={14} /> <span className="nx-btn-label">Manage</span>
        </button>
      )}
      {/* Create is LAST, and that is the whole point (Neil, Sept 7). It used
          to come first of the three, on a left-to-right "make something,
          arrange the page, then administer" reading - but everything after
          it in this bar is conditional (Home portals a Customize button in,
          the others portal nothing), so the button moved horizontally as
          you changed tabs and you had to re-find the same control on every
          screen. Anchored at the right edge, only what sits to its LEFT
          changes, so Create is in one place module-wide. Anything added to
          this bar later goes BEFORE it. */}
      {inlineCreate && (
        <span data-tour="task-create">
          <CreateMenu variant="inline" onNavigate={go} taskDefaults={taskDefaults} />
        </span>
      )}
    </>
  );

  // Tab styling matches the SOP module's Playbook/Learn bar exactly: Plus
  // Jakarta Sans, var(--text-primary)/var(--text-secondary), a 2.5px rounded
  return (
    <div className="nx-tasks" style={{ fontFamily: FONT, display: 'flex', flexDirection: 'column', height: '100%', background: NX.canvas }}>
      {/* Module tabs - hidden on Manage. Desktop renders them centered in the
          top header. Phones get a fixed bottom tab bar instead (Asana-app
          style: icon over label - see MobileNav.jsx's TASK_ACTIONS, driven by
          the URL's activeSub so it needs no wiring here), so the in-page
          fallback ModuleTabs would otherwise render is suppressed with
          mobileInline={false}. 'tasks' (a drilled-in project task list) and
          'templates' (reached from the Projects screen) both highlight
          Projects, since neither has a tab of its own. */}
      {/* One bar: module tabs on the left, Manage on the right. The tabs moved
          down out of the app's top header (Sagar, Sept 1 2026) into the row
          that used to carry "+ Create" and Manage alone - that row was nearly
          empty on every screen, and the tabs fill it instead of costing a
          second one. Create is the floating "+" below, so Manage is all that
          shares the row. Hidden on Manage, which has no module tabs and
          carries its own Exit on its sub-tab strip. */}
      {!onManage && !personFromOutside && (
        <div className="nx-primary-bar" style={{ display: actionsInPage || homeOwnsBar ? 'none' : 'flex', alignItems: 'center', gap: 12, padding: '0 16px', borderBottom: '1px solid var(--border-color)', background: 'var(--bg-card)', flexShrink: 0 }}>
          {/* Phones get the module's tabs from MobileNav's bottom bar instead,
              so the strip is only rendered from ~641px up. */}
          {/* The page trail rides the bar here (Neil, 11/04/2026): Tasks has no
              title row, and a line of its own would cost the busiest screen
              a row. */}
          <PageTrail className="page-trail--bar" />
          <div data-tour="task-tabs" style={{ flex: 1, minWidth: 0 }}>
            {/* The tabs ride the top header on a computer (Neil, 11/06/2026);
                between a phone and a computer (641-900px) they stay here. */}
            {!isMobile && (
              <ModuleTabs
                tabs={MODULE_TABS.map(({ key, label, icon }) => ({ key, label, Icon: icon }))}
                active={(sub === 'tasks' || sub === 'templates') ? 'projects' : sub}
                onChange={go} />
            )}
          </div>
          {/* Slot for the active sub-view's own page-level control, portaled in
              by the sub-view itself (Home's Customize / Done - see HomeView).
              It sits here rather than in the page body so the module's
              top-level controls read as one group in the same bar, instead of
              one floating over the widget grid a row below the other. On the
              PAGE_ACTION_SUBS at a computer the page draws the group instead. */}
          {!actionsInPage && barActions(<div id="nx-tasks-bar-actions" style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }} />)}
        </div>
      )}

      {/* No overflow here - every sub-view owns its own header + scrolling
          body (e.g. PortfoliosView, MyTasksView). A second overflow:auto
          wrapper here double-nests scroll containers, which on some
          viewport sizes breaks height:100% propagation and clips content
          instead of letting the sub-view's own body scroll. */}
      {/* data-tour tracks the active tab, so the guided tour can spotlight
          "this whole screen" without every sub-view needing its own hook. */}
      {/* The page's own floating create - PHONES ONLY (Neil, 11/02/2026: on a
          computer the floating "+" was goofy; the bar's "+ Create" is the
          create control there). Suppressed on Manage (nothing there is
          created this way) and on the two phone screens whose own
          MobileTaskBar already carries a "+" - two floating create buttons on
          one phone screen is the thing that bar exists to avoid. */}
      {!onManage && fabCreate && isMobile && !hasMobileBar && (
        <CreateMenu onNavigate={go} taskDefaults={taskDefaults} bottom={fabBottom} create={fabCreate} />
      )}

      {/* data-fab: the floating "+" is on this screen - style.css gives the
          page room under its last card so the + never sits on top of it. */}
      <div style={{ flex: 1, minHeight: 0 }} data-tour={`task-screen-${sub}`} data-fab={!onManage && fabCreate && isMobile && !hasMobileBar ? '' : undefined}>
        {loading ? (
          /* Nothing below mounts until the data is in, so a ?task= link from
             an email is still in the URL when My Tasks reads it and opens the
             drawer - this just says that is what is happening. */
          <TasksLoading opening={!!taskIdFromUrl()} sub={sub} />
        ) : loadFailed ? (
          <TasksLoadFailed onRetry={tasksStore.refresh} sub={sub} />
        ) : searchAll ? (
          <TasksWorkspace
            key={`search-${searchAll}`}
            title={`Search · "${searchAll}"`}
            initialSearch={searchAll}
            onBack={() => setSearchAll('')}
          />
        ) : person && personTasks ? (
          /* "View all tasks" from the person page - the workspace is the right
             home for filtering and bulk edits, seeded with their assignee filter. */
          <TasksWorkspace
            title={`Tasks · ${person.name}`}
            initialFilters={{ ...EMPTY_FILTER, assigneeIds: [person.email] }}
            onBack={() => setPersonTasks(false)}
          />
        ) : person ? (
          <PersonView
            email={person.email}
            name={person.name}
            onBack={() => {
              if (personFromOutside) { setPerson(null); window.history.back(); return; }
              setPerson(null); go('home');
            }}
            onViewAllTasks={() => setPersonTasks(true)}
            onOpenProject={(id) => { setPerson(null); subNavigate({ projectId: id }); }}
          />
        ) : (
          <SubView sub={sub} projectId={projectId} returnTo={returnSub} onNavigate={subNavigate} onExitManage={() => go('home')}
            pageActions={actionsInPage ? barActions : undefined}
            homeBar={homeOwnsBar ? { onManage: canManage ? () => go('manage') : undefined } : undefined} />
        )}
      </div>
      {/* A task opened from header search - hosted here so it works from any tab. */}
      {searchTaskId && <TaskDetailDrawer taskId={searchTaskId} onClose={() => setSearchTaskId(null)} />}
      {tour && (
        <GuidedTour
          steps={buildTaskTourSteps({ go, canManage, isMobile })}
          onClose={closeTour} />
      )}
    </div>
  );
}
