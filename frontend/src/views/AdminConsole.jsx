// Admin - the one place admin-team UI settings live (Pranshu, Sep 9).
// The old search-only "Nexus Access Manager" (module id 'admin') was retired
// Sep 26 - Global Settings > Access replaces it and /admin lands there. The header's
// old AdminPanel drawer (Audit Logs) is gone (Sep 11) - see the Audit Logs
// tab below.
//
// "Build out the module" (Sep 9) means: relocate every admin-only setting
// that's a UI click (not a code change) here, even when it was originally
// built inside its own module's screen. Reuses the EXACT existing
// components/handlers from their home files (named-exported, not
// reimplemented) so behavior can't drift between "here" and "there" - the
// only new code is the layout wiring. Lazy-imported the same way
// Support.jsx borrows Tasks' composers, so this module's chunk doesn't drag
// the whole Item Management / HR bundles in eagerly.
//
// In scope for this pass: Roles & Access (moved here whole, previously a
// People tab), Item Types + Custom Fields, Ticket Desk + Notification
// settings, Ticket SLA & Types (Sep 9 - was Tier 2 in the audit: no UI
// existed, SLA_TARGET_HOURS/TICKET_TYPE_META/TYPE_FIELDS were hardcoded
// constants requiring a code deploy to change; now backed by
// backend/ticket_taxonomy.py + a NexusSetting row, see tickets/ticketConfig.js
// for how the saved override reaches every ticket screen), Task
// Notifications (moved here whole, previously a Tasks → Manage tab), Act As
// and Audit Logs (Sep 11, moved whole out of the header dropdown), and HR's
// Company Setup / Work Sites / Sync M365. Explicitly OUT of scope (Pranshu,
// Sep 9): Branding (an individual employee's own choice, not an admin
// decision - stays in the header's account menu), shift presets, Asana sync,
// overtime rules, QA module toggle - left where they are. The placeholder
// "Other modules" grid (one card per module with no settings yet) was
// dropped (Pranshu, Sep 9) - it only ever said "no configurable options yet"
// for every module not listed above, which isn't useful information; a
// module gets a section here when it actually has one.
//
// Company Alert / "Send Alert" broadcast tool was dropped from here entirely
// (Pranshu, Sep 11) - unused. Workforce Analytics Policy (the old Policy tab
// under Employee Tracking) moved in as its replacement in the Company
// Settings list.
//
// Global Settings / Company Settings split (Neil, Sep 26): org-wide sections
// lived under Global Settings, grouped into categories; everything that
// belongs to one legal entity lived under Company Settings.
//
// One Settings tab (Neil, Oct 23 2026, plan
// https://claude.ai/artifact/UGtPmeFBrfU6wXhd474erx): the two tabs merged.
// Every setting has one scope - the organization, one company, or an
// organization default a company may override - and the screen shows the
// scope instead of guessing it from a tab. A rail of SUBJECTS on the left
// (Companies, Locations, People & Access, Security, Branding & Email, Emails &
// Reminders, Tickets, Time & Pay, Time Off & Leave, Workforce Analytics, Shifts &
// Scheduling, Hiring & Onboarding, Items & Equipment, Operations), a SCOPE picker at the
// top ("Every company" or one company), and under each subject its setting
// GROUPS, all open - no accordions, nothing behind a click. Picking a company
// shows each subject's company face (the old Company Settings tabs, spread
// over the subjects they belong to: Profile / Departments / Holiday Calendar
// under Companies, the company's sites under Locations, its Roles under People
// & Access, its Checklists under Hiring, its policy under Workforce
// Analytics). Subjects with nothing to set for one company are listed under
// "For every company" in the rail and switch the scope back when clicked.
//
// Sub keys: '<subject>', '<subject>:<group>' (jumps to and highlights the
// group), '<subject>@<companyId>' and '<subject>:<group>@<companyId>' for a
// company's face; 'tools' and 'audit' are the other tabs. Every old key still
// lands: 'settings' / 'global' -> Companies, 'global-<category>' -> the
// subject that category became (LEGACY_SUBJECTS), 'company' -> Companies,
// 'access' -> People & Access, 'actas' -> Tools. A group always lands on the
// subject it lives in now, so '<old subject>:<group>' links still find a
// group that moved (11/02/2026: the leave groups and Holiday Policies moved to
// Time Off & Leave - 'pay:leave-policies' and 'companies:holiday-policies' land there).
//
// Act As and the Microsoft 365 sync are actions, not settings, so they sit
// on the Tools tab (views/SettingsTools.jsx). Every panel is the same
// component it was before the merge - only the wiring here changed.
import { useState, useEffect, useLayoutEffect, useCallback, useRef, useMemo, lazy, Suspense } from 'react';
import {
  Settings2, ChevronRight, ChevronLeft, Tag, Shield,
  Headset, Bell, Mail, Building2, Timer,
  Activity, Signature, Check, Eye, X,
  Plus, Pencil, Trash2, Upload, GripVertical, MapPinned,
  Globe, Package, Search, Wrench, CalendarClock, ShieldCheck, Palette, FileCheck,
  Tags,
  Clock, Users, CloudRain, UserPlus, FileText, ClipboardList, ListChecks,
  MessageSquareText, MonitorDot,
  Sparkles,
  Warehouse,
  Target,
  Workflow,
  CalendarDays,
  CalendarOff,
  Megaphone,
  Link2,
  FlaskConical,
  Landmark, HardHat,
} from 'lucide-react';
import BoardIcon from '../components/icons/BoardIcon';
import { api } from '../api';
import { imageFromPaste } from '../inventory/ui/upload';
import { useRole } from '../contexts/RoleContext';
import ModuleTabs from '../components/ModuleTabs';
import { ModalLoading, SkeletonBlocks, Spinner } from '../components/AsyncState';
import { useIsMobile } from '../lib/useIsMobile';
import UnsavedChangesPrompt from '../components/UnsavedChangesPrompt';
import SaveRow from '../components/SaveRow';
import { dialog } from '../ui/dialog';
import MoveButtons from '../ui/MoveButtons';
import { useDraft } from '../lib/useDraft';
import { GroupDirtyContext, useGroupDirty, makeGroupReporter, saveAll } from '../lib/groupDirty';
import { setInlineDirty, setPopStay } from '../lib/dialogGuard';
import TicketDeskSettings from '../tickets/TicketDeskSettings';
import TicketNotifySettings from '../tickets/TicketNotifySettings';
import TicketTaxonomySettings from '../tickets/TicketTaxonomySettings';
import TicketHelpTopicsSettings from '../tickets/TicketHelpTopicsSettings';
import TicketDeskAccessSettings from '../tickets/TicketDeskAccessSettings';
import TicketSavedRepliesSettings from '../tickets/TicketSavedRepliesSettings';
import TicketAiSettings from '../tickets/TicketAiSettings';
import { useTicketAccess } from '../tickets/ticketAccess';
import DailyBriefingSettings from '../components/DailyBriefingSettings';
import WeeklyDigestSettings from '../components/WeeklyDigestSettings';
import WorkforceScorecardSettings from '../components/WorkforceScorecardSettings';
import PayrollExportCodes from '../components/PayrollExportCodes';
import PayPremiums from '../components/PayPremiums';
import IndiaContractorPolicySettings from '../components/IndiaContractorPolicySettings';
import { SwitchRow, NumberBox } from '../components/settings/SettingsUI';
import { useDevSite } from '../lib/devSite';
import { formatHMWords } from '../lib/hoursText';

// Borrowed components, lazy so their home module's chunk only loads once an
// admin actually opens that subject. One dynamic import per home module,
// shared by every panel borrowed from it: several groups from one module
// now mount at once (nothing is behind an accordion any more), and one
// import keeps them on one chunk request - and one module instance.
function lazyFrom(load) {
  let pending;
  const once = () => (pending ||= load());
  return (name) => lazy(() => once().then(m => ({ default: m[name] })));
}
const fromInventory = lazyFrom(() => import('./InventoryManagement'));
const ManageTypesModal = fromInventory('ManageTypesModal');
const CustomFieldsAdminModal = fromInventory('CustomFieldsAdminModal');
const CompanySetupPage = lazy(() => import('../components/settings/CompanySetup').then(m => ({ default: m.CompanySetupPage })));
// Hiring setup (Neil, Oct 14): "these are all settings ... I don't want anyone
// editing anything here" - moved off the Hiring board into Settings.
const PacketsModal = lazy(() => import('../components/HiringPacket').then(m => ({ default: m.PacketsModal })));
const QuestionnairesModal = lazy(() => import('../components/Interviews').then(m => ({ default: m.QuestionnairesModal })));
const HiringSetupCheck = lazy(() => import('../components/hiring/HiringSetupCheck'));
const ChecklistLibrary = lazy(() => import('../components/HrChecklists').then(m => ({ default: m.ChecklistLibrary })));
const EmployeeCustomFieldsSettings = lazy(() => import('../components/EmployeeCustomFieldsSettings'));
// Probation (Oct 27 2026): the length, the reminder and the letters - a default, and each company's own.
const ProbationSettings = lazy(() => import('../components/HrProbation').then(m => ({ default: m.ProbationSettings })));
// Employee Handbook (Neil, 12/02/2026): the link California employees open from Workday > My Documents.
const DocumentsWantedSettings = lazy(() => import('../components/DocumentsWantedSettings'));
const EmployeeHandbookSettings = lazy(() => import('../components/EmployeeHandbookSettings'));
// Offboarding Handover (12/05/2026): who a leaver's open work goes to when nobody is named.
const OffboardHandoverSettings = lazy(() => import('../components/OffboardHandoverSettings'));
// Headcount Requests: off per company until turned on (Neil, Oct 30 2026).
const HeadcountSwitch = lazy(() => import('../components/hiring/HeadcountSwitch'));
// Federal Forms (Neil, 11/02/2026): the edition of each form built into Nexus, read-only.
const FederalFormsStatus = lazy(() => import('../components/settings/FederalFormsStatus'));
const WorkSiteLibrary = lazy(() => import('../components/settings/WorkSites').then(m => ({ default: m.WorkSiteLibrary })));
// Roles & Access moved here whole (Pranshu, Sep 9) - was a People tab
// (HR.jsx's old 'hr-access' sub), now a top-level tab of Admin instead.
// `embedded` skips its own page header, since it gets one from the tab here.
const RolesAccess = lazy(() => import('./RolesAccess'));
const SettingsTools = lazy(() => import('./SettingsTools'));
const HrReminderSettings = lazy(() => import('../components/HrReminderSettings'));
const EquipmentReminderSettings = lazy(() => import('../components/EquipmentReminderSettings'));
const KbReminderSettings = lazy(() => import('../components/KbReminderSettings'));
// Security > Sign-In & Sessions (Sep 26) - lazy like the other admin panels.
const SecuritySettings = lazy(() => import('./SecuritySettings'));
// Branding & Policies (Sep 26) - brand color, email appearance, sign-in policy.
const fromBranding = lazyFrom(() => import('./BrandingPoliciesSettings'));
const BrandColorPanel = fromBranding('BrandColorPanel');
const EmailAppearancePanel = fromBranding('EmailAppearancePanel');
const SignInPolicyPanel = fromBranding('SignInPolicyPanel');
// Notes & Boards > Diagram From a Sentence (Neil, 11/08/2026): OFF while AI is off.
const DiagramAiSettings = lazy(() => import('../notes/board/diagram/DiagramAiSettings'));
// Shifts (Oct 2026): the settings, shift types and groups that used to be a
// Shifts tab - one self-contained module, three sections.
const fromShifts = lazyFrom(() => import('../components/shifts/ShiftSettingsSections'));
const ShiftSettingsPanel = fromShifts('ShiftSettingsPanel');
const ShiftTypesPanel = fromShifts('ShiftTypesPanel');
const ShiftGroupsPanel = fromShifts('ShiftGroupsPanel');
const TimeOffReasons = fromShifts('TimeOffReasons');
// Phase 3 (Oct 23): settings that lived inside their module's working screens
// - the same components, borrowed from where they are owned.
const ReadinessThresholds = lazy(() => import('../components/PayrollReadiness').then(m => ({ default: m.ReadinessThresholds })));
const MinWageForm = lazy(() => import('../components/CaReview').then(m => ({ default: m.MinWageForm })));
// HR letters employees request from My HR (Oct 27 2026): which a company offers, their templates, the letterhead.
const HrLettersSettings = lazy(() => import('../components/HrLetters').then(m => ({ default: m.HrLettersSettings })));
const CaVacationSettings = lazy(() => import('../components/CaliforniaVacation').then(m => ({ default: m.CaVacationSettings })));
const LeaveSetup = lazy(() => import('../components/LeaveBalances').then(m => ({ default: m.LeaveSetup })));
// Leave year end and Second Approval By HR (Oct 27 2026, components/LeaveYearEnd.jsx).
const ChangeOrderLimit = lazy(() => import('../construction/ChangeOrderLimit'));
const fromLeaveYearEnd = lazyFrom(() => import('../components/LeaveYearEnd'));
const LeaveYearEndSettings = fromLeaveYearEnd('LeaveYearEndSettings');
const TimeOffApprovalSettings = fromLeaveYearEnd('TimeOffApprovalSettings');
const TimeOffOutlookSettings = fromLeaveYearEnd('TimeOffOutlookSettings');
// When a Time Sheet must be approved by (Neil, 12/02/2026, timesheet_approve_due.py).
const ApprovalDueSettings = lazy(() => import('../components/timesheet/ApprovalDueSettings'));
const IntacctNightlySync = lazy(() => import('../components/IntacctEmployeeCodes').then(m => ({ default: m.IntacctNightlySync })));
const LetterheadsPanel = lazy(() => import('../components/DocumentTemplates').then(m => ({ default: m.LetterheadsPanel })));
// ...and the three that had no screen of their own (views/SettingsPanels.jsx).
const fromPanels = lazyFrom(() => import('./SettingsPanels'));
const TicketPropertyRulesPanel = fromPanels('TicketPropertyRulesPanel');
const UnitRulesPanel = fromPanels('UnitRulesPanel');
const RefiSpreadPanel = fromPanels('RefiSpreadPanel');
const AppRatingsPanel = fromPanels('AppRatingsPanel');
// Weather Alerts (Weather Call, Oct 2026): the per-company switch and the rain thresholds.
const WeatherSettingsPanel = lazy(() => import('../components/shifts/WeatherSettings'));
// Operations (Oct 21 2026): the Push to Cubby switch, OFF by default.
const OpsSettingsPanel = lazy(() => import('../operations/OpsSettings'));
const DevTestersPanel = lazy(() => import('../components/settings/DevTestersPanel'));
// Cubby tasks in Nexus Tasks (Neil, Oct 30 2026): the switches and the facility -> project map.
const CubbyTasksSettingsPanel = lazy(() => import('../operations/CubbyTasksSettings'));
// Who sees which facilities and tenant details in Operations (Neil, 11/17/2026).
const OpsAccessSettingsPanel = lazy(() => import('../operations/OpsAccessSettings'));
// One Place (Neil, 12/05/2026): which property each Cubby facility, work site and deal is.
const PropertyConnectionsPanel = lazy(() => import('../asset/settings/PropertyConnections'));
// Marketing (Neil, 12/04/2026): location groups by department, and the Google
// connections the Marketing pages no longer show once they work.
const LocationGroupsSettingsPanel = lazy(() => import('../marketing/settings/LocationGroupsSettings'));
const MarketingConnectionsPanel = lazy(() => import('../marketing/settings/MarketingConnectionsSettings'));
// Performance (Oct 27 2026): the goal and 1:1 reminders, layered per company.
const PerformanceReminderSettings = lazy(() => import('../performance/PerformanceSettings').then(m => ({ default: m.PerformanceReminderSettings })));
const PerformanceKudosSettings = lazy(() => import('../performance/PerformanceSettings').then(m => ({ default: m.PerformanceKudosSettings })));
const PerformanceKudosChatSettings = lazy(() => import('../performance/PerformanceSettings').then(m => ({ default: m.PerformanceKudosChatSettings })));
const ScorecardSettings = lazy(() => import('../performance/Scorecards'));
const BonusPlanSettings = lazy(() => import('../performance/BonusPlans'));
// Workflows (Oct 28 2026): the switches, ceilings, digest and pause - layered per company.
const WorkflowsSettingsPanel = lazy(() => import('../workflows/WorkflowsSettings').then(m => ({ default: m.WorkflowsSettings })));
// Holiday Policies (Oct 29 2026): the org face of the company holiday calendars.
const HolidayPoliciesPanel = lazy(() => import('../holidays/HolidayPoliciesPanel'));
// Audit Logs (Sep 11) - same tab-beside-Roles-&-Access treatment. The old
// header AdminPanel drawer that used to render this is gone. Since Oct 20 the
// tab is the unified Audit Log (components/audit/AuditLog.jsx): every module,
// Act As, and each change's before -> after; the tab key stays 'audit'.
const AuditLogs = lazy(() => import('../components/audit/AuditLog'));
// TaskNotifySettings needs TasksContext (task lookups for its delivery log's
// "open task" link) - wrapped in its own TasksProvider here, same trick
// Support.jsx uses for its Tasks-borrowed composers, since Admin has no
// TasksProvider ancestor of its own.
const TaskNotifySettingsWrapped = lazy(async () => {
  const [{ TasksProvider }, { default: TaskNotifySettings }] = await Promise.all([
    import('../tasks/TasksContext'),
    import('../tasks/TaskNotifySettings'),
  ]);
  return { default: (props) => <TasksProvider><TaskNotifySettings {...props} /></TasksProvider> };
});

const ModalFallback = ModalLoading;

function SectionFallback() {
  return <SkeletonBlocks count={2} height={44} borderRadius={10} />;
}

// ── Subjects + setting groups ────────────────────────────────────────────────
// One place for every subject's and group's title, description, scope and
// search keywords, so the rail, the filter, the scope chips and the groups
// themselves can never disagree about what a setting is called.
//
// faces: which scopes a subject has something to show for - 'org' (only at
// "Every company"), 'company' (only with a company picked), 'both'.
// desc is one line (Oct 25): each group card says the rest.
const SUBJECTS = [
  { key: 'companies', section: 'org', wide: true,  label: 'Companies',           Icon: Building2, faces: 'both',
    desc: 'Each legal entity: its profile, managers, departments and holiday calendar.' },
  { key: 'locations', section: 'org', wide: true,  label: 'Locations',           Icon: MapPinned, faces: 'both',
    desc: 'Where people punch in, and each location\'s geofence.' },
  { key: 'access', section: 'org', wide: true,     label: 'People & Access',     Icon: Shield, faces: 'both',
    desc: 'Who can open which module, access groups and roles.' },
  { key: 'security', section: 'org',   label: 'Security',            Icon: ShieldCheck, faces: 'org',
    desc: 'How people sign in, how long sessions last and the policy everyone accepts.' },
  { key: 'branding', section: 'org',   label: 'Branding & Email',    Icon: Palette, faces: 'both',
    desc: 'The brand color, how emails look, signatures and letterheads.' },
  { key: 'emails', section: 'comms',     label: 'Emails & Reminders',  Icon: Mail, faces: 'org',
    desc: 'Every scheduled email and how early reminders go out.' },
  { key: 'tickets', section: 'comms', wide: true,    label: 'Tickets',             Icon: Headset, faces: 'both',
    desc: 'Where tickets go, who works them and how fast.' },
  // Time Clock pay rules (Charmi, Sep 30): moved off the timecard's Options popover.
  { key: 'pay', section: 'work',        label: 'Time & Pay',          Icon: Clock, faces: 'both',
    desc: 'The rules every time sheet and payroll run follow.' },
  // Time Off & Leave (Neil, 11/02/2026): the leave groups out of Time & Pay and
  // the Holiday Policies out of Companies. `order` sets the groups' order on
  // the page without moving them in GROUPS.
  { key: 'leave', section: 'work',      label: 'Time Off & Leave',    Icon: CalendarOff, faces: 'both',
    desc: 'Leave policies, time off reasons and approval, time off in Outlook, the leave year end and holidays.',
    order: ['leave-policies', 'california-vacation', 'time-off-reasons', 'timeoff-approval', 'timeoff-outlook', 'leave-year-end', 'holiday-policies'] },
  { key: 'analytics', section: 'work',  label: 'Workforce Analytics', Icon: MonitorDot, faces: 'both',
    desc: 'App ratings, the location trail and what each company captures.' },
  { key: 'shifts', section: 'work',     label: 'Shifts & Scheduling', Icon: CalendarClock, faces: 'both',
    desc: 'What staff may request and see, attendance, overtime, rules and sharing.' },
  { key: 'hiring', section: 'work',     label: 'Hiring & Onboarding', Icon: UserPlus, faces: 'both',
    desc: 'Hiring documents, interview questions, onboarding checklists and probation.' },
  { key: 'items', section: 'ops',      label: 'Items & Equipment',   Icon: Package, faces: 'org',
    desc: 'The catalog options used when adding items.' },
  { key: 'operations', section: 'ops', label: 'Operations',          Icon: Warehouse, faces: 'org',
    desc: 'How the storage facilities screens work with Cubby.' },
  // Accounting (Neil, 12/21/2026): what the Loans screen prices a refinance at.
  { key: 'accounting', section: 'ops', label: 'Accounting',          Icon: Landmark, faces: 'org',
    desc: 'The spread Accounting > Loans uses to price a loan coming due.' },
  // Construction (Neil, 12/29/2026): what a change order may come to before someone else approves it.
  { key: 'construction', section: 'ops', label: 'Construction',      Icon: HardHat, faces: 'both',
    desc: 'How large a change order may be before a second person approves it.' },
  // Performance (Oct 27 2026): goals and 1:1s - Workday > Performance.
  { key: 'performance', section: 'work', label: 'Performance',         Icon: Target, faces: 'both',
    desc: 'Goal and 1:1 reminders, the review rating scale and the company values.' },
  // Workflows (Oct 28 2026): the one cross-module automation engine.
  { key: 'workflows', section: 'ops', label: 'Workflows',           Icon: Workflow, faces: 'both',
    desc: 'Automations across every module: the switches, the ceilings and the owner digest.' },
  // Notes & Boards (Neil, 11/08/2026): what the boards may do for everyone.
  { key: 'notes', section: 'ops', label: 'Notes & Boards',        Icon: BoardIcon, faces: 'org',
    desc: 'What the whiteboards in Notes may do for everyone.' },
  // Connections (Neil, 12/04/2026): outside services once they are connected -
  // a module page shows one only while it is not. A person's own connection
  // (Egnyte) is in My Profile > Connections.
  { key: 'connections', section: 'org', label: 'Connections',       Icon: Link2, faces: 'org',
    desc: 'The outside services Nexus is connected to, and when each last synced.' },
  { key: 'marketing', section: 'ops', label: 'Marketing',           Icon: Megaphone, faces: 'org',
    desc: 'Which locations each department sees in Marketing.' },
];
const SUBJECT_KEYS = new Set(SUBJECTS.map(s => s.key));
// The rail's four sections (Oct 25). `wide` subjects (whole screens: the
// company pages, the Location Library, People & Access, the Ticket Manager)
// use the full width; the rest read in a column (Pranshu, Sep 9: the big
// embedded panels must not be squeezed).
const SUBJECT_SECTIONS = [
  { key: 'org', label: 'Organization' },
  { key: 'comms', label: 'Communication' },
  { key: 'work', label: 'Workforce' },
  { key: 'ops', label: 'Operations' },
];
// The Global Settings categories (Sep 26 - Oct 22) and what each became, so
// every 'global-<category>' link, bookmark and bell still lands.
const LEGACY_SUBJECTS = {
  organization: 'companies', notifications: 'emails', access: 'access', items: 'items',
  security: 'security', branding: 'branding', timeclock: 'pay', hiring: 'hiring',
  shifts: 'shifts', operations: 'operations',
  'service-desk': 'tickets', tasks: 'emails', communications: 'emails',
};

