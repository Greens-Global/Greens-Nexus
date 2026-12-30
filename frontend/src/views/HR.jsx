import { useState, useEffect, useMemo, useRef, useCallback, lazy, Suspense } from 'react';
import { PacketSigner } from '../components/HiringPacket';
import PacketReview from '../components/PacketReview';
import { RoleChangeDecisionModal } from '../components/RoleChangeRequests';
import { candName } from '../components/HiringCandidateDetail';
import {
  Users, Search, X, Briefcase, Network, UserPlus, Trash2, ListChecks, SlidersHorizontal,
  MoreHorizontal, Download,
} from 'lucide-react';
import { api } from '../api';
import { SkeletonBlocks, ErrorBanner, LoadingState, CountSkeleton } from '../components/AsyncState';
import { useRole } from '../contexts/RoleContext';
import TimeAdmin from '../components/TimeAdmin';
import ModuleTabs, { ModuleActions } from '../components/ModuleTabs';
import { inviteOutcomeToast } from './ExternalUsersPanel';
import InvestorChart from '../components/InvestorChart';
import { takePendingPerson, takePendingTab } from '../lib/personNav';
import { ChipMultiSelect } from '../tasks/components';
import AddPersonSheet from '../people/AddPersonSheet';
import FromHiringSheet from '../people/FromHiringSheet';
import NewButton from '../components/NewButton';
import { ChecklistBoard } from '../components/HrChecklists';
import { useActionCounts, withBadges } from '../lib/useActionCounts';
import { formatFieldValue, matchesFieldFilter } from '../lib/employeeCustomFields';
import { LetterRequestsPanel } from '../components/HrLetters';
import { guardRecordLeave } from '../people/useTabDraft';
import { SummaryLine, plural } from '../people/SummaryLine';
import { INACTIVE_STATUSES } from '../people/lib';
import FilterSelect from '../components/filters/FilterSelect';
import PeopleRegister from '../people/PeopleRegister';
import { DEFAULT_SORT, registerLookups, sortPeople, sentenceCounts, walkOf, peopleCsv, personSub, personOfSub } from '../people/registerModel';
import { useTrailCrumbs } from '../components/PageTrail';
import { HiringTab } from '../components/hiring/HiringTab';
import { EmployeeDetail } from '../people/PersonRecord';
import { foldText, fullName, isExternalPerson, statusMetaOf, useIsMobile } from '../people/recordBits';
import { OrgChartTab } from '../people/OrgChartTab';
import { ActionsMenu, Avatar } from '../people/recordUi';
import { EmployeeRequestsPanel } from '../people/AskHrLine';
// Sync Employee Codes From Intacct (Charmi, Oct 21 2026) - HR only, lazy.
const ToolsTab = lazy(() => import('../people/ToolsTab'));
// Performance (Oct 27 2026): HR's review cycles and company goals - lazy.
const PerformanceAdmin = lazy(() => import('../performance/PerformanceAdmin'));
// People Analytics and Offboarding (Oct 27 2026) load with their tab - their own chunks.
const HrAnalytics = lazy(() => import('../components/HrAnalytics'));
const OffboardingTab = lazy(() => import('../components/OffboardingTab'));
// Corrective Action (Neil, 12/07/2026): incident reports, HR's review and the notice.
const IncidentsPage = lazy(() => import('../incidents/IncidentsPage'));
// People > Reports (Neil, Teams 11/02/2026): Company Directory, Employees,
// Contractors - filterable and exportable, over the rows People already holds.
const PeopleReports = lazy(() => import('../components/PeopleReports'));

// The status dropdown's "Deleted" entry. Deliberately NOT a STATUS_META member:
// removal is orthogonal to employment status (a removed person keeps whatever
// status they had, so it can be restored unchanged), and it selects a different
// LIST rather than filtering the current one. The sentinel cannot collide with a
// real status value.
const DELETED_F = '__deleted__';
// "Probation Ending" (Oct 27 2026): people whose probation ends inside the
// company's reminder window, or has passed undecided - a lens, not a status.
const PROBATION_F = '__probation__';
// "Paperwork Not Done" (Neil, 12/18/2026): everyone whose hiring paperwork is open or missing (hr_paperwork.py).
const PAPERWORK_F = '__paperwork__';
// Probation lenses by status (Neil, Oct 29 2026): On Probation is the open
// ones only; Passed / Past (never tracked, past the window, derived) /
// Removed From Probation. Sentinels like the ones above.
const PROBATION_LENSES = [
  ['__probation:open__', 'On Probation', (p) => ['in_probation', 'extended'].includes(p?.status)],
  ['__probation:passed__', 'Passed Probation', (p) => p?.status === 'passed'],
  ['__probation:past__', 'Past Probation', (p) => p?.status === 'past'],
  ['__probation:removed__', 'Removed From Probation', (p) => p?.status === 'removed'],
];
const PROBATION_LENS = Object.fromEntries(PROBATION_LENSES.map(([v, , test]) => [v, test]));

// The multi-pick filters line up with the native selects beside them (16px on a phone - the iOS zoom rule).
const FILTER_TRIGGER = { phone: { minHeight: 46, fontSize: 16 }, desk: { minHeight: 38, fontSize: 13 } }; // type-ok: iOS zooms a field under 16px

const SORT_KEY = 'nx-people-sort';
function savedSort() {
  try { const v = JSON.parse(localStorage.getItem(SORT_KEY) || 'null'); return v && typeof v.key === 'string' ? { key: v.key, dir: v.dir === -1 ? -1 : 1 } : DEFAULT_SORT; } catch { return DEFAULT_SORT; }
}

// The header's Back line while a person's page is open.
function PersonTrail({ onBack }) {
  useTrailCrumbs([{ label: 'People', onClick: onBack }]);
  return null;
}
// The list on screen as a CSV file (registerModel.peopleCsv: names and how to reach them - never pay).
function downloadPeopleCsv(rows, lookups) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([peopleCsv(rows, lookups, e => statusMetaOf(e).label)], { type: 'text/csv' }));
  a.download = 'people.csv'; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

