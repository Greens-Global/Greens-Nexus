// People: a person's record - the header and its tabs.
// Split out of views/HR.jsx on 12/30/2026, moved as it was.
import { useState, useEffect, useRef, lazy, Suspense } from 'react';
import { PacketSigner, PersonLifeEvents, PaperworkStatus, usDay } from '../components/HiringPacket';
import PacketReview from '../components/PacketReview';
import { PromoteModal, OffboardModal, RoleChangeModal, ChangeLastDayModal, SeparationPackageModal, sayOffboarded } from '../components/HrPersonActions';
import { ProbationCard } from '../components/HrProbation';
import PersonActions from '../components/PersonActions';
import MailboxExportResult from '../components/MailboxExportResult';
import { RoleChangeRequestCard, RoleHistory } from '../components/RoleChangeRequests';
import {
  Mail, TrendingUp, LogOut, ChevronLeft, Network, Pencil, ChevronRight, Camera, Trash2,
  Lock, Shield, RotateCcw, CalendarClock, Send, Ban, DollarSign,
} from 'lucide-react';
import { api } from '../api';
import { formatDate, formatMonthDayNumeric } from '../lib/datetime';
import { dialog } from '../ui/dialog';
import { ReadFacts } from './shared';
import MicrosoftAccountButton, { startLink } from './MicrosoftAccount';
import { HOLD_MAJOR_MS } from '../ui/HoldButton';
import { SkeletonBlocks, ErrorBanner, LoadingState } from '../components/AsyncState';
import { useRole, MODULES, MODULE_LEVELS, ROLES } from '../contexts/RoleContext';
import PhotoEditorModal from '../components/PhotoEditorModal';
import TierMark from '../components/TierMark';
import EgnytePersonFolder from '../egnyte/EgnytePersonFolder';
import StatusChangeSheet from './StatusChangeSheet';
import AccessTab from './AccessTab';
import Certifications from './Certifications';
import PersonTraining from './PersonTraining';
import { ChecklistSection } from '../components/HrChecklists';
import { PersonReimbursements } from '../components/Reimbursements';
import OverviewTab from './OverviewTab';
import PersonHolds from '../components/PersonHolds';
import PapersLink from '../components/PapersLink';
import TimeTab from './TimeTab';
import PayTab from './PayTab';
import ComplianceTab from './ComplianceTab';
import { guardRecordLeave } from './useTabDraft';
import { SummaryLine } from './SummaryLine';
import { daysUntil } from './lib';
import { HEAD_BTN, fullName, statusMetaOf } from './recordBits';
import { ActionsMenu, Avatar } from './recordUi';
import { AssetsSection, DocumentsSection } from './RecordDocuments';
import { WorkLogsSection } from './WorkLogsSection';
import { ProvisionModal } from './ProvisionModal';
// A person's Performance on their profile (Oct 29 2026) - its own tab (Neil, 12/10/2026).
const PersonPerformanceSection = lazy(() => import('../performance/PersonPerformanceSection'));

// ── HR module - Phase 1: employee master + People directory ──────────────────
// Hiring pipeline, org chart and leave land in later phases (tabs are stubs).
// Old hardcoded onboarding/disclosure screens were dummy data - removed.

const EMP_TYPES = [
  ['full_time', 'Full-Time'], ['part_time', 'Part-Time'], ['contractor', 'Contractor'], ['intern', 'Intern'],
];
const TYPE_LABEL = Object.fromEntries(EMP_TYPES);

// Profile photo editor now lives in components/PhotoEditorModal.jsx (shared
// with TopHeader -> MyProfileModal's self-service flow, which needs it
// without pulling this whole view into the always-loaded header bundle).

// ── Profile detail pane ───────────────────────────────────────────────────────
// Whole-month tenure from a start date, e.g. "2y 3m". Null if unknown/future.
// "1 month", "2 years, 3 months" - for the record's one sentence.
function tenureWords(startDate) {
  const t = fmtTenure(startDate);
  if (!t) return null;
  const y = /(\d+)y/.exec(t)?.[1], m = /(\d+)m/.exec(t)?.[1];
  const part = (n, w) => n && n !== '0' ? `${n} ${w}${n === '1' ? '' : 's'}` : '';
  return [part(y, 'year'), part(m, 'month')].filter(Boolean).join(', ') || 'under a month';
}

// A probation the header names: open and ending soon (ProbationBadge's rule).
const probationEnding = (p) => !!p && ['in_probation', 'extended'].includes(p.status) && !!p.ending;

function fmtTenure(startDate) {
  if (!startDate) return null;
  const d = new Date(startDate + 'T00:00:00'); if (isNaN(d)) return null;
  const now = new Date();
  let months = (now.getFullYear() - d.getFullYear()) * 12 + (now.getMonth() - d.getMonth());
  if (now.getDate() < d.getDate()) months -= 1;
  if (months < 0) return null;
  const y = Math.floor(months / 12), m = months % 12;
  return y ? (m ? `${y}y ${m}m` : `${y}y`) : `${m}m`;
}

// The soonest date that matters for this person - right-to-work doc expiry or,
// for contractors, contract end. Returns { label, date, days } or null.
function nextExpiry(e) {
  const cands = [
    e.compliance?.expiryDate && { label: 'Doc expiry', date: e.compliance.expiryDate },
    e.employmentType === 'contractor' && e.contractor?.contract_end && { label: 'Contract end', date: e.contractor.contract_end },
  ].filter(Boolean).map(c => ({ ...c, days: daysUntil(c.date) })).filter(c => c.days !== null);
  if (!cands.length) return null;
  return cands.sort((a, b) => a.days - b.days)[0];
}