// scope: 'org' = one value for all of Nexus; 'company' = one per company;
// 'layered' = an organization default a company may override.
// needs: who may open the group - what its save route demands, declared once
// here so the shell shows nothing the server would refuse (see mayOpen).
// face: which scope the group shows under ('org' = Every company, 'company'
// = with a company picked, 'both' = either - the panel takes the company
// from the scope). A company-only group asked for at "Every company"
// renders as a company picker.
const GROUPS = [
  // Companies
  { id: 'company-list', subject: 'companies', face: 'org', scope: 'org', icon: Building2, title: 'Companies',
    needs: { role: 'administrator', grant: ['hr', 'editor'], people: true, anyScope: true },
    sub: 'Every legal entity, and the group manager above them all. Open a company to set its profile, departments and holiday calendar.',
    keywords: 'company companies legal entity add company group manager escalation list' },
  { id: 'company-profile', subject: 'companies', face: 'company', scope: 'company', icon: Building2, title: 'Company',
    needs: { role: 'administrator', grant: ['hr', 'editor'], people: true },
    sub: 'Profile and logo, managers and HR contact, contractor invoice recipients, email domains, departments and their heads, and the holiday calendar.',
    keywords: 'company profile legal name country tax id ein gstin signatory manager hr contact invoice recipients address phone logo social links email domains notes departments department head holiday calendar holidays weather calls rain' },
  // One Place (Neil, 12/05/2026): a property carries its connections; this is
  // where a person confirms them. The picks are Asset Management row saves, so
  // the group opens for whoever may edit assets (the routes ask for the same).
  { id: 'property-connections', subject: 'companies', face: 'org', scope: 'org', icon: Building2, title: 'Property Connections', flush: true,
    needs: { role: 'administrator', grant: ['property-asset', 'editor'] },
    sub: 'Which property each Cubby facility, work site and investor deal is. Nexus suggests a match; nothing connects until you confirm it. Every module then reads the same answer.',
    keywords: 'property properties connections connect cubby facility facilities work site work sites location investor deal ledger entity company asset management match confirm one place link' },
  // Holiday policies (Neil, Oct 29 2026): named holiday sets applied to one or
  // more companies; each company's Holiday Calendar can skip or change one.
  { id: 'holiday-policies', subject: 'leave', face: 'org', scope: 'org', icon: CalendarDays, title: 'Holiday Policies',
    needs: { role: 'administrator', grant: ['hr', 'editor'], people: true, anyScope: true },
    sub: 'Named sets of holidays and how weekend holidays are observed, applied to one or more companies. A company can skip or change any holiday for itself.',
    keywords: 'holidays holiday policy calendar federal presidents day independence day weekend observed india gazetted restricted diwali apply companies time off days off leave' },
  // Locations
  { id: 'work-sites', subject: 'locations', face: 'org', scope: 'org', icon: MapPinned, title: 'Location Library',
    needs: { role: 'administrator', grant: ['hr', 'editor'], people: true, anyScope: true },
    sub: 'Every location employees can punch in at, with its geofence. Pick the companies that use each one right here, or with a company picked.',
    keywords: 'geofence location address time clock punch map work site' },
  { id: 'company-sites', subject: 'locations', face: 'company', scope: 'company', icon: MapPinned, title: 'Locations',
    needs: { role: 'administrator', grant: ['hr', 'editor'], people: true },
    sub: 'The locations this company\'s people punch in at, picked from the library.',
    keywords: 'company locations work sites geofence punch' },
  // People & Access
  // Rendered whole (not in a card): it is a full screen of its own.
  { id: 'access', subject: 'access', face: 'org', scope: 'org', icon: Shield, title: 'People & Access Groups',
    needs: { role: 'administrator' },
    sub: 'Each person\'s effective access, access groups that add modules on top of a job role, the roles shared by every company, and the full access matrix.',
    keywords: 'roles permissions people groups modules grant level viewer editor owner matrix audit walls shared roles' },
  { id: 'company-roles', subject: 'access', face: 'company', scope: 'company', icon: Shield, title: 'Roles',
    needs: { role: 'administrator' },
    sub: 'This company\'s job roles, grouped by department, with what each one opens and the checklist steps it adds.',
    keywords: 'job roles company roles department access checklists' },
  // More Details (Neil, Oct 27 2026): HR's own fields on employee records -
  // every company's at Every company, a company's own with it picked.
  { id: 'employee-custom-fields', subject: 'access', face: 'both', scope: 'org', icon: ListChecks, title: 'More Details Fields', flush: true,
    needs: { role: 'administrator', grant: ['hr', 'editor'], people: true },
    sub: 'Extra fields on employee records - text, number, date, dropdown or checkbox - and who sees each: HR only, or the employee too. Archiving hides a field and keeps its values.',
    keywords: 'custom fields more details employee record extra field dropdown checkbox hr only employee can see employee can edit required archive merge variable documents' },
  // Dev Testers (Sagar, 12/22/2026, dev_guard.py): the dev site only - who
  // dev may email, message and push to. Not Dev Access (who may sign in).
  { id: 'dev-testers', subject: 'access', face: 'org', scope: 'org', icon: FlaskConical, title: 'Dev Testers',
    needs: { role: 'administrator', devSite: true },
    sub: 'The people the dev site may send email, Teams messages and phone alerts to. Everyone else is left off, and what dev would have sent them is listed below. Not the same as Dev Access, which decides who can sign in to dev.',
    keywords: 'dev testers dev site test email teams push alerts would have sent held back sandbox' },
  // Security
  { id: 'sign-in-sessions', subject: 'security', face: 'org', scope: 'org', icon: ShieldCheck, title: 'Sign-In & Sessions',
    needs: { role: 'administrator' },
    sub: 'How long web, Act As and Passwords sessions last, the screen lock, and guest sign-in codes.',
    keywords: 'screen lock pin lockout away desk session timeout idle act as vault unlock guest partner code lockout invite security' },
  { id: 'signin-policy', subject: 'security', face: 'org', scope: 'org', icon: FileCheck, title: 'Sign-In Policy',
    // A Super Administrator publishes (Neil, 01/01/2027); an Administrator reads it and who has not accepted.
    needs: { role: 'administrator' },
    sub: 'The company policies and monitoring disclosure everyone accepts at sign-in, and who has not accepted the current version.',
    keywords: 'policy terms monitoring disclosure acknowledgment accept consent version publish report' },
  // Branding & Email
  { id: 'brand-color', subject: 'branding', face: 'org', scope: 'org', icon: Palette, title: 'Brand Color',
    needs: { role: 'administrator', orgWide: true },
    sub: 'The accent color used across Nexus and on the sign-in screen.',
    keywords: 'accent theme green blue login color navigation motion sidebar lively' },
  { id: 'email-appearance', subject: 'branding', face: 'org', scope: 'org', icon: Mail, title: 'Email Appearance',
    needs: { role: 'administrator', orgWide: true },
    sub: 'One logo, accent color and footer for every email Nexus sends: tasks, tickets, Nexus Sign, invitations and welcome emails.',
    keywords: 'mail email template logo header footer accent color address preview notifications' },
  { id: 'letterheads', subject: 'branding', face: 'org', scope: 'org', icon: FileText, title: 'Letterheads',
    needs: { role: 'administrator' },
    sub: 'The letterheads documents and letters print on, and which one is the default.',
    keywords: 'letterhead logo address default documents templates print' },
  { id: 'email-signature', subject: 'branding', face: 'both', scope: 'company', icon: Signature, title: 'Email Signature',
    needs: { role: 'administrator', grant: ['hr', 'editor'], people: true },
    sub: 'Choose each company\'s signature template and set custom signatures for specific addresses. Names, titles and contact details come from each employee\'s directory record, and employees choose their own sign-off in Profile.',
    keywords: 'mail template sign-off logo sender override shared inbox branding' },
  // Emails & Reminders
  { id: 'task-notifications', subject: 'emails', face: 'org', scope: 'org', icon: Bell, title: 'Task Notifications',
    needs: { role: 'manager' },
    sub: 'The mailbox task emails come from, due-date reminders, how updates are batched into one email, and how email replies are posted.',
    keywords: 'mail email mailbox reminders overdue batch replies delivery log tasks notifications' },
  { id: 'daily-briefing', subject: 'emails', face: 'org', scope: 'org', icon: Mail, title: 'Daily Briefing',
    needs: { role: 'administrator' },
    sub: 'A daily summary email for each employee. Send it to everyone, or to a few test recipients first.',
    keywords: 'mail digest summary email morning test recipients' },
  { id: 'weekly-digest', subject: 'emails', face: 'org', scope: 'org', icon: Mail, title: 'Weekly Briefing',
    needs: { role: 'administrator' },
    sub: "A Monday email with each employee's week - overdue tasks, what is due, who is off and the holidays. When the Daily Briefing is on in the same mode, it is that day's Daily Briefing: one email, not two. Send it to everyone, or to a few test recipients first.",
    keywords: 'mail weekly briefing digest summary email overdue tasks due dates extend monday shift test recipients' },
  { id: 'workforce-scorecard', subject: 'emails', face: 'org', scope: 'org', icon: Mail, title: 'Workforce Scorecard',
    needs: { role: 'administrator' },
    sub: 'A weekly email to managers scoring each hourly person\'s punched hours against their expected hours (US 8h, India 9h, or their shift) - who worked, who was short, who was absent.',
    keywords: 'mail workforce analytics scorecard attendance hours expected worked absent late weekly manager email shift standard day india hourly test recipients' },
  { id: 'hr-reminders', subject: 'emails', face: 'org', scope: 'org', icon: CalendarClock, title: 'HR & Compliance Reminders',
    needs: { role: 'administrator', grant: ['hr', 'full'] },
    sub: 'Choose how many days ahead HR is warned about visa and right-to-work expiry, contract ends, new starters, expiring documents, unsigned signature requests, and someone becoming eligible for vacation, the 401(k) or health insurance.',
    keywords: 'mail hr people visa right to work immigration expiry expiring contract end new starter onboarding document compliance e-sign signature chase nudge reminder days before alerts timing bell benefits eligible eligibility vacation accrual 401k 401(k) retirement health insurance quickbooks' },
  { id: 'equipment-reminders', subject: 'emails', face: 'org', scope: 'org', icon: CalendarClock, title: 'Equipment Reminders',
    needs: { role: 'administrator', grant: ['inventory', 'full'] },
    sub: 'Chase items that are checked out past their due date, and choose how early asset managers are warned about warranties, inspections, registration, insurance and service.',
    keywords: 'mail items inventory checkout overdue return late borrower asset property vehicle equipment warranty inspection registration insurance service manager reminder days before alerts timing bell' },
  { id: 'kb-reminders', subject: 'emails', face: 'org', scope: 'org', icon: CalendarClock, title: 'Training Reminders',
    needs: { role: 'administrator', grant: ['sop', 'full'] },
    sub: 'Turn the Knowledge Base training reminders, policy-signing reminders and Monday digests on or off, or keep them in the notification bell without an email.',
    keywords: 'mail knowledge base kb sop training course policy sign acknowledge overdue due reminder digest manager owner email bell off' },
  // Tickets - one group, seven tabs (Pranshu, Sep 26: routing, ticket email
  // and SLAs are one subject to an admin). Its first tab loads the desk's
  // settings (require_ticket_supervisor + the manager tier), so it opens for a
  // desk supervisor (11/02/2026).
  { id: 'service-desk', subject: 'tickets', face: 'both', scope: 'org', icon: Headset, title: 'Ticket Manager',
    needs: { role: 'manager', desk: 'supervisor' },
    sub: 'Everything about tickets: who receives and escalates them, which events send email, and the response targets and ticket types requesters choose from.',
    keywords: 'tickets agents routing queue departments escalation notifications email mailbox cc reply-to auto-close delivery log sla priority hours response types intake questions fields help topics what do you need help with saved replies canned responses default assignee auto assign ai summary suggested help topic' },
  // PUT /ticket-property/rules: a Super Administrator (every company shares the rules, Neil, 11/02/2026).
  { id: 'ticket-property-rules', subject: 'tickets', face: 'org', scope: 'org', icon: MapPinned, title: 'Property Rules',
    needs: { role: 'administrator', orgWide: true },
    sub: 'Which tickets must name the property they are about, by service area and by help topic.',
    keywords: 'property tickets required service area help topic facility unit link suggest' },
  // Time & Pay
  { id: 'timeclock-policy', subject: 'pay', face: 'both', scope: 'layered', icon: CalendarClock, title: 'Pay Rules', flush: true,
    needs: { role: 'administrator', tenant: true },
    sub: 'Punch rounding (off by default), the auto-lunch deduction and California paid rest breaks - the default for every time sheet, and each company\'s own.',
    keywords: 'time clock punch rounding nearest minutes swipeclock auto lunch deduction meal break paid rest break california time sheet hours overtime' },
  // PUT /timeclock/payroll/approval-due: the pay rules' gate (require_administrator + _require_company_manage).
  { id: 'timesheet-approval-due', subject: 'pay', face: 'both', scope: 'layered', icon: CalendarClock, title: 'Time Sheet Approval Due', flush: true,
    needs: { role: 'administrator', tenant: true },
    sub: 'How many days after a pay period ends its time sheet must be approved, and by what time - the default for every company, and each company\'s own.',
    keywords: 'time sheet timesheet approval approve deadline due overdue days after period ends time of day manager reminder bell payroll' },
  { id: 'payroll-export-codes', subject: 'pay', face: 'both', scope: 'company', icon: FileText, title: 'Payroll Export Codes',
    needs: { role: 'administrator' },
    sub: 'The payroll item name each pay class carries in the QuickBooks IIF and the Intacct payroll memo, and the QuickBooks company name, per company.',
    keywords: 'payroll export codes earnings codes payroll items quickbooks iif intacct memo company name pay class overtime double time regular sick vacation' },
  { id: 'pay-premiums', subject: 'pay', face: 'both', scope: 'company', icon: Clock, title: 'Shift Differentials & Call-Back Pay',
    needs: { role: 'administrator' },
    sub: 'Extra pay per hour at night, on weekends or at certain sites, and a minimum paid time when someone is called back - per company, off by default.',
    keywords: 'shift differential night weekend site premium call-back callback minimum paid hours hourly' },
  // India Contractor Work Hours and Extra Time Policy (Neil, Oct 27 2026).
  { id: 'india-contractor-policy', subject: 'pay', face: 'both', scope: 'layered', icon: CalendarClock, title: 'India Contractor Policy', flush: true,
    needs: { role: 'administrator', tenant: true },
    sub: 'How contractors on monthly pay in India are paid: credits by hours worked, the month-end reconciliation and Extra Time at 1.35x - per company, with the month it starts from.',
    keywords: 'india contractor policy extra time 1.35 reconciliation pool half day full day credit weekend pay monthly fee fixed salary policy starts november' },
  { id: 'payroll-readiness', subject: 'pay', face: 'both', scope: 'layered', icon: ClipboardList, title: 'Payroll Readiness', flush: true,
    needs: { role: 'administrator', grant: ['hr', 'editor'], people: true },
    sub: 'What counts as a big change or an unusual week when checking who is ready for payroll - a default, and each company\'s own.',
    keywords: 'payroll readiness thresholds percent hours big change unusual week export check flags overtime' },
  { id: 'ca-min-wage', subject: 'pay', face: 'org', scope: 'org', icon: Clock, title: 'California Minimum Wage',
    needs: { role: 'administrator', grant: ['hr', 'full'], people: true },
    sub: 'The state minimum wage the California review checks pay rates against; it also prices the split-shift premium.',
    keywords: 'california minimum wage ca review split shift premium pay rate' },
  // Time Off & Leave (11/02/2026) - these four stay here in the list; the
  // subject's `order` sets where each shows.
  { id: 'leave-policies', subject: 'leave', face: 'org', scope: 'org', icon: CalendarClock, title: 'Leave Policies',
    needs: { role: 'administrator', grant: ['hr', 'full'], people: true },
    sub: 'The vacation and sick policies people are assigned - hours earned per hour worked, caps and carry-over.',
    keywords: 'leave policies vacation sick accrual balance hours earned per hour start date cutover pto paid time off carry over time off' },
  { id: 'california-vacation', subject: 'leave', face: 'org', scope: 'org', icon: CalendarClock, title: 'California Vacation', flush: true,
    needs: { role: 'administrator', grant: ['hr', 'full'], people: true },
    sub: 'Vacation for California employees on a 40-hour schedule: hours earned by years of service, the limit where earning stops, and the warning before it.',
    keywords: 'california vacation accrual cap limit warning waiver exempt years of service hours a year 2027 pto time off leave' },
  { id: 'time-off-reasons', subject: 'leave', face: 'both', scope: 'layered', icon: CalendarClock, title: 'Time Off Reasons',
    needs: { role: 'manager', grant: ['hr', 'editor'], people: true, tenant: true },
    sub: 'The reasons staff can pick when requesting time off, beyond the built-in Vacation, Sick, Personal, Unpaid, 1/2 Day and Other.',
    keywords: 'time off reasons request jury duty bereavement custom pto vacation sick personal unpaid half day leave' },
  { id: 'leave-year-end', subject: 'leave', face: 'both', scope: 'layered', icon: CalendarClock, title: 'Leave Year-End', flush: true,
    needs: { role: 'administrator', grant: ['hr', 'full'], people: true, tenant: true },
    sub: 'What happens to unused vacation and sick time when the leave year ends - Use It Or Lose It by default, or carry everything or up to a cap. California vacation never expires (required by law).',
    keywords: 'leave year end carry over carryover rollover cap use it or lose it expire forfeit vacation sick pto anniversary calendar california labor code 227.3' },
  { id: 'timeoff-approval', subject: 'leave', face: 'both', scope: 'layered', icon: CalendarClock, title: 'Time Off Approval', flush: true,
    needs: { role: 'administrator', grant: ['hr', 'full'], people: true, tenant: true },
    sub: 'Whether a time off request needs HR\'s approval after the manager\'s - per company, off by default.',
    keywords: 'time off approval second approval by hr two level manager leave request awaiting hr pto vacation sick' },
  // Time Off in Outlook (Neil, 12/05/2026): off until a company turns it on.
  { id: 'timeoff-outlook', subject: 'leave', face: 'both', scope: 'layered', icon: CalendarClock, title: 'Time Off in Outlook', flush: true,
    needs: { role: 'administrator', grant: ['hr', 'full'], people: true, tenant: true },
    sub: 'Whether approved time off shows on the person\'s Outlook calendar as Out of Office - per company, off until turned on.',
    keywords: 'time off outlook calendar out of office oof teams microsoft 365 status away leave vacation sick pto approved event' },
  { id: 'intacct-nightly', subject: 'pay', face: 'both', scope: 'company', icon: FileText, title: 'Intacct Nightly Sync',
    needs: { role: 'administrator', grant: ['hr', 'editor'], people: true },
    sub: 'Which companies have their employee codes filled in from Intacct once a night, and how the last run went.',
    keywords: 'intacct employee codes nightly sync automatic payroll' },
  // Workforce Analytics
  { id: 'app-ratings', subject: 'analytics', face: 'org', scope: 'org', icon: MonitorDot, title: 'App & Website Ratings',
    // Workforce Analytics' own (Neil, 10/29/2026): the full Employee Tracking
    // grant, as /timeclock/ratings now demands - no longer any manager or HR editor.
    // The organization's rating is every company's (01/01/2027): company-wide access only.
    needs: { role: 'administrator', grant: ['employee-tracking', 'full'], wide: true },
    sub: 'Every application and website seen on company computers, rated productive, neutral or unproductive - the split the Workforce Analytics dashboard shows.',
    keywords: 'apps websites ratings productive neutral unproductive workforce analytics activity' },
  // Moved out of Shift Settings (Oct 25): Workforce Analytics grant holders see the trail (Oct 29 2026);
  // the switch saves with the shift settings, so it opens as they do (11/02/2026).
  { id: 'location-trail', subject: 'analytics', face: 'both', scope: 'layered', icon: MapPinned, title: 'Location Trail', part: 'trail', flush: true,
    needs: { role: 'manager', tenant: true },
    sub: 'Share each person\'s location while they are clocked in, for Workforce Analytics grant holders. Off unless turned on.',
    keywords: 'location trail gps clocked in live position map workforce analytics privacy shifts' },
  { id: 'company-policy', subject: 'analytics', face: 'company', scope: 'company', icon: MonitorDot, title: 'Workforce Analytics Policy',
    needs: { role: 'administrator', grant: ['employee-tracking', 'full'] },
    sub: 'Whether work on company computers is captured for this company, how often, and what is tracked.',
    keywords: 'workforce analytics monitoring policy capture screenshots interval tracking employee tracking' },
  // Shifts & Scheduling
  // The shift settings are one record shown as several groups (Oct 25: one
  // long card was hard to scan); `part` is the slice ShiftSettingsPanel
  // shows. 'shift-settings' keeps its id so old links still land. They open
  // as PUT /shift-requests/settings saves (11/02/2026): require_shift_manage
  // (the manager tier and up - a People grant below it does not pass) and
  // the company wall (`tenant`).
  { id: 'shift-settings', subject: 'shifts', face: 'both', scope: 'layered', icon: CalendarClock, title: 'Schedule Basics', part: 'basics', flush: true,
    needs: { role: 'manager', tenant: true },
    sub: 'The team time zone, the day each schedule week starts on, and the grace before a start counts as late.',
    keywords: 'shifts schedule shift settings time zone week start sunday monday default grace late' },
  { id: 'shift-requests', subject: 'shifts', face: 'both', scope: 'layered', icon: Users, title: 'Requests & Visibility', part: 'requests', flush: true,
    needs: { role: 'manager', tenant: true },
    sub: 'What staff may request - open shifts, swaps, offers, time off, releasing a shift - and what they see of their teammates.',
    keywords: 'shifts requests swap offer open shift time off release pool across teams visibility teammates notes reasons' },
  { id: 'shift-attendance', subject: 'shifts', face: 'both', scope: 'layered', icon: Clock, title: 'Attendance',
    needs: { role: 'manager', tenant: true },
    part: 'attendance', flush: true, sub: 'No-show and left-early alerts, escalating unapproved time sheets, and the break and meal reminders.',
    keywords: 'attendance no-show no show left early escalate unapproved time sheets break reminder meal reminder california usual hours' },
  { id: 'shift-overtime-alerts', subject: 'shifts', face: 'both', scope: 'layered', icon: Bell, title: 'Overtime Alerts', part: 'overtime', flush: true,
    needs: { role: 'manager', tenant: true },
    sub: 'Warn managers before someone who is clocked in reaches daily or weekly overtime.',
    keywords: 'overtime alerts warning daily weekly managers clocked in' },
  { id: 'shift-rules', subject: 'shifts', face: 'both', scope: 'layered', icon: ListChecks, title: 'Rules', part: 'rules', flush: true,
    needs: { role: 'manager', tenant: true },
    sub: 'Rest between shifts, days in a row, overtime and weekly hours - warnings on the schedule, never blocks - and the reason to share past them.',
    keywords: 'shift rules rest days in a row daily overtime weekly overtime most hours week warnings share publish reason' },
  { id: 'shift-sharing', subject: 'shifts', face: 'both', scope: 'layered', icon: CalendarClock, title: 'Sharing', part: 'sharing', flush: true,
    needs: { role: 'manager', tenant: true },
    sub: 'Shared shifts on people\'s Outlook calendars, and asking people to confirm a shared schedule.',
    keywords: 'sharing outlook calendar free busy confirm schedule share' },
  // Weekly labor budget (Neil, 11/02/2026): HR++ only (hr_access.is_hr_for_company) - never the manager tier's own.
  { id: 'shift-labor-budget', subject: 'shifts', face: 'both', scope: 'layered', icon: CalendarClock, title: 'Labor Budget', part: 'labor', flush: true,
    needs: { role: 'manager', tenant: true, hrPlus: true },
    sub: 'The scheduled hours and labor cost a week should stay within, shown on the shift planner to HR and administrators only.',
    keywords: 'labor budget weekly hours amount cost planner scheduled hr' },
  { id: 'shift-types', subject: 'shifts', face: 'both', scope: 'layered', icon: Clock, title: 'Shift Types',
    needs: { role: 'manager', tenant: true },
    sub: 'The reusable shifts managers place with one click - name, code, color, times, time zone and days. A person\'s usual hours are one of these.',
    keywords: 'shifts presets shift type code color times usual hours grace break time zone days' },
  { id: 'shift-groups', subject: 'shifts', face: 'both', scope: 'layered', icon: Users, title: 'Groups',
    needs: { role: 'manager', tenant: true },
    sub: 'Who is scheduled together, the order they appear in, who may build each group\'s schedule, and the Teams chat its BOD / EOD messages go to.',
    keywords: 'shifts groups teams members schedulers order teams chat bod eod' },
  { id: 'shift-weather', subject: 'shifts', face: 'both', scope: 'company', icon: CloudRain, title: 'Weather Alerts',
    needs: { role: 'manager', teamWide: true },
    sub: 'Which companies the weather watch runs for, what counts as major rain, quiet hours, and the heads-up line in Teams. Nexus advises; a manager makes the weather call.',
    keywords: 'weather rain forecast alerts advisory storm thunderstorm warning nws quiet hours deciders weather call' },
  // Hiring & Onboarding
  // Neil, 12/08/2026: "built properly, but not yet set up" - what hiring still needs, first.
  { id: 'hiring-setup', subject: 'hiring', face: 'org', scope: 'org', icon: ListChecks, title: 'Hiring Setup',
    needs: { role: 'administrator', grant: ['hr', 'editor'], people: true },
    sub: 'What hiring needs and does not have yet: a department head for each role\'s department, an offer letter for each company that is hiring, and an interview questionnaire for each role.',
    keywords: 'hiring setup check missing department head final call offer letter questionnaire ready not set up' },
  { id: 'hiring-documents', subject: 'hiring', face: 'both', scope: 'company', icon: FileText, title: 'Hiring Documents',
    needs: { role: 'administrator', grant: ['hr', 'editor'], people: true },
    sub: 'Offer letters, hiring packets, promotion letters and separation packages: which documents each company sends, for which roles and kind of hire, who signs, and Ready To Send. The same setup opens from Documents > Hiring Documents.',
    keywords: 'packets offer letter hiring packet promotion separation nda confidentiality agreement documents signers' },
  { id: 'interview-questionnaires', subject: 'hiring', face: 'org', scope: 'org', icon: ClipboardList, title: 'Interview Questionnaires',
    needs: { role: 'administrator', grant: ['hr', 'editor'], people: true },
    sub: 'The questions asked in each role\'s interview - the Interview Room shows them to the interviewer.',
    keywords: 'questions interview questionnaire role character competence availability' },
  // Neil, Oct 19: "copy from company or have a common library".
  { id: 'checklist-library', subject: 'hiring', face: 'org', scope: 'layered', icon: ListChecks, title: 'Checklist Library',
    needs: { role: 'administrator', grant: ['hr', 'editor'], people: true },
    sub: 'The steps every new onboarding, promotion, offboarding and leave checklist starts with, whatever the role, and who does each step (the head and backup of the HR, IT and Accounting departments). Each company adds its own with the company picked, and each role its own (People & Access > the company > Roles > a role > Checklists).',
    keywords: 'checklist onboarding promotion offboarding leave steps template library owners copy standardize' },
  { id: 'probation', subject: 'hiring', face: 'both', scope: 'layered', icon: CalendarClock, title: 'Probation', flush: true,
    needs: { role: 'administrator', grant: ['hr', 'editor'], people: true },
    sub: 'How long new hires are on probation, when the manager and the HR contact are reminded before it ends, and the confirmation and extension letters the employee signs.',
    keywords: 'probation length months reminder confirmation extension letter end employment new hire trial period' },
  { id: 'documents-wanted', subject: 'hiring', face: 'org', scope: 'org', icon: Upload, title: 'Documents We Need From Them', flush: true,
    needs: { role: 'administrator', grant: ['hr', 'editor'], people: true },
    sub: 'The ID and bank papers a new hire uploads before signing their hiring packet, one list per country. Make An Offer starts from it and can change it for that person.',
    keywords: 'documents upload required optional id driver license social security pan aadhaar voided check bank proof new hire country' },
  { id: 'employee-handbook', subject: 'hiring', face: 'org', scope: 'org', icon: FileText, title: 'Employee Handbook', flush: true,
    needs: { role: 'administrator', grant: ['hr', 'editor'], people: true },
    sub: 'The handbook California employees read and sign in Nexus, and the Egnyte folder they open from Workday > My Documents. Contractors, and employees in any other state or country, never see either.',
    keywords: 'employee handbook california link folder my documents workday policy manual egnyte sign signature acknowledge who signed' },
  { id: 'offboard-handover', subject: 'hiring', face: 'org', scope: 'org', icon: Users, title: 'Offboarding Handover', flush: true,
    needs: { role: 'administrator', grant: ['hr', 'editor'], people: true },
    sub: 'Who takes over a leaver\'s open tasks when the Offboard form names nobody and they have no supervisor.',
    keywords: 'offboarding offboard handover hand over leaver tasks work fallback backstop supervisor reassign' },
  { id: 'company-checklists', subject: 'hiring', face: 'company', scope: 'company', icon: ListChecks, title: 'Checklists',
    needs: { role: 'administrator', grant: ['hr', 'editor'], people: true },
    sub: 'This company\'s baseline steps, which departments own steps, and the steps its onboarding, promotion, offboarding and leave checklists add, role by role.',
    keywords: 'company checklists baseline onboarding promotion offboarding leave steps departments owners roles missing' },
  // Headcount Requests (Neil, Oct 30 2026): off for every company until it
  // turns them on - most small and midsize companies do not need them.
  { id: 'headcount-requests', subject: 'hiring', face: 'both', scope: 'company', icon: UserPlus, title: 'Headcount Requests', flush: true,
    // What PUT /hiring/headcount/settings demands: HR++ (is_hr_approver) -
    // switching it off takes waiting requests from their approvers.
    needs: { role: 'administrator', grant: ['hr', 'full'], people: true },
    sub: 'Managers ask to hire and the department line and HR approve, before there is a candidate. Off for every company until it is turned on here; while off, HR starts job openings directly.',
    keywords: 'headcount request hire approval new role opening requisition team department switch off on' },
  // HR letters (Neil, Oct 27 2026): an organization default a company may override.
  { id: 'hr-letters', subject: 'hiring', face: 'both', scope: 'layered', icon: FileText, title: 'HR Letters',
    needs: { role: 'administrator', grant: ['hr', 'editor'], people: true },
    sub: 'The letters employees request from Workday - employment verification, salary certificate, experience letter, address proof, visa NOC: which ones a company offers, the Documents template each prints from, and the letterhead.',
    keywords: 'hr letters employment verification salary certificate experience letter address proof visa noc no objection certificate request my hr template letterhead signatory' },
  // Federal Forms (Neil, 11/02/2026): read-only - which edition of the W-4,
  // the I-9 and the Direct Deposit Authorization Nexus holds and when it
  // lapses. What GET /hr/federal-forms/status demands: HR++.
  { id: 'federal-forms', subject: 'hiring', face: 'org', scope: 'org', icon: FileText, title: 'Federal Forms', flush: true,
    needs: { role: 'administrator', grant: ['hr', 'full'], people: true },
    sub: 'The Form W-4, Form I-9 and Direct Deposit Authorization that hiring packets and a person\'s Documents tab send through Nexus Sign: the edition built into Nexus, when it lapses, and where it came from. An expired edition is never sent.',
    keywords: 'federal forms w-4 w4 i-9 i9 direct deposit authorization edition expires irs uscis onboarding tax withholding employment eligibility' },
  // Items & Equipment
  { id: 'item-types', subject: 'items', face: 'org', scope: 'org', icon: Tag, title: 'Item Types & Custom Fields',
    needs: { role: 'manager', grant: ['inventory', 'editor'] },
    sub: 'The item types and extra fields available to everyone when adding or editing items.',
    keywords: 'inventory equipment catalog fields types' },
  // Operations
  // Super Administrators only (Neil, 12/09/2026) - routers/ops_settings.py refuses anyone else; no grant opens it.
  { id: 'ops-cubby-push', subject: 'operations', face: 'org', scope: 'org', icon: Warehouse, title: 'Push to Cubby',
    needs: { role: 'owner' },
    sub: 'Off by default: Nexus only reads from Cubby and staff mark changes Entered in Cubby. On: approved rate and rent changes can be pushed to Cubby from Nexus. Only a Super Administrator can change it.',
    keywords: 'cubby push sync write rates rent ecri rate management revenue management storage facilities operations locked switch' },
  { id: 'ops-cubby-tasks', subject: 'operations', face: 'org', scope: 'org', icon: Warehouse, title: 'Cubby Tasks',
    needs: { role: 'administrator', grant: ['operations', 'full'] },
    sub: 'Cubby\'s tasks come into Nexus Tasks after each Cubby sync - each facility\'s into the project you pick here, tasks assigned to people to those people. Completing one in Nexus can complete it in Cubby, behind its own switch.',
    keywords: 'cubby tasks sync facility project map assignee operations to-do workload close complete switch' },
  { id: 'construction-change-limit', subject: 'construction', face: 'both', scope: 'layered', icon: HardHat, title: 'Change Order Limit', flush: true,
    needs: { role: 'administrator' },
    sub: 'A change order over this amount needs someone other than its writer to approve it before it is sent or added to a subcontract.',
    keywords: 'construction change order limit threshold approval approver over amount dollars subcontract commitment' },
  { id: 'accounting-refi-spread', subject: 'accounting', face: 'org', scope: 'org', icon: Landmark, title: 'Refinance Spread',
    needs: { role: 'administrator', grant: ['accounting', 'full'] },
    sub: 'What a loan coming due would be refinanced at on Accounting > Loans: today\'s 10-Year Treasury plus this spread.',
    keywords: 'refinance spread loans 10-year treasury rate interest accounting markets debt maturity' },
  { id: 'ops-unit-rules', subject: 'operations', face: 'org', scope: 'org', icon: Warehouse, title: 'Unit Rules',
    needs: { role: 'manager', grant: ['operations', 'editor'] },
    sub: 'Which Cubby unit types are mailboxes, and which records are not units at all, by the words in the unit type name.',
    keywords: 'unit types mailbox excluded words cubby facility operations units' },
  // Access by role and by person (Neil, 11/17/2026); the route asks for an Administrator or Operations Full.
  { id: 'ops-tenant-access', subject: 'operations', face: 'org', scope: 'org', icon: Warehouse, title: 'Tenants And Facility Access',
    needs: { role: 'administrator', grant: ['operations', 'full'] },
    sub: 'Which facilities each person or role sees in Operations, and who sees tenant contact details and gate codes. Tenant details are a read-only copy of Cubby.',
    keywords: 'tenants tenant details contact phone email gate code access rules facility facilities role person access group job role cubby operations directory' },
  // Performance
  // Performance (made simple, Oct 29 2026): one group. Reviews have one
  // 4-word rating and no values, so the scale and values groups are gone.
  // The save route needs HR for the company - a FULL hr grant, not Editor.
  { id: 'performance-reminders', subject: 'performance', face: 'both', scope: 'layered', icon: CalendarClock, title: 'Performance Reminders', flush: true,
    needs: { role: 'administrator', grant: ['hr', 'full'], people: true },
    sub: 'How long a goal kept by hand may go without an update before its owner is reminded, and the reminder the day before a 1:1 with an empty agenda. Review reminders go out by themselves.',
    keywords: 'performance goals check-in reminder one on one 1:1 agenda review rating okr objectives' },
  // Kudos (Neil, 11/08/2026): the company values a kudos is tagged with (layered, HR's)
  // and the Teams chat a company's kudos are posted to (layered, a Super Administrator's).
  { id: 'performance-kudos', subject: 'performance', face: 'both', scope: 'layered', icon: Target, title: 'Kudos Values', flush: true,
    needs: { role: 'administrator', grant: ['hr', 'full'], people: true },
    sub: 'The company values a kudos may be tagged with - the send form asks which one they lived. No values, no question.',
    keywords: 'kudos thanks values recognition appreciation' },
  // Kudos on Teams (Neil, 11/12/2026): a channel per company, two way - reactions come back as thanks.
  { id: 'performance-kudos-chat', subject: 'performance', face: 'both', scope: 'layered', icon: Target, title: 'Kudos on Teams', flush: true,
    needs: { role: 'administrator', orgWide: true },
    sub: 'The Teams channel a company\'s kudos are posted to, as the sender. Reactions and replies there show up in Nexus as thanks.',
    keywords: 'kudos teams chat post channel reactions thanks two way' },
  // KPI scorecards per department (Charmi, 10/30/2026): a company's own, so a company face.
  { id: 'performance-scorecards', subject: 'performance', face: 'company', scope: 'company', icon: Target, title: 'KPI Scorecards',
    needs: { role: 'administrator', grant: ['hr', 'full'], people: true },
    sub: 'What each job role is scored on and how much each KPI counts - Nexus-measured KPIs, manual ones rated with a reason, targets and caps; copy a role from another role or a shared set. Changes apply from the first of next month.',
    keywords: 'performance kpi scorecard weights targets bonus department metrics score' },
  // Bonus plans per role (Pranshu, 10/30/2026): target % of base pay and the payout curve off the KPI score.
  { id: 'performance-bonus', subject: 'performance', face: 'company', scope: 'company', icon: Target, title: 'Bonus Plans',
    needs: { role: 'administrator', grant: ['hr', 'full'], people: true },
    sub: 'The bonus of each job role: the target percentage of base pay, monthly or quarterly, and the payout curve read off the KPI score - threshold, payout at threshold, maximum. Bonus runs are started under People > Performance.',
    keywords: 'performance bonus plan payout target percent incentive variable pay role' },
  // Workflows
  { id: 'workflows-config', subject: 'workflows', face: 'both', scope: 'layered', icon: Workflow, title: 'Workflow Settings', flush: true,
    needs: { role: 'administrator', grant: ['workflows', 'full'] },
    sub: 'Whether workflows run for a company, the per-hour and recipient ceilings, the weekly owner digest, and the organization-wide pause.',
    keywords: 'workflows automation pause switch ceilings digest webhooks' },
  // Notes & Boards (Neil, 11/08/2026): an extra OFF gate on the board's AI -
  // a Super Administrator's alone, and it cannot go on while AI is off for Nexus.
  { id: 'diagram-ai', subject: 'notes', face: 'org', scope: 'org', icon: BoardIcon, title: 'Diagram From a Sentence', flush: true,
    needs: { role: 'administrator', orgWide: true },
    sub: 'Whether people drawing on a board may describe a diagram in a sentence for Nexus to write. Off until AI is turned on for Nexus.',
    keywords: 'notes boards whiteboard diagram ai sentence describe draw' },
  // Connections: the Google side of Marketing (the routes: status for the
  // Marketing grant, Sync Now for an editor, Connect for an administrator).
  { id: 'connections-google', subject: 'connections', face: 'org', scope: 'org', icon: Link2, title: 'Google',
    needs: { role: 'administrator', grant: ['marketing', 'editor'] },
    sub: 'Google Business Profile (reviews, listings, posts) and Google Ads (spend and conversions) for Marketing.',
    keywords: 'google business profile gbp ads adwords connect disconnect sync reconnect oauth marketing reviews listings connection connected' },
  // Marketing location groups (Neil, 12/04/2026); the route is an Administrator's.
  { id: 'marketing-location-groups', subject: 'marketing', face: 'org', scope: 'org', icon: Megaphone, title: 'Location Groups',
    needs: { role: 'administrator' },
    sub: 'Group the locations by business - Storage, Medical, Greens Global - and pick the departments that see each group. Every group is also a choice in the Location filter on every Marketing page.',
    keywords: 'marketing location groups storage medical department access reviews listings ads filter business' },
];
const GROUP_META = Object.fromEntries(GROUPS.map(g => [g.id, g]));
// The groups in page order: a subject with an `order` lists its groups in
// that order; every other group keeps its place in GROUPS.
const SUBJECT_ORDER = Object.fromEntries(SUBJECTS.filter(s => s.order).map(s => [s.key, s.order]));
const ORDERED_GROUPS = (() => {
  const out = [];
  const done = new Set();
  for (const g of GROUPS) {
    const o = SUBJECT_ORDER[g.subject];
    if (!o) { out.push(g); continue; }
    if (done.has(g.subject)) continue;
    done.add(g.subject);
    const rank = (x) => (o.includes(x.id) ? o.indexOf(x.id) : o.length);
    out.push(...GROUPS.filter(x => x.subject === g.subject).sort((a, b) => rank(a) - rank(b)));
  }
  return out;
})();