export default function HR({ activeSub, onSubChange }) {
  const waiting = useActionCounts();   // the tab counts - `counts` below is the people tallies
  // Legacy subviews (hr-ms / hr-asana / …) all collapse into People for now.
  // E-Sign moved to its own top-level Documents module (Jul 2026); legacy
  // 'hr-esign*' deep-links are redirected there by the effect below.
  // hr-external intentionally absent (Neil, Aug 24: External tab folded into
  // People) - old deep links fall through to hr-people, where externals live now.
  // hr-access moved to the Admin module (Pranshu, Sep 9) - old deep links
  // redirect there by the effect below, so it's not in this list any more.
  // Dashboard tiles open the Time tab on a specific inner list.
  // 'hr-leave' was the People > Leave tab until Oct 27 2026 - it is Time Off now.
  const TIME_DEEP_LINKS = { 'hr-time-off': 'timeoff', 'hr-leave': 'timeoff', 'hr-time-requests': 'actions', 'hr-time-actions': 'actions', 'hr-time-invoices': 'invoices', 'hr-time-extra': 'extra' };
  // The manager tier sees its own team in People (Oct 6): People and Time only.
  const { hrTeam, myLevel } = useRole();
  // People Analytics (Oct 27 2026) is HR's: the manager tier's /hr allowlist
  // does not open it either.
  // A manager also sees Offboarding - their own people's, the tracker only (Neil, 11/14/2026).
  // And Hiring in full (Pranshu, 12/08/2026) - auth.team_people_gate opens its routes.
  // Incidents (Corrective Action, 12/07/2026): a manager reports on their own
  // reporting line; HR sees every case in its companies (the server decides).
  // A manager's tabs in this order (Neil, 12/09/2026: "hiring, incidents ... exits should go at the end").
  // A backup manager below the Manager tier stands in for People and Hiring (auth.stand_in);
  // the Time routes are the Manager tier's, so that tab is left out for them.
  // The top bar's order (Neil, 12/10/2026): People, Time, Hiring, Incidents,
  // Offboarding, Checklists, Analytics, Reports - for HR and the manager tier alike
  // (it replaces the 12/09/2026 manager order). Org Chart and Investor Chart
  // ride the People dropdown; Performance is its own tab after Incidents
  // (Neil, 12/23/2026).
  const SUBS = hrTeam ? ['hr-people', 'hr-time', 'hr-hiring', 'hr-incidents', 'hr-exits'].filter(k => k !== 'hr-time' || myLevel >= 3) : ['hr-people', 'hr-org', 'hr-investors', 'hr-time', 'hr-hiring', 'hr-incidents', 'hr-performance', 'hr-exits', 'hr-checklists', 'hr-analytics', 'hr-reports', 'hr-tools'];
  const sub = TIME_DEEP_LINKS[activeSub] ? 'hr-time'
    : SUBS.includes(activeSub) ? activeSub : 'hr-people';
  const isMobile = useIsMobile();

  // Old notifications/URLs still point at hr/hr-esign* - bounce them to Documents
  // so those links don't dead-end on the People tab. Same for hr-access, now
  // that Roles & Access moved to the Admin module in full.
  useEffect(() => {
    if (String(activeSub || '').startsWith('hr-esign')) {
      const dst = activeSub === 'hr-esign-requests' ? 'documents-esign-requests' : 'documents-esign';
      window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'documents', sub: dst } }));
    } else if (activeSub === 'hr-time-attendance') {
      // Who is on / off moved to Shifts > Schedule (Neil, 10/06).
      window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'shifts', sub: 'schedule' } }));
    } else if (activeSub === 'hr-access') {
      window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'admin-console', sub: 'access' } }));
    }
  }, [activeSub]);

  const [employees, setEmployees] = useState([]);
  // Guest/external people (Aug 24: managed from People, not a separate tab).
  // Kept OUT of `employees` on purpose - counts, org chart, manager pickers and
  // every internal-only list keep reading `employees` unchanged; the directory
  // is the one surface that merges both.
  const [extEmployees, setExtEmployees] = useState([]);
  const [loading,   setLoading]   = useState(true);
  const [error,     setError]     = useState('');
  const [search,    setSearch]    = useState('');
  // Companies and Departments pick several (Neil, 11/08/2026); [] = all.
  const [deptF,     setDeptF]     = useState([]);
  const [companyF,  setCompanyF]  = useState([]);
  const [statusF,   setStatusF]   = useState('All');
  // Active / Inactive lens on the list (Neil, Oct 12): someone who has Left
  // or is Inactive is not removed, a status change moves them to the
  // Inactive tab. The status dropdown narrows further inside a lens.
  const [listTab,   setListTab]   = useState('active');
  const [typeF,     setTypeF]     = useState('All');   // All | employee | contractor | external
  const [leavingF,  setLeavingF]  = useState(false);   // the sentence's "leaving" phrase: people with a last day set
  // More Details (Oct 27 2026): pick a field to see it on every row, and
  // optionally narrow to a value. Only the fields this viewer may see arrive.
  const [cfDefs,    setCfDefs]    = useState([]);
  const [cfKey,     setCfKey]     = useState('');
  const [cfF,       setCfF]       = useState('');
  // DELETED_F is a view, not a status: a removed person keeps whatever status
  // they had, so it cannot live in STATUS_META alongside active/onboarding.
  const [deletedEmployees, setDeletedEmployees] = useState([]);
  const [deletedLoading, setDeletedLoading] = useState(false);
  // Its own error (11/16/2026): a failed read used to show "Nobody has been
  // removed." under the banner, and Retry reloaded the live list instead.
  const [deletedError, setDeletedError] = useState('');
  const [selectedId, setSelectedIdNow] = useState(null);
  // A person record holding unsaved edits asks before another one opens (11/03/2026).
  // An open person has an address (Neil, 12/27/2026): /hr/hr-p:<id>. Back
  // returns to the list, Forward reopens them, and the link can be sent. The
  // selection is still state, so a screen with no address (a test, an embed)
  // works as before.
  const setSelectedId = (id) => {
    if (id !== selectedId) {
      guardRecordLeave(() => {
        if (id && !selectedId) listScroll.current = { y: window.scrollY, v: document.querySelector('.viewport')?.scrollTop || 0 };
        setSelectedIdNow(id);
        if (id) onSubChange?.(personSub(id));
        else if (personOfSub(activeSub)) onSubChange?.('hr-people');
      });
      return;
    }
    setSelectedIdNow(id);
    // Already the one open, but the address is another's (a bell's
    // hr-documents-<id> link landing on their open page): it still becomes
    // theirs, so Back and a copied link work (People review, 12/29/2026).
    if (id && personOfSub(activeSub) !== id) onSubChange?.(personSub(id));
  };
  const subWas = useRef('');
  useEffect(() => {
    const now = personOfSub(activeSub), was = subWas.current;
    subWas.current = now;
    if (now) setSelectedIdNow(now);
    else if (was) setSelectedIdNow(null);   // Back from a person's page
  }, [activeSub]);
  // Back to the list lands where it was left.
  const listScroll = useRef(null);
  useEffect(() => {
    if (selectedId || !listScroll.current) return;
    const { y, v } = listScroll.current;
    listScroll.current = null;
    requestAnimationFrame(() => { window.scrollTo(0, y); const el = document.querySelector('.viewport'); if (el) el.scrollTop = v; });
  }, [selectedId]);
  const [formOpen,  setFormOpen]  = useState(false);
  // Company Setup / Work Sites / Sync M365 moved to the Admin module in full
  // (Pranshu, Sep 9) - the entities stay (used throughout this screen for
  // filters, dropdowns, scope names), the editors don't. The locations went
  // with them: nothing here reads them (People review, 12/29/2026).
  const [entities,  setEntities]  = useState([]);
  const [toast,     setToast]     = useState(null);
  // Open checklists per person ({employeeId: [progress]}) for the directory
  // and profile chips; refreshed when People or Checklists is opened.
  const [clProgress, setClProgress] = useState({});
  const [openTab, setOpenTab] = useState('overview'); // the profile tab a jump should land on
  // Counts the jumps, so a page that is already open follows one too (a
  // bell's Documents link for the person on screen used to change nothing).
  const [jump, setJump] = useState(0);
  // The ONE way to open a person from anywhere in People: their page, on a tab.
  const openPerson = (id, tab = 'overview') => {
    if (!id) return;
    // Removed People cannot show someone who works here: a jump to them
    // leaves that list first (the address changed and nothing opened).
    if (statusF === DELETED_F && !deletedEmployees.some(e => e.id === id)) setStatusF('All');
    setOpenTab(tab); setJump(n => n + 1); setSelectedId(id);
  };
  // The listeners below are built once per list of people: they call the
  // openPerson of the render on screen, never the one they were built with
  // (that one held an old selection - People review, 12/29/2026).
  const openPersonNow = useRef(openPerson);
  useEffect(() => { openPersonNow.current = openPerson; });
  // Bell / email "Review Request" on a role change (Pranshu, Oct 13) lands on
  // hr-role-change-<id>: open the decision right away, then People.
  const [roleDecisionId, setRoleDecisionId] = useState(null);
  // New > From Hiring (Neil, 11/13/2026): the picker sheet, and the candidate
  // whose card Hiring opens (also a link: hr-hiring-<candidate id>).
  const [fromHiringOpen, setFromHiringOpen] = useState(false);
  const [hiringOpenId, setHiringOpenId] = useState('');
  useEffect(() => {
    const m = String(activeSub || '').match(/^hr-hiring-(.+)$/);
    if (m) { setHiringOpenId(m[1]); onSubChange?.('hr-hiring'); }
  }, [activeSub]);   // eslint-disable-line react-hooks/exhaustive-deps
  // A bell or an Approvals row lands on hr-incidents:<case id>; the Job tab's
  // line on hr-incidents-person-<employee id> (Corrective Action, 12/07/2026).
  const [incidentOpenId, setIncidentOpenId] = useState('');
  const [incidentPerson, setIncidentPerson] = useState('');
  useEffect(() => {
    const s = String(activeSub || '');
    const m = s.match(/^hr-incidents:(.+)$/);
    const p = s.match(/^hr-incidents-person-(.+)$/);
    if (m) { setIncidentOpenId(m[1]); onSubChange?.('hr-incidents'); }
    else if (p) { setIncidentPerson(p[1]); onSubChange?.('hr-incidents'); }
  }, [activeSub]);   // eslint-disable-line react-hooks/exhaustive-deps
  const [pendingRoles, setPendingRoles] = useState({});   // employeeId -> waiting role change
  useEffect(() => {
    const m = String(activeSub || '').match(/^hr-role-change-(.+)$/);
    if (m) { setRoleDecisionId(m[1]); onSubChange?.('hr-people'); }
  }, [activeSub]);   // eslint-disable-line react-hooks/exhaustive-deps
  // Check And Send (Neil, 12/23/2026): the email and the bell land on
  // hr-review-<packet id> - that person's letter, open to check, over People.
  const [packetReviewId, setPacketReviewId] = useState('');
  const [packetSignId, setPacketSignId] = useState(null);
  useEffect(() => {
    const m = String(activeSub || '').match(/^hr-review-(.+)$/);
    if (m) { setPacketReviewId(m[1]); onSubChange?.('hr-people'); }
  }, [activeSub]);   // eslint-disable-line react-hooks/exhaustive-deps
  // The probation bell / email (Oct 27 2026) lands on hr-probation-<employee id>:
  // their profile, Overview, the Probation section in view.
  const [probationFocus, setProbationFocus] = useState('');
  useEffect(() => {
    const m = String(activeSub || '').match(/^hr-probation-(.+)$/);
    if (m) { setProbationFocus(m[1]); openPerson(m[1]); }
  }, [activeSub]);   // eslint-disable-line react-hooks/exhaustive-deps
  // Used once: after their page has been open and is left, the next open is
  // an ordinary one (it used to scroll to Probation every time).
  const focusShown = useRef(false);
  useEffect(() => {
    if (!probationFocus) return;
    if (selectedId === probationFocus) focusShown.current = true;
    else if (focusShown.current) { focusShown.current = false; setProbationFocus(''); }
  }, [selectedId, probationFocus]);
  // The federal-form bells ("W-4 Signed - <name>", 11/02/2026) land on
  // hr-documents-<employee id>: the person's Documents tab.
  useEffect(() => {
    const m = String(activeSub || '').match(/^hr-documents-(.+)$/);
    if (m) openPerson(m[1], 'documents');
  }, [activeSub]);   // eslint-disable-line react-hooks/exhaustive-deps
  const { canAccessModule, can, hrScope } = useRole();
  const canSeeComp = !hrTeam && canAccessModule('hr_comp', 'owner', 'viewer');   // a team view never shows pay
  const isAdmin = can('administrator');   // Roles & Access tab is admin-only
  // People editors (HR grant at editor, or an administrator) - the server
  // checks the same thing on /hr/intacct-codes.
  const canSyncCodes = !hrTeam && canAccessModule('hr', 'administrator', 'editor');
  // Company-scoped People admin (Neil, Aug 25): hrScope = list of HrEntity ids
  // this admin is limited to (server-enforced; the lists that arrive are
  // already filtered). Non-null hides company-wide actions and shows a chip.
  const isScoped = !hrTeam && Array.isArray(hrScope) && hrScope.length > 0;
  const scopeNames = isScoped ? hrScope.map(id => entities.find(en => en.id === id)?.name || null).filter(Boolean) : [];

  // Stable across renders: children key their loaders on these, and a new
  // function per render made every toast reload the Time screens.
  // An error stays long enough to read (Neil, 10/06: the punch-sequence
  // message "disappeared before I could read it"): 10s, plus time for a long
  // message, paused while hovered, and closable. One timer - an older toast's
  // timer can no longer cut a newer one short.
  const toastTimer = useRef(null);
  const showToast = useCallback((msg, kind, ms) => {
    clearTimeout(toastTimer.current);
    setToast({ msg, kind, ms });
    toastTimer.current = setTimeout(() => setToast(null), ms);
  }, []);
  const toastErr = useCallback(msg => showToast(msg, 'error', Math.max(10000, String(msg || '').length * 70)), [showToast]);
  const toastOk  = useCallback(msg => showToast(msg, 'ok', 4000), [showToast]);
  useEffect(() => () => clearTimeout(toastTimer.current), []);

  // Deep link from a person hover card anywhere in Nexus (openPersonProfile).
  // Two triggers, because this view may or may not be mounted when the jump
  // fires: the stash covers a cold mount, the event covers an already-open one.
  // Waits for `employees` - the jump carries an email and only the loaded list
  // can resolve it to the row id the detail pane selects on.
  useEffect(() => {
    if (!employees.length) return undefined;
    const openFor = (email, tab = '') => {
      const em = (email || '').trim().toLowerCase();
      if (!em) return;
      const match = [...employees, ...extEmployees].find(x => (x.workEmail || '').toLowerCase() === em);
      if (match) openPersonNow.current(match.id, tab || undefined);
      else toastErr(`${em} is not in People.`);
    };
    const pending = takePendingPerson();
    const pendingTab = takePendingTab();
    openFor(pending, pendingTab);
    const h = e => openFor(e.detail?.email, e.detail?.tab);
    window.addEventListener('nexus:person', h);
    return () => window.removeEventListener('nexus:person', h);
  }, [employees, extEmployees]);   // eslint-disable-line react-hooks/exhaustive-deps

  function load() {
    api.getEmployees()
      .then(rows => {
        // Split internal vs guest/external. `employees` stays internal-only so
        // the Total/Active/New joiners cards, By department chart, org chart
        // and every picker built on it are unchanged; externals join the
        // DIRECTORY via extEmployees (Neil, Aug 24: one master People list).
        setEmployees(rows.filter(e => !isExternalPerson(e)));
        setExtEmployees(rows.filter(isExternalPerson));
        setError('');
      })
      .catch(err => setError(err?.message || 'Could not load employees.'))
      .finally(() => setLoading(false));
  }
  // Removed people are a SEPARATE list, fetched only when the Deleted filter is
  // chosen. They are deliberately not folded into `employees`: everything else
  // on this screen (counts, org chart, manager lookups, pickers) treats that
  // array as "the people who work here", and a removed person appearing there
  // would be the exact leak the server-side global filter exists to prevent.
  function loadDeleted() {
    setDeletedLoading(true);
    setDeletedError('');
    api.getDeletedEmployees()
      .then(rows => { setDeletedEmployees(Array.isArray(rows) ? rows : []); })
      .catch(err => setDeletedError(err?.message || 'Could not load removed people.'))
      .finally(() => setDeletedLoading(false));
  }
  const loadEntities = () => api.getEntities().then(setEntities).catch(() => setEntities([]));
  useEffect(load, []);
  useEffect(() => { loadEntities(); }, []);
  useEffect(() => { api.hrCustomFields().then(r => setCfDefs(Array.isArray(r) ? r : [])).catch(() => setCfDefs([])); }, []);
  const cfField = cfDefs.find(f => f.fieldKey === cfKey) || null;
  // Every person action (offboard, hire, status change, remove, restore,
  // provision, push to M365...) calls refreshPeople, so the tiles, the
  // directory, its counts, the open profile and the checklist chips all
  // re-read straight away (Charmi, Oct 20 2026: "this should all refresh
  // when an action happens"). One re-read, not a polling loop - the api
  // layer already drops its GET cache on every write, so this reads fresh.
  const [peopleRev, setPeopleRev] = useState(0);
  const refreshPeople = () => { load(); setPeopleRev(n => n + 1); };
  // A write on a person's Checklists tab, or a file added to their Documents
  // (an ID on file ticks a step by itself): the progress alone is read again.
  const refreshChecklists = () => setPeopleRev(n => n + 1);
  // Both lists are the whole company's, so opening, closing or stepping
  // through people's pages (J / K) does not re-read them (People review,
  // 12/29/2026): the checklists re-read when something says they changed
  // (refreshPeople, refreshChecklists), the role requests when a decision
  // re-reads the people or closes the decision sheet.
  useEffect(() => {
    if (hrTeam || (sub !== 'hr-people' && sub !== 'hr-checklists')) return;
    api.getChecklistProgress().then(r => setClProgress(r.progress || {})).catch(() => {});
  }, [sub, hrTeam, peopleRev]);
  useEffect(() => {
    if (sub !== 'hr-people') return;
    api.getRoleChangeRequests()
      .then(rows => setPendingRoles(Object.fromEntries((rows || []).map(r => [r.employeeId, r]))))
      .catch(() => {});
  }, [sub, employees, roleDecisionId]);
  // People editors (the test the person's page uses): a viewer is not offered
  // + New or a chart that drags - the server refuses both.
  const canEditPeople = canAccessModule('hr', 'manager', 'editor');
  const canStartChecklists = canAccessModule('hr', 'administrator', 'editor');
  const openChecklistOf = (id) => openPerson(id, 'checklists');
  const entityName = id => entities.find(en => en.id === id)?.name || '';

  // Department filter choices are the departments actually in use, scoped to the
  // chosen company - no hardcoded list.
  const deptChoices = useMemo(() => {
    const src = companyF.length === 0 ? employees : employees.filter(e => companyF.includes(e.company));
    return [...new Set(src.map(e => (e.department || '').trim()).filter(Boolean))].sort();
  }, [employees, companyF]);

  const showingDeleted = statusF === DELETED_F;
  // The read failed and there is nothing to show: that is not an empty
  // company. Only the error and Retry stand - no "0 people", no "No people
  // yet. Add the first one" (People review, 12/29/2026). With rows already on
  // screen (a later re-read failed) the list stays under the notice.
  const loadFailed = !!error && !showingDeleted && employees.length + extEmployees.length === 0;
  const retryLoad = () => { setLoading(true); load(); };
  // A stat card counts the whole directory, so opening it clears the other
  // filters - the list then holds exactly the number clicked (11/16/2026).
  const clearDirectoryFilters = () => {
    setSearch(''); setTypeF('All'); setCompanyF([]); setDeptF([]); setCfKey(''); setCfF(''); setLeavingF(false);   // the page resets with them
  };
  const isExtRow = isExternalPerson;
  const { filtered } = useMemo(() => {
    // The directory is the MASTER list: internal people + guest/external
    // accounts together (Neil, Aug 24), narrowed by the worker-type filter.
    const source = showingDeleted ? deletedEmployees
      : [...employees, ...extEmployees].sort((a, b) => fullName(a).localeCompare(fullName(b)));
    const inTab = (e) => showingDeleted || statusF !== 'All' || INACTIVE_STATUSES.has(e.status || 'active') === (listTab === 'inactive');
    const passes = (e) => {
      if (statusF === PROBATION_F && (!e.probation?.ending || INACTIVE_STATUSES.has(e.status || 'active'))) return false;
      if (statusF === PAPERWORK_F && !e.paperwork) return false;
      if (PROBATION_LENS[statusF] && (!PROBATION_LENS[statusF](e.probation) || INACTIVE_STATUSES.has(e.status || 'active'))) return false;
      if (typeF === 'employee' && (isExtRow(e) || e.employmentType === 'contractor')) return false;
      if (typeF === 'contractor' && (isExtRow(e) || e.employmentType !== 'contractor')) return false;
      if (typeF === 'external' && !isExtRow(e)) return false;
      if (leavingF && !e.scheduledExit) return false;
      if (companyF.length && !companyF.includes(e.company)) return false;
      if (deptF.length && !deptF.includes((e.department || '').trim())) return false;
      if (cfField && !matchesFieldFilter(cfField, e.customFields?.[cfField.fieldKey], cfF)) return false;
      // Skipped while showing removed people - they keep their old status, so
      // matching on it here would filter the list down to nothing.
      if (!showingDeleted && statusF !== 'All' && statusF !== PROBATION_F && statusF !== PAPERWORK_F && !PROBATION_LENS[statusF] && e.status !== statusF) return false;
      if (search.trim()) {
        const q = foldText(search.trim());
        return [fullName(e), e.workEmail, e.employeeCode, e.jobTitle, e.department, e.externalCompany].some(v => foldText(v).includes(q));
      }
      return true;
    };
    const hits = source.filter(passes);
    return { filtered: hits.filter(inTab) };
  }, [employees, extEmployees, deletedEmployees, showingDeleted, typeF, companyF, deptF, statusF, search, listTab, cfField, cfF, leavingF]);
  const clearAllFilters = () => { clearDirectoryFilters(); setStatusF('All'); setSelectedId(null); };
  // The register's sentence (proposal, 12/27/2026): each phrase is a way to
  // narrow the list, counted over what the search and the two pickers leave,
  // and a phrase at zero is not said. It takes the place of the Worker Type
  // and Status boxes and the Current / Inactive tabs.
  const LENS_OF_STATUS = { '__probation:open__': 'probation', [PROBATION_F]: 'probationEnding', '__probation:passed__': 'probationPassed',
    '__probation:past__': 'probationPast', '__probation:removed__': 'probationRemoved', onboarding: 'onboarding', [PAPERWORK_F]: 'paperwork' };
  const lens = showingDeleted ? 'deleted' : leavingF ? 'leaving' : LENS_OF_STATUS[statusF] || (statusF !== 'All' ? 'status' : typeF !== 'All' ? typeF : listTab === 'inactive' ? 'inactive' : 'all');
  const setLens = (k) => {
    setTypeF('All'); setStatusF('All'); setListTab('active'); setLeavingF(false);
    const status = Object.keys(LENS_OF_STATUS).find(v => LENS_OF_STATUS[v] === k);
    if (k === 'employee' || k === 'contractor' || k === 'external') setTypeF(k);
    else if (status) setStatusF(status);
    else if (k === 'leaving') setLeavingF(true);
    else if (k === 'inactive') setListTab('inactive');
    else if (k === 'deleted') { setStatusF(DELETED_F); loadDeleted(); }
  };
  const everyone = useMemo(() => [...employees, ...extEmployees], [employees, extEmployees]);
  // A More Details filter narrows the list, so the sentence counts by it too.
  const sentence = useMemo(() => sentenceCounts(everyone, { search, companies: companyF, departments: deptF,
    keep: cfField && cfF ? (e) => matchesFieldFilter(cfField, e.customFields?.[cfField.fieldKey], cfF) : null }), [everyone, search, companyF, deptF, cfField, cfF]);
  // The register's order is the walker's order: a person's page steps through
  // the list as it was sorted. Kept in this browser.
  const [sort, setSortNow] = useState(savedSort);
  const setSort = (v) => { setSortNow(v); try { localStorage.setItem(SORT_KEY, JSON.stringify(v)); } catch { /* private mode */ } };
  const lookups = useMemo(() => registerLookups({ people: everyone, entityName: id => entities.find(en => en.id === id)?.name || '', checklists: clProgress, pendingRoles }),
    [everyone, entities, clProgress, pendingRoles]);
  const extraCol = useMemo(() => (cfField ? { label: cfField.label, get: e => formatFieldValue(cfField, e.customFields?.[cfField.fieldKey]) } : null), [cfField]);
  const ordered = useMemo(() => sortPeople(filtered, sort, lookups, extraCol), [filtered, sort, lookups, extraCol]);

  const searchBox = (
    <div className="search-bar" style={{ flex: 1, minWidth: 0, ...(isMobile ? { width: '100%', flex: 'none' } : {}) }}>
      <Search size={13} style={{ flexShrink: 0 }} />
      <input placeholder="Search people…" aria-label="Search people" value={search} onChange={e => setSearch(e.target.value)} />
      {search && <button type="button" aria-label="Clear Search" onClick={() => setSearch('')} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--muted)', display: 'flex', padding: 2 }}><X size={13} /></button>}
    </div>
  );

  // Company, Department and the More Details field: one definition, drawn on
  // the computer's first line and behind the phone's Filter button (round 4).
  const [phoneFilters, setPhoneFilters] = useState(false);
  const moreItems = [
    { label: 'Export as CSV', Icon: Download, onClick: () => downloadPeopleCsv(ordered, lookups) },
    { label: 'Records Audit', Icon: ListChecks, onClick: () => onSubChange?.('hr-tools') },
    { divider: true },
    { label: 'Removed People', Icon: Trash2, onClick: () => setLens('deleted') },
  ];
  const pickerCount = companyF.length + deptF.length + (cfKey ? 1 : 0);
  const pickers = (
    <>
      {entities.length > 1 && (
        <div className="ppl-bar-pick">
          <ChipMultiSelect value={companyF} onChange={v => { setCompanyF(v); setDeptF([]); }} placeholder="All Companies" searchPlaceholder="Search companies…" placeholderInk filter label="Company" triggerStyle={FILTER_TRIGGER.desk}
            options={entities.map(en => ({ id: en.id, label: en.name }))} />
        </div>
      )}
      <div className="ppl-bar-pick">
        <ChipMultiSelect value={deptF} onChange={setDeptF} placeholder="All Departments" searchPlaceholder="Search departments…" placeholderInk filter label="Department" triggerStyle={FILTER_TRIGGER.desk}
          options={deptChoices.map(d => ({ id: d, label: d }))} />
      </div>
      {/* A More Details field (Oct 27 2026): its column on every row, and the list narrowed by it. */}
      {cfDefs.length > 0 && (
        <select className="form-input" aria-label="Show a More Details field" value={cfKey} onChange={e => { setCfKey(e.target.value); setCfF(''); }}
          title="Show one of the More Details fields on every row, and narrow the list by it">
          <option value="">More Details field</option>
          {cfDefs.map(f => <option key={f.fieldKey} value={f.fieldKey}>{f.label}</option>)}
        </select>
      )}
      {cfField && (cfField.fieldType === 'dropdown' || cfField.fieldType === 'checkbox' ? (
        <FilterSelect aria-label={`Filter by ${cfField.label}`} label={cfField.label} value={cfF} onChange={setCfF} wrapStyle={{ width: 150 }} style={{ width: '100%' }}>
          <option value="">Any {cfField.label}</option>
          {cfField.fieldType === 'checkbox'
            ? <><option value="yes">Yes</option><option value="no">No</option></>
            : <>{(cfField.options || []).map(o => <option key={o} value={o}>{o}</option>)}<option value="__empty">No value</option></>}
        </FilterSelect>
      ) : (
        <input className="form-input" aria-label={`Filter by ${cfField.label}`} value={cfF} onChange={e => setCfF(e.target.value)} placeholder={`${cfField.label} contains…`} />
      ))}
    </>
  );

  const selected = (showingDeleted ? deletedEmployees : [...employees, ...extEmployees])
    .find(e => e.id === selectedId) || null;

  // An address that names nobody in this list (a person outside the caller's
  // reach, a removed one): say so and show the list.
  useEffect(() => {
    if (!selectedId || selected || loading || showingDeleted || error) return;
    toastErr('That person is not in People.');
    setSelectedIdNow(null);
    if (personOfSub(activeSub)) onSubChange?.('hr-people');
  }, [selectedId, selected, loading, showingDeleted, error]);   // eslint-disable-line react-hooks/exhaustive-deps

  const onRemovedFromNexus = (id) => {   // Nexus-only removal: drop from the live list and close the profile
    setEmployees(prev => prev.filter(e => e.id !== id));
    setExtEmployees(prev => prev.filter(e => e.id !== id));
    setDeletedEmployees([]);             // stale now; refetched when Deleted is opened
    setSelectedId(null);
    refreshPeople();
  };
  const onRestoredToNexus = (restored) => {
    setDeletedEmployees(prev => prev.filter(e => e.id !== restored.id));
    setEmployees(prev => prev.some(e => e.id === restored.id)
      ? prev
      : [...prev, restored].sort((a, b) => fullName(a).localeCompare(fullName(b))));
    setSelectedId(null);
    refreshPeople();
  };
  const applySaved = (saved, open) => {
    // A caller with no saved row (an access change) only asks for a re-read
    // (11/16/2026: reading saved.id on undefined threw after every Access
    // tab change and showed an error toast over a save that had worked).
    if (!saved || !saved.id) { refreshPeople(); return; }
    const isNew = !employees.some(e => e.id === saved.id) && !extEmployees.some(e => e.id === saved.id);   // add modal shows its own toast
    // Route the row to the list its identity belongs in - an edit can flip a
    // person between internal and guest/external.
    const ext = isExternalPerson(saved);
    const upsert = prev => {
      const i = prev.findIndex(e => e.id === saved.id);
      if (i === -1) return [...prev, saved].sort((a, b) => fullName(a).localeCompare(fullName(b)));
      const next = [...prev]; next[i] = saved; return next;
    };
    const drop = prev => prev.filter(e => e.id !== saved.id);
    setEmployees(ext ? drop : upsert);
    setExtEmployees(ext ? upsert : drop);
    if (open) setSelectedId(saved.id);
    refreshPeople();   // the row above is instant; this brings the server's word (counts, chips, side effects)
    // Profile edits auto-mirror to the linked Entra account (backend, best-effort)
    // - tell the user whether M365 actually took the change.
    if (saved.entra) {
      if (saved.entra.synced) toastOk(saved.entra.note ? `Saved - synced to Microsoft 365 except the phone numbers. ${saved.entra.note}` : 'Saved - profile synced to Microsoft 365.');
      // Dev/localhost never write to Entra (shared tenant - only prod is the
      // source of truth for M365), so that is a plain save, not a failure.
      else if (saved.entra.skipped) toastOk('Saved. Microsoft 365 is only updated from production.');
      else toastErr(`Saved in Nexus, but the M365 sync failed: ${saved.entra.error || 'Graph error'}. Use "Push to M365" to retry.`);
    } else if (!isNew) {
      toastOk('Saved.');
    }
  };
  const onSaved = saved => applySaved(saved, true);
  // The chart's saves stay on the chart: selecting the person also changes
  // the address to their page (12/27/2026), so every drag, Reports To pick
  // and Undo used to leave the chart (People review, 12/29/2026).
  const onChartSaved = saved => applySaved(saved, false);

  // People is a dropdown (Neil, 11/03/2026): the directory itself, the
  // Organizational Chart and the Investor Chart sit under it; a click on the tab
  // still opens the directory. The sub keys are unchanged, so every deep
  // link lands where it did.
  const PEOPLE_ITEMS = [
    { key: 'hr-people', label: 'People', Icon: Users },
    { key: 'hr-org', label: 'Organizational Chart', Icon: Network },
    // The investor book by relationship owner (Neil, Aug 11) - its own entry
    // since 11/07/2026, not a switch inside the org chart.
    { key: 'hr-investors', label: 'Investor Chart', Icon: Briefcase },
    // Performance is its own tab after Incidents (Neil, 12/23/2026), no
    // longer under the People dropdown.
  ].filter(t => SUBS.includes(t.key));
  // Drawn in SUBS order (Neil, 12/10/2026: People, Time, Hiring, Incidents,
  // then Performance (12/23/2026), Offboarding, Checklists, Analytics, Reports).
  const FLAT_TABS = [
    // No icons on the People tabs (Neil, 12/28/2026: "I don't think we need the
    // icons for people and hiring and time especially on mobile it looks tacky").
    { key: 'hr-people', label: 'People' },
    { key: 'hr-org',    label: 'Organizational Chart' },
    // Performance (Oct 27 2026): review cycles and the company's goals.
    { key: 'hr-performance', label: 'Performance' },
    { key: 'hr-time',   label: 'Time' },
    { key: 'hr-hiring', label: 'Hiring' },
    // Corrective Action (Neil, 12/07/2026): incident reports and notices.
    { key: 'hr-incidents', label: 'Incidents' },
    // Who is leaving and what is left for each (Exits until Neil, 12/28/2026); the route key stays.
    { key: 'hr-exits', label: 'Offboarding' },
    { key: 'hr-checklists', label: 'Checklists' },
    // People Analytics (Neil, Oct 27 2026): the overview's headcount grown
    // into trends, attrition, tenure, absence and leave liability.
    { key: 'hr-analytics', label: 'Analytics' },
    // People Reports (Neil, Teams 11/02/2026): Company Directory, Employees,
    // Contractors - with filters and a CSV export.
    { key: 'hr-reports', label: 'Reports' },
    // Tools (Neil, 12/16/2026): HR's desk jobs - the full Records Audit and
    // Employee Codes From Intacct (the button that stood beside "+ New").
    { key: 'hr-tools', label: 'Tools' },
    // The External tab is gone (Neil, Aug 24): external/guest people live in
    // the People directory with a worker-type filter, and their lifecycle
    // actions sit on their profile card.
    // Roles & Access moved to the Admin module in full (Pranshu, Sep 9) - no
    // longer a People tab.
  ].filter(t => SUBS.includes(t.key)).sort((x, y) => SUBS.indexOf(x.key) - SUBS.indexOf(y.key));
  const IN_PEOPLE = new Set(PEOPLE_ITEMS.map(t => t.key));
  const TABS = PEOPLE_ITEMS.length > 1
    ? [{ key: 'hr-people-menu', label: 'People', landing: 'hr-people', items: PEOPLE_ITEMS },
      ...FLAT_TABS.filter(t => !IN_PEOPLE.has(t.key))]
    : FLAT_TABS;
  return (
    <div style={{ animation: 'fadeIn var(--transition-normal) ease-in-out' }}>
      {/* Full-bleed (owner call, Jul 28): use the whole viewport width - the
          .viewport padding provides the slight edge margin. No page title: the
          module bar names the module and the lit tab (Neil, 11/06/2026). */}
        {/* The page's actions ride the module bar's right end (one page header, 11/05/2026). */}
        {sub === 'hr-people' && (
          <ModuleActions>
          {/* The first line under the tabs (Neil, 12/27/2026): search and the
              pickers, then "..." and + New. Company stands there only while
              there is more than one. Nothing while a person's page is open. */}
          {!isMobile && !selected && (
            <div className="ppl-bar">
              {searchBox}
              {pickers}
            </div>
          )}
          {/* order 1: the buttons end the line. A phone keeps its summary sentence (order 0) before them. */}
          <div style={{ display: (!isMobile && selected) ? 'none' : 'flex', gap: 8, flexShrink: 0, flexWrap: 'wrap', alignItems: 'center', maxWidth: '100%', order: 1, marginLeft: 'auto' }}>
            {!isMobile && !hrTeam && (
              <ActionsMenu label="More" icon={<MoreHorizontal size={17} />} items={moreItems} />
            )}
            {/* Sync M365 / Company setup / Work sites moved to the Admin
                module in full (Pranshu, Sep 9) - no longer buttons here. */}
            {/* Sync Employee Codes From Intacct moved to People > Tools (Neil, 12/16/2026). */}
            {/* "+ New" (Neil, 11/13/2026, the one create button across Nexus):
                Person opens the one Add Person sheet (Employee, Independent
                Contractor, External - admins only - or Guest, Neil 11/03/2026);
                From Hiring lists the candidates closest to joining and opens
                one's card in Hiring, where hiring happens. */}
            {!hrTeam && canEditPeople && (
              <NewButton testId="hr-new" menuLabel="New" title="Add someone to People"
                items={[
                  { key: 'person', label: 'Person', hint: 'Employee, contractor, external or guest', Icon: UserPlus },
                  { key: 'hiring', label: 'From Hiring...', hint: 'Someone at Offer or Decision in Hiring', Icon: Briefcase },
                ]}
                onPick={(k) => { if (k === 'person') setFormOpen(true); else setFromHiringOpen(true); }} />
            )}
          </div>
          </ModuleActions>
        )}

      {/* Tabs - desktop renders them in the module bar; phones keep the
          in-page strip (ModuleTabs handles both) */}
      <ModuleTabs tabs={withBadges(TABS, waiting, 'hr')} active={sub} onChange={onSubChange} overflow syncTitle />

      {packetReviewId && <PacketReview eventId={packetReviewId} onClose={() => setPacketReviewId('')}
        onChanged={refreshPeople} onSignNow={setPacketSignId} toastOk={toastOk} toastErr={toastErr} />}
      <PacketSigner partyId={packetSignId} toastOk={toastOk} toastErr={toastErr} onClose={() => setPacketSignId(null)}
        onDone={() => { setPacketSignId(null); refreshPeople(); toastOk('Signed.'); }} />

      {fromHiringOpen && (
        <FromHiringSheet onClose={() => setFromHiringOpen(false)}
          onOpenHiring={() => { setFromHiringOpen(false); onSubChange?.('hr-hiring'); }}
          onOpenCandidate={(id) => { setFromHiringOpen(false); setHiringOpenId(id); onSubChange?.('hr-hiring'); }} />
      )}

      {/* One white sheet on the gray page (Neil, 12/28/2026) for the tabs that
          are rows or facts: Tools, Analytics, Checklists, Incidents - as Offboarding
          already was. Reports' table is a white surface of its own; the chart,
          Hiring's board, Time and Performance keep theirs until their own pass. */}
      {sub === 'hr-tools' && (
        <Suspense fallback={<SkeletonBlocks count={3} height={60} />}>
          <div className={isMobile ? undefined : 'nx-sheet'}><ToolsTab entityName={entityName} canSyncCodes={canSyncCodes} isMobile={isMobile}
            onApplied={refreshPeople} toastOk={toastOk} toastErr={toastErr}
            onOpenPerson={(id, tab) => openPerson(id, tab || 'overview')} /></div>
        </Suspense>
      )}

      {sub === 'hr-hiring' && (
        <HiringTab isMobile={isMobile} toastOk={toastOk} toastErr={toastErr} openId={hiringOpenId} onOpened={() => setHiringOpenId('')} canEditFallback={canEditPeople}
          onOpenPerson={id => openPerson(id)}
          onEmployeeCreated={emp => { setEmployees(prev => [...prev, emp].sort((a, b) => fullName(a).localeCompare(fullName(b)))); refreshPeople(); }}
          onSendForSignature={c => {
            // E-Sign lives in the Documents module now - stash the offer and jump
            // there; Documents picks up window.__esignPrefill on arrival.
            window.__esignPrefill = {
              candidateId: c.id, title: `Offer - ${candName(c)}`,
              parties: [{ role_key: 'employee', name: candName(c), email: c.email, kind: 'external', ordinal: 2 }],
            };
            window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'documents', sub: 'documents-esign' } }));
          }} />
      )}
      {sub === 'hr-org' && <OrgChartTab employees={employees} externals={extEmployees} entities={entities} canEdit={canEditPeople} onUpdated={onChartSaved}
        onOpenRecord={p => openPerson(p.id)} toastOk={toastOk} toastErr={toastErr} />}
      {sub === 'hr-investors' && <InvestorChart employees={employees} toastOk={toastOk} toastErr={toastErr} />}
      {/* Leave balances, the year end, approval stand-ins and the old Leave
          history sit under Time > Time Off now (hrPanels, Oct 27 2026). */}
      {sub === 'hr-time' && <TimeAdmin key={activeSub} initialView={TIME_DEEP_LINKS[activeSub]} hrPanels toastOk={toastOk} toastErr={toastErr} />}
      {sub === 'hr-analytics' && (
        <Suspense fallback={<SkeletonBlocks count={3} height={140} />}>
          <div className={isMobile ? undefined : 'nx-sheet'}><HrAnalytics onOpenPerson={id => openPerson(id)} /></div>
        </Suspense>
      )}
      {/* Operations only (Neil, Oct 19: "once it's set up, we should be just
          operating it") - the steps are set up in Settings. */}
      {sub === 'hr-checklists' && (
        <div className={isMobile ? undefined : 'nx-sheet'}>
          <ChecklistBoard entities={entities} onOpen={openChecklistOf} canStart={canStartChecklists} />
          <div style={{ fontSize: 12, color: 'var(--wk-dim)', marginTop: 28 }}>
            Steps are set up in Settings &gt; Hiring &amp; Onboarding: the Checklist Library for the standard ones, each company&apos;s Checklists with that company picked, and Team &gt; Role Checklists for a role&apos;s own steps.
          </div>
        </div>
      )}

      {sub === 'hr-reports' && (
        <Suspense fallback={<SkeletonBlocks count={3} height={60} />}>
          <div className={isMobile ? undefined : 'nx-sheet'}><PeopleReports employees={employees} externals={extEmployees} entities={entities} /></div>
        </Suspense>
      )}

      {sub === 'hr-exits' && (
        <Suspense fallback={<SkeletonBlocks count={3} height={60} />}>
          <OffboardingTab employees={employees} entityName={entityName} onPeopleChanged={refreshPeople} toastOk={toastOk} toastErr={toastErr} />
        </Suspense>
      )}
      {sub === 'hr-incidents' && (
        <Suspense fallback={<SkeletonBlocks count={3} height={60} />}>
          <div className={isMobile ? undefined : 'nx-sheet'}><IncidentsPage toastOk={toastOk} toastErr={toastErr} openId={incidentOpenId} onOpened={() => setIncidentOpenId('')}
            personId={incidentPerson} /></div>
        </Suspense>
      )}
      {sub === 'hr-performance' && (
        <Suspense fallback={<SkeletonBlocks count={2} height={140} />}>
          <div className={isMobile ? undefined : 'nx-sheet'}><PerformanceAdmin toastOk={toastOk} toastErr={toastErr} /></div>
        </Suspense>
      )}

      {sub === 'hr-people' && (<>
        {!hrTeam && !selected && <EmployeeRequestsPanel toastOk={toastOk} toastErr={toastErr} />}
        {/* HR letters waiting on HR (Oct 27 2026) - the server decides who sees them: the company's HR contact, administrators, Full HR. */}
        <LetterRequestsPanel toastOk={toastOk} toastErr={toastErr} />

        {error && !loadFailed && (
          <div style={{ background: 'var(--bad-bg)', color: 'var(--bad-fg)', borderRadius: 10, padding: '10px 14px', fontSize: 13, marginBottom: 14 }}>
            {error} <button onClick={retryLoad} style={{ background: 'none', border: 'none', color: 'inherit', fontWeight: 700, cursor: 'pointer', textDecoration: 'underline' }}>Retry</button>
          </div>
        )}

        {selected && !isMobile ? (
          /* A person's own page (Neil, 12/27/2026): the whole width, the
             header's Back line to the list, and a walker through the list
             they were opened from - the tab stays as the person changes. */
          <>
            <PersonTrail onBack={() => setSelectedId(null)} />
            <EmployeeDetail key={selected.id} e={selected} employees={everyone} isMobile={false} teamView={hrTeam} page
              walk={walkOf(ordered, selected.id, setSelectedId)} onTabChange={setOpenTab}
              companyName={entityName(selected.company)} canSeeComp={canSeeComp} isAdmin={isAdmin}
              initialTab={openTab} jump={jump} checklists={clProgress[selected.id] || []} focusProbation={probationFocus === selected.id}
              toastOk={toastOk} toastErr={toastErr} onEmployeeUpdated={onSaved} onRemoved={onRemovedFromNexus} onRestored={onRestoredToNexus}
              onExternalChanged={refreshPeople} onReload={refreshPeople} onChecklistsChanged={refreshChecklists}
              onBack={() => setSelectedId(null)} />
          </>
        ) : !selected ? (
          /* The register (Neil, 12/27/2026), on a computer and a phone alike
             (round 4, 12/28/2026: the phone's Directory card, four filter boxes,
             Current / Inactive tabs and paged table are gone). The sentence IS the filter: each
             phrase narrows the list, counted over what the search and the
             pickers leave, and a phrase at zero is not said. It took the place
             of the Worker Type and Status boxes and the Current / Inactive
             tabs. The probation phrases after "on probation" (Neil's lenses
             of Oct 29 2026) are said while one of them is on. */
          <>
            {/* A phone (round 4, Neil 12/28/2026): search, then ONE Filter button
                for the pickers the computer shows on its first line, then the
                same sentence and rows. */}
            {isMobile && (
              <>
                <div className="ppl-phone-bar">
                  {searchBox}
                  <button type="button" className="secondary-btn" aria-expanded={phoneFilters} aria-controls="ppl-phone-filters"
                    onClick={() => setPhoneFilters(o => !o)}>
                    <SlidersHorizontal size={14} aria-hidden="true" /> Filter{pickerCount ? ` (${pickerCount})` : ''}
                  </button>
                  {!hrTeam && <ActionsMenu label="More" icon={<MoreHorizontal size={17} />} items={moreItems} />}
                </div>
                {phoneFilters && <div id="ppl-phone-filters" className="ppl-phone-filters">{pickers}</div>}
              </>
            )}
            {!loadFailed && <SummaryLine label="People" className="ppl-sentence" parts={showingDeleted ? [
              { key: 'del', words: <span className="nx-sum-lead">{deletedLoading ? <CountSkeleton width="1.2em" /> : filtered.length} {plural(filtered.length, 'person', 'people')} removed from Nexus</span> },
              { key: 'back', onClick: () => setLens('all'), words: 'Back to People' },
            ] : [
              { key: 'all', onClick: () => setLens('all'), pressed: lens === 'all', title: 'Everyone working here now',
                words: <span className="nx-sum-lead">{loading ? <CountSkeleton width="1.2em" /> : sentence.current} {plural(sentence.current, 'person', 'people')}</span> },
              ...[
                ['employee', n => `${n} ${plural(n, 'employee', 'employees')}`],
                ['contractor', n => `${n} ${plural(n, 'contractor', 'contractors')}`],
                ['external', n => `${n} external`],
                ['onboarding', n => `${n} onboarding`],
                ['probation', n => `${n} on probation`],
                ...(lens.startsWith('probation') ? [
                  ['probationEnding', n => `${n} ending soon`],
                  ['probationPassed', n => `${n} passed`],
                  ['probationPast', n => `${n} past probation`],
                  ['probationRemoved', n => `${n} removed from probation`],
                ] : []),
                ['leaving', n => `${n} leaving`],
                ['paperwork', n => `${n} with paperwork not done`, 'bad'],
                ['inactive', n => `${n} who left or are inactive`],
              ].filter(([k]) => !loading && sentence[k] > 0).map(([k, say, tone]) => ({ key: k, onClick: () => setLens(lens === k ? 'all' : k), pressed: lens === k, tone, words: say(sentence[k]) })),
              hrTeam && { key: 'team', words: 'your team only', title: 'As a manager you see the people who report to you, directly or through your managers - hours and profiles, never pay.' },
              isScoped && { key: 'scope', words: `in ${scopeNames.length ? scopeNames.join(', ') : 'your companies'} only`, title: 'Your People access is limited to these companies - people, time and leave outside them are not shown.' },
              (search.trim() || companyF.length > 0 || deptF.length > 0 || (!!cfField && !!cfF)) && { key: 'clear', onClick: clearAllFilters, words: 'Clear Filters' },
            ]} />}
            {(loading || (showingDeleted && deletedLoading)) ? <LoadingState label="Loading people" />
              : showingDeleted && deletedError ? <ErrorBanner message={deletedError} onRetry={loadDeleted} />
                : loadFailed ? <ErrorBanner message={error} onRetry={retryLoad} />
                : !showingDeleted && everyone.length === 0 ? (
                  <div style={{ padding: '48px 6px', color: 'var(--muted)' }}>
                    <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--ink)' }}>No people yet.</div>
                    <div style={{ fontSize: 13, marginTop: 4 }}>Add the first one - everything else in People builds on these records.</div>
                  </div>
                ) : (
                  <PeopleRegister rows={ordered} lookups={lookups} sort={sort} onSort={setSort} extra={extraCol}
                    avatar={(e) => <Avatar e={e} size={34} card={false} />} onOpen={(e) => openPerson(e.id)}
                    onState={(e, st) => (st.open === 'role' && pendingRoles[e.id] ? setRoleDecisionId(pendingRoles[e.id].id) : openPerson(e.id, st.open === 'checklists' ? 'checklists' : 'overview'))}
                    empty={showingDeleted ? 'Nobody has been removed. People removed from Nexus land here, and can be restored with their full record.' : 'Nobody matches. Try fewer words, or clear the filters.'} />
                )}
          </>
        ) : (
          /* A phone: the same page as the computer's, with its own way back
             (All People) in the record - one, not two (round 4, 12/28/2026). */
          <>
          <EmployeeDetail key={selected.id} e={selected} employees={[...employees, ...extEmployees]} isMobile={isMobile} teamView={hrTeam} page
            companyName={entityName(selected.company)} canSeeComp={canSeeComp} isAdmin={isAdmin}
            initialTab={openTab} jump={jump} checklists={clProgress[selected.id] || []} focusProbation={probationFocus === selected.id}
            toastOk={toastOk} toastErr={toastErr} onEmployeeUpdated={onSaved} onRemoved={onRemovedFromNexus} onRestored={onRestoredToNexus}
            onExternalChanged={refreshPeople} onReload={refreshPeople} onChecklistsChanged={refreshChecklists}
            onBack={() => setSelectedId(null)} />
          </>
        )}
      </>)}

      {formOpen && (
        <AddPersonSheet employees={employees} externals={extEmployees} entities={entities} isAdmin={isAdmin} canAddExternal={isAdmin}
          canSeeComp={canSeeComp} onClose={() => setFormOpen(false)} onSaved={onSaved}
          onExternalSaved={(result) => {
            inviteOutcomeToast(result, toastOk, toastErr);
            refreshPeople();   // the new external lands in the directory (master list)
          }}
          toastOk={toastOk} toastErr={toastErr} />
      )}
      {roleDecisionId && <RoleChangeDecisionModal requestId={roleDecisionId} toastOk={toastOk} toastErr={toastErr}
        onClose={() => setRoleDecisionId(null)}
        onDecided={out => { setRoleDecisionId(null); refreshPeople(); openPerson(out.employeeId, 'access'); }} />}
      {toast && (
        <div role={toast.kind === 'error' ? 'alert' : 'status'}
          onMouseEnter={() => clearTimeout(toastTimer.current)}
          onMouseLeave={() => { clearTimeout(toastTimer.current); toastTimer.current = setTimeout(() => setToast(null), 4000); }}
          style={{ position: 'fixed', bottom: 24, left: '50%', transform: 'translateX(-50%)', background: toast.kind === 'error' ? 'hsl(var(--color-red-solid))' : 'hsl(var(--color-green-solid))', color: '#fff', borderRadius: 10, padding: '10px 10px 10px 18px', fontSize: 13, fontWeight: 600, zIndex: 9000 /* over every sheet (4000 and up): a refusal under one is never read */, boxShadow: 'var(--shadow-lg)', maxWidth: 'min(640px, 90vw)', display: 'flex', alignItems: 'flex-start', gap: 10, lineHeight: 1.45 }}>
          <span style={{ flex: 1 }}>{toast.msg}</span>
          <button type="button" aria-label="Dismiss" onClick={() => { clearTimeout(toastTimer.current); setToast(null); }}
            style={{ background: 'rgba(255,255,255,0.18)', border: 'none', color: '#fff', borderRadius: 6, width: 22, height: 22, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', flexShrink: 0 }}>
            <X size={13} />
          </button>
        </div>
      )}
    </div>
  );
}