// The record's Access tab - people/AccessTab.jsx, the ONE access editor
// (Neil, 11/03/2026): Settings > People & Access opens the same component.
// The name stays so the record's call site merges. `showLifecycle` puts the
// external lifecycle box here once the record header stops drawing it.
function EmployeeAccess({ email, identityType = 'internal', companyId = '', showLifecycle = false, toastOk, toastErr, onChanged, onChangeRole, onExternalChanged, onRemoved }) {
  return (
    <AccessTab email={email} identityType={identityType} companyId={companyId} showLifecycle={showLifecycle}
      toastOk={toastOk} toastErr={toastErr} onChanged={onChanged} onChangeRole={onChangeRole}
      onExternalChanged={onExternalChanged} onRemoved={onRemoved} />
  );
}

// The Access tab for a manager looking at their team in People (Oct 6): what
// this person can open in Nexus, read only - access is changed by
// administrators in Settings > People & Access. Remounts per person (the profile
// is keyed on the employee), so it loads once and never resets in an effect.
const titleCase = v => String(v || '').replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
function TeamAccessView({ employee }) {
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    let live = true;
    api.getEmployeeAccessRead(employee.id)
      .then(d => { if (live) setData(d); })
      .catch(e => { if (live) setErr(e?.message || 'Could not load access.'); });
    return () => { live = false; };
  }, [employee.id]);
  if (err) return <ErrorBanner message={err} />;
  if (!data) return <SkeletonBlocks count={3} height={40} />;
  const modName = id => MODULES.find(m => m.id === id)?.label || id;
  const lvl = l => MODULE_LEVELS[l]?.label || titleCase(l);
  const head = { fontSize: 12, fontWeight: 500, color: 'var(--muted)', textAlign: 'left', padding: '6px 8px 6px 0' };
  const cell = { fontSize: 13, padding: '8px 8px 8px 0', borderTop: '1px solid var(--line)' };
  return (
    <div>
      <div style={{ marginBottom: 20 }}>
        <ReadFacts items={[
          { label: 'Role Tier', value: ROLES[data.tier || 'employee']?.label || titleCase(data.tier) },
          { label: 'Job Role', value: data.job_role?.name || '' },
          { label: 'Extra Groups', value: (data.extra_groups || []).map(g => g.name).join(', ') || 'None', keep: true },
        ]} />
      </div>
      {(data.modules || []).length === 0 ? (
        <div style={{ fontSize: 13, color: 'var(--muted)' }}>No module access beyond what every employee has.</div>
      ) : (
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr><th style={head}>Module</th><th style={head}>Level</th><th style={head}>Granted By</th></tr></thead>
          <tbody>
            {data.modules.map(m => (
              <tr key={m.module}>
                <td style={{ ...cell, fontWeight: 600 }}>{modName(m.module)}</td>
                <td style={cell}>{lvl(m.level)}</td>
                <td style={{ ...cell, color: 'var(--muted)' }}>{m.source}{m.manual ? ' (added)' : ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 12, display: 'flex', alignItems: 'center', gap: 6 }}>
        <Lock size={12} /> Read only - administrators change access in Settings &gt; People &amp; Access.
      </div>
    </div>
  );
}

// The person record (Neil, 11/03/2026): each tab owns its fields and is
// edited in place where it is read - Edit turns them on, one Save row at the
// tab's foot saves them (people/useTabDraft.js); leaving a tab or the record
// with unsaved edits asks first. The tab bodies live in frontend/src/people/.
// Old keys still land: 'location' (Work Mode) is Time & Scheduling and
// 'details' (More Details) is the foot of Overview. Job is part of Overview,
// and Checklists and Work Logs are tabs of their own again (Neil, 12/16/2026).
const LEGACY_TAB = { location: 'time', details: 'overview', expenses: 'pay', compliance: 'documents', job: 'overview', checklist: 'checklists', bod: 'worklogs' };
export function EmployeeDetail({ e, employees, companyName = '', canSeeComp = false, isAdmin = false, teamView = false, initialTab = 'overview', jump = 0, checklists = [], focusProbation = false, page = false, walk = null, onTabChange, onBack, isMobile, toastOk, toastErr, onEmployeeUpdated, onRemoved, onRestored, onExternalChanged, onReload, onChecklistsChanged }) {
  // Removed from Nexus (soft delete) - the record is intact and restorable.
  const isRemoved = !!e.deletedAt;
  const [provisionOpen, setProvisionOpen] = useState(false);
  const [photoOpen, setPhotoOpen] = useState(false);
  const [statusOpen, setStatusOpen] = useState(false);
  // HR's actions on an employee (Neil, Oct 8): promote / change role / offboard
  const [roleAction, setRoleAction] = useState(null);      // 'choose' (Change Role asks first) | 'promotion' | 'pay_change'
  const [offboardOpen, setOffboardOpen] = useState(false);
  // End Employment on probation opens Offboard with Termination and the reason (Oct 27 2026).
  const [offboardInitial, setOffboardInitial] = useState(null);
  // A scheduled exit (Neil, 11/14/2026): Change Last Day / Cancel Offboarding
  // instead of a second Offboard; a Left person may get the package later.
  const [lastDayOpen, setLastDayOpen] = useState(false);
  const [packageOpen, setPackageOpen] = useState(false);
  const [signParty, setSignParty] = useState(null);        // HR's own signature on a letter
  const [reviewEvent, setReviewEvent] = useState(null);    // a letter / package built from Documents, being reviewed (Oct 14)
  const [eventsKey, setEventsKey] = useState(0);
  const [requestsKey, setRequestsKey] = useState(0);   // the pending role change card
  const [welcomeBusy, setWelcomeBusy] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);
  // The probation bell lands on the probation card, on Overview.
  const [tab, setTabNow] = useState(() => LEGACY_TAB[initialTab] || initialTab);
  // A tab with unsaved edits asks before another one opens.
  const setTab = id => { if (id !== tab) guardRecordLeave(() => { setTabNow(id); onTabChange?.(id); }); };
  // A jump to the person whose page is already open (a bell's Documents
  // link, a role change just decided) lands on the tab it asked for; the
  // page is not rebuilt, so unsaved edits still ask first.
  const jumpWas = useRef(jump);
  useEffect(() => {
    if (jump === jumpWas.current) return;
    jumpWas.current = jump;
    setTab(LEGACY_TAB[initialTab] || initialTab);
  }, [jump]);   // eslint-disable-line react-hooks/exhaustive-deps
  // On the Schedule (11/03/2026): off = not on the shift planner, given no
  // shifts and never checked for Late. The switch is on Time & Scheduling.
  const [scheduleNow, setScheduleNow] = useState(null);
  const onSchedule = scheduleNow ?? (e.onSchedule !== false);
  // Checklist steps: HR editors start, cancel and reassign; viewers only read.
  const { canAccessModule: canAccessHr, myEmail: viewerEmail, can } = useRole();
  const canEditChecklist = canAccessHr('hr', 'administrator', 'editor');
  const canEditProfile = canAccessHr('hr', 'manager', 'editor');
  // Remove From Nexus and Restore are a Super Administrator's (the server's
  // require_owner): an Administrator was shown both and refused (People
  // review, 12/29/2026). `isAdmin` still decides the Access editor.
  const canRemove = typeof can === 'function' && can('owner');
  // The tabs' Edit: People editors outside a team view, on a record still in Nexus.
  const canEdit = !teamView && canEditProfile && !isRemoved;
  // Promote / Change Role: HR editors outside a team view, Administrators and
  // Super Administrators only (Neil, Oct 22 - "Manager calls HR"); the server's
  // role_change.can_change_roles is the same rule.
  const canChangeRole = !teamView && canAccessHr('hr', 'administrator', 'editor');
  // The photo is changed by People editors; a team view and a viewer only see it.
  const photoLocked = teamView || !canEditProfile;
  const [restoreBusy, setRestoreBusy] = useState(false);
  // Nexus-only removal - separate from offboarding (which deprovisions M365).
  // REVERSIBLE since Aug 11: the record is hidden, not destroyed, and the copy
  // says so. It used to warn that history would be deleted, which was true and
  // is the reason nobody dared use it.
  async function removeFromNexus() {
    if (!await dialog.confirm(
      `Remove ${fullName(e)} from Nexus? They disappear from the directory and everywhere else in Nexus, but nothing is deleted - you can restore them any time from Removed People, on the People list. Their job role and Access Groups are taken away, and Restore does not give them back. It does NOT change or deprovision their Microsoft 365 account - use Offboard for a full offboarding.`,
      { title: 'Remove From Nexus Only', confirmText: 'Remove From Nexus', danger: true, hold: true })) return;
    try {
      await api.deleteEmployee(e.id);
      toastOk(`${fullName(e)} removed from Nexus. Restore them any time from Removed People, on the People list.`);
      onRemoved?.(e.id);
    } catch (err) { toastErr(err?.message || 'Could not remove from Nexus.'); }
  }
  async function restoreToNexus() {
    setRestoreBusy(true);
    try {
      const restored = await api.restoreEmployee(e.id);
      toastOk(`${fullName(e)} restored to Nexus.`);
      onRestored?.(restored);
    } catch (err) { toastErr(err?.message || 'Could not restore this person.'); }
    setRestoreBusy(false);
  }
  // J / K (and the arrows beside the name) step through the list the person
  // was opened from - never while typing, never under a popup (the Asset
  // Management walker's rule). A tab with unsaved edits asks first.
  // Provision and the photo editor are hand-built overlays the popup test
  // below cannot see, so they say so themselves: J with focus on a button
  // used to walk to the next person and close Provision with the one-time
  // password on screen (People review, 12/29/2026).
  const walkPrev = walk?.onPrev, walkNext = walk?.onNext;
  const popupOpen = provisionOpen || photoOpen;
  useEffect(() => {
    if (!page || popupOpen || (!walkPrev && !walkNext)) return undefined;
    const onKey = (ev) => {
      if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
      const t = ev.target;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      if (document.querySelector('.modal-overlay, [role="dialog"][aria-modal="true"], [role="menu"]')) return;
      const go = ev.key === 'j' || ev.key === 'J' ? walkNext : ev.key === 'k' || ev.key === 'K' ? walkPrev : null;
      if (go) { ev.preventDefault(); go(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [page, popupOpen, walkPrev, walkNext]);
  const sm = statusMetaOf(e);
  // Case-insensitive email match - manager_email is stored lowercased server-side
  // and the org chart matches the same way, so a reassignment there reflects here.
  const meEmail = (e.workEmail || '').toLowerCase();
  const mgrEmail = (e.managerEmail || '').toLowerCase();
  const manager = mgrEmail ? employees.find(m => (m.workEmail || '').toLowerCase() === mgrEmail) : null;
  const reports = meEmail ? employees.filter(r => r.status !== 'offboarded' && (r.managerEmail || '').toLowerCase() === meEmail) : [];
  // A manager looking at their team (Oct 6) gets a short read-only strip -
  // plus Pay & Benefits and Reimbursements for their DIRECT reports (Oct 7).
  // Tab order and names are Neil's (11/03/2026); the keys stay so links land.
  const directReport = teamView && !!mgrEmail && mgrEmail === (viewerEmail || '').toLowerCase();
  // The tabs (Neil, 12/16/2026, reworking his 11/08 and 12/10 order): Job
  // is part of Overview - the same person, one page - and Work Logs and
  // Checklists are tabs of their own again (on Time and on Job they made
  // both pages too busy). Reimbursements ride on Pay, Compliance on
  // Documents. The old keys still land (LEGACY_TAB).
  // Performance always shows, like the rest (Neil, 12/27/2026: all nine tabs
  // always show); with no work email or a removed record it says so in a line.
  const perf = ['performance', 'Performance'];
  const tabs = (teamView ? [
    ['overview', 'Overview'],
    directReport && ['pay', 'Pay'],
    ['time', 'Time & Scheduling'],
    ['worklogs', 'Work Logs'],
    ['access', 'Access'],
    perf,
    ['assets', 'Assets'],
  ] : [
    ['overview', 'Overview'],
    canSeeComp && ['pay', 'Pay'],
    ['time', 'Time & Scheduling'],
    ['worklogs', 'Work Logs'],
    ['access', 'Access'],
    perf,
    ['assets', 'Assets'],
    ['checklists', 'Checklists'],
    ['documents', 'Documents'],
  ]).filter(Boolean);
  const shownTab = tabs.some(([id]) => id === tab) ? tab : 'overview';
  const expiry = nextExpiry(e);
  const canAct = canEditProfile && !teamView && ['active', 'onboarding'].includes(e.status) && e.identityType !== 'external';
  // Their own manager may start a promotion too (Neil, 12/18/2026) - HR still checks it and sends it.
  const managesThem = teamView && !!viewerEmail && (e.managerEmail || '').toLowerCase() === viewerEmail.toLowerCase()
    && ['active', 'onboarding'].includes(e.status) && e.identityType !== 'external';
  const scheduled = e.scheduledExit || null;
  const left = !teamView && e.status === 'offboarded' && e.identityType !== 'external';
  // Cancel Offboarding voids paperwork that is out - held (Hold to confirm).
  const cancelOffboarding = () => dialog.confirm(
    `Cancel ${fullName(e)}'s offboarding? They stay active, the offboarding checklist is canceled, and any paperwork still out is voided.`,
    { title: 'Cancel Offboarding', hold: true, holdMs: HOLD_MAJOR_MS, confirmText: 'Cancel Offboarding', doneText: 'Canceled', cancelText: 'Keep It',
      onConfirm: async () => {
        try { await api.cancelOffboarding(scheduled.eventId); }
        catch (err) { throw new Error(err?.message || 'Could not cancel the offboarding.', { cause: err }); }
        toastOk('Offboarding canceled.');
        setEventsKey(n => n + 1); onReload?.();
      } });
  // Everything HR can do to the record, behind one Actions menu (11/08/2026);
  // the two that cannot be taken back sit last, in red.
  const actions = isRemoved || teamView ? [] : [
    ((canChangeRole && canAct) || managesThem) && { label: 'Promote', Icon: TrendingUp, onClick: () => setRoleAction('promotion'), title: 'Promotion letter through Nexus Sign - new role, pay and date; the employee and their manager sign' },
    // Same role, new pay - with a letter (Neil, 12/15/2026); entering pay needs Pay & Benefits.
    canChangeRole && canAct && canSeeComp && { label: 'Change Pay', Icon: DollarSign, onClick: () => setRoleAction('pay_change'), title: 'Pay change letter through Nexus Sign - same role, new pay from a date; the employee and their manager sign' },
    canChangeRole && canAct && { label: 'Change Role', Icon: Shield, onClick: () => setRoleAction('choose'), title: 'Move them to a different role - as a promotion with a letter, or just the role' },
    // The next three are writes: People editors only - a viewer was offered
    // them and refused by the server (People review, 12/29/2026).
    canEditProfile && { label: 'Change Status', Icon: Pencil, onClick: () => setStatusOpen(true), title: 'Change status (with reason)' },
    canEditProfile && !!e.m365Id && { label: pushBusy ? 'Pushing to Microsoft 365…' : 'Push to Microsoft 365', Icon: Network, disabled: pushBusy, title: 'Push name, title, department, phone, office (and manager) from Nexus back to their Entra account',
      onClick: async () => {
        setPushBusy(true);
        try {
          const r = await api.pushToEntra(e.id);
          const mgr = r.manager === true ? ' · manager' : '';
          toastOk(`Pushed ${r.written.length} fields${mgr} to Microsoft 365.${r.note ? ` Not the phone numbers: ${r.note}` : ''}`);
          onReload?.();
        } catch (err) { toastErr(err?.message || 'Could not push to Microsoft 365.'); }
        setPushBusy(false);
      } },
    canEditProfile && !!(e.m365Id && e.personalEmail) && { label: welcomeBusy ? 'Sending Account Email…' : 'Send Account Email', Icon: Mail, disabled: welcomeBusy, title: 'Send their username and how to sign in to their personal address',
      onClick: async () => {
        setWelcomeBusy(true);
        try { const r = await api.resendWelcome(e.id); toastOk(`Account email sent to ${r.sentTo}.`); }
        catch (err) { toastErr(err?.message || 'Could not send the account email.'); }
        setWelcomeBusy(false);
      } },
    // One exit at a time (Neil, 11/14/2026): with an exit scheduled the menu
    // offers Change Last Day and Cancel Offboarding, never a second Offboard.
    canAct && scheduled && { label: 'Change Last Day', Icon: CalendarClock, onClick: () => setLastDayOpen(true), title: `Their last day is ${usDay(scheduled.lastDay)} - move it without sending the package again` },
    canEditProfile && left && { label: 'Send Separation Package', Icon: Send, onClick: () => setPackageOpen(true), title: 'Send the separation package to their personal email - their status stays Left' },
    (canAct || canRemove) && { divider: true },
    canAct && scheduled && { label: 'Cancel Offboarding', Icon: Ban, danger: true, onClick: cancelOffboarding, title: 'They stay active, the checklist is canceled and any paperwork still out is voided' },
    canAct && !scheduled && { label: 'Offboard', Icon: LogOut, danger: true, onClick: () => setOffboardOpen(true), title: 'Last day, the separation package through Nexus Sign, and everything that happens when they leave' },
    canRemove && { label: 'Remove From Nexus', Icon: Trash2, danger: true, onClick: removeFromNexus, title: "Remove this person's Nexus record only - does not touch Microsoft 365" },
  ].filter(Boolean);
  return (
    <div className={page ? 'pr-record is-page nx-sheet' : 'pr-record'} style={{ background: 'var(--card)', border: '1px solid var(--line)', borderRadius: 8, padding: isMobile ? '16px 16px' : '20px 24px' }}>
      {isMobile && (
        <button onClick={() => guardRecordLeave(() => onBack?.())} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--muted)', display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 13, fontWeight: 600, fontFamily: 'Inter,sans-serif', padding: 0, marginBottom: 14 }}>
          <ChevronLeft size={15} /> All People
        </button>
      )}
      {/* The header is the person (11/08/2026): photo, name, what they do;
          Message / Call, one primary when it applies and one Actions menu -
          not a toolbar. The four fact cards sit under it, then the tabs. */}
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 16, flexWrap: 'wrap' }}>
        <button title={photoLocked ? fullName(e) : 'View or change profile photo'} disabled={photoLocked} onClick={() => setPhotoOpen(true)}
          style={{ position: 'relative', cursor: photoLocked ? 'default' : 'pointer', flexShrink: 0, background: 'none', border: 'none', padding: 0 }}>
          <Avatar e={e} size={page && !isMobile ? 64 : 52} card={false} />
          {!photoLocked && (
            <span style={{ position: 'absolute', right: -3, bottom: -3, width: 20, height: 20, borderRadius: '50%', background: 'var(--card)', color: 'var(--muted)', display: 'flex', alignItems: 'center', justifyContent: 'center', border: '1px solid var(--line)' }}>
              <Camera size={11} />
            </span>
          )}
        </button>
        <div style={{ flex: 1, minWidth: 'min(100%, 260px)' }}>
          <div style={{ fontWeight: 700, fontSize: 18, lineHeight: 1.2, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <span className={page ? 'pr-page-name' : undefined}>{fullName(e)}</span><TierMark tier={e.tier} size={16} />
            {e.identityType && e.identityType !== 'internal' && (
              <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--muted)' }}>{e.identityType === 'guest' ? 'Guest' : 'External'}</span>
            )}
            {/* A state in words, only when it is not the ordinary one - a manager's view too (Neil, 12/29/2026). */}
            {isRemoved ? <span style={{ fontSize: 13, fontWeight: 600, color: 'hsl(var(--color-red))' }}>Removed</span>
              : e.status === 'active' ? null
                : teamView || !canEditProfile ? <span style={{ fontSize: 13, fontWeight: 600, color: sm.fg }}>{sm.label}</span>
                  : <button type="button" className="pr-status-btn" onClick={() => setStatusOpen(true)} title="Change status (with reason)" style={{ fontSize: 13, fontWeight: 600, color: sm.fg }}>{sm.label}</button>}
            {!onSchedule && !isRemoved && <span style={{ fontSize: 12, fontWeight: 400, color: 'var(--muted)' }}>Off the Schedule</span>}
            {!isRemoved && <LeavingLine exit={e.scheduledExit} />}
          </div>
          <div style={{ fontSize: 14, color: 'var(--ink)', marginTop: 3 }}>
            {[e.jobTitle, companyName].filter(Boolean).join(' · ') || '-'}
            {e.employeeCode && <span style={{ color: 'var(--muted)' }}> · {e.employeeCode}</span>}
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {page && walk && walk.total > 1 && (
            <span className="ppl-walk" role="group" aria-label={`Person ${walk.index + 1} of ${walk.total}`}>
              <button type="button" onClick={walk.onPrev} disabled={!walk.onPrev} aria-label="Previous Person (K)" title="Previous Person (K)"><ChevronLeft size={16} /></button>
              {walk.index + 1} of {walk.total}
              <button type="button" onClick={walk.onNext} disabled={!walk.onNext} aria-label="Next Person (J)" title="Next Person (J)"><ChevronRight size={16} /></button>
            </span>
          )}
          {e.workEmail && <PersonActions email={e.workEmail} name={fullName(e)} external={e.identityType !== 'internal'} myEmail={viewerEmail} variant="pill" style={HEAD_BTN} />}
          {isRemoved && canRemove && (
            <button className="primary-btn" onClick={restoreToNexus} disabled={restoreBusy}
              title="Put this person back into Nexus with their full record"
              style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
              <RotateCcw size={13} /> {restoreBusy ? 'Restoring…' : 'Restore to Nexus'}
            </button>
          )}
          {/* Provision only where there is no account to make; an account made
              outside Nexus is linked instead (Neil, 12/28/2026, people/MicrosoftAccount.jsx). */}
          <MicrosoftAccountButton e={e} canEdit={canEdit} onProvision={() => setProvisionOpen(true)}
            onLinked={onEmployeeUpdated} toastOk={toastOk} toastErr={toastErr} style={HEAD_BTN} />
          {actions.length > 0 && <ActionsMenu items={actions} />}
        </div>
      </div>
      {isRemoved && (
        <div style={{ marginTop: 12, fontSize: 13, color: 'var(--ink)', lineHeight: 1.55 }}>
          <b style={{ fontWeight: 600, color: 'hsl(var(--color-red))' }}>Removed from Nexus</b>{e.deletedBy ? ` by ${e.deletedBy}` : ''}
          {e.deletedAt ? ` on ${formatDate(e.deletedAt)}` : ''}. Their record is kept in full and
          nothing was deleted. Their Microsoft 365 account was never changed.
        </div>
      )}
      {/* The facts in ONE sentence, no extra fetch (Neil, 12/16/2026 - the
          11/17 rule: no fact tiles): how long, who they report to, what they
          are, the next date that matters, a checklist under way (it opens
          the Checklists tab) and a probation ending soon. */}
      <SummaryLine label="About this person" style={{ marginTop: 10 }} parts={[
        { key: 'tenure', words: !e.startDate ? 'No start date' : tenureWords(e.startDate) ? `Here ${tenureWords(e.startDate)}, since ${formatDate(e.startDate)}` : `Starts ${formatDate(e.startDate)}` },
        { key: 'mgr', words: manager ? `Reports to ${fullName(manager)}` : mgrEmail ? `Reports to ${mgrEmail === (viewerEmail || '').toLowerCase() ? 'you' : mgrEmail}` : 'No manager' },
        reports.length > 0 && { key: 'reports', words: `${reports.length} direct report${reports.length === 1 ? '' : 's'}` },
        { key: 'type', words: [TYPE_LABEL[e.employmentType], e.department, e.location].filter(Boolean).join(', ') || 'No type' },
        !teamView && expiry && { key: 'expiry', tone: expiry.days < 0 ? 'bad' : expiry.days <= 60 ? 'warn' : undefined,
          words: `${expiry.label === 'Contract end' ? 'Contract ends' : 'Documents expire'} ${formatDate(expiry.date)}${expiry.days < 0 ? ', expired' : ''}` },
        ...(teamView ? [] : checklists).map(p => {
          const complete = p.status === 'done' || (p.total > 0 && p.done >= p.total);
          return { key: `cl-${p.checklistId}`, onClick: () => setTab('checklists'), tone: !complete && p.overdue > 0 ? 'bad' : undefined,
            title: 'Open the Checklists tab',
            words: complete ? `${p.kindLabel} checklist complete` : `${p.kindLabel} checklist ${p.done} of ${p.total}${p.overdue > 0 ? `, ${p.overdue} late` : ''}` };
        }),
        probationEnding(e.probation) && { key: 'probation', tone: 'warn', onClick: () => setTab('overview'),
          words: `Probation ${e.probation.daysLeft < 0 ? 'ended' : 'ends'} ${formatDate(e.probation.endDate)}` },
      ]} />
      {!teamView && <PaperworkStatus employeeId={e.id} refreshKey={eventsKey} pendingOnly email={e.workEmail} />}
      {!teamView && <PersonLifeEvents employeeId={e.id} workEmail={e.workEmail} refreshKey={eventsKey} onSignNow={setSignParty} onChanged={onReload} toastOk={toastOk} toastErr={toastErr} />}
      {roleAction === 'choose' && <RoleChangeModal employee={e} toastErr={toastErr}
        onClose={() => setRoleAction(null)} onPromote={() => setRoleAction('promotion')}
        onChanged={res => {
          setRoleAction(null); setRequestsKey(n => n + 1); onReload?.();
          toastOk(`${e.firstName} is now ${res.roleName}.${res.warning ? ` ${res.warning}` : ''}`);
        }} />}
      {(roleAction === 'promotion' || roleAction === 'pay_change') && <PromoteModal employee={e} mode={roleAction} canSeePay={canSeeComp && !managesThem} asManager={managesThem} toastErr={toastErr}
        onClose={() => setRoleAction(null)}
        onSent={ev => {
          setRoleAction(null); setEventsKey(n => n + 1);
          if (ev.toHr) toastOk(`The letter is with HR to check and send - nothing goes to ${e.firstName || 'them'} until then.`);
          else if (ev.openReview) setReviewEvent(ev.id);
          else if (ev.senderPartyId) setSignParty(ev.senderPartyId);
          else toastOk(`Letter sent - ${e.firstName} signs first, then their manager.`);
        }} />}
      {offboardOpen && <OffboardModal employee={e} companyName={companyName} toastErr={toastErr} initial={offboardInitial}
        onClose={() => { setOffboardOpen(false); setOffboardInitial(null); }}
        onSent={ev => {
          setOffboardOpen(false); setOffboardInitial(null); setEventsKey(n => n + 1);
          // Left now, or scheduled with a checklist started: either way the
          // whole People page re-reads (tiles, lists, chips) right away.
          if (ev.applyStatus === 'applied') onEmployeeUpdated?.({ ...e, status: 'offboarded' });
          else onReload?.();
          sayOffboarded(e, ev, toastOk, toastErr);
          if (ev.status === 'review') setReviewEvent(ev.id);
          else if (ev.senderPartyId) setSignParty(ev.senderPartyId);
        }} />}
      {lastDayOpen && scheduled && <ChangeLastDayModal employee={e} current={scheduled.lastDay} toastErr={toastErr}
        onClose={() => setLastDayOpen(false)}
        onDone={ev => {
          setLastDayOpen(false); setEventsKey(n => n + 1);
          if (ev.applyStatus === 'applied') { onEmployeeUpdated?.({ ...e, status: 'offboarded', scheduledExit: null }); toastOk(`${e.firstName} is offboarded.`); }
          else { onReload?.(); toastOk(`Last day moved to ${usDay(ev.effectiveDate)} - the package was not sent again.`); }
          const m = ev.result?.m365 || {};
          if (m.error) toastErr(`Microsoft 365 issue: ${m.error} - it is on their record in People > Offboarding.`);
        }} />}
      {packageOpen && <SeparationPackageModal employee={e} toastErr={toastErr}
        onClose={() => setPackageOpen(false)}
        onSent={ev => {
          setPackageOpen(false); setEventsKey(n => n + 1);
          if (ev.status === 'review') setReviewEvent(ev.id);
          else if (ev.senderPartyId) setSignParty(ev.senderPartyId);
          else toastOk(`Separation package sent to ${ev.subjectEmail || 'their personal email'} - they sign first.`);
        }} />}
      {reviewEvent && <PacketReview eventId={reviewEvent} onClose={() => setReviewEvent(null)}
        onChanged={() => { setEventsKey(n => n + 1); onReload?.(); }} onSignNow={setSignParty} toastOk={toastOk} toastErr={toastErr} />}
      <PacketSigner partyId={signParty} toastOk={toastOk} toastErr={toastErr}
        onClose={() => { setSignParty(null); setEventsKey(n => n + 1); }}
        onDone={() => { setSignParty(null); setEventsKey(n => n + 1); onReload?.(); toastOk('Signed.'); }} />

      <div className="pr-body">
        <div className="pr-main">
          <div className="pr-tabs scroll-tabs">
            {tabs.map(([id, tlabel]) => (
              <button key={id} type="button" className="pr-tab" onClick={() => setTab(id)} aria-current={shownTab === id ? 'page' : undefined}>{tlabel}</button>
            ))}
          </div>

          {/* Overview is the person and their job on one page (Neil,
              12/16/2026): Job, Contact, Personal Details and More Details
              on the left, each with its own quiet Edit; probation, what they
              hold and the role history in the column on the right. */}
          {shownTab === 'overview' && (
            <OverviewTab e={e} employees={employees} companyName={companyName} viewerEmail={viewerEmail}
              canEdit={canEdit} canSync={canEdit} canSeePay={canSeeComp && !teamView} empTypes={EMP_TYPES}
              readOnlyCustom={teamView || isRemoved || !canEditProfile} compact={page} teamView={teamView}
              onSaved={onEmployeeUpdated} toastOk={toastOk} toastErr={toastErr}
              rail={(
                <>
                  {!isRemoved && (!page || focusProbation || ['in_probation', 'extended'].includes(e.probation?.status) || e.probation?.pending) && (
                    <ProbationCard employee={e} focus={focusProbation} toastOk={toastOk} toastErr={toastErr}
                      onChanged={() => onReload?.()} onOffboard={init => { setOffboardInitial(init); setOffboardOpen(true); }} />
                  )}
                  {!isRemoved && <PersonHolds employeeId={e.id} rail title="What They Hold" skip={['reports']} refreshKey={`${eventsKey}-${e.updatedAt || ''}`} />}
                  <RoleHistory employeeId={e.id} bare hideEmpty={page} refreshKey={`${requestsKey}-${eventsKey}-${e.updatedAt || ''}`} />
                </>
              )} />
          )}

          {shownTab === 'checklists' && !teamView && (
            <ChecklistSection employee={e} canEdit={canEditChecklist && !isRemoved} myEmail={viewerEmail} toastOk={toastOk} toastErr={toastErr} onChanged={onChecklistsChanged} />
          )}

          {shownTab === 'time' && (
            <TimeTab e={e} onSchedule={onSchedule} onScheduleChange={on => { setScheduleNow(on); onReload?.(); }}
              canEdit={canEdit} canSeeComp={canSeeComp} toastOk={toastOk} toastErr={toastErr} />
          )}

          {shownTab === 'worklogs' && <WorkLogsSection employee={e} />}

          {shownTab === 'pay' && (canSeeComp || directReport) && (
            <>
              <PayTab employee={e} readOnly={teamView} onGoCompliance={teamView ? null : () => setTab('documents')} toastOk={toastOk} toastErr={toastErr} />
              {/* Every reimbursement this person filed, with receipts and history (Oct 18 2026). */}
              {e.workEmail && (
                <>
                  <div className="pr-ov-head pr-tab-head" style={{ marginTop: 32 }}><h3>Reimbursements</h3></div>
                  <PersonReimbursements email={e.workEmail.toLowerCase()} toastErr={toastErr} />
                </>
              )}
            </>
          )}

          {/* Documents (round 2, 12/27/2026): the papers lead - they are what is
              on file - with certifications under them; right to work and the
              consents stand beside them, said in a line when nothing is on file. */}
          {shownTab === 'documents' && !teamView && (
            <div className="pr-ov-wrap">
              <div className="pr-ov has-rail">
                <div className="pr-ov-main pr-tab-col">
                  {/* Everything in Documents about this person - envelopes and documents - in one list (12/05/2026). */}
                  <DocumentsSection employeeId={e.id} employee={e} onSent={onReload} onFiled={onChecklistsChanged} toastOk={toastOk} toastErr={toastErr}
                    head={!isRemoved && <span style={{ fontSize: 13 }}><PapersLink refKey={`person:${e.id}`}>See Their Papers in Documents</PapersLink></span>} />
                  {/* Signed offer / packet / letters, one line each with their filing (off the header - Neil, Oct 22). */}
                  <PersonLifeEvents signed employeeId={e.id} workEmail={e.workEmail} refreshKey={eventsKey} onSignNow={setSignParty} onChanged={onReload} toastOk={toastOk} toastErr={toastErr} />
                  {/* Certifications (Neil, 12/10/2026): named, dated, the person and their manager reminded. */}
                  <Certifications employeeId={e.id} canEdit={canEdit} toastOk={toastOk} toastErr={toastErr} />
                  {/* The person's wired Egnyte folder (Neil, Aug 6): hiring package,
                      invoices, payment proofs live in Egnyte, not as Nexus uploads.
                      Resolution + re-pointing happen in Egnyte - Wiring. */}
                  {e.workEmail && (
                    <div>
                      <div className="pr-ov-head pr-tab-head" style={{ marginTop: 32 }}><h3>Egnyte Folder</h3></div>
                      <EgnytePersonFolder email={e.workEmail} personName={fullName(e)} />
                    </div>
                  )}
                  {/* Started only from Offboard / Change Status; here is just the result. */}
                  <MailboxExportResult employeeId={e.id} toastErr={toastErr} />
                </div>
                <aside className="pr-ov-rail pr-tab-col" aria-label="Right to work and consents">
                  <ComplianceTab e={e} canEdit={canEdit} paperworkKey={eventsKey} onSaved={onEmployeeUpdated} toastErr={toastErr} />
                </aside>
              </div>
            </div>
          )}

          {/* Nothing to load without an account, or for a removed record: one
              quiet line, the way Assets and Work Logs say it. */}
          {shownTab === 'performance' && (isRemoved || !e.workEmail ? (
            <div style={{ fontSize: 13, color: 'var(--muted)', padding: '6px 0' }}>
              {isRemoved ? 'Removed from Nexus - their performance shows again once they are restored.' : 'No work email yet - performance starts once they have an account.'}
            </div>
          ) : (
            <Suspense fallback={<LoadingState label="Loading performance" compact />}>
              <PersonPerformanceSection email={e.workEmail} name={fullName(e)} toastOk={toastOk} toastErr={toastErr} />
            </Suspense>
          ))}
          {/* Training and its certificates, for HR and their managers (Neil, 01/01/2027) - both have this tab. */}
          {shownTab === 'performance' && !isRemoved && e.workEmail && <PersonTraining employeeId={e.id} toastErr={toastErr} />}

          {shownTab === 'assets' && <AssetsSection employee={e} />}

          {/* A role change request from before Oct 22 still waiting: HR decides
              or cancels it here, or from the bell / email. */}
          {shownTab === 'access' && <RoleChangeRequestCard employeeId={e.id} refreshKey={requestsKey}
            toastOk={toastOk} toastErr={toastErr} onDecided={() => { setRequestsKey(n => n + 1); onReload?.(); }} />}
          {/* Read only for a team view AND for HR below Administrator (the read
              needs only the People grant): that tab used to be blank for them
              (People review, 12/29/2026). The read keys off the work email. */}
          {shownTab === 'access' && (teamView || !isAdmin) && (isRemoved || !e.workEmail ? (
            <div style={{ fontSize: 13, color: 'var(--muted)', padding: '6px 0' }}>
              {isRemoved ? 'Removed from Nexus - their job role and Access Groups were taken away.' : 'No work email yet - access starts once they have an account.'}
            </div>
          ) : <TeamAccessView employee={e} />)}
          {/* keyed on updatedAt: a role change made from the Change Role modal
              re-reads the job role and access shown here */}
          {shownTab === 'access' && isAdmin && !teamView && <EmployeeAccess key={e.updatedAt} email={meEmail} identityType={e.identityType} companyId={e.company || ''} showLifecycle={!isRemoved} onExternalChanged={onExternalChanged} onRemoved={() => onRemoved?.(e.id)} toastOk={toastOk} toastErr={toastErr} onChanged={() => onReload?.()}
            onChangeRole={['active', 'onboarding'].includes(e.status) && e.identityType !== 'external' ? () => setRoleAction('choose') : undefined} />}
        </div>
      </div>
      {photoOpen && (
        <PhotoEditorModal employee={e} toastOk={toastOk} toastErr={toastErr}
          onClose={() => setPhotoOpen(false)} onSaved={onEmployeeUpdated} />
      )}
      {provisionOpen && (
        <ProvisionModal employee={e} toastErr={toastErr}
          onClose={() => setProvisionOpen(false)}
          onLink={workEmail => startLink(e, { workEmail, onLinked: onEmployeeUpdated, toastOk, toastErr })}
          onDone={updated => { onEmployeeUpdated(updated); toastOk(`${fullName(e)} provisioned.`); }} />
      )}
      {statusOpen && (
        <StatusChangeModal employee={e} employees={employees} toastOk={toastOk} toastErr={toastErr} onClose={() => setStatusOpen(false)} onSaved={onEmployeeUpdated}
          onOffboard={canAct ? () => setOffboardOpen(true) : undefined} />
      )}
    </div>
  );
}

// ── Change Status (HR Section B6) - people/StatusChangeSheet.jsx ─────────────
// One way to leave (Neil, 11/03/2026): Onboarding / Active / Inactive only;
// Left is Offboard's alone. The name stays so the record's call site merges.
function StatusChangeModal(props) {
  return <StatusChangeSheet {...props} />;
}

// A scheduled exit (Neil, 11/14/2026): "Leaving MM/DD" wherever people look
// - the directory and the profile - in the Live accent (in progress / now).
function LeavingLine({ exit, style }) {
  if (!exit?.lastDay) return null;
  const day = formatDate(`${exit.lastDay.slice(0, 10)}T12:00:00`);
  return (
    <span title={`Last day ${day} - an offboarding is scheduled`}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, fontWeight: 600, color: 'var(--wk-live-ink)', whiteSpace: 'nowrap', ...style }}>
      <LogOut size={12} /> Leaving {formatMonthDayNumeric(`${exit.lastDay.slice(0, 10)}T12:00:00`, true)}
    </span>
  );
}