// Who may open a group (Oct 23): each group's `needs` says what its save
// route demands, so the rail, the filter and the page show nothing the
// server would answer 403 to - in one place, instead of a different
// read-only note or hidden button in every panel (those stay as the
// backstop where a panel has one, such as Sign-In & Sessions and the Sign-In Policy, which open
// for an Administrator but save only for a Super Administrator).
//   role     the role tier that passes outright: 'manager', 'administrator'
//            (Administrator) or 'owner' (Super Administrator)
//   grant    [module, level], or a list of them: an Access Group grant that
//            passes below that tier (canAccessModule)
//   people   a People (/hr) route: the manager tier, which sees only its own
//            team, never passes; a caller whose People access is limited to
//            some companies opens the group with one of those companies
//            picked - at "Every company" the library, the shared records and
//            the tenant default need company-wide access (`anyScope` lets
//            the company list through, since it is how they reach theirs)
//   wide     needs company-wide People access at every scope
//   tenant   the "Every company" face saves the organization's row through
//            timeclock._require_company_manage(..., '') - the shift and pay
//            settings: it opens only for a company-wide caller
//            (manageCompanies null, from /roles/me); with a company picked,
//            for a caller who may change that company's (manageCompanies
//            holds it). A walled Administrator opens these per company.
//   teamWide needs company-wide team access at every scope (a GET behind
//            timeclock._require_unscoped_team, such as Weather Alerts)
//   hrPlus   HR++ for the company as well (hr_access.is_hr_for_company): an
//            Administrator or a Full People grant inside their reach, or the
//            company's HR contact - never the manager tier (the labor budget)
//   desk     'supervisor': a ticket desk supervisor (ticket_roles
//            .can_manage_desk, from /task-tickets/my-access)
//   orgWide  a record every company shares (Brand Color, Email Appearance,
//            Property Rules - settings_walls.require_super_admin_for_org):
//            a Super Administrator's alone (isGlobalAdmin, /roles/me); the
//            minimum wage, leave policies and questionnaires open read only
//            for the others instead (their panels say so)
// Without `needs`, administrators only. `company` is the picked company's
// id, '' for "Every company", or undefined to ask whether it opens anywhere.
function mayOpen(g, who, company) {
  const { can, canAccessModule, hrScope, hrTeam, manageCompanies, isGlobalAdmin, desk } = who;
  const n = g.needs || { role: 'administrator' };
  const grants = n.grant ? (Array.isArray(n.grant[0]) ? n.grant : [n.grant]) : [];
  if (!can(n.role) && !grants.some(([m, l]) => canAccessModule?.(m, n.role, l))) return false;
  if (n.devSite && !who.devSite) return false;
  if (n.desk === 'supervisor' && !desk?.canManageDesk) return false;
  if (n.orgWide && !isGlobalAdmin) return false;
  if (n.teamWide && Array.isArray(manageCompanies)) return false;
  if (n.tenant && !tenantOpens(manageCompanies, company)) return false;
  if (n.hrPlus && !hrPlusFor(who, company)) return false;
  if (!n.people && !n.wide) return true;
  if (hrTeam) return false;
  const limited = Array.isArray(hrScope);
  if (!limited) return true;
  if (n.wide) return false;
  if (company === undefined) return true;
  return company ? hrScope.includes(company) : !!n.anyScope;
}

// `tenant`: whether the shift / pay settings open at this scope for a caller
// who may change only `manage` companies (null = every company).
function tenantOpens(manage, company) {
  if (!Array.isArray(manage)) return true;
  if (company === undefined) return manage.length > 0;
  return !!company && manage.includes(company);
}

// `hrPlus`: HR++ for the company (hr_access.is_hr_for_company). '' needs
// company-wide HR; undefined asks whether the caller is HR++ anywhere.
function hrPlusFor({ can, hrScope, hrTeam, myGrantedModules, hrContactFor }, company) {
  const wide = !hrTeam && (can('administrator') || myGrantedModules?.get?.('hr') === 'full');
  const limited = Array.isArray(hrScope);
  const contact = Array.isArray(hrContactFor) ? hrContactFor : [];
  if (company === undefined) return (wide && (!limited || hrScope.length > 0)) || contact.length > 0;
  if (!company) return wide && !limited;
  return (wide && (!limited || hrScope.includes(company))) || contact.includes(company);
}

// Every word typed has to start a word somewhere in the group's title,
// description, keywords or subject name (11/02/2026: at word starts, so
// "late" finds Late and lateness, never every "template").
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const wordStart = (w) => new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(w)}`, 'iu');
const searchWords = (needle) => needle.split(/\s+/).filter(Boolean);
const groupHay = (g) => `${g.title} ${g.sub} ${g.keywords} ${SUBJECTS.find(s => s.key === g.subject)?.label || ''}`;
function groupMatches(g, needle) {
  const hay = groupHay(g);
  return searchWords(needle).every(w => wordStart(w).test(hay));
}
// Several words typed: the groups that have them together, as a phrase
// ("time off", not "time clock ... off by default"). When none do, every
// group with all the words anywhere is a match.
function phraseMatches(list, needle) {
  const words = searchWords(needle);
  if (words.length < 2) return list;
  const re = new RegExp(`(^|[^\\p{L}\\p{N}])${words.map(escapeRe).join('[\\s\\-]+')}`, 'iu');
  const together = list.filter(g => re.test(groupHay(g)));
  return together.length ? together : list;
}

// A result's title with the typed words marked where they start a word.
function Marked({ text, words }) {
  if (!words?.length || typeof text !== 'string') return text;
  const re = new RegExp(`(^|[^\\p{L}\\p{N}])(${words.map(escapeRe).join('|')})`, 'giu');
  const out = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    const start = m.index + m[1].length;
    if (start > last) out.push(text.slice(last, start));
    out.push(<mark key={start} className="nx-set-mark">{m[2]}</mark>);
    last = start + m[2].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

// What a group's scope chip says. `company` is the picked company's name
// ('' at "Every company"); `override` is what a layered panel reported
// (true: the company has its own; false: inherited; undefined: unknown).
// One set of words for where a value comes from (11/02/2026): Every Company,
// Every Company · Companies Can Change, Per Company - and with a company
// picked, Own Settings (its own) or Default (the default, or the built-in).
function scopeLabel(scope, company, override) {
  if (company) {
    if (override === true) return 'Own Settings';
    if (override === false) return 'Default';
    return company;
  }
  if (scope === 'company') return 'Per Company';
  if (scope === 'layered') return 'Every Company · Companies Can Change';
  return 'Every Company';
}

// Where a group's value comes from, as a quiet badge; orange when the picked
// company has its own.
function ScopeChip({ scope, company, override }) {
  const own = !!company && override === true;
  const title = company && override === false ? `${company} follows the default${scope === 'company' ? '' : ' for every company'}` : undefined;
  return <span className={`nx-set-badge${own ? ' is-own' : ''}`} title={title}>{scopeLabel(scope, company, override)}</span>;
}

// A setting group (Oct 25 2026): its title and description as a heading, and
// its controls on one card under it - always open (Neil, Oct 23: nothing
// behind a click). `bare` drops the heading for a subject's lone group (the
// subject header already names it); `flush` lets a panel built of rows
// (SettingsUI) run edge to edge; `highlight` marks the group a link pointed
// at (sub '<subject>:<group>'). The title takes focus on a jump.
const SR_ONLY = { position: 'absolute', width: 1, height: 1, padding: 0, margin: -1, overflow: 'hidden', clip: 'rect(0 0 0 0)', whiteSpace: 'nowrap', border: 0 };
function Group({ id, title, sub, scope, company, override, bare = false, untitled = false, flush = false, highlight = false, marks = null, footer = null, children }) {
  const ref = useRef(null);
  // A link to a group lands on it - and stays on it while the panels above
  // finish loading and push it down (they are lazy), until the person
  // scrolls, types or clicks themselves, or two seconds pass.
  useEffect(() => {
    const el = ref.current;
    if (!highlight || !el) return undefined;
    let done = false;
    let ours = false;   // a scroll this effect caused, not the person
    const land = () => {
      ours = true;
      el.scrollIntoView?.({ block: 'start' });
      requestAnimationFrame(() => { ours = false; });
    };
    land();
    const quit = () => { done = true; };
    const onScroll = () => { if (!ours) done = true; };   // a scrollbar drag fires no mousedown
    const events = ['wheel', 'touchstart', 'keydown', 'mousedown'];
    events.forEach(e => window.addEventListener(e, quit, { passive: true }));
    window.addEventListener('scroll', onScroll, { passive: true, capture: true });
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => { if (!done) land(); }) : null;
    ro?.observe(el.closest('.nx-set-main') || document.body);
    const t = setTimeout(quit, 2000);
    return () => {
      ro?.disconnect(); clearTimeout(t);
      events.forEach(e => window.removeEventListener(e, quit));
      window.removeEventListener('scroll', onScroll, { capture: true });
    };
  }, [highlight]);
  // One root element whether bare or not: a search turning the lone group
  // into one of several must never swap the element and remount the panel
  // (that threw its draft away).
  return (
    <section id={`setting-${id}`} ref={ref} aria-label={bare ? undefined : title} data-highlight={highlight && !bare ? 'true' : undefined}
      className={`nx-set-group${highlight && !bare ? ' is-highlight' : ''}`}>
      {!bare && (
        <div className="nx-set-group-head">
          <div className="nx-set-group-head-text">
            {/* `untitled`: the subject's first group shares the subject's name
                (Companies under Companies) - the subject heading already says
                it, so the title is for screen readers and a jump's focus only. */}
            <h4 tabIndex={-1} style={untitled ? SR_ONLY : undefined}><Marked text={title} words={marks} /></h4>
            {sub && <p>{sub}</p>}
          </div>
          <ScopeChip scope={scope} company={company} override={override} />
        </div>
      )}
      <div className={`nx-set-group-body${flush ? ' is-flush' : ''}`}>{children}{footer}</div>
    </section>
  );
}

// ── Where each company stands (Oct 25: one company picker, not four) ─────
// A per-company setting at "Every company" lists the companies with where
// each one stands, instead of a company select inside its panel; a layered
// setting names the companies that keep their own under the default. Either
// way, picking a company switches the page's Scope. One loader per group,
// module-level so its identity never changes; `own` = differs from the
// default (or, per company, from the built-in).
const ownState = (own) => ({ own, label: own ? 'Own Settings' : 'Default' });
// Three Performance groups share one row: each answers for its own keys.
const perfOwn = (m, ...keys) => (Array.isArray(m?.overrideKeys) ? keys.some(k => m.overrideKeys.includes(k)) : !!m?.override);
const COMPANY_STATE = {
  'payroll-export-codes': (cid) => api.timeExportCodesGet(cid).then((d) => {
    const own = (d?.classes || []).some(c => c.custom) || !!d?.quickbooksCompanyName;
    return { own, label: own ? 'Own Codes' : 'Default Codes' };
  }),
  'pay-premiums': (cid) => api.timePremiumsGet(cid).then((d) => {
    if (!d?.enabled) return { own: false, label: 'Off' };
    const n = (d.differentials || []).length;
    const parts = [`${n} ${n === 1 ? 'Differential' : 'Differentials'}`];
    if (d.callBack?.enabled) parts.push('Call-Back Pay');
    return { own: true, label: `On · ${parts.join(' · ')}` };
  }),
  'timeclock-policy': (cid) => Promise.all([api.timeRoundingGet(cid), api.timeAutoLunchGet(cid), api.timeBreakPolicyGet(cid)])
    .then(rules => ownState(rules.some(r => r?.hasOverride))),
  'payroll-readiness': (cid) => api.payrollReadinessSettings(cid).then(m => ownState(!!m?.override)),
  'timesheet-approval-due': (cid) => api.timeApprovalDueGet(cid).then(r => ownState(!!r?.hasOverride)),
  'time-off-reasons': (cid) => api.timeOffTypes(cid).then(r => ownState(!!r?.hasOverride)),
  'probation': (cid) => api.probationSettings(cid).then(r => ownState(!!r?.override)),
  'headcount-requests': (cid) => api.headcountSettings(cid).then(r => ({ own: !!r?.on, label: r?.on ? 'On' : 'Off' })),
  'construction-change-limit': (cid) => api.changeOrderLimit(cid).then(r => ownState(!!r?.hasOverride)),
  'leave-year-end': (cid) => api.leaveYearEndSettings(cid).then(r => ownState(!!r?.hasOverride)),
  'timeoff-approval': (cid) => api.timeOffApprovalGet(cid).then(r => ownState(!!r?.hasOverride)),
  'timeoff-outlook': (cid) => api.timeOffOutlookGet(cid).then(r => ownState(!!r?.hasOverride)),
  'shift-settings': (cid) => api.shiftRequestSettingsGetFor(cid).then(r => ownState(!!r?.hasOverride)),
  'hr-letters': (cid) => api.hrLetterSettings(cid).then(r => ownState(!!r?.hasOverride)),
  'performance-reminders': (cid) => api.perfSettings(cid).then(m => ownState(perfOwn(m, 'checkinEveryDays', 'oneOnOneReminder'))),
  'performance-kudos': (cid) => api.perfSettings(cid).then(m => ownState(perfOwn(m, 'kudosValues'))),
  'performance-kudos-chat': (cid) => api.perfSettings(cid).then(m => ownState(perfOwn(m, 'kudosTeams', 'kudosTeamsChatId'))),
  'india-contractor-policy': (cid) => api.timeIndiaPolicyGet(cid).then(r => ownState(!!r?.hasOverride)),
  'workflows-config': (cid) => api.wfSettings(cid).then(m => ownState(!!m?.override)),
};
// What the layered footer says before the names.
const OWN_LINE = { 'shift-settings': 'Companies with shift settings of their own:' };
// Two companies at a time per group: a subject of several groups at "Every
// company" must not fire every company's loads at once.
const STATE_POOL = 2;
// One company's answer that never comes must not hold the line back for
// ever: past this it counts as Could Not Load, with Retry.
const STATE_TIMEOUT_MS = 15000;
const withTimeout = (p, ms) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('timed out')), ms);
  Promise.resolve(p).then(v => { clearTimeout(t); resolve(v); }, e => { clearTimeout(t); reject(e); });
});

function useCompanyStates(entities, stateOf) {
  const [states, setStates] = useState({});
  const [round, setRound] = useState(0);
  const retry = useCallback(() => setRound(r => r + 1), []);
  useEffect(() => {
    if (!stateOf) return undefined;
    let live = true;
    let i = 0;
    setStates({});
    const next = () => {
      if (!live || i >= entities.length) return Promise.resolve();
      const en = entities[i++];
      return Promise.resolve().then(() => withTimeout(stateOf(en.id), STATE_TIMEOUT_MS))
        .then(st => { if (live) setStates(m => ({ ...m, [en.id]: st })); },
          () => { if (live) setStates(m => ({ ...m, [en.id]: { own: false, label: 'Could Not Load', failed: true } })); })
        .then(next);
    };
    for (let k = 0; k < STATE_POOL; k++) next();
    return () => { live = false; };
  }, [entities, stateOf, round]);
  return [states, retry];
}

// The companies as a list to open; with `stateOf`, each says where it stands.
function CompanyStates({ entities, stateOf = null, onPick, lead = 'Set per company. Open one to change it.', listState = 'ok' }) {
  const [states, retry] = useCompanyStates(entities, stateOf);
  if (entities.length === 0) {
    if (listState === 'loading') return <div style={{ padding: 14 }}><SkeletonBlocks count={2} height={36} borderRadius={8} /></div>;
    if (listState === 'error') return <div className="nx-set-note" style={{ borderTop: 'none' }}>The companies could not be loaded - use Retry above.</div>;
    if (listState === 'denied') return <div className="nx-set-note" style={{ borderTop: 'none' }}>No companies inside your access.</div>;
    return <div className="nx-set-note" style={{ borderTop: 'none' }}>No companies yet - add one under Companies first.</div>;
  }
  return (
    <>
      <div className="nx-set-note" style={{ borderTop: 'none', borderBottom: '1px solid var(--line)' }}>{lead}</div>
      <div className="nx-set-list">
        {entities.map(en => {
          const st = states[en.id];
          return (
            <button key={en.id} type="button" className="nx-set-list-item" onClick={() => onPick(en.id)} data-company-state={en.id}>
              <span className="nx-set-tile"><Building2 size={14} /></span>
              <span style={{ flex: 1, minWidth: 0, fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{en.name}</span>
              {stateOf && (st ? (
                <span className={`nx-set-badge${st.own ? ' is-own' : ''}`} style={st.failed ? { color: 'hsl(var(--color-red))' } : undefined}>{st.label}</span>
              ) : <Spinner size={12} />)}
              <ChevronRight size={15} style={{ color: 'var(--muted)', flexShrink: 0 }} />
            </button>
          );
        })}
      </div>
      {stateOf && entities.some(en => states[en.id]?.failed) && (
        <div className="nx-set-note">
          <span style={{ color: 'hsl(var(--color-red))' }}>Some companies could not be checked.</span>
          <button type="button" className="nx-set-inline-link" onClick={retry}>Retry</button>
        </div>
      )}
    </>
  );
}

// Under a layered setting's default: which companies keep their own. Says so
// when a company could not be checked rather than guessing it follows.
function CompanyOverrides({ entities, stateOf, onPick, lead = 'Companies with their own:' }) {
  const [states, retry] = useCompanyStates(entities, stateOf);
  if (entities.length === 0 || !entities.every(en => states[en.id])) return null;
  const own = entities.filter(en => states[en.id].own);
  const failed = entities.filter(en => states[en.id].failed).length;
  const failedNames = entities.filter(en => states[en.id].failed).map(en => en.name);
  // Nobody differs: nothing to say (11/02/2026 - the same line under every
  // group read as noise); the badge already says companies can change it.
  if (own.length === 0 && !failed) return null;
  return (
    <div className="nx-set-note" data-company-overrides="">
      <Building2 size={13} />
      {own.length > 0 && (
        <>
          {lead}
          {own.map((en, i) => (
            <span key={en.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <button type="button" className="nx-set-inline-link" onClick={() => onPick(en.id)}>{en.name}</button>
              {i < own.length - 1 && <span aria-hidden="true">·</span>}
            </span>
          ))}
        </>
      )}
      {failed > 0 && (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }} title={failedNames.join(', ')}>
          <span style={{ color: 'hsl(var(--color-red))' }}>{`Could not check ${failed === 1 ? failedNames[0] : `${failed} companies`}.`}</span>
          <button type="button" className="nx-set-inline-link" onClick={retry}>Retry</button>
        </span>
      )}
    </div>
  );
}

// Branding (accent color) was left out on Sep 9 (Pranshu: an individual's
// own choice). The company accent itself - the one saved setting every
// screen and the sign-in page read - now lives under Branding & Policies
// (Sep 26); each person's own Work OS theme stays in My Profile.

// ── Item Management: types + custom fields ────────────────────────────────────
function ItemSettingsSection({ toast, chrome }) {
  const [itemTypes, setItemTypes]   = useState([]);
  const [typeCounts, setTypeCounts] = useState({});
  const [customFields, setCustomFields] = useState([]);
  const [typesOpen, setTypesOpen]   = useState(false);
  const [fieldsOpen, setFieldsOpen] = useState(false);

  // A failed load says so, with Retry, and keeps the editors shut: opening
  // one on an empty list it failed to read would look like there is nothing.
  const [failed, setFailed] = useState({ types: false, fields: false });
  const refreshTypes = useCallback(() => {
    setFailed(f => ({ ...f, types: false }));
    api.getItemTypes().then(setItemTypes).catch(() => setFailed(f => ({ ...f, types: true })));
  }, []);
  const refreshFields = useCallback(() => {
    setFailed(f => ({ ...f, fields: false }));
    api.getItemCustomFields().then(setCustomFields).catch(() => setFailed(f => ({ ...f, fields: true })));
  }, []);

  useEffect(() => {
    refreshTypes();
    refreshFields();
    api.getItems().then(items => {
      const m = {};
      for (const i of (items || [])) { const t = i.itemType || 'Other'; m[t] = (m[t] || 0) + 1; }
      setTypeCounts(m);
    }).catch(() => {});
  }, [refreshTypes, refreshFields]);

  return (
    <Group {...GROUP_META['item-types']} {...chrome}>
      {(failed.types || failed.fields) && (
        <ErrorLine text={`Could not load the ${failed.types && failed.fields ? 'item types and custom fields' : failed.types ? 'item types' : 'custom fields'}.`}
          onRetry={() => { if (failed.types) refreshTypes(); if (failed.fields) refreshFields(); }} />
      )}
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
        <button className="secondary-btn" onClick={() => setTypesOpen(true)} disabled={failed.types}>Manage Item Types</button>
        <button className="secondary-btn" onClick={() => setFieldsOpen(true)} disabled={failed.fields}>Manage Custom Fields</button>
      </div>
      {typesOpen && (
        <Suspense fallback={<ModalFallback />}>
          <ManageTypesModal types={itemTypes} counts={typeCounts} onClose={() => setTypesOpen(false)}
            onChanged={t => setItemTypes(Array.isArray(t) && t.length ? t : itemTypes)} toast={toast} />
        </Suspense>
      )}
      {fieldsOpen && (
        <Suspense fallback={<ModalFallback />}>
          <CustomFieldsAdminModal fields={customFields} onClose={() => setFieldsOpen(false)}
            onChanged={refreshFields} toast={toast} />
        </Suspense>
      )}
    </Group>
  );
}

// ── Service Desk + Tasks ───────────────────────────────────────────────────────
// Service Desk is one section with three panels (Pranshu, Sep 26: routing,
// ticket email and SLAs are one subject to an admin). Each panel is
// self-contained (own data fetch, own role gate, own Save). A panel mounts the
// first time its tab is opened and then stays mounted, hidden, so switching
// tabs never throws away edits that haven't been saved yet.
const SERVICE_DESK_TABS = [
  { key: 'routing',       label: 'Routing & Escalation', Icon: Headset, Panel: TicketDeskSettings },
  { key: 'notifications', label: 'Notifications',        Icon: Bell,    Panel: TicketNotifySettings },
  { key: 'sla',           label: 'SLA & Ticket Types',   Icon: Timer,   Panel: TicketTaxonomySettings },
  // Department -> "What do you need help with?" choices (Pranshu, Sep 30).
  { key: 'topics',        label: 'Help Topics',          Icon: Tags,    Panel: TicketHelpTopicsSettings },
  // Who works the desk, and as agent or supervisor (Oct 2026, ticket_roles.py).
  { key: 'access',        label: 'Desk Access',          Icon: ShieldCheck, Panel: TicketDeskAccessSettings },
  // The desk's canned responses (Oct 2026, routers/ticket_saved_replies.py).
  { key: 'replies',       label: 'Saved Replies',        Icon: MessageSquareText, Panel: TicketSavedRepliesSettings },
  // AI Summary + Suggested Help Topic on/off (Oct 2026, routers/ticket_ai.py).
  { key: 'ai',            label: 'AI Features',          Icon: Sparkles, Panel: TicketAiSettings },
];

// With a company picked (Oct 23) only Routing & Escalation applies - that
// company's agents, departments, heads and default assignees - and it opens
// on that company.
function ServiceDeskSection({ chrome, company = '' }) {
  const [tab, setTab] = useState('routing');
  const [seen, setSeen] = useState(() => new Set(['routing']));
  const pick = (key) => { setTab(key); setSeen(prev => (prev.has(key) ? prev : new Set(prev).add(key))); };
  const tabs = company ? SERVICE_DESK_TABS.filter(t => t.key === 'routing') : SERVICE_DESK_TABS;
  return (
    <Group {...GROUP_META['service-desk']} {...chrome}>
      <div role="tablist" aria-label="Ticket Manager" className="scroll-tabs nx-tabs-wrap"
        style={{ display: 'flex', gap: 4, borderBottom: '1px solid var(--line)', marginBottom: 16 }}>
        {tabs.map(({ key, label, Icon }) => {
          const active = key === tab;
          return (
            <button key={key} type="button" role="tab" aria-selected={active} onClick={() => pick(key)}
              style={{
                display: 'inline-flex', alignItems: 'center', gap: 6, padding: '8px 12px', whiteSpace: 'nowrap',
                border: 'none', background: 'none', cursor: 'pointer', fontFamily: 'inherit', fontSize: 13,
                fontWeight: 600, color: active ? 'var(--wk-brand-ink)' : 'var(--muted)', marginBottom: -1,
                borderBottom: `2px solid ${active ? 'var(--wk-brand)' : 'transparent'}`,
              }}>
              <Icon size={14} /> {label}
            </button>
          );
        })}
      </div>
      {tabs.filter(t => seen.has(t.key)).map(({ key, Panel }) => (
        <div key={key} role="tabpanel" hidden={key !== tab}><Panel company={company || undefined} /></div>
      ))}
    </Group>
  );
}

function TaskNotificationsSection({ chrome, toastOk, toastErr }) {
  return (
    <Group {...GROUP_META['task-notifications']} {...chrome}>
      <Suspense fallback={<SectionFallback />}>
        <TaskNotifySettingsWrapped toastOk={toastOk} toastErr={toastErr} />
      </Suspense>
    </Group>
  );
}

// ── Daily Briefing ─────────────────────────────────────────────────────────
// Global-Admin only (see DailyBriefingSettings.jsx, which shows its own
// "access required" note to anyone else).
function DailyBriefingSection({ chrome, toastOk, toastErr }) {
  return (
    <Group {...GROUP_META['daily-briefing']} {...chrome}>
      <DailyBriefingSettings toastOk={toastOk} toastErr={toastErr} />
    </Group>
  );
}

// ── Weekly Digest ──────────────────────────────────────────────────────────
// Global-Admin only, like the Daily Briefing (WeeklyDigestSettings.jsx).
function WeeklyDigestSection({ chrome, toastOk, toastErr }) {
  return (
    <Group {...GROUP_META['weekly-digest']} {...chrome}>
      <WeeklyDigestSettings toastOk={toastOk} toastErr={toastErr} />
    </Group>
  );
}

// ── Workforce Scorecard ────────────────────────────────────────────────────
// Global-Admin only, like the Weekly Digest (WorkforceScorecardSettings.jsx).
function WorkforceScorecardSection({ chrome, toastOk, toastErr }) {
  return (
    <Group {...GROUP_META['workforce-scorecard']} {...chrome}>
      <WorkforceScorecardSettings toastOk={toastOk} toastErr={toastErr} />
    </Group>
  );
}

// ── HR & Compliance Reminders ──────────────────────────────────────────────
// Lazy: its chunk only loads when the section is opened. The panel reads its
// own edit permission from the API (canEdit) and goes read-only without it.
function HrRemindersSection({ chrome }) {
  return (
    <Group {...GROUP_META['hr-reminders']} {...chrome}>
      <Suspense fallback={<SectionFallback />}>
        <HrReminderSettings />
      </Suspense>
    </Group>
  );
}

// ── Hiring setup (Oct 14) - the editors the Hiring board used to open,
// reached from Settings now; they open full size, as before.
function HiringSetupSection({ id, Modal, label, chrome, toastOk, toastErr, modalProps }) {
  const [open, setOpen] = useState(false);
  return (
    <Group {...GROUP_META[id]} {...chrome}>
      <button type="button" className="primary-btn" onClick={() => setOpen(true)} style={{ fontSize: 13 }}>{label}</button>
      {open && (
        <Suspense fallback={<ModalFallback />}>
          <Modal onClose={() => setOpen(false)} toastOk={toastOk} toastErr={toastErr} {...modalProps} />
        </Suspense>
      )}
    </Group>
  );
}

// ── A lazy panel inside the usual group card (Branding, Shifts, Checklists,
// Operations...): its chunk loads when the subject is opened.
// A layered panel reports whether the picked company has a value of its own
// (`onOverride`), and the group's chip says Overridden / Inherited; `report`
// passes it up for the subject's "Different for" line.
function LazyPanelSection({ id, Panel, chrome, report, footer, toastOk, toastErr, ...rest }) {
  const [override, setOverride] = useState(undefined);
  const onOverride = useCallback((v) => { setOverride(v); report?.(id, v); }, [id, report]);
  return (
    <Group {...GROUP_META[id]} {...chrome} override={override} footer={footer}>
      <Suspense fallback={<SectionFallback />}>
        <Panel toastOk={toastOk} toastErr={toastErr} onOverride={onOverride} {...rest} />
      </Suspense>
    </Group>
  );
}

// Workforce Analytics Policy moved OUT of here (Sep 19, Pranshu: "all
// companies have their different workforce analytics policy") - it's no
// longer one shared setting, so it lives on each company's own tab in
// Settings -> Company Setup instead. See components/settings/CompanySetup.jsx.

// ── Email Signature (Pranshu, Sep 16) ──────────────────────────────────────────
// Template + sign-off are a company-wide admin choice here, not a personal one
// (reverses the Sep 9 "Branding... stays in the header's account menu" note
// above for this specific piece - the underlying signature builder was
// designed around Neil's "consistent across the entire organisation" brief,
// and Pranshu decided the visual pick belongs with the rest of company
// branding). Name/role/e-mail still come from each person's own directory
// record automatically; preferred display name and phone override stay
// self-service in My Profile (header → account menu) since those genuinely
// are personal, just not the template.
// The little rectangle that actually shows a signature's markup is a stand-in
// for how it'll look pasted into an email - always white paper with dark
// text, on purpose, the same in light or dark Nexus (an email client never
// knows or cares what theme the admin's browser is in). Only the card CHROME
// around it (border, label, buttons, the zoom modal's frame) follows Nexus's
// own theme - that's the piece that was stuck hardcoded to white (Sep 19:
// "when i'm changing the mode of NEXUS to dark the template background
// should go black - but it is not").
function SignaturePaper({ html, height = 60, scale = 0.7 }) {
  return (
    <div style={{ background: '#fff', borderRadius: 4, overflow: 'hidden', height, pointerEvents: 'none' }}>
      <div style={{ transform: `scale(${scale})`, transformOrigin: 'top left', width: `${Math.round(100 / scale)}%` }}
        dangerouslySetInnerHTML={{ __html: html }} />
    </div>
  );
}

// The signature's accent (Neil, 11/11/2026): blank = Greens green, the
// backend's myhr._BRAND_GREEN. The Bold header sets white text on it.
const SIG_DEFAULT_COLOR = '#1f8a4d';
const SIG_HEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;
function whiteContrast(hex) {
  let h = hex.slice(1);
  if (h.length === 3) h = [...h].map(c => c + c).join('');
  const [r, g, b] = [0, 2, 4].map(i => {
    const c = parseInt(h.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 1.05 / (0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05);
}

function SignatureColorRow({ id, value, onChange }) {
  const ok = !value || SIG_HEX.test(value);
  const hint = !ok ? 'Enter a hex color such as #1f8a4d.'
    : value && whiteContrast(value) < 4.5 ? 'This color is light - white text on it (the Bold header, the social icons) may be hard to read.'
      : 'Colors the title line, the side bar, the Bold header and the social icons. Blank keeps Greens green.';
  return (
    <div>
      <label htmlFor={id} className="nx-set-label">Signature Color</label>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <input type="color" aria-label="Pick the signature color" value={ok && value.length === 7 ? value : SIG_DEFAULT_COLOR}
          onChange={e => onChange(e.target.value)}
          style={{ width: 40, height: 34, padding: 2, border: '1px solid var(--line)', borderRadius: 6, background: 'none' }} />
        <input id={id} className="form-input" style={{ width: 110 }} value={value} placeholder={SIG_DEFAULT_COLOR}
          onChange={e => onChange(e.target.value.trim())} aria-invalid={!ok} />
        {value && <button type="button" className="secondary-btn" onClick={() => onChange('')}>Use the Default</button>}
      </div>
      <div style={{ fontSize: 12, color: ok ? 'var(--muted)' : 'hsl(var(--color-red))', marginTop: 4 }}>{hint}</div>
    </div>
  );
}

function SignatureZoomModal({ title, html, onClose }) {
  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)', zIndex: 1300, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20 }}
      onClick={e => e.target === e.currentTarget && onClose()}>
      <div style={{ background: 'var(--card)', borderRadius: 12, width: 'max(min(100%, 560px), 72vw)', maxWidth: '100%', minHeight: 'min(60vh, 90dvh)', maxHeight: '90dvh', display: 'flex', flexDirection: 'column', overflow: 'hidden', boxShadow: 'var(--shadow-lg)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '14px 18px', borderBottom: '1px solid var(--line)', flexShrink: 0 }}>
          <span style={{ fontSize: 13, fontWeight: 700, flex: 1, color: 'var(--ink)' }}>{title}</span>
          <button aria-label="Close" onClick={onClose} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--muted)', display: 'flex', padding: 4 }}>
            <X size={18} />
          </button>
        </div>
        <div className="nx-fill" style={{ padding: 20, background: '#fff', overflow: 'auto' }} dangerouslySetInnerHTML={{ __html: html }} />
      </div>
    </div>
  );
}

// `company` (the scope picker, Oct 23): that company's template only; the
// sender overrides are for every company and show at "Every company".
function EmailSignatureSection({ toastOk, toastErr, chrome, company = '' }) {
  // The sender overrides are every company's (Neil, 11/02/2026): a Super
  // Administrator's to change - shown read only to everyone else.
  const { isGlobalAdmin } = useRole();
  const overridesLocked = !isGlobalAdmin;
  const [entities, setEntities] = useState([]);
  const [loaded, setLoaded] = useState(false);   // entities answered (even empty)
  const [companyId, setCompanyId] = useState(company);
  const [data, setData] = useState(null);       // { templates (with html), template }
  const [selectedTemplate, setSelectedTemplate] = useState('classic');
  const [color, setColor] = useState('');               // draft of the company's signature color
  const [previewBusy, setPreviewBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [zoomTemplate, setZoomTemplate] = useState(null);   // { label, html } | null - full-size eye-icon preview

  // Sender Template Overrides - global, not per-company (Sep 22, Pranshu:
  // "it will be for all whom email id we are adding so it should not be
  // company specific"), so this block loads/saves independently of the
  // Company picker above. `overrideTemplates` is just {id,label} - no
  // company branding to render a sample against, unlike `data.templates`.
  const [overrideTemplates, setOverrideTemplates] = useState([]);
  const [overrides, setOverrides] = useState([]);
  const [savedOverrides, setSavedOverrides] = useState([]);   // what the server holds; `overrides` is the draft
  // 'loading' | 'ok' | 'error': a list that failed to load is never
  // shown as empty, or one Add and Save would have replaced the real one.
  const [overridesState, setOverridesState] = useState('loading');
  const [overridesErr, setOverridesErr] = useState('');
  const [overrideModal, setOverrideModal] = useState(null);   // 'new' | index into `overrides` | null
  // One Save for the group (the Settings save pattern, Oct 23): the template
  // and the overrides are a draft until it is clicked.
  const colorOk = !color || SIG_HEX.test(color);
  const templateDirty = !!data && !!companyId && selectedTemplate !== data.template;
  const colorDirty = !!data && !!companyId && color.toLowerCase() !== (data.color || '');
  const companyDirty = templateDirty || colorDirty;
  const overridesDirty = !company && !overridesLocked && overridesState === 'ok' && JSON.stringify(overrides) !== JSON.stringify(savedOverrides);
  const dirty = companyDirty || overridesDirty;

  // Only the latest company's answer lands: picking A then B quickly must
  // never show A's templates (and save A's choice) while B is picked.
  const previewSeq = useRef(0);
  const [previewErr, setPreviewErr] = useState('');
  const loadPreview = useCallback((id) => {
    if (!id) return;
    const n = ++previewSeq.current;
    setPreviewBusy(true);
    setPreviewErr('');
    api.getEntitySignatureTemplates(id)
      .then(d => { if (n === previewSeq.current) { setData(d); setSelectedTemplate(d.template); setColor(d.color || ''); } })
      .catch(e => { if (n === previewSeq.current) setPreviewErr(e?.message || 'Could not load the signature templates.'); })
      .finally(() => { if (n === previewSeq.current) setPreviewBusy(false); });
  }, []);

  // A new color re-draws the gallery in it before Save (debounced; only the
  // pictures change, never the template picked).
  useEffect(() => {
    if (!data || !companyId || !colorOk) return undefined;
    const t = setTimeout(() => {
      const n = ++previewSeq.current;
      api.getEntitySignatureTemplates(companyId, color)
        .then(d => { if (n === previewSeq.current) setData(cur => (cur ? { ...cur, templates: d.templates } : cur)); })
        .catch(() => {});
    }, 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a color change re-draws
  }, [color]);

  // Both halves load once, when the group mounts (it is always open now).
  // A failed load says so with Retry - never "No companies yet".
  const [entitiesErr, setEntitiesErr] = useState('');
  const loadEntities = useCallback(() => {
    setEntitiesErr('');
    setLoaded(false);
    api.getEntities().then(rows => {
      setEntities(rows || []);
      const first = (company && rows?.some(r => r.id === company)) ? company : rows?.[0]?.id;
      if (first) { setCompanyId(first); loadPreview(first); }
    }).catch(e => setEntitiesErr(e?.message || 'Could not load the companies.')).finally(() => setLoaded(true));
  }, [company, loadPreview]);
  const loadOverrides = useCallback(() => {
    setOverridesState('loading');
    api.getSignatureSenderOverrides()
      .then(d => { setOverrideTemplates(d.templates || []); setOverrides(d.senderOverrides || []); setSavedOverrides(d.senderOverrides || []); setOverridesState('ok'); })
      .catch(e => { setOverridesErr(e?.message || 'Could not load the sender overrides.'); setOverridesState('error'); });
  }, []);
  useEffect(() => {
    loadEntities();
    if (!company) loadOverrides();
  }, [loadEntities, loadOverrides, company]);

  // Another company in the box drops an unsaved template choice: ask first.
  async function pickCompany(id) {
    if (id === companyId) return;
    if (companyDirty) {
      const name = entities.find(en => en.id === companyId)?.name || 'this company';
      const ok = await dialog.confirm(`The signature changes you made for ${name} have not been saved. If you switch companies now, it will be lost.`,
        { title: 'Discard Unsaved Changes?', confirmText: 'Discard Changes', cancelText: 'Keep Editing', danger: true });
      if (!ok) return;
    }
    setCompanyId(id);
    setData(null);
    loadPreview(id);
  }

  function removeOverride(idx) {
    setOverrides(rows => rows.filter((_, i) => i !== idx));
  }

  // Resolves true once everything saved (the prompt's Save and Leave).
  async function save() {
    if (busy || !dirty) return !dirty;
    if (colorDirty && !colorOk) { toastErr('Enter a hex color such as #1f8a4d.'); return false; }
    const forCompany = companyId;
    setBusy(true);
    let ok = true;
    try {
      if (companyDirty) {
        const row = await api.updateEntity(forCompany, { signature_template: selectedTemplate, signature_color: color });
        setData(d => (d ? { ...d, template: selectedTemplate, color: row?.signatureColor ?? color.toLowerCase() } : d));
      }
      if (overridesDirty) {
        // Only what this person changed: an override somebody else added or
        // edited meanwhile stays theirs.
        const was = new Map(savedOverrides.map(g => [g.id, JSON.stringify(g)]));
        const d = await api.patchSignatureSenderOverrides({
          changed: overrides.filter(g => was.get(g.id) !== JSON.stringify(g)),
          removed: savedOverrides.filter(g => !overrides.some(o => o.id === g.id)).map(g => g.id),
        });
        setOverrideTemplates(d.templates || []);
        setOverrides(d.senderOverrides || []);
        setSavedOverrides(d.senderOverrides || []);
      }
      toastOk(companyDirty && !overridesDirty
        ? 'Signature saved. It applies to every employee at this company.'
        : 'Email signature settings saved.');
    } catch (e) { ok = false; toastErr(e?.message || 'Could not save.'); }
    setBusy(false);
    return ok;
  }
  useGroupDirty(dirty, save);
  function discard() {
    if (data) { setSelectedTemplate(data.template); setColor(data.color || ''); }
    setOverrides(savedOverrides);
  }

  return (
    <Group {...GROUP_META['email-signature']} {...chrome}>
      {entities.length === 0 ? (
        entitiesErr ? <ErrorLine text={entitiesErr} onRetry={loadEntities} />
          : <div style={{ fontSize: 13, color: 'var(--muted)' }}>{loaded ? 'No companies yet. Add one under Settings > Companies first.' : 'Loading…'}</div>
      ) : (
        <>
          {!company && (
            <div style={{ marginBottom: 14 }}>
              <label htmlFor="sig-company" className="nx-set-label">Company</label>
              <select id="sig-company" className="form-input" style={{ width: '100%', maxWidth: 320 }} value={companyId} onChange={e => pickCompany(e.target.value)}>
                {entities.map(en => <option key={en.id} value={en.id}>{en.name}</option>)}
              </select>
            </div>
          )}
          {previewErr && !data ? (
            <ErrorLine text={previewErr} onRetry={() => loadPreview(companyId)} />
          ) : previewBusy && !data ? (
            <Spinner size="inline" />
          ) : data && (
            <>
              <div style={{ marginBottom: 14 }}>
                <SignatureColorRow id="sig-color" value={color} onChange={setColor} />
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', gap: 10, marginBottom: 14 }}>
                {data.templates.map(t => {
                  const selected = t.id === selectedTemplate;
                  return (
                    <div key={t.id} role="button" tabIndex={0} onClick={() => setSelectedTemplate(t.id)}
                      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSelectedTemplate(t.id); } }}
                      style={{
                        textAlign: 'left', cursor: 'pointer', padding: 10, borderRadius: 8,
                        border: selected ? '2px solid hsl(var(--color-green))' : '1px solid var(--line)',
                        background: 'var(--card)', position: 'relative',
                      }}>
                      <button type="button" title={`Preview ${t.label} full-size`} aria-label={`Preview ${t.label} full-size`}
                        className="nx-set-icon-btn" onClick={e => { e.stopPropagation(); setZoomTemplate(t); }}
                        style={{ position: 'absolute', top: 6, right: 6, zIndex: 1 }}>
                        <Eye size={14} />
                      </button>
                      <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--ink)', marginBottom: 6, minHeight: 28, paddingRight: 34, display: 'flex', alignItems: 'center', gap: 4 }}>
                        {t.label}
                        {selected && <Check size={12} style={{ color: 'hsl(var(--color-green))' }} />}
                      </div>
                      <SignaturePaper html={t.html} />
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </>
      )}

      {!company && <div style={{ marginTop: 28, paddingTop: 20, borderTop: '1px solid var(--line)' }}>
        <div className="nx-set-label" style={{ fontSize: 13, color: 'var(--ink)' }}>Sender Template Overrides</div>
        <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 10 }}>
          A custom signature for specific email addresses, such as a shared inbox or someone who needs a different layout. Overrides apply in every company, and every field is entered here rather than taken from the directory.
          {overridesLocked && <> Only a Super Administrator can change this.</>}
        </div>
        {overridesState === 'error' && <ErrorLine text={overridesErr} onRetry={loadOverrides} />}
        {overridesState === 'loading' && <SkeletonBlocks count={1} height={92} borderRadius={8} />}
        {overridesState === 'ok' && <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', gap: 10 }}>
          {overrides.map((grp, idx) => (
            <div key={grp.id || idx} style={{ textAlign: 'left', padding: 10, borderRadius: 8, border: '1px solid var(--line)', background: 'var(--card)', position: 'relative' }}>
              {!overridesLocked && <div style={{ position: 'absolute', top: 6, right: 6, display: 'flex', gap: 4, zIndex: 1 }}>
                <button type="button" title="Edit" aria-label={`Edit ${grp.label || grp.emails?.[0] || 'override'}`} className="nx-set-icon-btn" onClick={() => setOverrideModal(idx)}>
                  <Pencil size={14} />
                </button>
                <button type="button" title="Remove" aria-label={`Remove ${grp.label || grp.emails?.[0] || 'override'}`} className="nx-set-icon-btn" style={{ color: 'hsl(var(--color-red))' }} onClick={() => removeOverride(idx)}>
                  <Trash2 size={14} />
                </button>
              </div>}
              <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--ink)', marginBottom: 4, paddingRight: 64, minHeight: 28, display: 'flex', alignItems: 'center', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {grp.label || grp.emails?.[0] || 'Untitled'}
              </div>
              <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 6, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {(grp.emails || []).join(', ') || 'No addresses yet'}
              </div>
              {grp.previewHtml ? <SignaturePaper html={grp.previewHtml} /> : (
                <div style={{ fontSize: 12, color: 'var(--muted)', fontStyle: 'italic' }}>Not saved yet</div>
              )}
            </div>
          ))}
          {!overridesLocked && <div role="button" tabIndex={0} onClick={() => setOverrideModal('new')}
            onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setOverrideModal('new'); } }}
            style={{
              display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 4,
              minHeight: 92, cursor: 'pointer', borderRadius: 8, border: '1.5px dashed var(--line)',
              background: 'transparent', color: 'var(--muted)',
            }}>
            <Plus size={18} />
            <span style={{ fontSize: 12, fontWeight: 600 }}>Add Override</span>
          </div>}
        </div>}
      </div>}

      {entities.length > 0 && (
        <SaveRow dirty={dirty} busy={busy} onSave={save} onDiscard={discard}
          note={company ? 'The template applies to every employee at this company.' : 'The template applies to every employee at the company picked; overrides apply in every company.'} />
      )}

      {zoomTemplate && (
        <SignatureZoomModal title={zoomTemplate.label} html={zoomTemplate.html} onClose={() => setZoomTemplate(null)} />
      )}
      {overrideModal !== null && (
        <SenderOverrideModal
          templates={overrideTemplates}
          grp={overrideModal === 'new' ? null : overrides[overrideModal]}
          onClose={() => setOverrideModal(null)}
          onSaved={next => {
            setOverrides(rows => overrideModal === 'new' ? [...rows, next] : rows.map((r, i) => i === overrideModal ? next : r));
            setOverrideModal(null);
          }}
          toastOk={toastOk} toastErr={toastErr}
        />
      )}
    </Group>
  );
}

// Reorderable "detail rows" a sender override can show, in whatever order the
// admin drags them into (Sep 22, Pranshu: "i should drag and make the layout
// of template as needed"). Name/logo/social/closing keep each template's own
// fixed position - only this group is reorderable (backend: myhr._ordered_row_values).
const OVERRIDE_ROW_KEYS = ['role', 'phone', 'email', 'website', 'address'];
const OVERRIDE_ROW_LABELS = { role: 'Role', phone: 'Phone', email: 'Email', website: 'Website', address: 'Address' };

// Keeps `order` valid as custom fields are added/removed: drops any key that
// no longer exists (a stale "custom:N" past the end of the list), then
// appends anything valid that's missing (a freshly added custom field, or
// the initial default order for a brand-new override) - nothing is ever
// silently dropped from view just because the admin hasn't dragged it yet.
function reconcileOrder(order, customCount) {
  const valid = [...OVERRIDE_ROW_KEYS, ...Array.from({ length: customCount }, (_, i) => `custom:${i}`)];
  const validSet = new Set(valid);
  const kept = (order || []).filter(k => validSet.has(k));
  const missing = valid.filter(k => !kept.includes(k));
  return [...kept, ...missing];
}

const _OVERRIDE_FIELD_DEFS = [
  ['name', 'Name'], ['role', 'Role'], ['phone', 'Phone'], ['email', 'Email'],
  ['website', 'Website'], ['address', 'Address'],
  ['companyName', 'Company Name'], ['companyPhone', 'Company Phone'],
  ['facebookUrl', 'Facebook URL'], ['linkedinUrl', 'LinkedIn URL'], ['twitterUrl', 'Twitter URL'], ['instagramUrl', 'Instagram URL'],
  ['closing', 'Sign-Off'],
];
// logoUrl isn't in _OVERRIDE_FIELD_DEFS (it gets its own upload widget, not a
// plain text input) but still needs a default in `fields` - the backend's
// _OVERRIDE_FIELD_KEYS and every render function expect the key to exist.
const _EMPTY_OVERRIDE_FIELDS = { logoUrl: '', accent: '', ...Object.fromEntries(_OVERRIDE_FIELD_DEFS.map(([k]) => [k, ''])) };

function SenderOverrideModal({ templates, grp, onClose, onSaved, toastOk, toastErr }) {
  const [label, setLabel] = useState(grp?.label || '');
  const [emails, setEmails] = useState(grp?.emails || []);
  const [emailDraft, setEmailDraft] = useState('');
  const [template, setTemplate] = useState(grp?.template || templates?.[0]?.id || 'classic');
  const [fields, setFields] = useState({ ..._EMPTY_OVERRIDE_FIELDS, ...(grp?.fields || {}) });
  const [customFields, setCustomFields] = useState(grp?.customFields?.length ? grp.customFields : []);
  const [fieldOrder, setFieldOrder] = useState(() => reconcileOrder(grp?.fieldOrder, grp?.customFields?.length || 0));
  const [dragKey, setDragKey] = useState(null);
  const [previewHtml, setPreviewHtml] = useState(grp?.previewHtml || '');
  const [logoBusy, setLogoBusy] = useState(false);
  const [zoomed, setZoomed] = useState(false);
  const debounceRef = useRef(null);
  const accentOk = !fields.accent || SIG_HEX.test(fields.accent);
  // What the sheet opened with - a close with anything changed asks first.
  const [initial] = useState(() => JSON.stringify([label, emails, template, fields, customFields, fieldOrder]));
  const changed = JSON.stringify([label, emails, template, fields, customFields, fieldOrder]) !== initial;
  async function requestClose() {
    if (changed && !(await dialog.confirm('This override has changes that are not kept yet. Close it and lose them?',
      { title: 'Discard Unsaved Changes?', confirmText: 'Discard Changes', cancelText: 'Keep Editing', danger: true }))) return;
    onClose();
  }

  function setFieldValue(key, val) { setFields(f => ({ ...f, [key]: val })); }

  async function uploadLogo(file) {
    if (!file) return;
    setLogoBusy(true);
    try {
      const form = new FormData();
      form.append('file', file);
      const { logoUrl } = await api.uploadSenderOverrideLogo(form);
      setFieldValue('logoUrl', logoUrl);
      toastOk?.('Logo uploaded.');
    } catch (e) { toastErr?.(e?.message || 'Could not upload logo.'); }
    setLogoBusy(false);
  }

  function addCustomField() {
    const next = [...customFields, { label: '', value: '' }];
    setCustomFields(next);
    setFieldOrder(o => reconcileOrder(o, next.length));
  }
  function setCustomField(i, key, val) {
    setCustomFields(cf => cf.map((r, idx) => idx === i ? { ...r, [key]: val } : r));
  }
  function removeCustomField(i) {
    const next = customFields.filter((_, idx) => idx !== i);
    setCustomFields(next);
    // Indices shift on removal - remap "custom:N" keys onto the new array,
    // then reconcile so nothing stale or out-of-range survives.
    setFieldOrder(o => reconcileOrder(
      o.filter(k => k !== `custom:${i}`).map(k => {
        if (!k.startsWith('custom:')) return k;
        const n = Number(k.slice(7));
        return n > i ? `custom:${n - 1}` : k;
      }),
      next.length,
    ));
  }

  function commitEmailDraft() {
    const v = emailDraft.trim().toLowerCase();
    setEmailDraft('');
    if (v && v.includes('@') && !emails.includes(v)) setEmails(e => [...e, v]);
  }
  function removeEmail(email) { setEmails(e => e.filter(x => x !== email)); }

  function reorderRow(from, to) {
    if (!from || from === to) return;
    setFieldOrder(order => {
      const next = order.filter(k => k !== from);
      const idx = next.indexOf(to);
      next.splice(idx >= 0 ? idx : next.length, 0, from);
      return next;
    });
  }

  // One place up (-1) or down (1), for a finger and the keyboard.
  function stepRow(key, by) {
    const i = rowKeys.indexOf(key);
    if (!rowKeys[i + by]) return;
    const next = [...rowKeys];
    [next[i], next[i + by]] = [next[i + by], next[i]];
    setFieldOrder(next);
  }

  // Live preview - debounced, never persisted; mirrors the exact render path
  // a real send takes (backend reuses myhr._render_override_signature).
  useEffect(() => {
    clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      api.previewSenderOverride({ template, fields, custom_fields: customFields, field_order: fieldOrder })
        .then(r => setPreviewHtml(r.html))
        .catch(() => {});
    }, 400);
    return () => clearTimeout(debounceRef.current);
  }, [template, fields, customFields, fieldOrder]);

  // Ctrl+V a logo anywhere in the sheet (house rule for image uploads).
  function onPaste(e) {
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA') && t.type !== 'file') {
      if (![...(e.clipboardData?.items || [])].some(it => it.type?.startsWith('image/'))) return;
    }
    const file = imageFromPaste(e);
    if (file && !logoBusy) { e.preventDefault(); uploadLogo(file); }
  }

  function save() {
    if (!accentOk) { toastErr?.('Enter a hex color such as #1f8a4d.'); return; }
    onSaved({
      id: grp?.id || '', label, emails, template, fields, customFields, fieldOrder, previewHtml,
    });
  }

  const inputStyle = { width: '100%' };
  const labelStyle = { fontSize: 12, fontWeight: 600, color: 'var(--muted)', display: 'block', marginBottom: 5 };
  const rowKeys = reconcileOrder(fieldOrder, customFields.length);

  return (
    <div className="modal-overlay" style={{ zIndex: 1300 }} onPaste={onPaste}
      onClick={e => e.target === e.currentTarget && requestClose()}
      onKeyDown={e => { if (e.key === 'Escape' && !zoomed) { e.stopPropagation(); requestClose(); } }}>
      <div className="modal-content nx-popup" role="dialog" aria-modal="true" aria-label={grp ? 'Edit Override' : 'Add Override'}
        style={{ padding: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '14px 18px', borderBottom: '1px solid var(--line)' }}>
          <span style={{ fontSize: 13, fontWeight: 700, flex: 1, color: 'var(--ink)' }}>{grp ? 'Edit Override' : 'Add Override'}</span>
          <button onClick={requestClose} aria-label="Close" style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--muted)', display: 'flex', padding: 4 }}>
            <X size={18} />
          </button>
        </div>
        <div style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div>
            <label style={labelStyle}>Label (Optional)</label>
            <input className="form-input" style={inputStyle} value={label} onChange={e => setLabel(e.target.value)} placeholder="e.g. Sales Team" />
          </div>

          <div>
            <label style={labelStyle}>Applies To</label>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 6 }}>
              {emails.map(email => (
                <span key={email} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, background: 'var(--paper)', border: '1px solid var(--line)', borderRadius: 20, padding: '3px 6px 3px 10px' }}>
                  {email}
                  <button type="button" onClick={() => removeEmail(email)} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--muted)', display: 'flex', padding: 2 }}>
                    <X size={11} />
                  </button>
                </span>
              ))}
            </div>
            <input className="form-input" style={inputStyle} value={emailDraft} placeholder="Type an email, press Enter or comma to add"
              onChange={e => setEmailDraft(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter' || e.key === ',' || e.key === 'Tab') { e.preventDefault(); commitEmailDraft(); } }}
              onBlur={commitEmailDraft} />
            <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 4 }}>An employee's address or a shared inbox. It does not need a Nexus account.</div>
          </div>

          <div>
            <label style={labelStyle}>Template</label>
            <select className="form-input" style={inputStyle} value={template} onChange={e => setTemplate(e.target.value)}>
              {templates.map(t => <option key={t.id} value={t.id}>{t.label}</option>)}
            </select>
          </div>

          <div>
            <label style={labelStyle}>Logo</label>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              {fields.logoUrl && <img src={fields.logoUrl} alt="" style={{ height: 32, maxWidth: 120, objectFit: 'contain', borderRadius: 4, background: '#fff', border: '1px solid var(--line)' }} />}
              <label className="secondary-btn" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer', opacity: logoBusy ? 0.6 : 1 }}>
                {logoBusy ? <Spinner size={13} /> : <Upload size={13} />}
                {fields.logoUrl ? 'Replace' : 'Upload'}
                <input type="file" accept="image/*" style={{ display: 'none' }} disabled={logoBusy}
                  onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) uploadLogo(f); }} />
              </label>
              <span style={{ fontSize: 12, color: 'var(--muted)' }}>or press Ctrl+V to paste one</span>
              {fields.logoUrl && (
                <button type="button" aria-label="Remove logo" onClick={() => setFieldValue('logoUrl', '')}
                  style={{ background: 'none', border: '1px solid var(--line)', borderRadius: 6, cursor: 'pointer', color: 'hsl(var(--color-red))', display: 'flex', alignItems: 'center', padding: '4px 8px' }}>
                  <X size={13} />
                </button>
              )}
            </div>
          </div>

          <SignatureColorRow id="sig-override-color" value={fields.accent || ''} onChange={v => setFieldValue('accent', v)} />

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            {_OVERRIDE_FIELD_DEFS.map(([key, fieldLabel]) => (
              <div key={key}>
                <label style={labelStyle}>{fieldLabel}</label>
                <input className="form-input" style={inputStyle} value={fields[key] || ''} onChange={e => setFieldValue(key, e.target.value)} />
              </div>
            ))}
          </div>

          <div>
            <label style={labelStyle}>Custom Fields</label>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {customFields.map((f, i) => (
                <div key={i} style={{ display: 'flex', gap: 6 }}>
                  <input className="form-input" style={{ flex: 1 }} placeholder="Label" value={f.label} onChange={e => setCustomField(i, 'label', e.target.value)} />
                  <input className="form-input" style={{ flex: 1 }} placeholder="Value" value={f.value} onChange={e => setCustomField(i, 'value', e.target.value)} />
                  <button type="button" onClick={() => removeCustomField(i)}
                    style={{ background: 'none', border: '1px solid var(--line)', borderRadius: 6, cursor: 'pointer', color: 'hsl(var(--color-red))', display: 'flex', alignItems: 'center', padding: '0 8px' }}>
                    <X size={14} />
                  </button>
                </div>
              ))}
              <button type="button" className="secondary-btn" onClick={addCustomField}
                disabled={customFields.length >= 12}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 6, alignSelf: 'flex-start' }}>
                <Plus size={13} /> Add Field
              </button>
            </div>
          </div>

          <div>
            <label style={labelStyle}>Field Order</label>
            <div style={{ fontSize: 11, color: 'var(--muted)', marginBottom: 6 }}>Drag a field, or use its arrows, to set the order they appear in. Blank fields are left out.</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              {rowKeys.map((key, at) => {
                const rowLabel = key.startsWith('custom:')
                  ? (customFields[Number(key.slice(7))]?.label || `Custom Field ${Number(key.slice(7)) + 1}`)
                  : OVERRIDE_ROW_LABELS[key];
                return (
                  <div key={key} draggable
                    onDragStart={() => setDragKey(key)}
                    onDragOver={e => e.preventDefault()}
                    onDrop={e => { e.preventDefault(); reorderRow(dragKey, key); setDragKey(null); }}
                    onDragEnd={() => setDragKey(null)}
                    style={{
                      display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px', borderRadius: 6,
                      border: '1px solid var(--line)', background: 'var(--paper)', cursor: 'grab',
                      opacity: dragKey === key ? 0.45 : 1, fontSize: 13, color: 'var(--ink)',
                    }}>
                    <GripVertical size={14} style={{ color: 'var(--muted)', flexShrink: 0 }} />
                    <span style={{ flex: 1, minWidth: 0 }}>{rowLabel}</span>
                    <MoveButtons name={rowLabel} first={at === 0} last={at === rowKeys.length - 1} onMove={by => stepRow(key, by)} />
                  </div>
                );
              })}
            </div>
          </div>

          <div>
            <label style={{ ...labelStyle, display: 'flex', alignItems: 'center', gap: 6 }}>
              Preview
              <button type="button" title="Preview full-size" aria-label="Preview full-size" className="nx-set-icon-btn" onClick={() => setZoomed(true)}>
                <Eye size={14} />
              </button>
            </label>
            <SignaturePaper html={previewHtml} height={90} scale={0.85} />
          </div>

          <button className="primary-btn" onClick={save} disabled={!emails.length}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, alignSelf: 'flex-start' }}>
            <Check size={14} /> Save
          </button>
          <div style={{ fontSize: 11, color: 'var(--muted)' }}>Changes take effect when you click Save under Sender Template Overrides.</div>
        </div>
      </div>
      {zoomed && (
        <SignatureZoomModal title={label || 'Preview'} html={previewHtml} onClose={() => setZoomed(false)} />
      )}
    </div>
  );
}

// ── Work Site Library (Neil, Sep 25) - every site entered once, here; each
// company picks its own from Company Settings -> the company -> Work Sites.
function WorkSiteLibrarySection({ toastOk, toastErr, chrome }) {
  return (
    <Group {...GROUP_META['work-sites']} {...chrome}>
      <Suspense fallback={<SectionFallback />}>
        <WorkSiteLibrary toastOk={toastOk} toastErr={toastErr} />
      </Suspense>
    </Group>
  );
}

// ── Company page ─────────────────────────────────────────────────────────────
// The old Company Settings page (components/settings/CompanySetup.jsx), reused whole: at
// "Every company" it is the company list (Group Manager, Add Company); with a
// company picked it opens on that company and shows only the tabs the
// subject asked for, so Profile / Departments / Holiday Calendar sit under
// Companies, the company's sites under Locations, its Roles under People &
// Access, and so on. Entities come from the shell (the scope picker needs
// them too); sites are loaded here for the Locations tab.
function CompanyPage({ entities, refreshEntities, entityId = '', tabs = null, onOpen, onDirtyChange, toastOk, toastErr }) {
  const [sites, setSites] = useState([]);
  const [sitesErr, setSitesErr] = useState('');
  const loadSites = useCallback(() => api.getWorkSites().then(r => { setSites(r); setSitesErr(''); })
    .catch(e => setSitesErr(e?.message || 'Could not load the locations.')), []);
  useEffect(() => { loadSites(); }, [loadSites]);
  // The Locations tab says a failed load, never "No locations yet"; the other tabs do not read the sites.
  if (sitesErr && !sites.length && tabs?.length === 1 && tabs[0] === 'sites') return <ErrorLine text={sitesErr} onRetry={loadSites} />;
  return (
    <Suspense fallback={<SkeletonBlocks count={4} height={56} borderRadius={10} />}>
      <CompanySetupPage entities={entities} sites={sites} entityId={entityId} tabs={tabs} onOpen={onOpen} onDirtyChange={onDirtyChange}
        onChangedEntities={refreshEntities} onChangedSites={loadSites} toastOk={toastOk} toastErr={toastErr} />
    </Suspense>
  );
}

// The tabs of the old company page each company-face group shows.
const COMPANY_FACE_TABS = {
  'company-profile':    ['overview', 'departments', 'holidays'],
  'company-sites':      ['sites'],
  'company-roles':      ['roles'],
  'company-policy':     ['monitoring'],
  'company-checklists': ['checklists'],
};

// ── Settings ─────────────────────────────────────────────────────────────────
// Desktop (Oct 25 2026): a rail of subjects in four sections that stays in
// view, the filter at its top ('/' focuses it) and the subject on screen
// listing its groups as jump links; the subject header sticks to the top with
// the Scope switch in it. Phones: Settings opens on a list of the subjects
// and a subject opens on its own page with a way back. Subject, group and
// company live in the URL sub (see AdminConsole below); the filter text and
// the last jump are local (a jump scrolls, it adds no history entry).
function SettingsBody({ subject, group, company, home = false, onNavigate, onDirtyChange, entities, entitiesState = 'ok', refreshEntities, toast, toastOk, toastErr }) {
  // The role, plus the desk role for the Ticket Manager's `needs` (mayOpen).
  const role = useRole();
  const desk = useTicketAccess();
  const devSite = useDevSite().dev;
  const who = { ...role, desk, devSite };
  const narrow = useIsMobile('(max-width: 900px)');
  const [query, setQuery] = useState('');
  // A hyphen typed is a space ("time-off" finds Time Off); word starts still match "no-show".
  const needle = query.trim().toLowerCase().replace(/-+/g, ' ').trim();
  // What this person may open (mayOpen, from each group's `needs`): a
  // subject is in the rail when one of its groups opens somewhere; the groups
  // on the page are the ones that open at this scope - a company-only group
  // at "Every company" opens if it opens for some company, since picking the
  // company is the next click.
  const subjects = SUBJECTS.filter(s => GROUPS.some(g => g.subject === s.key && mayOpen(g, who, undefined)));
  const groups = ORDERED_GROUPS.filter(g => mayOpen(g, who, g.face === 'company' && !company ? undefined : company));

  const entity = company ? entities.find(e => e.id === company) : null;
  const companyName = entity?.name || '';
  // With a company picked, only subjects with a company face are live; the
  // rest stay where they are in the rail, dimmed, and open at Every company -
  // the rail never reshuffles when the scope changes.
  const isLive = useCallback((s) => !company || s.faces !== 'org', [company]);
  const live = subjects.filter(isLive);
  const activeSubject = live.find(s => s.key === subject) || live[0];

  // The groups a subject shows at this scope: its company face with a
  // company picked; otherwise its organization face, or (a per-company
  // subject such as Workforce Analytics) its company groups as pickers.
  const groupsFor = (s) => {
    const own = groups.filter(g => g.subject === s.key);
    if (company) return own.filter(g => g.face !== 'org');
    const org = own.filter(g => g.face !== 'company');
    return org.length ? org : own.filter(g => g.face === 'company');
  };
  const searchable = company ? groups.filter(g => g.face !== 'org') : groups;
  const matches = needle ? phraseMatches(searchable.filter(g => groupMatches(g, needle)), needle) : null;
  const counts = matches ? matches.reduce((m, g) => ({ ...m, [g.subject]: (m[g.subject] || 0) + 1 }), {}) : null;

  // Every group with unsaved changes (lib/groupDirty.js: a form says so
  // through the context its group binds in renderGroup; the Company profile
  // form through onDirtyChange). Leaving any of them - another subject or
  // scope here, another top tab or module above - asks first.
  // A group may hold several forms (lib/groupDirty.js counts each one), and
  // each dirty form may say how to save itself: `dirtyGroups` maps a dirty
  // group's id to those saves.
  const [dirtyGroups, setDirtyGroups] = useState(() => new Map());
  const reporters = useRef(new Map());
  const reporterFor = (id) => {
    if (!reporters.current.has(id)) {
      reporters.current.set(id, makeGroupReporter((d, saves) => setDirtyGroups(prev => {
        if (!d && !prev.has(id)) return prev;
        const next = new Map(prev);
        if (d) next.set(id, saves); else next.delete(id);
        return next;
      })));
    }
    return reporters.current.get(id);
  };
  const dirty = dirtyGroups.size > 0;
  // What is unsaved, by name, and one save for all of it when every dirty
  // form can save itself (the prompt's Save and Leave).
  const dirtyTitles = useMemo(() => [...dirtyGroups.keys()].map(id => GROUP_META[id]?.title || id), [dirtyGroups]);
  const saveDirty = useMemo(() => {
    const saves = [...dirtyGroups.values()].flat();
    return saves.length && saves.every(s => typeof s === 'function') ? () => saveAll(saves) : null;
  }, [dirtyGroups]);
  // Discard Changes really discards: the dirty groups remount from the saved
  // values (a dirty group stays mounted while hidden by the filter, so a
  // move that keeps it in the tree would otherwise keep its draft). The
  // app-wide prompt (browser Back, a bell) calls it too, through the meta.
  const [generation, setGeneration] = useState({});
  const discardDirty = useCallback(() => {
    const ids = [...dirtyGroups.keys()];
    setGeneration(gen => ids.reduce((m, id) => ({ ...m, [id]: (m[id] || 0) + 1 }), gen));
  }, [dirtyGroups]);
  useEffect(() => { onDirtyChange?.(dirty, { labels: dirtyTitles, save: saveDirty, discard: discardDirty }); }, [dirty, dirtyTitles, saveDirty, discardDirty, onDirtyChange]);
  // Leaving the Settings tab (Tools, Logs) unmounts every form: nothing is
  // unsaved any more, and no save of an unmounted form may be offered.
  useEffect(() => () => onDirtyChange?.(false, null), [onDirtyChange]);
  const [pending, setPending] = useState(null);
  const [saving, setSaving] = useState(false);
  // `keepQuery`: the move is the search itself (Search Every Company).
  const go = useCallback((target) => { if (!target?.keepQuery) setQuery(''); setPending(null); onNavigate(target); }, [onNavigate]);
  // Where the person already is (same subject and scope, and on a phone the
  // same page): nothing unmounts, so there is nothing to ask - clear the
  // filter, and land on the group when one is named.
  const isHere = (target) => {
    if (!target || (target.company || '') !== (company || '')) return false;
    if (narrow && !target.home !== !home) return false;   // a phone's subject list and a subject are two pages
    return target.home ? narrow : target.subject === activeSubject?.key;
  };
  const nav = (target) => {
    if (isHere(target)) {
      setQuery('');
      if (target.group && target.group !== group) onNavigate(target);
      return;
    }
    if (dirty) setPending(target); else go(target);
  };
  const discardAndGo = () => { discardDirty(); go(pending); };
  // Browser Back / Forward to another group of the subject and scope on
  // screen only scrolls - every form stays mounted, so it never asks.
  const hereKey = `${activeSubject?.key}|${company}|${narrow && home ? 'home' : ''}`;
  useEffect(() => {
    setPopStay(() => {
      const m = window.location.pathname.match(/^\/admin-console(?:\/([^/]*))?/);
      if (!m) return false;
      const r = resolveSub(decodeURIComponent(m[1] || ''));
      return r.tab === 'settings' && `${r.subject}|${r.company || ''}|${narrow && r.home ? 'home' : ''}` === hereKey;
    });
    return () => setPopStay(null);
  }, [hereKey, narrow]);
  const saveAndGo = async () => {
    if (!saveDirty) return;
    setSaving(true);
    const ok = await saveDirty();
    setSaving(false);
    if (ok) go(pending); else setPending(null);
  };
  const pickSubject = (key) => nav({ subject: key, group: '', company });
  // On the phone home list, a scope change stays on the list.
  const pickScope = (id) => nav(narrow && home ? { home: true, company: id } : { subject: activeSubject?.key || 'companies', group: '', company: id });
  const openSubject = (s) => (isLive(s) ? pickSubject(s.key) : nav({ subject: s.key, group: '', company: '' }));

  // A company in the address that is not one this person may open (an old
  // link, someone else's company, a typo): once the companies are known,
  // back to Every company - or, for someone whose access is limited to some
  // companies, their first one - with a notice. No panel mounts against it
  // meanwhile (`companyPending` below).
  // A company whose settings they may change (/roles/me manage_companies) is
  // always theirs to open. An unknown one is asked for again past the cache
  // once (someone may have just added it) before it is dropped.
  const knownCompany = !company || entities.some(e => e.id === company)
    || (Array.isArray(who.manageCompanies) && who.manageCompanies.includes(company));
  const entitiesKnown = entitiesState === 'ok' || entitiesState === 'denied';
  const refetchedFor = useRef('');
  useEffect(() => {
    if (!company || !entitiesKnown || knownCompany) return;
    if (refetchedFor.current !== company && entitiesState === 'ok') {
      refetchedFor.current = company;
      refreshEntities?.(true);
      return;
    }
    const fallback = Array.isArray(who.hrScope) ? (entities[0]?.id || '') : '';
    toast?.(fallback ? 'That company is not one you can open - showing one of yours.' : 'That company is not one you can open - showing every company.', 'error');
    go(home ? { home: true, company: fallback } : { subject: subject || 'companies', group: '', company: fallback });
  }, [company, entitiesKnown, knownCompany, entities]);   // eslint-disable-line react-hooks/exhaustive-deps
  const companyPending = !!company && !knownCompany;

  // A jump within the subject on screen (rail links, the "Different for"
  // line): scroll there and move focus to the group's title. Nothing
  // unmounts, so there is nothing unsaved to ask about, and no history entry.
  const here = `${activeSubject?.key}|${company}`;
  const [jumped, setJumped] = useState({ at: '', id: '' });
  const current = jumped.at === here ? jumped.id : group;
  const jump = (g) => {
    const el = document.getElementById(`setting-${g.id}`);
    const calm = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
    el?.scrollIntoView?.({ block: 'start', behavior: calm ? 'auto' : 'smooth' });
    el?.querySelector?.('h4')?.focus?.({ preventScroll: true });
    setJumped({ at: here, id: g.id });
  };

  // What each group reported about the picked company (true: its own value,
  // false: the default), for the subject's "Different for" line.
  const [overrides, setOverrides] = useState({});
  const report = useCallback((id, v) => {
    const k = `${company}|${id}`;
    setOverrides(m => (m[k] === v ? m : { ...m, [k]: v }));
  }, [company]);

  const sections = matches
    ? live.map(s => ({ s, items: matches.filter(g => g.subject === s.key) })).filter(x => x.items.length)
    : (activeSubject ? [{ s: activeSubject, items: groupsFor(activeSubject) }] : []);
  // A subject's lone group renders bare: the subject header already names it.
  const bareId = !matches && sections[0]?.items.length === 1 ? sections[0].items[0].id : '';
  // A subject's first group named like the subject (Companies under
  // Companies) keeps its line and scope but not a second title (Neil, 12/09/2026).
  const firstGroup = !matches ? sections[0]?.items[0] : null;
  const untitledId = firstGroup && firstGroup.id !== bareId
    && String(firstGroup.title || '').trim().toLowerCase() === String(sections[0].s?.label || '').trim().toLowerCase() ? firstGroup.id : '';
  // Groups stay mounted while the filter hides them (Oct 2026: a search used
  // to unmount the subject's groups and their drafts with them): the subject
  // on screen keeps every group in the tree, and so does any group with
  // unsaved changes - a search result edited and then filtered away keeps
  // its draft until it is saved or discarded.
  const shownIds = new Set(sections.flatMap(x => x.items.map(g => g.id)));
  const keptHidden = [
    ...(activeSubject ? groupsFor(activeSubject) : []),
    ...searchable.filter(g => dirtyGroups.has(g.id)),
  ].filter((g, i, all) => !shownIds.has(g.id) && all.findIndex(x => x.id === g.id) === i);

  // Every group sits in a wrapper with the same key wherever it shows (or
  // hides), all under one parent, so React moves it instead of remounting.
  function renderGroup(g, hidden = false) {
    return (
      <div key={`${g.id}-${company}-${generation[g.id] || 0}`} hidden={hidden || undefined} data-setting-group={g.id}>
        <GroupDirtyContext.Provider value={reporterFor(g.id)}>
          {renderGroupBody(g)}
        </GroupDirtyContext.Provider>
      </div>
    );
  }
  function renderGroupBody(g) {
    const id = g.id;
    const chrome = { bare: id === bareId, untitled: id === untitledId, highlight: id === group, company: companyName, flush: !!g.flush, marks: matches ? searchWords(needle) : null };
    const key = `${id}-${company}`;
    const pickFor = (cid) => nav({ subject: g.subject, group: id, company: cid });
    // A per-company setting at "Every company": the companies and where each stands.
    if (g.scope === 'company' && !company && COMPANY_STATE[id]) {
      return (
        <Group key={key} {...g} {...chrome} flush>
          <CompanyStates entities={entities} stateOf={COMPANY_STATE[id]} onPick={pickFor} listState={entitiesState} />
        </Group>
      );
    }
    // A layered setting at "Every company": the default, and who keeps their own.
    const footer = g.scope === 'layered' && !company && COMPANY_STATE[id]
      ? <CompanyOverrides entities={entities} stateOf={COMPANY_STATE[id]} onPick={pickFor} lead={OWN_LINE[id]} /> : null;
    const layered = { report, footer };
    // The shift settings, one slice per group. Requests links to Time Off &
    // Leave only for someone a leave group opens for (mayOpen, via `subjects`).
    if (g.part) {
      // mayOpen at the scope it lands on: this company's leave groups, else
      // (none of them open here) Every company's - never an empty page.
      const leaveAt = (cid) => GROUPS.some(x => x.subject === 'leave' && (cid ? x.face !== 'org' : x.face !== 'company') && mayOpen(x, who, cid));
      const leaveCompany = leaveAt(company) ? company : (company && leaveAt('') ? '' : null);
      const onOpenLeave = g.part === 'requests' && leaveCompany !== null
        ? () => nav({ subject: 'leave', group: '', company: leaveCompany })
        : undefined;
      return <LazyPanelSection key={key} id={id} Panel={ShiftSettingsPanel} part={g.part} chrome={chrome} {...layered} toastOk={toastOk} toastErr={toastErr} company={company} onOpenLeave={onOpenLeave} />;
    }
    // A company-only group at "Every company": pick the company first.
    if (g.face === 'company' && !company) {
      return (
        <Group key={key} {...g} {...chrome} flush>
          <CompanyStates entities={entities} onPick={pickFor} lead={`${g.title} is set per company. Open one:`} listState={entitiesState} />
        </Group>
      );
    }
    if (COMPANY_FACE_TABS[id]) {
      return (
        <Group key={key} {...g} {...chrome}>
          <CompanyPage entities={entities} refreshEntities={refreshEntities} entityId={company} tabs={COMPANY_FACE_TABS[id]}
            onDirtyChange={id === 'company-profile' ? reporterFor(id) : undefined} toastOk={toastOk} toastErr={toastErr} />
        </Group>
      );
    }
    switch (id) {
      case 'company-list':
        return (
          <Group key={key} {...g} {...chrome}>
            {/* Not before the companies are in: an empty list there reads "No companies yet". */}
            {entitiesState === 'loading' ? <SkeletonBlocks count={4} height={56} borderRadius={10} /> : (
              <CompanyPage entities={entities} refreshEntities={refreshEntities} onOpen={cid => nav({ subject: 'companies', group: '', company: cid })}
                onDirtyChange={reporterFor(id)} toastOk={toastOk} toastErr={toastErr} />
            )}
          </Group>
        );
      case 'email-signature':      return <EmailSignatureSection key={key} chrome={chrome} company={company} toastOk={toastOk} toastErr={toastErr} />;
      case 'work-sites':           return <WorkSiteLibrarySection key={key} chrome={chrome} toastOk={toastOk} toastErr={toastErr} />;
      case 'service-desk':         return <ServiceDeskSection key={key} chrome={chrome} company={company} />;
      case 'task-notifications':   return <TaskNotificationsSection key={key} chrome={chrome} toastOk={toastOk} toastErr={toastErr} />;
      case 'daily-briefing':       return <DailyBriefingSection key={key} chrome={chrome} toastOk={toastOk} toastErr={toastErr} />;
      case 'weekly-digest':        return <WeeklyDigestSection key={key} chrome={chrome} toastOk={toastOk} toastErr={toastErr} />;
      case 'workforce-scorecard':  return <WorkforceScorecardSection key={key} chrome={chrome} toastOk={toastOk} toastErr={toastErr} />;
      case 'hr-reminders':         return <HrRemindersSection key={key} chrome={chrome} />;
      case 'equipment-reminders':  return <LazyPanelSection key={key} id={id} Panel={EquipmentReminderSettings} chrome={chrome} />;
      case 'kb-reminders':         return <LazyPanelSection key={key} id={id} Panel={KbReminderSettings} chrome={chrome} />;
      case 'item-types':           return <ItemSettingsSection key={key} chrome={chrome} toast={toast} />;
      // Built of rows since 11/02/2026, so edge to edge like the other row panels.
      case 'sign-in-sessions':     return <LazyPanelSection key={key} id={id} Panel={SecuritySettings} chrome={{ ...chrome, flush: true }} toastOk={toastOk} toastErr={toastErr} />;
      case 'brand-color':          return <LazyPanelSection key={key} id={id} Panel={BrandColorPanel} chrome={chrome} toastOk={toastOk} toastErr={toastErr} />;
      case 'email-appearance':     return <LazyPanelSection key={key} id={id} Panel={EmailAppearancePanel} chrome={chrome} toastOk={toastOk} toastErr={toastErr} />;
      case 'signin-policy':        return <LazyPanelSection key={key} id={id} Panel={SignInPolicyPanel} chrome={chrome} toastOk={toastOk} toastErr={toastErr} />;
      case 'diagram-ai':           return <LazyPanelSection key={key} id={id} Panel={DiagramAiSettings} chrome={chrome} toastOk={toastOk} toastErr={toastErr} />;
      case 'access':
        return (
          <Group key={key} {...g} {...chrome}>
            <Suspense fallback={<SkeletonBlocks count={4} height={56} borderRadius={10} />}>
              <RolesAccess embedded />
            </Suspense>
          </Group>
        );
      case 'timeclock-policy':
        return <PayRulesSection key={key} chrome={chrome} company={company} {...layered} toastOk={toastOk} toastErr={toastErr} />;
      case 'hiring-documents':     return <HiringSetupSection key={key} id={id} Modal={PacketsModal} label="Open Hiring Documents" chrome={chrome} toastOk={toastOk} toastErr={toastErr} modalProps={company ? { companyId: company, lockCompany: true } : undefined} />;
      case 'timesheet-approval-due': return <LazyPanelSection key={key} id={id} Panel={ApprovalDueSettings} chrome={chrome} {...layered} toastOk={toastOk} toastErr={toastErr} company={company} />;
      case 'payroll-export-codes': return <LazyPanelSection key={key} id={id} Panel={PayrollExportCodes} chrome={chrome} report={report} toastOk={toastOk} toastErr={toastErr} company={company} />;
      case 'pay-premiums':         return <LazyPanelSection key={key} id={id} Panel={PayPremiums} chrome={chrome} report={report} toastOk={toastOk} toastErr={toastErr} company={company} />;
      case 'india-contractor-policy': return <LazyPanelSection key={key} id={id} Panel={IndiaContractorPolicySettings} chrome={chrome} {...layered} toastOk={toastOk} toastErr={toastErr} company={company} />;
      case 'hiring-setup':         return <LazyPanelSection key={key} id={id} Panel={HiringSetupCheck} chrome={chrome} />;
      case 'interview-questionnaires': return <HiringSetupSection key={key} id={id} Modal={QuestionnairesModal} label="Open Questionnaires" chrome={chrome} toastOk={toastOk} toastErr={toastErr} />;
      case 'checklist-library':    return <LazyPanelSection key={key} id={id} Panel={ChecklistLibrary} chrome={chrome} toastOk={toastOk} toastErr={toastErr} />;
      case 'documents-wanted':     return <LazyPanelSection key={key} id={id} Panel={DocumentsWantedSettings} chrome={chrome} toastOk={toastOk} toastErr={toastErr} />;
      case 'employee-handbook':    return <LazyPanelSection key={key} id={id} Panel={EmployeeHandbookSettings} chrome={chrome} toastOk={toastOk} toastErr={toastErr} />;
      case 'offboard-handover':    return <LazyPanelSection key={key} id={id} Panel={OffboardHandoverSettings} chrome={chrome} toastOk={toastOk} toastErr={toastErr} />;
      case 'probation':            return <LazyPanelSection key={key} id={id} Panel={ProbationSettings} chrome={chrome} {...layered} toastOk={toastOk} toastErr={toastErr} company={company} />;
      case 'shift-types':          return <LazyPanelSection key={key} id={id} Panel={ShiftTypesPanel} chrome={chrome} toastOk={toastOk} toastErr={toastErr} company={company} />;
      case 'shift-groups':         return <LazyPanelSection key={key} id={id} Panel={ShiftGroupsPanel} chrome={chrome} toastOk={toastOk} toastErr={toastErr} company={company} />;
      case 'shift-weather':        return <LazyPanelSection key={key} id={id} Panel={WeatherSettingsPanel} chrome={chrome} toastOk={toastOk} toastErr={toastErr} company={company} />;
      case 'dev-testers':          return <LazyPanelSection key={key} id={id} Panel={DevTestersPanel} chrome={chrome} toastOk={toastOk} toastErr={toastErr} />;
      case 'ops-cubby-push':       return <LazyPanelSection key={key} id={id} Panel={OpsSettingsPanel} chrome={chrome} toastOk={toastOk} toastErr={toastErr} />;
      case 'ops-cubby-tasks':      return <LazyPanelSection key={key} id={id} Panel={CubbyTasksSettingsPanel} chrome={chrome} toastOk={toastOk} toastErr={toastErr} />;
      case 'ops-tenant-access':    return <LazyPanelSection key={key} id={id} Panel={OpsAccessSettingsPanel} chrome={chrome} toastOk={toastOk} toastErr={toastErr} />;
      case 'property-connections': return <LazyPanelSection key={key} id={id} Panel={PropertyConnectionsPanel} chrome={chrome} toastOk={toastOk} toastErr={toastErr} />;
      // Phase 3: the strays, each the component its module owns.
      case 'payroll-readiness':    return <LazyPanelSection key={key} id={id} Panel={ReadinessThresholds} chrome={chrome} {...layered} toastOk={toastOk} toastErr={toastErr} company={company} />;
      case 'ca-min-wage':          return <LazyPanelSection key={key} id={id} Panel={MinWageForm} chrome={chrome} toastOk={toastOk} toastErr={toastErr} />;
      case 'california-vacation':  return <LazyPanelSection key={key} id={id} Panel={CaVacationSettings} chrome={chrome} toastOk={toastOk} toastErr={toastErr} />;
      case 'leave-policies':       return <LazyPanelSection key={key} id={id} Panel={LeaveSetup} chrome={chrome} toastOk={toastOk} toastErr={toastErr} />;
      case 'time-off-reasons':     return <LazyPanelSection key={key} id={id} Panel={TimeOffReasons} chrome={chrome} {...layered} toastOk={toastOk} toastErr={toastErr} company={company} />;
      case 'construction-change-limit': return <LazyPanelSection key={key} id={id} Panel={ChangeOrderLimit} chrome={chrome} {...layered} toastOk={toastOk} toastErr={toastErr} company={company} />;
      case 'leave-year-end':       return <LazyPanelSection key={key} id={id} Panel={LeaveYearEndSettings} chrome={chrome} {...layered} toastOk={toastOk} toastErr={toastErr} company={company} />;
      case 'timeoff-approval':     return <LazyPanelSection key={key} id={id} Panel={TimeOffApprovalSettings} chrome={chrome} {...layered} toastOk={toastOk} toastErr={toastErr} company={company} />;
      case 'timeoff-outlook':      return <LazyPanelSection key={key} id={id} Panel={TimeOffOutlookSettings} chrome={chrome} {...layered} toastOk={toastOk} toastErr={toastErr} company={company} />;
      case 'intacct-nightly':      return <LazyPanelSection key={key} id={id} Panel={IntacctNightlySync} chrome={chrome} toastOk={toastOk} toastErr={toastErr} company={company} embedded />;
      case 'letterheads':          return <LazyPanelSection key={key} id={id} Panel={LetterheadsPanel} chrome={chrome} toastOk={toastOk} toastErr={toastErr} />;
      case 'headcount-requests':   return <LazyPanelSection key={key} id={id} Panel={HeadcountSwitch} chrome={chrome} toastOk={toastOk} toastErr={toastErr} company={company} />;
      case 'hr-letters':           return <LazyPanelSection key={key} id={id} Panel={HrLettersSettings} chrome={chrome} {...layered} toastOk={toastOk} toastErr={toastErr} company={company} />;
      case 'federal-forms':        return <LazyPanelSection key={key} id={id} Panel={FederalFormsStatus} chrome={chrome} />;
      case 'ticket-property-rules': return <LazyPanelSection key={key} id={id} Panel={TicketPropertyRulesPanel} chrome={chrome} toastOk={toastOk} toastErr={toastErr} />;
      case 'ops-unit-rules':       return <LazyPanelSection key={key} id={id} Panel={UnitRulesPanel} chrome={chrome} />;
      case 'accounting-refi-spread': return <LazyPanelSection key={key} id={id} Panel={RefiSpreadPanel} chrome={chrome} />;
      case 'connections-google':   return <LazyPanelSection key={key} id={id} Panel={MarketingConnectionsPanel} chrome={chrome} />;
      case 'marketing-location-groups': return <LazyPanelSection key={key} id={id} Panel={LocationGroupsSettingsPanel} chrome={chrome} toastOk={toastOk} toastErr={toastErr} />;
      case 'app-ratings':          return <LazyPanelSection key={key} id={id} Panel={AppRatingsPanel} chrome={chrome} />;
      case 'employee-custom-fields': return <LazyPanelSection key={key} id={id} Panel={EmployeeCustomFieldsSettings} chrome={chrome} toastOk={toastOk} toastErr={toastErr} company={company} />;
      case 'performance-scorecards': return <LazyPanelSection key={key} id={id} Panel={ScorecardSettings} chrome={chrome} {...layered} toastOk={toastOk} toastErr={toastErr} company={company} />;
      case 'performance-bonus':      return <LazyPanelSection key={key} id={id} Panel={BonusPlanSettings} chrome={chrome} {...layered} toastOk={toastOk} toastErr={toastErr} company={company} />;
      case 'performance-reminders': return <LazyPanelSection key={key} id={id} Panel={PerformanceReminderSettings} chrome={chrome} {...layered} toastOk={toastOk} toastErr={toastErr} company={company} />;
      case 'performance-kudos':     return <LazyPanelSection key={key} id={id} Panel={PerformanceKudosSettings} chrome={chrome} {...layered} toastOk={toastOk} toastErr={toastErr} company={company} />;
      case 'performance-kudos-chat': return <LazyPanelSection key={key} id={id} Panel={PerformanceKudosChatSettings} chrome={chrome} {...layered} toastOk={toastOk} toastErr={toastErr} company={company} />;
      case 'workflows-config':     return <LazyPanelSection key={key} id={id} Panel={WorkflowsSettingsPanel} chrome={chrome} {...layered} toastOk={toastOk} toastErr={toastErr} company={company} />;
      case 'holiday-policies':     return <LazyPanelSection key={key} id={id} Panel={HolidayPoliciesPanel} chrome={chrome} entities={entities} toastOk={toastOk} toastErr={toastErr} />;
      default:                     return null;
    }
  }

  const scopeSwitch = (
    <div className={`nx-set-scope${company ? ' is-company' : ''}`}>
      <Building2 size={14} style={{ color: company ? 'var(--wk-live)' : 'var(--muted)', flexShrink: 0 }} aria-hidden="true" />
      <span className="nx-set-scope-label" aria-hidden="true">Applies To</span>
      <select className="form-input" aria-label="Applies To" value={company} onChange={e => pickScope(e.target.value)}>
        <option value="">Every Company</option>
        {entities.map(en => <option key={en.id} value={en.id}>{en.name}</option>)}
      </select>
      {company && (
        <button type="button" className="nx-set-scope-clear" onClick={() => pickScope('')} aria-label="Back to every company" title="Back to every company">
          <X size={14} />
        </button>
      )}
    </div>
  );

  // '/' focuses the filter (TopHeader hands the key to a tagged search box).
  const filterBox = (
    <div className="nx-set-search">
      <Search size={13} aria-hidden="true" />
      <input className="form-input" type="search" value={query} onChange={e => setQuery(e.target.value)} data-slash-search=""
        onKeyDown={e => { if (e.key === 'Escape' && query) { e.preventDefault(); setQuery(''); } }}
        placeholder="Search settings" aria-label="Filter settings" />
      {!query && !narrow && <kbd aria-hidden="true">/</kbd>}
    </div>
  );

  // With a company picked: what this company does differently in the subject
  // on screen, from what its groups reported, with jump links.
  const shown = company && activeSubject && !matches ? groupsFor(activeSubject) : [];
  const heard = shown.filter(g => overrides[`${company}|${g.id}`] !== undefined);
  const different = heard.filter(g => overrides[`${company}|${g.id}`] === true);
  const differs = heard.length > 0 && shown.length > 1 ? (
    <div data-different-here="" className={`nx-set-diff${different.length ? ' is-own' : ''}`}>
      {different.length === 0 ? <><Check size={14} aria-hidden="true" /> {`${companyName} follows the defaults here.`}</> : (
        <>
          <span style={{ color: 'var(--ink)', fontWeight: 600 }}>Different for {companyName}:</span>
          {different.map((g, i) => (
            <span key={g.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              <button type="button" onClick={() => jump(g)}>{g.title}</button>
              {i < different.length - 1 && <span aria-hidden="true">·</span>}
            </span>
          ))}
        </>
      )}
    </div>
  ) : null;

  // With a company picked, the subject's organization-wide groups are a line
  // of links under its company face, so nothing seems to have vanished.
  const alsoOrg = company && activeSubject && !matches
    ? groups.filter(g => g.subject === activeSubject.key && g.face === 'org') : [];

  // A subject with nothing to show at this scope: for someone whose access
  // is limited to some companies, Every company holds nothing of theirs.
  const nothingHere = Array.isArray(who.hrScope) && !company
    ? 'These settings are set per company for you - pick one in Applies To.'
    : 'Nothing to set here.';

  const head = matches ? (
    <div className="nx-set-head">
      <div className="nx-set-head-text">
        <h3>Search Results</h3>
        <p>{`${matches.length} ${matches.length === 1 ? 'setting matches' : 'settings match'} "${query.trim()}"${company ? ` for ${companyName}` : ''}.`}</p>
      </div>
      {scopeSwitch}
    </div>
  ) : activeSubject ? (
    <div className="nx-set-head">
      <div className="nx-set-head-text">
        <h3><activeSubject.Icon size={19} aria-hidden="true" style={{ color: 'var(--muted)' }} />{activeSubject.label}</h3>
        <p>{activeSubject.desc}</p>
      </div>
      {scopeSwitch}
    </div>
  ) : null;

  // The company list failed to load (not refused - that is `denied`): say
  // so with Retry rather than "No companies yet".
  const entitiesError = entitiesState === 'error' ? (
    <div role="alert" className="nx-set-diff" style={{ marginBottom: 12, color: 'hsl(var(--color-red))' }}>
      <span>The companies could not be loaded right now.</span>
      <button type="button" className="nx-set-inline-link" onClick={() => refreshEntities?.()}>Retry</button>
    </div>
  ) : null;

  const content = companyPending ? (
    <div style={{ minWidth: 0 }}>
      {entitiesError || <SkeletonBlocks count={3} height={96} borderRadius={12} />}
    </div>
  ) : (
    <div style={{ minWidth: 0 }}>
      {entitiesError}
      {sections.length === 0 ? (
        <div style={{ textAlign: 'center', padding: '36px 16px', color: 'var(--muted)', fontSize: 13, border: '1px dashed var(--line)', borderRadius: 12 }}>
          {matches ? (
            <>
              <Search size={20} style={{ marginBottom: 8, opacity: 0.6 }} aria-hidden="true" />
              <div style={{ marginBottom: 12 }}>No settings match "{query.trim()}"{company ? ` for ${companyName}` : ''}.</div>
              <div style={{ display: 'flex', gap: 8, justifyContent: 'center', flexWrap: 'wrap' }}>
                {/* With a company picked only its own settings are searched;
                    the rest are one click away, the words kept - except for
                    someone walled to some companies, who sees fewer there. */}
                {company && !Array.isArray(who.hrScope) && (
                  <button className="primary-btn" onClick={() => nav({ subject: activeSubject?.key || 'companies', group: '', company: '', keepQuery: true })}>
                    Search Every Company
                  </button>
                )}
                <button className="secondary-btn" onClick={() => setQuery('')}>Clear Filter</button>
              </div>
            </>
          ) : nothingHere}
        </div>
      ) : null}
      {/* One flat list: headings, notes and group wrappers side by side, so a
          group keeps its place in the tree whether the filter shows it under
          a heading, on its subject, or hides it. */}
      <div>
        {[...sections.flatMap(({ s, items }) => [
          matches && (
            <h3 key={`head-${s.key}`} className="nx-set-results-head">
              <s.Icon size={13} aria-hidden="true" /> {s.label}
            </h3>
          ),
          s === activeSubject && !matches && differs && <div key="differs">{differs}</div>,
          ...items.map(g => renderGroup(g)),
          items.length === 0 && (
            <div key={`none-${s.key}`} style={{ padding: '20px 16px', color: 'var(--muted)', fontSize: 13, border: '1px dashed var(--line)', borderRadius: 10 }}>{nothingHere}</div>
          ),
          s === activeSubject && !matches && alsoOrg.length > 0 && (
            <div key="also-org" className="nx-set-diff" style={{ marginTop: -8 }}>
              <Globe size={14} aria-hidden="true" />
              <span>Set for every company:</span>
              {alsoOrg.map((g, i) => (
                <span key={g.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                  <button type="button" className="nx-set-inline-link" onClick={() => nav({ subject: g.subject, group: g.id, company: '' })}>{g.title}</button>
                  {i < alsoOrg.length - 1 && <span aria-hidden="true">·</span>}
                </span>
              ))}
            </div>
          ),
        ].filter(Boolean)), ...keptHidden.map(g => renderGroup(g, true))]}
      </div>
    </div>
  );

  const wide = !matches && !!activeSubject?.wide;
  const prompt = pending && (
    <UnsavedChangesPrompt what={dirtyTitles} onKeepEditing={() => setPending(null)} onDiscard={discardAndGo}
      onSave={saveDirty ? saveAndGo : undefined} saving={saving} saveText="Save and Leave" />
  );

  // ── Phones ──
  if (narrow) {
    if (home && !matches) {
      return (
        <>
          <div style={{ display: 'grid', gap: 10 }}>{filterBox}{scopeSwitch}</div>
          {SUBJECT_SECTIONS.map(sec => {
            const items = subjects.filter(s => s.section === sec.key);
            if (!items.length) return null;
            return (
              <div key={sec.key}>
                <div className="nx-set-home-section">{sec.label}</div>
                <div className="nx-set-card nx-set-list" role="group" aria-label={sec.label}>
                  {items.map(s => (
                    <button key={s.key} type="button" className="nx-set-list-item" onClick={() => openSubject(s)}
                      style={isLive(s) ? undefined : { opacity: 0.55 }}>
                      <span className="nx-set-tile"><s.Icon size={15} /></span>
                      <span style={{ flex: 1, minWidth: 0 }}>
                        <span style={{ display: 'block', fontSize: 14, fontWeight: 600 }}>{s.label}</span>
                        <span style={{ display: 'block', fontSize: 12, color: 'var(--muted)', marginTop: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {isLive(s) ? s.desc : 'Set for every company'}
                        </span>
                      </span>
                      <ChevronRight size={16} style={{ color: 'var(--muted)', flexShrink: 0 }} />
                    </button>
                  ))}
                </div>
              </div>
            );
          })}
          {prompt}
        </>
      );
    }
    return (
      <>
        <button type="button" className="nx-set-back" onClick={() => (matches ? setQuery('') : nav({ home: true, company }))}>
          <ChevronLeft size={16} /> {matches ? 'Clear Search' : 'All Settings'}
        </button>
        {matches && <div style={{ marginBottom: 12 }}>{filterBox}</div>}
        {head}
        {content}
        {prompt}
      </>
    );
  }

  // ── Desktop ──
  return (
    <>
      <div className="nx-set-shell">
        <nav aria-label="Settings subjects" className="nx-set-rail">
          {filterBox}
          {SUBJECT_SECTIONS.map(sec => {
            const items = subjects.filter(s => s.section === sec.key);
            if (!items.length) return null;
            return (
              <div key={sec.key} role="group" aria-labelledby={`nx-set-sec-${sec.key}`}>
                <div className="nx-set-rail-section" id={`nx-set-sec-${sec.key}`}>{sec.label}</div>
                {items.map(s => {
                  const off = !isLive(s);
                  const active = !matches && s === activeSubject;
                  const inRail = active ? groupsFor(s) : [];
                  const count = counts ? (counts[s.key] || 0) : null;
                  return (
                    <div key={s.key}>
                      <button type="button" onClick={() => openSubject(s)} aria-current={active ? 'page' : undefined}
                        title={off ? 'Set for every company - opens at Every company' : undefined}
                        className={`nx-set-rail-item${active ? ' is-active' : ''}${off || count === 0 ? ' is-off' : ''}`}>
                        <s.Icon size={15} style={{ flexShrink: 0 }} aria-hidden="true" />
                        <span className="nx-set-rail-label">{s.label}</span>
                        {off && <Globe size={12} aria-hidden="true" style={{ flexShrink: 0 }} />}
                        {count > 0 && <span className="nx-set-rail-meta">{count}</span>}
                      </button>
                      {/* Jump links: the subject on screen lists its groups. */}
                      {inRail.length > 1 && (
                        <div role="group" aria-label={`${s.label} settings`} className="nx-set-rail-links">
                          {inRail.map(g => (
                            <button key={g.id} type="button" onClick={() => jump(g)} aria-current={g.id === current ? 'location' : undefined}
                              className={`nx-set-rail-link${g.id === current ? ' is-current' : ''}`}>
                              {g.title}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })}
        </nav>
        <div className={`nx-set-main${wide ? '' : ' is-narrow'}`}>
          {head}
          {content}
        </div>
      </div>
      {prompt}
    </>
  );
}

const TOP_TABS = [
  { key: 'settings', label: 'General', Icon: Settings2 },   // not "Settings": the bar names the module (Neil, 11/06/2026)
  { key: 'tools',    label: 'Tools',    Icon: Wrench },
  { key: 'audit',    label: 'Logs',     Icon: Activity },
];

// activeSub -> { tab, subject, group, company }.
//   '<subject>' | '<subject>:<group>' | '<subject>@<companyId>' |
//   '<subject>:<group>@<companyId>' | 'tools' | 'audit'
// Every key from before the merge still lands (see the note at the top).
function resolveSub(sub) {
  const settings = (subject, group = '', company = '') => ({ tab: 'settings', subject, group, company });
  // No subject named: Settings home - a list of the subjects on phones, Companies on a desktop.
  if (!sub || sub === 'settings' || sub === 'global' || sub === 'company') return { ...settings('companies'), home: true };
  // The phone home list with a company picked.
  if (sub.startsWith('settings@')) return { ...settings('companies', '', sub.slice('settings@'.length)), home: true };
  if (sub === 'tools' || sub === 'audit') return { tab: sub, subject: 'companies', group: '', company: '' };
  if (sub === 'actas') return { tab: 'tools', subject: 'companies', group: '', company: '' };
  if (sub === 'access') return settings('access');
  if (sub.startsWith('global-')) return settings(LEGACY_SUBJECTS[sub.slice('global-'.length)] || 'companies');
  const at = sub.indexOf('@');
  const left = at >= 0 ? sub.slice(0, at) : sub;
  const company = at >= 0 ? sub.slice(at + 1) : '';
  const [subject, group = ''] = left.split(':');
  // A group that moved subject (the leave groups, Holiday Policies) lands
  // where it lives now, whatever subject the old link named.
  if (GROUP_META[group]) return settings(GROUP_META[group].subject, group, company);
  if (!SUBJECT_KEYS.has(subject)) return settings('companies');
  return settings(subject, '', company);
}
function buildSub({ subject, group = '', company = '', home = false }) {
  if (home) return company ? `settings@${company}` : 'settings';
  return `${subject}${group ? `:${group}` : ''}${company ? `@${company}` : ''}`;
}

export default function AdminConsole({ activeSub, onSubChange }) {
  const [toast, setToast] = useState(null); // { msg, kind }
  const toastTimer = useRef(0);
  const showToast = useCallback((msg, kind = 'success') => {
    clearTimeout(toastTimer.current);   // the one before must not take this one down early
    setToast({ msg, kind });
    toastTimer.current = setTimeout(() => setToast(null), 3000);
  }, []);
  useEffect(() => () => clearTimeout(toastTimer.current), []);
  const toastOk = useCallback((msg) => showToast(msg, 'success'), [showToast]);
  const toastErr = useCallback((msg) => showToast(msg, 'error'), [showToast]);

  const resolved = resolveSub(activeSub);
  const topTab = TOP_TABS.some(t => t.key === resolved.tab) ? resolved.tab : 'settings';
  const applyTopTab = (id) => onSubChange?.(id === 'settings' ? buildSub(resolved) : id);
  const navigate = useCallback((target) => onSubChange?.(buildSub(target)), [onSubChange]);

  // A Settings group with unsaved changes: the top tabs ask before moving,
  // and lib/dialogGuard.js hears about it so the sidebar and the browser
  // tab ask too.
  // `unsaved` = { labels, save }: the dirty groups' titles and one save for
  // them all (null when one of them cannot save itself), for the prompts.
  const [settingsDirty, setSettingsDirty] = useState(false);
  const [unsaved, setUnsaved] = useState({ labels: [], save: null });
  const onSettingsDirty = useCallback((d, meta) => { setSettingsDirty(!!d); setUnsaved(meta || { labels: [], save: null }); }, []);
  const [pendingTab, setPendingTab] = useState(null);
  const [tabSaving, setTabSaving] = useState(false);
  useEffect(() => { setInlineDirty('settings', settingsDirty, unsaved); return () => setInlineDirty('settings', false); }, [settingsDirty, unsaved]);
  const setTopTab = (id) => { if (settingsDirty && id !== topTab) setPendingTab(id); else applyTopTab(id); };
  const saveAndSwitch = async () => {
    setTabSaving(true);
    const ok = await unsaved.save?.();
    setTabSaving(false);
    const id = pendingTab;
    setPendingTab(null);
    if (ok) applyTopTab(id);
  };

  // The companies, once, for the scope picker and every company page.
  // entitiesState (11/02/2026): 'loading', 'ok', 'denied' (People's company
  // list is not theirs - a Full Employee Tracking grant then reads the
  // companies it may set the Workforce Analytics Policy for) or 'error' (a
  // failed load: the page says so with Retry, never "No companies yet").
  // `fresh` skips the 2-minute cache (an address naming a company this list
  // does not know yet). Refused both lists, a person still sees the companies
  // whose settings they may change (/roles/me manage_company_rows).
  const { manageCompanyRows } = useRole();
  const [entities, setEntities] = useState([]);
  const [entitiesState, setEntitiesState] = useState('loading');
  const refreshEntities = useCallback((fresh = false) => {
    const refused = (e) => e?.status === 403;
    setEntitiesState(s => (s === 'error' ? 'loading' : s));
    return (fresh === true ? api.getEntitiesFresh() : api.getEntities())
      .catch(e => (refused(e) ? api.timeMonitoringCompanies() : Promise.reject(e)))
      .then(rows => { setEntities(rows || []); setEntitiesState('ok'); },
        e => { if (refused(e)) { setEntities([]); setEntitiesState('denied'); } else setEntitiesState('error'); });
  }, []);
  useEffect(() => { refreshEntities(); }, [refreshEntities]);
  const shownEntities = entitiesState === 'denied' && !entities.length && Array.isArray(manageCompanyRows) ? manageCompanyRows : entities;

  // Full-bleed, like every other module (HR, Item Management, Tickets) - no
  // maxWidth cap or extra padding of its own. .viewport (App.jsx) already
  // supplies the edge margin; a centered ~1100px column here just wasted the
  // rest of a wide monitor and forced a lot of scrolling on the bigger
  // embedded panels (Pranshu, Sep 9).
  return (
    <div className="nx-settings" style={{ fontFamily: 'Inter, sans-serif' }}>
      {/* No page title (Neil, 11/06/2026): the module bar names Settings and its tabs. */}
      {/* Tabs - desktop renders them centered in the top header; phones keep
          the in-page strip (ModuleTabs handles both) */}
      <ModuleTabs tabs={TOP_TABS} active={topTab} onChange={setTopTab} />

      {topTab === 'tools' ? (
        <Suspense fallback={<SkeletonBlocks count={3} height={120} borderRadius={12} />}>
          <SettingsTools />
        </Suspense>
      ) : topTab === 'audit' ? (
        <Suspense fallback={<SkeletonBlocks count={4} height={56} borderRadius={10} />}>
          <AuditLogs />
        </Suspense>
      ) : (
        <SettingsBody subject={resolved.subject} group={resolved.group} company={resolved.company} onNavigate={navigate}
          home={!!resolved.home}
          onDirtyChange={onSettingsDirty} entities={shownEntities} entitiesState={entitiesState} refreshEntities={refreshEntities}
          toast={showToast} toastOk={toastOk} toastErr={toastErr} />
      )}

      {pendingTab && (
        <UnsavedChangesPrompt what={unsaved.labels} onKeepEditing={() => setPendingTab(null)} onDiscard={() => { const id = pendingTab; setPendingTab(null); applyTopTab(id); }}
          onSave={unsaved.save ? saveAndSwitch : undefined} saving={tabSaving} saveText="Save and Leave" />
      )}

      {toast && (
        <div style={{ position: 'fixed', bottom: 24, left: '50%', transform: 'translateX(-50%)', background: toast.kind === 'error' ? 'hsl(var(--color-red-solid))' : 'hsl(var(--color-green-solid))', color: '#fff', borderRadius: 10, padding: '10px 18px', fontSize: 13, fontWeight: 600, zIndex: 1300, boxShadow: 'var(--shadow-lg)', maxWidth: '90vw' }}>
          {toast.msg}
        </div>
      )}
    </div>
  );
}

// ── Time Clock pay rules (Charmi, Sep 30) ─────────────────────────────────────
// Punch rounding, auto-lunch and CA paid breaks used to be switches inside the
// Payroll timecard's Options popover ("this should all be in global
// settings"). Same three settings rows (nexus_settings), same endpoints - only
// the front door moved. Rounding is OFF for a new tenant; PROD keeps its own
// saved row. Per-company scoping (one rule per hr_entities company) is
// deferred: today each rule is one tenant-wide key.
// One pay rule (Neil, 11/02/2026 - one switch behavior everywhere): its
// switch saves on click with an Undo toast; its numbers show under it while
// it is on and are a draft, saved by the panel's one Save row at the foot.
function PolicyCard({ id, title, desc, enabled, onToggle, busy, disabled = false, foot, children }) {
  return (
    <>
      <SwitchRow id={`pay-rule-${id}`} label={title} title={<span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>{title}{busy && <Spinner size={12} />}</span>}
        desc={desc} checked={enabled} disabled={busy || disabled} onChange={onToggle}>
        {(enabled && children) || foot ? (
          <>
            {enabled && children}
            {foot && <div style={{ flexBasis: '100%', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12, color: 'var(--muted)' }}>{foot}</div>}
          </>
        ) : null}
      </SwitchRow>
    </>
  );
}

function PolicyNumber({ label, value, onChange, min = 0, max = 999, unit = 'min', width = 76 }) {
  return (
    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--muted)' }}>
      {label}
      <NumberBox value={value} onChange={onChange} min={min} max={max} unit={unit} width={width} label={label} />
    </label>
  );
}

// `company` (Settings' scope picker, Oct 23): that company's own rules over
// the defaults - each card says whether the company has one of its own and
// offers the default back; '' edits the defaults for every company.
const RULE_SETTERS = {
  rounding: (body, company) => api.timeRoundingSet(body, company),
  autoLunch: (body, company) => api.timeAutoLunchSet(body, company),
  breakPolicy: (body, company) => api.timeBreakPolicySet(body, company),
};
// Undo reads the rule fresh: minutes saved since the switch (here or in
// another tab) must never be written back over.
const RULE_GETTERS = {
  rounding: (company) => api.timeRoundingGet(company),
  autoLunch: (company) => api.timeAutoLunchGet(company),
  breakPolicy: (company) => api.timeBreakPolicyGet(company),
};
const RULE_LABELS = { rounding: 'Punch rounding', autoLunch: 'Auto-lunch', breakPolicy: 'CA paid breaks' };
const num = (v, fallback) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : fallback; };
// What a save writes: each rule whole, with its numbers clamped (the server
// echoes the saved rule back).
const cleanRules = (d) => ({
  rounding: { enabled: !!d.rounding.enabled, nearestMin: Math.min(30, Math.max(1, num(d.rounding.nearestMin, 5))) },
  autoLunch: { enabled: !!d.autoLunch.enabled, afterMin: num(d.autoLunch.afterMin, 360), deductMin: num(d.autoLunch.deductMin, 30) },
  breakPolicy: { enabled: !!d.breakPolicy.enabled, paidBreakMin: num(d.breakPolicy.paidBreakMin, 10), restMaxMin: num(d.breakPolicy.restMaxMin, 20), longBreakMin: num(d.breakPolicy.longBreakMin, 75) },
});

function TimeClockPolicyPanel({ toastOk, toastErr, company = '', onOverride }) {
  const [cfg, setCfg] = useState(null);     // { rounding, autoLunch, breakPolicy } | null while loading
  // Any rule of the company's own = the group reads Overridden.
  useEffect(() => { if (cfg && company) onOverride?.(['rounding', 'autoLunch', 'breakPolicy'].some(k => cfg[k]?.hasOverride)); }, [cfg, company, onOverride]);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [switching, setSwitching] = useState('');   // which rule's switch is saving
  const [resetting, setResetting] = useState('');   // which card is going back to the default
  const load = useCallback(() => {
    setErr('');
    setCfg(null);
    Promise.all([api.timeRoundingGet(company), api.timeAutoLunchGet(company), api.timeBreakPolicyGet(company)])
      .then(([rounding, autoLunch, breakPolicy]) => setCfg({ rounding, autoLunch, breakPolicy }))
      .catch(e => setErr(e?.message || 'Could not load the Time Clock settings.'));
  }, [company]);
  useEffect(() => { load(); }, [load]);

  // The numbers are one draft (the Settings save pattern, Oct 23): Save
  // writes only the rules whose numbers changed. `rebase`: a rule that saved
  // follows the server, and a rule whose save failed - or whose switch was
  // just flipped beside a half-typed number - keeps the person's edits.
  const { draft, patch, dirty, reset, begin, settle } = useDraft(cfg, { rebase: true });
  const edit = (key, p) => patch({ [key]: { ...draft[key], ...p } });
  // The latest saved rules and draft, for an Undo that runs after more changes landed.
  // A LAYOUT effect, so they are current the moment the switches are on screen:
  // with a passive effect a click right after the panel drew (a quick person, a
  // busy machine - CI caught it, 11/13/2026) found no saved rules, saved nothing
  // and rolled the switch back.
  const cfgRef = useRef(cfg);
  const draftRef = useRef(draft);
  useLayoutEffect(() => { cfgRef.current = cfg; draftRef.current = draft; }, [cfg, draft]);

  // A switch saves on click (Neil, 11/02/2026), with an Undo toast that
  // writes the previous value back. Only the switch is sent: the rule's
  // saved numbers go with it, a draft number stays a draft.
  const writeSwitch = async (key, on, { fresh = false } = {}) => {
    setSwitching(key);
    try {
      const saved = fresh ? await RULE_GETTERS[key](company) : cfgRef.current?.[key];
      if (!saved) return false;
      const body = cleanRules({ ...cfgRef.current, [key]: { ...saved, enabled: on } })[key];
      const out = await RULE_SETTERS[key](body, company);
      const next = { ...cfgRef.current, [key]: out };
      cfgRef.current = next;
      setCfg(next);
      return true;
    } catch (e) {
      toastErr?.(e?.message || `Could not save ${RULE_LABELS[key].toLowerCase()}.`);
      return false;
    } finally {
      setSwitching('');
    }
  };
  const setSwitch = (key, on) => patch({ [key]: { ...(draftRef.current?.[key] || {}), enabled: on } });
  const toggle = async (key, on) => {
    const was = !!cfgRef.current?.[key]?.enabled;
    setSwitch(key, on);
    if (await writeSwitch(key, on)) {
      dialog.undo(`${RULE_LABELS[key]} turned ${on ? 'on' : 'off'}${company ? ' for this company' : ''}.`, async () => {
        setSwitch(key, was);
        if (await writeSwitch(key, was, { fresh: true })) toastOk?.(`${RULE_LABELS[key]} is back ${was ? 'on' : 'off'}.`);
        else setSwitch(key, on);
      });
    } else {
      setSwitch(key, was);   // roll the switch back
    }
  };

  // Resolves true once every changed rule saved (the prompt's Save and Leave).
  const save = async () => {
    if (!dirty || busy || switching) return !dirty;
    const next = cleanRules(draft), was = cleanRules(cfg);
    const changed = Object.keys(next).filter(k => JSON.stringify(next[k]) !== JSON.stringify(was[k]));
    if (!changed.length) { reset(); return true; }
    setBusy(true);
    begin();
    const out = {};
    const done = [];
    let ok = true;
    try {
      for (const k of changed) { out[k] = await RULE_SETTERS[k](next[k], company); done.push(k); }
      toastOk?.(company ? 'Pay rules saved for this company.' : 'Pay rules saved.');
    } catch (e) {
      ok = false;
      toastErr?.(e?.message || 'Could not save the pay rules.');
    }
    setCfg(c => ({ ...c, ...out }));   // what did save, saved; the rest stays a draft (rebase), and a switch undone meanwhile keeps its answer
    settle(done);  // the saved rules take the server's numbers ("10" typed, 10 back)
    setBusy(false);
    return ok;
  };
  useGroupDirty(dirty, save);
  const backToDefault = async (key) => {
    setResetting(key);
    try {
      const saved = await RULE_SETTERS[key]({ reset: true }, company);
      setCfg(c => ({ ...c, [key]: saved }));
      patch({ [key]: saved });
      toastOk?.(`${RULE_LABELS[key]}: back to the default.`);
    } catch (e) { toastErr?.(e?.message || `Could not reset ${RULE_LABELS[key].toLowerCase()}.`); }
    setResetting('');
  };
  // With a company picked, only a rule the company has of its own says so
  // (the group's badge says Inherited otherwise), with the way back to the default.
  const foot = (key, rule) => (company && rule.hasOverride ? (
    <>
      <span style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--nx-own)', flexShrink: 0 }} aria-hidden="true" />
      This company has a rule of its own.
      <button type="button" className="secondary-btn" style={{ fontSize: 12 }} disabled={busy || resetting === key} onClick={() => backToDefault(key)}>Use the Default</button>
    </>
  ) : null);

  if (err) return <ErrorLine text={err} onRetry={load} />;
  if (!cfg || !draft) return <SkeletonBlocks count={3} height={64} borderRadius={12} />;
  const { rounding, autoLunch, breakPolicy } = draft;
  // A switch waits while the minutes save: the two would answer over each other (`disabled`).
  const held = (key) => resetting === key || switching === key;
  return (
    <div>
      <PolicyCard id="rounding" title="Punch Rounding" busy={held('rounding')} disabled={busy} enabled={rounding.enabled} foot={foot('rounding', cfg.rounding)}
        desc={`Round every clock-in and clock-out to the nearest ${rounding.nearestMin || 5} minutes before computing hours (the raw times stay on record and can be shown on the time sheet). Off by default - turn it on only if the company has a rounding policy.`}
        onToggle={on => toggle('rounding', on)}>
        <PolicyNumber label="Nearest" min={1} max={30} value={rounding.nearestMin} onChange={v => edit('rounding', { nearestMin: v })} />
      </PolicyCard>
      <PolicyCard id="auto-lunch" title="Auto-Lunch Deduction" busy={held('autoLunch')} disabled={busy} enabled={autoLunch.enabled} foot={foot('autoLunch', cfg.autoLunch)}
        desc={`Deduct ${autoLunch.deductMin} minutes of lunch from any shift longer than ${formatHMWords(autoLunch.afterMin || 0, { compact: true })} that has no recorded break (the person forgot to clock lunch).`}
        onToggle={on => toggle('autoLunch', on)}>
        <PolicyNumber label="Shifts over" min={60} max={1440} value={autoLunch.afterMin} onChange={v => edit('autoLunch', { afterMin: v })} />
        <PolicyNumber label="Deduct" min={0} max={240} value={autoLunch.deductMin} onChange={v => edit('autoLunch', { deductMin: v })} />
      </PolicyCard>
      <PolicyCard id="ca-breaks" title="California Paid Rest Breaks" busy={held('breakPolicy')} disabled={busy} enabled={breakPolicy.enabled} foot={foot('breakPolicy', cfg.breakPolicy)}
        desc={`Pay the first ${breakPolicy.paidBreakMin} minutes of each short break (up to ${breakPolicy.restMaxMin} minutes long) - one per 4 hours worked, as California requires. Meal-length breaks stay unpaid. Only employees on the California overtime rule; the long-break flags are always on.`}
        onToggle={on => toggle('breakPolicy', on)}>
        <PolicyNumber label="Paid per break" min={0} max={60} value={breakPolicy.paidBreakMin} onChange={v => edit('breakPolicy', { paidBreakMin: v })} />
        <PolicyNumber label="Rest break up to" min={1} max={120} value={breakPolicy.restMaxMin} onChange={v => edit('breakPolicy', { restMaxMin: v })} />
        <PolicyNumber label="Flag breaks over" min={15} max={600} value={breakPolicy.longBreakMin} onChange={v => edit('breakPolicy', { longBreakMin: v })} />
      </PolicyCard>
      <SaveRow dirty={dirty} busy={busy} saveDisabled={!!switching} onSave={save} onDiscard={reset} style={{ margin: 0, padding: '12px 18px' }}
        note={`Switches save as you click them; Save writes the minutes${company ? ' as this company\'s own' : ''}. A Time Sheet keeps the rules it was finalized with (one finalized before 01/01/2027 follows the current rules). A change shows on every open one - change them between pay periods.`} />
    </div>
  );
}

function PayRulesSection({ chrome, company, report, footer, toastOk, toastErr }) {
  const [override, setOverride] = useState(undefined);
  const onOverride = useCallback((v) => { setOverride(v); report?.('timeclock-policy', v); }, [report]);
  return (
    <Group {...GROUP_META['timeclock-policy']} {...chrome} override={override} footer={footer}>
      <TimeClockPolicyPanel toastOk={toastOk} toastErr={toastErr} company={company} onOverride={onOverride} />
    </Group>
  );
}

function ErrorLine({ text, onRetry }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 13, color: 'hsl(var(--color-red))', padding: '10px 0' }}>
      <span style={{ flex: 1 }}>{text}</span>
      <button type="button" className="secondary-btn" style={{ fontSize: 12 }} onClick={onRetry}>Retry</button>
    </div>
  );
}
