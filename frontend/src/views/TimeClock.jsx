import { useState, useEffect, useRef, useCallback, useMemo, lazy, Suspense } from 'react';
import { useIsMobile } from '../lib/useIsMobile';
import {
  LogIn, LogOut, Coffee, Play, MapPin, MapPinOff, AlertTriangle,
  CheckCircle, Plus, X, Monitor, Lock,
  ChevronDown, ChevronRight, Check, ArrowRight,
} from 'lucide-react';
import { api } from '../api';
import PaperworkNotice from '../components/PaperworkNotice';
import { DID_NOT_SHOW } from '../components/MarkOutSheet';
import { useRole } from '../contexts/RoleContext';
import TimesheetsToReview from '../components/TimesheetsToReview';
import { reasonLook, REQUEST_TIMEOFF_TYPES } from '../lib/timeOffReasons';
import { SkeletonBlocks, Spinner } from '../components/AsyncState';
import PayWithField, { usePayOptions, chosenPay } from '../components/PayWithField';
import DayTimeline from '../components/DayTimeline';
import ShiftTrack from '../components/ShiftTrack';
import { trackFor } from '../lib/shiftTrack';
import ModuleTabs from '../components/ModuleTabs';
import PayrollTimecard from '../components/PayrollTimecard';
import TimeSheetAdvances, { useTimeSheetAdvances } from '../components/TimeSheetAdvances';
import BodModal from '../components/BodModal';
import { useTimeStatus, patchTimeStatus } from '../lib/useTimeStatus';
import { punchDurable, replayPending, replayNotice, readPending, utcStamp, holdPunch, signedIn } from '../lib/punchQueue';
import PunchCostCode from '../construction/PunchCostCode';
import { replayPendingBods, bodDurable } from '../lib/bodQueue';
import { formatTime, formatDate, formatDateTime, formatWeekday, formatHHMM, formatMonthDay } from '../lib/datetime';
import { dialog } from '../ui/dialog';
import LoadingButton from '../ui/LoadingButton';
import { getPosition, punchPosition } from '../lib/geoPosition';
import { askPunchPosition } from '../lib/punchLocation';
import { MyHROverview } from './MyHR';
import { leaveRequestDays, clockToday } from '../lib/workdayStats';
import { formatHM, formatHoursHM } from '../lib/hoursText';
import { timeOffLabel } from '../components/shiftScheduleLib';
import { DateField } from '../tasks/components';
import ProtectedLeaveFields from '../components/ProtectedLeaveFields';
import WorkdayShiftRequests from '../components/shifts/WorkdayShiftRequests';
import { formatDistance, formatAccuracy } from '../lib/distance';
import { LeaveBalanceCard, RequestBalanceHint, useMyLeaveBalance } from '../components/LeaveBalances';
import { recallTimeExempt, rememberTimeExempt } from '../lib/timeTracking';
import { pairLocalAgent } from '../lib/agentPair';
import { useActionCounts, withBadges } from '../lib/useActionCounts';
import DocumentsToSign from '../components/DocumentsToSign';
import DelegateApprovalsCard from '../components/DelegateApprovals';
import { PurchaseRequestsPanel } from '../components/PurchaseRequests';
import ViewErrorBoundary from '../components/ViewErrorBoundary';
// Performance (Oct 27 2026): goals and 1:1s - its own chunk, loaded on the tab.
const PerformanceTab = lazy(() => import('../performance/PerformanceTab'));
// Team Leave Calendar (Oct 27 2026) - its own chunk, loaded with Time Off.
const TeamLeaveCalendar = lazy(() => import('../components/TeamLeaveCalendar'));

// ── Workday ("My Workday" until Neil dropped the "My", Sep 23) - one module (Visesh, Sep 3: "combine My HR and Time Clock...
// anything to do with their time and HR should be together"; renamed from
// "My HR" Sep 4 once it covered both halves). Three tabs: Overview, Time
// Sheet, Time Off. The Time Clock is no longer its own tab (Neil, Oct 1: "is
// there a need for the clock to be its own screen? ... it should be a widget
// and it should have the entire time clock in it") - it is the first card on
// Overview (MyHR.jsx's MyHROverview, which takes it as `clock`), so the page
// people land on is the page they punch from. Old 'clock' links open
// Overview. Punch in/out keeps its geofencing (all employees) ──────────────
// Soft-gate design (research-verified SwipeClock behavior): location is asked
// for AT THE MOMENT of punching only; a denied prompt or coarse fix never
// blocks the punch - it's recorded and flagged for review instead. The button
// set is state-aware ("intelligent clock"): only currently-valid punches show.

// Title Case on titles and buttons (Neil, Jul 28 - supersedes the earlier
// sentence-case rule; see CLAUDE.md).
const KIND_META = {
  in:          { label: 'Punch In',   Icon: LogIn,  bg: 'var(--wk-brand)', fg: '#fff' },
  out:         { label: 'Punch Out',  Icon: LogOut, bg: '#b91c1c',         fg: '#fff' },
  // A secondary button (UI pass, 12/02/2026): orange is never a button (Live accent), and one loud button a card.
  break_start: { label: 'Start Break', Icon: Coffee, bg: 'var(--card)',    fg: 'var(--ink)', line: true },
  break_end:   { label: 'End Break',  Icon: Play,   bg: 'var(--wk-brand)', fg: '#fff' },
};
const KIND_LABEL = { in: 'In', out: 'Out', break_start: 'Break Start', break_end: 'Break End' };
// What a punch reads as once it has happened (Neil, Sep 23: "Punched in at
// 1:40 PM", not "Punch In at 1:40 PM").
const KIND_DONE = { in: 'Punched in', out: 'Punched out', break_start: 'Break started', break_end: 'Break ended' };
// Per-tab page title/subtitle (Aug 31, per Pranshu - the header used to read
// "Time Clock" no matter which tab was open). `title` also drives the
// breadcrumb via <ModuleTabs syncTitle> below.
const TAB_META = {
  overview:  { title: 'Workday',    label: 'Overview' },
  timesheet: { title: 'Time Sheet', label: 'Time Sheet' },
  timeoff:   { title: 'Time Off',   label: 'Time Off' },
  performance: { title: 'Performance', label: 'Performance' },
};
// The Clock tab folded into Overview (Oct 2), and so did your own shifts
// (Neil, Oct 13 2026: "the personal shift data should move into your
// Workday" - the My Schedule card on Overview, MyHR.jsx) - a bookmark, a
// bell or an email that still says 'clock' or 'shifts' lands there.
// 'timecard' is what the timesheet review bells (sent back, finalized,
// unlocked) carry for the employee - that is the Time Sheet tab (Oct 16: it
// used to fall through to Overview).
// "reimbursements" (a reimbursement bell, Oct 18 2026) is the Overview with its panel open.
// "purchase" and "purchase:new" (bells, search, dashboard tiles, the old Purchase view)
// are the Overview with the Purchase Requests popup open - it is a popup like
// Reimbursements, not a tab (Sagar, Oct 27); "purchase:new" opens its form too.
const isPurchaseSub = (sub) => /^purchase(:|$)/.test(sub || '');
// "ask-hr" (HR letter bells, Oct 28 2026) is the Overview with the Ask HR
// panel open; "ask-hr:letter:<id>" (HR's bells, the Approvals row) also
// opens that letter request for review.
const isAskSub = (sub) => /^ask-hr(:|$)/.test(sub || '');
// "reimbursements:new" and "ask-hr:new" (the header's Create menu, Oct 29
// 2026) open those panels on their New form.
const isReimbSub = (sub) => sub === 'reimbursements' || sub === 'reimbursements:new';
const askLetterOf = (sub) => (String(sub || '').match(/^ask-hr:letter:(.+)$/) || [])[1] || '';
// "salary-advances" (a salary advance bell or inbox row stored before Oct 29
// 2026, when the Workday card went) is the Time Sheet, where advances live
// now - HR with advances waiting goes on to the Approvals inbox.
const tabFor = (sub) => (sub === 'clock' || isReimbSub(sub) || isPurchaseSub(sub) || isAskSub(sub) || /^(shifts|sign|form)(:|$)/.test(sub || '') ? 'overview'
  : sub === 'timecard' || sub === 'salary-advances' ? 'timesheet' : /^performance(:|$)/.test(sub || '') ? 'performance' : sub);
// "performance:goal:<id>" / "performance:1on1:<id>" / "performance:team" (bells,
// Oct 27 2026): the Performance tab with that goal, 1:1 or view open.
const perfFocusOf = (sub) => (/^performance:/.test(sub || '') ? { sub } : null);
// "shifts:confirm:<publish id>" (Shifts Phase 3a): a schedule to confirm - My Schedule shows its banner.
const confirmOf = (sub) => (String(sub || '').match(/^shifts:confirm:(.+)$/) || [])[1] || '';
// "sign:<party id>" (Oct 18): a Nexus Sign document to sign - Documents to Sign opens it.
const signOf = (sub) => (String(sub || '').match(/^sign:(.+)$/) || [])[1] || '';
// "form:<templateId>" / "form:pick" (Forms & Checklists, Neil 11/02/2026 -
// the + menu, the Quick Actions dock, a bell): the Overview's Fill a Form
// tile opens that form, or its picker.
const formOf = (sub) => (String(sub || '').match(/^form:(.+)$/) || [])[1] || '';
// The page message while a prompt of this page is open: the same line, fixed
// to the top of the window above the prompt's scrim (1420 / 1440), on the
// card's own background so it reads over the dimmed page.
const MSG_OVER_PROMPT = { position: 'fixed', top: 14, left: '50%', transform: 'translateX(-50%)', zIndex: 1460, margin: 0,
  width: 'max-content', maxWidth: 'calc(100vw - 28px)', background: 'var(--card)', boxShadow: 'var(--wk-shadow)' };

// Timesheet motion (module-scoped, CSS keyframes - reliable regardless of tab focus).
if (typeof document !== 'undefined' && !document.getElementById('ts-anim')) {
  const s = document.createElement('style');
  s.id = 'ts-anim';
  s.textContent = `
    @keyframes tsGrow { from { transform: scaleX(.02); } to { transform: scaleX(1); } }
    @keyframes tsIn   { from { opacity: .2; transform: translateY(6px); } to { opacity: 1; transform: none; } }
    @keyframes tsPulse{ 0%,100% { opacity: .5; } 50% { opacity: 1; } }
    .ts-block { transform-origin: left; animation: tsGrow .6s cubic-bezier(.22,1,.36,1) forwards; transition: filter .12s ease; }
    .ts-block:hover { filter: brightness(1.08); }
    .ts-day   { animation: tsIn .4s cubic-bezier(.22,1,.36,1) forwards; transition: background .12s ease, box-shadow .12s ease; }
    .ts-day:hover { background: var(--mist); }
    .ts-open  { animation: tsPulse 1.6s ease-in-out infinite; }
    /* Time Clock widget (Overview): the page's headline card - a greeting
       band, then the punch panel left and today/this week right. Brand-
       derived tints only, so a company's accent color carries through. */
    .wd-clock { background: var(--card); border: 1px solid var(--wk-line2); border-radius: 18px; box-shadow: var(--wk-shadow); overflow: hidden; }
    .wd-timeoff { display: grid; grid-template-columns: minmax(0, 5fr) minmax(0, 7fr); gap: 16px; align-items: start; }
    .wd-timeoff > div { min-width: 0; }
    @media (max-width: 1100px) { .wd-timeoff { grid-template-columns: minmax(0, 1fr); gap: 0; } }
    .wd-clock-body { display: grid; grid-template-columns: auto minmax(0, 1fr); }
    .wd-clock-main { padding: 18px 26px; display: grid; grid-template-columns: auto 300px; grid-template-rows: auto auto; align-items: center; column-gap: 22px; row-gap: 12px; min-width: 0; }
    .wd-clock-main > :first-child { grid-row: 1 / span 2; }
    .wd-clock-info { min-width: 0; display: flex; flex-direction: column; gap: 10px; }
    .wd-punch-row { display: flex; gap: 10px; flex-wrap: wrap; min-width: 0; }
    .wd-clock--in .wd-clock-main { background: radial-gradient(circle at 16% 50%, color-mix(in srgb, var(--wk-brand) 8%, transparent) 0, transparent 60%); }
    .wd-clock--break .wd-clock-main { background: radial-gradient(circle at 16% 50%, rgba(180,83,9,.08) 0, transparent 60%); }
    .wd-state { display: inline-flex; align-items: center; gap: 8px; padding: 5px 12px 5px 10px; border-radius: 999px; font-size: 13px; font-weight: 700; }
    .wd-state--in { color: var(--wk-brand-ink); background: color-mix(in srgb, var(--wk-brand) 12%, transparent); }
    .wd-state--break { color: #b45309; background: rgba(180,83,9,.1); }
    .wd-state--out { color: var(--muted); background: var(--mist); }
    .wd-since { margin-top: 6px; font-size: 13px; color: var(--muted); }
    .wd-since b { color: var(--ink); font-weight: 700; }
    .wd-punch { display: inline-flex; align-items: center; gap: 8px; padding: 10px 20px; border-radius: 12px; border: none; font-family: var(--wk-font);
      font-size: 14px; font-weight: 700; box-shadow: 0 1px 2px rgba(17,24,39,.08), 0 6px 16px -8px rgba(17,24,39,.35); transition: transform .12s ease, box-shadow .12s ease, filter .12s ease; }
    .wd-punch:not(:disabled):hover { transform: translateY(-1px); filter: brightness(1.05); box-shadow: 0 2px 4px rgba(17,24,39,.1), 0 10px 22px -8px rgba(17,24,39,.4); }
    .wd-punch:focus-visible { outline: 2px solid var(--wk-brand); outline-offset: 2px; }
    .wd-clock-side { padding: 14px 22px 16px; border-left: 1px solid var(--line); background: var(--wk-hover); display: flex; flex-direction: column; min-width: 0; }
    .wd-side-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; font-size: 12px; font-weight: 700; color: var(--muted); text-transform: none; }
    .wd-side-head > span:first-child { color: var(--ink); font-size: 13px; font-weight: 600; }
    .wd-link, .wd-flag { display: inline-flex; align-items: center; gap: 4px; background: none; border: none; padding: 0; cursor: pointer; font: inherit; font-size: 12px; font-weight: 600; color: var(--wk-brand-ink); }
    .wd-flag { color: #b45309; font-weight: 700; }
    .wd-empty { font-size: 13px; color: var(--muted); padding: 8px 0 2px; }
    .wd-hp-top { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
    .wd-seg { display: inline-flex; padding: 3px; border-radius: 10px; background: var(--card); border: 1px solid var(--wk-line2); }
    .wd-seg button { border: none; background: none; font: inherit; font-size: 12px; font-weight: 600; color: var(--muted); padding: 5px 12px; border-radius: 7px; cursor: pointer; white-space: nowrap; }
    .wd-seg button:hover { color: var(--ink); }
    .wd-seg button.on { background: color-mix(in srgb, var(--wk-brand) 12%, transparent); color: var(--wk-brand-ink); }
    .wd-seg button:focus-visible { outline: 2px solid var(--wk-brand); outline-offset: 1px; }
    .wd-hp-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; flex-wrap: wrap; margin: 14px 0 12px; }
    .wd-hp-total { font-size: 32px; font-weight: 800; color: var(--ink); letter-spacing: -.02em; line-height: 1; font-variant-numeric: tabular-nums; }
    .wd-hp-cap { font-size: 12px; color: var(--muted); margin-top: 5px; }
    .wd-hp-facts { display: flex; gap: 22px; margin: 0; }
    .wd-hp-facts div { min-width: 0; }
    .wd-hp-facts dt { font-size: 11px; font-weight: 600; color: var(--muted); }
    .wd-hp-facts dd { margin: 2px 0 0; font-size: 14px; font-weight: 700; color: var(--ink); font-variant-numeric: tabular-nums; white-space: nowrap; }
    /* Today is a slim timeline, so the card shrinks and the page moves up;
       the bar views share one height. */
    .wd-hp-viz > * { width: 100%; }
    .wd-bars-plot { position: relative; display: flex; align-items: flex-end; gap: 8px; height: 92px; padding-top: 14px; border-bottom: 1px solid var(--wk-line2); }
    .wd-bars-target { position: absolute; left: 0; right: 0; border-top: 1px dashed color-mix(in srgb, var(--muted) 55%, transparent); pointer-events: none; }
    .wd-bars-target em { position: absolute; right: 0; top: -15px; font-style: normal; font-size: 11px; font-weight: 600; color: var(--muted); }
    .wd-bar { position: relative; flex: 1; min-width: 0; height: 100%; display: flex; flex-direction: column; justify-content: flex-end; align-items: center; }
    .wd-bar-fill { width: 100%; max-width: 34px; border-radius: 6px 6px 2px 2px; background: color-mix(in srgb, var(--wk-brand) 34%, transparent); transition: height .5s cubic-bezier(.22,1,.36,1); }
    .wd-bar.is-today .wd-bar-fill { background: var(--wk-brand); }
    .wd-bar.is-zero .wd-bar-fill { height: 3px; background: var(--wk-line2); }
    .wd-bar.is-future .wd-bar-fill { height: 0; }
    .wd-bar.is-future::after { content: ''; position: absolute; bottom: 0; width: 100%; max-width: 34px; height: 10px; border: 1px dashed var(--wk-line2); border-bottom: none; border-radius: 6px 6px 0 0; }
    .wd-bar-val { font-size: 11px; font-weight: 700; color: var(--ink); margin-bottom: 3px; font-variant-numeric: tabular-nums; white-space: nowrap; }
    .wd-bars-x { display: flex; gap: 8px; margin-top: 6px; }
    .wd-bars-x span { flex: 1; min-width: 0; text-align: center; font-size: 11px; font-weight: 600; color: var(--muted); white-space: nowrap; overflow: hidden; }
    .wd-bars-x b { display: block; font-weight: 500; font-size: 11px; color: var(--wk-faint); }
    .wd-bars-x span.is-today, .wd-bars-x span.is-today b { color: var(--wk-brand-ink); font-weight: 800; }
    .wd-metric { background: var(--card); border: 1px solid var(--wk-line2); border-radius: 10px; padding: 8px 11px; min-width: 0; }
    .wd-metric-l { font-size: 11px; font-weight: 600; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .wd-metric-v { font-size: 15px; font-weight: 700; color: var(--ink); margin-top: 3px; font-variant-numeric: tabular-nums; white-space: nowrap; }
    .wd-week-total { font-size: 13px; font-weight: 700; color: var(--ink); font-variant-numeric: tabular-nums; white-space: nowrap; }
    [data-theme="dark"] .wd-clock-side { background: rgba(255,255,255,.02); }
    /* The Workday actions (Neil, 11/08/2026 - the summary tiles went): ONE
       row of pills under the clock card - Ask HR, Reimbursements, Purchase
       Request, Fill a Form and My Tickets when there is one - equal widths,
       2 x 2 under 1000px, a stack on a phone. The same tile look as before,
       a smaller badge, no call-to-action pill. */
    .wd-actions { display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); gap: 12px; margin-bottom: 16px; min-width: 0; }
    .wd-actions > .dk-stat.wd-stat.wd-askhr { padding: 10px 14px; gap: 10px; min-height: 0; box-shadow: 0 3px 10px rgba(43, 69, 225, .08); }
    .wd-actions > .dk-stat.wd-stat.wd-askhr::after { width: 64px; height: 64px; right: -22px; top: -22px; }
    .wd-actions .wd-askhr-badge { width: 32px; height: 32px; border-radius: 10px; box-shadow: 0 3px 8px rgba(43, 69, 225, .25); }
    .wd-actions .wd-askhr-badge svg { width: 16px; height: 16px; }
    .wd-actions .wd-askhr-dot { top: -3px; right: -3px; width: 9px; height: 9px; }
    .wd-actions .wd-askhr-title { font-size: 13px; }
    .wd-actions .wd-askhr-sub { font-size: 12px; margin-top: 1px; }
    .wd-actions .wd-askhr-cta { display: none; }
    .wd-actions .wd-askhr-go { margin-left: auto; flex-shrink: 0; color: var(--muted); transition: transform .15s ease, color .15s ease; }
    .wd-actions .wd-askhr:hover .wd-askhr-go { color: var(--wk-brand-ink, #2b45e1); transform: translateX(2px); }
    @media (max-width: 1000px) { .wd-actions { grid-auto-flow: row; grid-template-columns: repeat(2, minmax(0, 1fr)); } }
    @media (max-width: 600px) { .wd-actions { grid-template-columns: minmax(0, 1fr); gap: 10px; } }
    /* Ask HR tile (Oct 15 2026): a light echo of the hero's gradient so it reads
       as the place to go for HR, with a solid badge and a call-to-action pill. */
    .dk-stat.wd-stat.wd-askhr { position: relative; overflow: hidden; border: 1px solid rgba(43, 69, 225, .18);
      background: linear-gradient(135deg, rgba(66, 86, 232, .10) 0%, rgba(22, 163, 74, .10) 100%), var(--card);
      box-shadow: 0 6px 18px rgba(43, 69, 225, .10); }
    .dk-stat.wd-stat.wd-askhr::after { content: ''; position: absolute; right: -28px; top: -28px; width: 96px; height: 96px; border-radius: 50%;
      background: radial-gradient(circle, rgba(66, 86, 232, .16), transparent 70%); pointer-events: none; }
    .dk-stat.wd-stat.wd-askhr:hover { border-color: rgba(43, 69, 225, .35); box-shadow: 0 10px 24px rgba(43, 69, 225, .18); transform: translateY(-1px); }
    .wd-askhr-badge { position: relative; flex-shrink: 0; width: 38px; height: 38px; border-radius: 11px; display: inline-flex; align-items: center; justify-content: center;
      color: #fff; background: linear-gradient(135deg, #4256e8, #16a34a); box-shadow: 0 4px 12px rgba(43, 69, 225, .30); }
    .wd-askhr-dot { position: absolute; top: -4px; right: -4px; width: 11px; height: 11px; border-radius: 50%; background: hsl(var(--color-red-solid)); box-shadow: 0 0 0 2px var(--card); }
    .wd-askhr-title { display: block; font-size: 15px; font-weight: 800; color: var(--ink); letter-spacing: -.01em; }
    .wd-askhr-sub { display: block; font-size: 12px; color: var(--muted); margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .wd-askhr-sub--new { color: hsl(var(--color-red)); font-weight: 700; }
    .wd-askhr-cta { position: relative; z-index: 1; flex-shrink: 0; display: inline-flex; align-items: center; gap: 4px; padding: 5px 10px; border-radius: 999px;
      font-size: 12px; font-weight: 700; color: #fff; background: var(--wk-brand, #2b45e1); white-space: nowrap; }
    [data-theme="dark"] .dk-stat.wd-stat.wd-askhr { background: linear-gradient(135deg, rgba(66, 86, 232, .22) 0%, rgba(22, 163, 74, .16) 100%), var(--card); border-color: rgba(120, 140, 255, .28); }
    /* 1440, not 1200: at a 1280 laptop the pill crushed the tile to "Ask / HR / D.." (Oct 17). */
    @media (max-width: 1440px) { .wd-askhr-cta { display: none; } }
    .dk-stat.wd-stat { flex-direction: row; align-items: center; gap: 12px; padding: 12px 14px; }
    /* The Workday actions, quiet (UI pass, 12/02/2026): ONE strip with
       hairlines between the actions - no tinted tile, gradient badge or
       shadow per action (the no-rectangle rule, Neil 11/17/2026). */
    .wd-overview .wd-actions { gap: 1px; background: var(--card); border-radius: 14px; overflow: hidden; box-shadow: var(--wk-shadow); border: 1px solid var(--wk-line2); }
    .wd-overview .wd-actions > .dk-stat.wd-stat.wd-askhr { border: none; border-radius: 0; background: var(--card); padding: 12px 16px; transform: none;
      box-shadow: 1px 0 0 0 var(--line), 0 1px 0 0 var(--line); }
    .wd-overview .wd-actions > .dk-stat.wd-stat.wd-askhr::after { display: none; }
    .wd-overview .wd-actions > .dk-stat.wd-stat.wd-askhr:hover { background: var(--wk-hover); transform: none; box-shadow: 1px 0 0 0 var(--line), 0 1px 0 0 var(--line); }
    .wd-overview .wd-actions .wd-askhr-badge { width: 20px; height: 20px; border-radius: 0; background: none; box-shadow: none; color: var(--muted); }
    .wd-overview .wd-actions .wd-askhr-badge svg { width: 18px; height: 18px; }
    .wd-overview .wd-actions .wd-askhr-title { font-weight: 600; }
    [data-theme="dark"] .wd-overview .wd-actions > .dk-stat.wd-stat.wd-askhr { background: var(--card); }
    .wd-stat-text { flex: 1; min-width: 0; }
    @media (max-width: 900px) { .wd-clock-body { grid-template-columns: 1fr; } .wd-clock-main { justify-content: center; } .wd-clock-side { border-left: none; border-top: 1px solid var(--line); } }
    /* Phone (Oct 13): the dial beside the status, the punch button the full
       width under both; no greeting line (the module header already says
       Workday and the Dashboard greeted them); the clock card leads the page
       - the punch is what a phone opens Workday for - with the summary
       tiles under it; cards and gaps tighten so the page is one column of
       even rhythm, not a column of white space. */
    @media (max-width: 640px) {
      .wd-clock-main { padding: 14px 16px 16px; grid-template-columns: auto minmax(0, 1fr); column-gap: 14px; row-gap: 12px; justify-content: stretch; }
      .wd-punch-row { grid-column: 1 / -1; }
      .wd-punch { flex: 1; justify-content: center; padding: 12px 16px; }
      .wd-state { font-size: 13px; }
      .wd-since { font-size: 13px; margin-top: 5px; }
      .wd-clock-side { padding: 12px 14px 14px; }
      .wd-hp-head { margin: 12px 0 10px; gap: 10px 16px; }
      .wd-hp-total { font-size: 24px; }
      .wd-hp-facts { gap: 16px; }
      .wd-bars-plot { height: 76px; }
      .wd-overview { display: flex; flex-direction: column; gap: 12px; }
      .wd-overview > .wd-clock-wrap { order: -3; margin-bottom: 0; }
      .wd-overview > .wd-actions { margin-bottom: 0; }
      /* Phone order (UI pass, 12/02/2026): the punch, then this week's
         shifts and the time off left, then the requests and the profile. */
      .wd-overview .myhr-grid, .wd-overview .myhr-main { display: contents; }
      .wd-overview .myhr-grid > div { display: contents !important; }   /* the rail's own inline flex */
      .wd-overview #myhr-schedule { order: -2; }
      .wd-overview section[aria-label="Time Off"] { order: -1; }
      .wd-overview .myhr-grid, .wd-overview .myhr-grid > div, .wd-overview .myhr-main { gap: 12px; }
      .wd-overview .dash-card { padding: 16px; }
      .wd-overview .dash-card-head { margin-bottom: 10px; }
    }
    /* Clocked-in hero: pinging live dot, per-second digit tick, smooth ring sweep. */
    @keyframes tcPing { 0% { box-shadow: 0 0 0 0 var(--ping, rgba(34,150,83,.4)); } 70% { box-shadow: 0 0 0 10px rgba(0,0,0,0); } 100% { box-shadow: 0 0 0 0 rgba(0,0,0,0); } }
    @keyframes tcTick { from { transform: translateY(-40%); opacity: 0; } to { transform: none; opacity: 1; } }
    .tc-live { animation: tcPing 1.8s cubic-bezier(.22,1,.36,1) infinite; }
    .tc-tick { animation: tcTick .22s ease-out; }
    @media (prefers-reduced-motion: reduce) { .tc-live, .tc-tick { animation: none; } }`;
  document.head.appendChild(s);
}

// Live session timer digits - the seconds pair slides in on each tick (keyed
// remount drives the .tc-tick animation; reduced-motion users get a static swap).
function TimerDigits({ seconds, color, size = 24 }) {
  const h = Math.floor(seconds / 3600);
  const mm = String(Math.floor((seconds % 3600) / 60)).padStart(2, '0');
  const ss = String(seconds % 60).padStart(2, '0');
  return (
    <span style={{ display: 'inline-flex', alignItems: 'baseline', fontVariantNumeric: 'tabular-nums', fontWeight: 700, fontSize: size, color, lineHeight: 1 }}>
      {h}:{mm}:<span key={ss} className="tc-tick" style={{ display: 'inline-block' }}>{ss}</span>
    </span>
  );
}

// Session ring - a stopwatch dial: the arc sweeps once per HOUR of the live
// session (Neil, Jul 28: the old fill-toward-8h-day assumed everyone works an
// 8h day - India runs 9h - so the workday denominator is gone entirely).
// Digits inside are the CURRENT session's stopwatch. On break the arc becomes
// the 60m allowance draining (that one is real policy, not an assumption).
function SessionRing({ seconds, pct, color, label, sub, size = 128 }) {
  const stroke = 8;
  const r = (size - stroke) / 2, c = 2 * Math.PI * r;
  const off = c * (1 - Math.min(1, Math.max(0, pct)));
  return (
    <div style={{ position: 'relative', width: size, height: size, flexShrink: 0 }}>
      <svg width={size} height={size} style={{ transform: 'rotate(-90deg)' }}>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--wk-line2)" strokeWidth={stroke} />
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth={stroke}
          strokeLinecap="round" strokeDasharray={c} strokeDashoffset={off}
          style={{ transition: 'stroke-dashoffset .8s cubic-bezier(.22,1,.36,1), stroke .3s ease' }} />
      </svg>
      <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 4 }}>
        <TimerDigits seconds={seconds} color={color} size={Math.round(size / 6.1)} />
        <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--muted)' }}>{label}</span>
        {sub && <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--muted)', fontVariantNumeric: 'tabular-nums' }}>{sub}</span>}
      </div>
    </div>
  );
}

// Clocked-out dial - the same footprint as SessionRing so the widget never
// jumps when you punch: an empty track around the wall-clock time.
function IdleDial({ now, size = 128 }) {
  const stroke = 8;
  const r = (size - stroke) / 2;
  const [hm, ap] = formatTime(now).split(' ');
  return (
    <div style={{ position: 'relative', width: size, height: size, flexShrink: 0 }}>
      <svg width={size} height={size} aria-hidden="true">
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--wk-line2)" strokeWidth={stroke} />
      </svg>
      <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 4 }}>
        <span style={{ display: 'inline-flex', alignItems: 'baseline', gap: 3, fontVariantNumeric: 'tabular-nums', lineHeight: 1 }}>
          <span style={{ fontSize: 24, fontWeight: 700, color: 'var(--ink)' }}>{hm}</span>
          <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--muted)' }}>{ap}</span>
        </span>
        {/* The number's caption, not a second state word: the state chip beside it says Clocked Out. */}
        <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--muted)' }}>Time Now</span>
      </div>
    </div>
  );
}

// Daily hours as bars against the 8-hour line - the clock card's This Week
// and Pay Period views. Today is the solid brand bar; days still to come are
// dashed outlines; each worked day carries its hours above the bar.
// Hours read as H:MM, never decimals (Neil, 11/04/2026): "7:30", "45m".
const barHours = (m) => (m >= 60 ? formatHM(m) : `${m}m`);
function HoursBars({ series }) {
  const target = 8 * 60;
  const max = Math.max(target, ...series.map(x => x.min)) * 1.08;
  return (
    <div className="wd-bars">
      <div className="wd-bars-plot" role="list" aria-label="Hours by day">
        <span className="wd-bars-target" style={{ bottom: `${(target / max) * 100}%` }}><em>8h</em></span>
        {series.map(x => (
          <div key={x.key} role="listitem" title={`${formatWeekday(x.key + 'T12:00:00')}, ${formatDate(x.key + 'T12:00:00')} - ${fmtMin(x.min)}`}
            className={`wd-bar${x.today ? ' is-today' : ''}${x.future ? ' is-future' : ''}${!x.min && !x.future ? ' is-zero' : ''}`}>
            {x.min > 0 && <span className="wd-bar-val">{barHours(x.min)}</span>}
            <span className="wd-bar-fill" style={{ height: x.min ? `${Math.max(4, (x.min / max) * 100)}%` : undefined }} />
          </div>
        ))}
      </div>
      <div className="wd-bars-x">
        {series.map(x => (
          <span key={x.key} className={x.today ? 'is-today' : ''}>{x.label}<b>{x.sub}</b></span>
        ))}
      </div>
    </div>
  );
}

const localTime = (iso) => iso ? formatTime(iso + 'Z', '-') : '-';
// The server stamps decisions as UTC with no zone ('2026-11-17T18:04:11'),
// which a bare new Date() reads as LOCAL time - "Approved ... on" was off by
// the reader's whole distance from UTC (11/17/2026). One that carries its own
// zone is read as written.
const asUtc = (iso) => (iso && !/(Z|[+-]\d{2}:?\d{2})$/.test(iso) ? `${iso}Z` : iso);
// A clock-in that will not happen after all (Not Yet on Early Clock-In, the
// beginning-of-day prompt closed, Cancel on the monitoring notice, a refused
// punch): the screen share started for it inside the tap must not run on
// while the person is clocked out - the same rule as the Punch tile
// (usePunchClock's dropCapture). TimeclockWidget only stops capture on a
// clocked-in -> clocked-out transition, which an abandoned clock-in never makes.
const dropCapture = () => { try { window.__nexusCapture?.stop?.(); } catch { /* engine not mounted */ } };
const fmtMin = (m) => `${Math.floor((m || 0) / 60)}h ${String((m || 0) % 60).padStart(2, '0')}m`;

// Break = formal Start Break time + clock-out/clock-in gaps up to 90 min (stepping
// away, incl. a long lunch). A gap over 90 min is OFF the clock (left / gone for the
// afternoon), not a break - matches the payroll timecard's break definition exactly.
const BREAK_GAP_MAX = 90;
const gapBreakFromPunches = (punches) => {
  let total = 0, lastOut = null;
  for (const p of (punches || [])) {
    if (p.kind === 'out') lastOut = p.at;
    else if (p.kind === 'in') {
      if (lastOut) { const m = Math.round((new Date(p.at + 'Z') - new Date(lastOut + 'Z')) / 60000); if (m > 0 && m <= BREAK_GAP_MAX) total += m; }
      lastOut = null;
    }
  }
  return total;
};
// 'HH:MM' (24h, from the partial-day time-off fields) -> '2:30 PM'
const hm12 = (v) => {
  if (!v) return '';
  const [h, m] = v.split(':').map(Number);
  return `${h % 12 || 12}:${String(m || 0).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
};
// A partial-day request's window, for list rows: ' · 9:00 AM - 11:00 AM'
const toWindow = (r) => r?.startTime && r?.endTime ? ` · ${hm12(r.startTime)} - ${hm12(r.endTime)}` : '';
const TO_STATUS = { pending: '#b45309', approved: 'hsl(var(--color-green))', rejected: '#b91c1c', cancelled: 'var(--muted)' };
// My Requests in reading order (UI pass, 12/02/2026): what is still ahead
// first, soonest on top, then what has passed, newest first.
// What has passed folds under one "Earlier" line, so the list opens on what
// is still coming (real lists run to dozens of old rows).
const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const leaveEnd = (r) => String(r.endDate || r.startDate || '');
function requestsInOrder(list, showPast) {
  const today = localDay();
  const end = leaveEnd;
  const ahead = (list || []).filter(r => end(r) >= today).sort((a, b) => String(a.startDate).localeCompare(String(b.startDate)));
  const past = (list || []).filter(r => end(r) < today).sort((a, b) => String(b.startDate).localeCompare(String(a.startDate)));
  return [...ahead, ...(past.length ? [{ id: '_earlier', earlier: past.length, none: !ahead.length }] : []), ...(showPast ? past : [])];
}
const TO_STATUS_LABEL = { pending: 'Pending', approved: 'Approved', rejected: 'Rejected', cancelled: 'Cancelled' };
// Field label on the request form.
const TO_LBL = { fontSize: 12, fontWeight: 600, color: 'var(--ink)' };
// 'YYYY-MM-DD' -> '10/02/2026' (noon, so no zone can roll it a day).
const toDay = (d) => formatDate(d ? d + 'T12:00:00' : '', d || '');

// Shared by the live "Total" preview on the request form and the year-at-a-
// glance sidebar's approved-days tally: WORKING days (Mon-Fri), a partial day
// as its fraction of an 8-hour day (lib/workdayStats.js - the same math as the
// Overview's "Leave this year" tile, so the numbers always agree).
const toDayCount = (start, end, startTime, endTime, year) =>
  leaveRequestDays({ startDate: start, endDate: end, startTime, endTime }, year);

const toMinutes = (hhmm) => { const [h, m] = (hhmm || '0:0').split(':').map(Number); return (h || 0) * 60 + (m || 0); };

// Reason picker (Neil, Sep 30): Teams lists each kind of time off with its icon,
// which a native <select> can't draw - so a small listbox. Labeled "Reason"
// since Oct 1 (it IS the reason; the free text under it is the Note).
function ReasonPicker({ value, options, onChange, style }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const down = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    const key = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', down);
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('mousedown', down); document.removeEventListener('keydown', key); };
  }, [open]);
  const label = (options.find(([k]) => k === value) || [value, value])[1];
  const icon = (k, size = 14) => {
    const { Icon, color } = reasonLook(k, (options.find(([key]) => key === k) || [])[1]);
    return <Icon size={size} color={color} style={{ flexShrink: 0 }} />;
  };
  return (
    <div ref={ref} style={{ position: 'relative', minWidth: 0, ...style }}>
      <button type="button" className="form-input" onClick={() => setOpen(o => !o)} aria-haspopup="listbox" aria-expanded={open}
        aria-label={`Reason: ${label}`}
        style={{ width: '100%', display: 'flex', alignItems: 'center', gap: 7, fontSize: 13, cursor: 'pointer', textAlign: 'left', background: 'var(--card)' }}>
        {icon(value)}<span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>
        <ChevronDown size={13} color="var(--muted)" />
      </button>
      {open && (
        <div role="listbox" aria-label="Reason" style={{ position: 'absolute', top: 'calc(100% + 4px)', left: 0, minWidth: '100%', width: 220, zIndex: 50,
          background: 'var(--card)', border: '1px solid var(--wk-line2)', borderRadius: 10, boxShadow: 'var(--wk-shadow)', padding: '4px 0', maxHeight: 280, overflowY: 'auto' }}>
          {options.map(([k, l]) => (
            <button key={k} type="button" role="option" aria-selected={k === value} onClick={() => { onChange(k); setOpen(false); }}
              style={{ display: 'flex', alignItems: 'center', gap: 9, width: '100%', padding: '8px 12px', border: 'none', cursor: 'pointer', fontSize: 13,
                fontFamily: 'inherit', textAlign: 'left', color: 'var(--ink)', background: k === value ? 'var(--wk-brand-tint)' : 'none' }}>
              {icon(k, 15)}<span style={{ flex: 1 }}>{l}</span>{k === value && <Check size={13} color="var(--wk-brand)" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// Teams-style "All day" switch (see TaskNotifySettings.jsx for the same
// anatomy) - kept local since this is the only place in Time Off that needs it.
function AllDayToggle({ on, onChange }) {
  return (
    <button type="button" role="switch" aria-checked={on} onClick={onChange}
      title={on ? 'All day' : 'Specific hours'} style={{
        position: 'relative', width: 34, height: 20, borderRadius: 999, border: 'none', cursor: 'pointer',
        background: on ? 'var(--wk-brand)' : 'var(--wk-line2)', transition: 'background 0.15s', flexShrink: 0,
      }}>
      <span style={{ position: 'absolute', top: 2, left: on ? 16 : 2, width: 16, height: 16, borderRadius: '50%', background: '#fff', transition: 'left 0.15s', boxShadow: '0 1px 2px rgba(0,0,0,0.2)' }} />
    </button>
  );
}

function GeoChip({ p }) {
  if (!p) return null;
  if (p.geoStatus === 'in_fence') return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, fontWeight: 700, color: 'hsl(var(--color-green))' }}>
      <MapPin size={12} /> at {p.workSiteName || 'site'}
    </span>);
  if (p.geoStatus === 'out_of_fence') return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, fontWeight: 700, color: 'var(--dk-amber-ink, #b45309)' }}
      title={`Not inside any of your company's locations${p.workSiteName ? ` (nearest: ${p.workSiteName}, ${formatDistance(p.distanceM)} away)` : ''}. Recorded and flagged for review - this never blocks your punch.`}>
      <AlertTriangle size={12} /> Out of Location · Flagged for Review
    </span>);
  // Tagged remote by HR: any location is accepted and nothing is flagged.
  if (p.geoStatus === 'remote') return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, fontWeight: 700, color: 'var(--muted)' }}
      title="You are set up as remote, so you can punch from anywhere. Your location is still recorded with the punch.">
      <MapPin size={12} /> remote
    </span>);
  if (p.geoStatus === 'low_accuracy') return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, fontWeight: 700, color: 'var(--muted)' }}
      title="This device gave only a rough Wi-Fi/IP location (no GPS) - too coarse to judge the geofence. Punch from a phone for a precise fix.">
      <MapPinOff size={12} /> approx. location ({formatAccuracy(p.accuracyM)})
    </span>);
  // No geofence verdict, but a location WAS captured (no geofenced work site to
  // judge against, or a coarse Wi-Fi/IP fix): still show the recorded location so
  // it doesn't read as "nothing was captured". Only a genuinely location-less
  // punch shows nothing (Neil, Jul 28 - an empty chip read as an error state).
  if (p.lat && p.lng) return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, fontWeight: 700, color: 'var(--muted)' }}
      title="Location recorded. No geofenced location to judge against, or the fix was too coarse (Wi-Fi/IP, no GPS - punch from a phone for a precise fix).">
      <MapPin size={12} /> Location Recorded{p.accuracyM ? ` (${formatAccuracy(p.accuracyM)})` : ''}
    </span>);
  return null;
}

export default function TimeClock({ initialTab = 'clock', activeSub, onSubChange } = {}) {
  const counts = useActionCounts();
  // Phone layout (Oct 13): the clock card leads, the dial sits beside the
  // status and the punch button runs the full width - see the wd-* rules.
  const phone = useIsMobile('(max-width: 640px)');
  // The URL's sub segment is the source of truth once it names a real tab
  // (deep link, browser back/forward, or a bare /myhr landing on its default);
  // initialTab only seeds the very first render before that's known. Every
  // setTab(...) call below just updates local state - the effects further
  // down mirror it out to activeSub/the URL in one place, so no call site had
  // to change (Pranshu, Sep 4: switching tabs left the URL on /myhr forever).
  // Held past the address rewrite below (it goes back to plain 'overview').
  const [focusConfirm, setFocusConfirm] = useState(() => confirmOf(activeSub));
  const [perfFocus, setPerfFocus] = useState(() => perfFocusOf(activeSub));
  useEffect(() => { const f = perfFocusOf(activeSub); if (f) setPerfFocus(f); }, [activeSub]);
  const clearPerfFocus = useCallback(() => setPerfFocus(null), []);
  useEffect(() => { const c = confirmOf(activeSub); if (c) setFocusConfirm(c); }, [activeSub]);
  // A reimbursement bell lands on "reimbursements": open that panel (Oct 18 2026).
  const [openReimb, setOpenReimb] = useState(() => (activeSub === 'reimbursements:new' ? 'new' : activeSub === 'reimbursements'));
  useEffect(() => {
    if (!isReimbSub(activeSub)) return;
    const newForm = activeSub === 'reimbursements:new';
    setOpenReimb(newForm ? 'new' : true);
    window.dispatchEvent(new CustomEvent('nexus:open-reimbursements', { detail: { newForm } }));
  }, [activeSub]);
  // An old salary advance bell (Oct 27 2026, before the Workday card went on
  // Oct 29) lands on "salary-advances": the own Time Sheet (tabFor), and HR
  // with advances waiting on them goes on to Approvals > Money, where each
  // row opens that person's Time Sheet.
  useEffect(() => {
    if (activeSub !== 'salary-advances') return undefined;
    let alive = true;
    api.salaryAdvancesPending()
      .then((rows) => { if (alive && (rows || []).length) window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'approvals', sub: 'money' } })); })
      .catch(() => {});
    return () => { alive = false; };
  }, [activeSub]);
  // "purchase:new" opens the New Purchase Request form (each time it arrives).
  const [purchaseNewKey, setPurchaseNewKey] = useState(() => (activeSub === 'purchase:new' ? 1 : 0));
  const [purchaseSeenSub, setPurchaseSeenSub] = useState(activeSub);
  // The popup: null, or { newForm } - only a "purchase:new" arrival opens the form.
  const [purchaseOpen, setPurchaseOpen] = useState(() => (isPurchaseSub(activeSub) ? { newForm: activeSub === 'purchase:new' } : null));
  if (activeSub !== purchaseSeenSub) {
    setPurchaseSeenSub(activeSub);
    if (activeSub === 'purchase:new') setPurchaseNewKey((k) => k + 1);
    if (isPurchaseSub(activeSub)) setPurchaseOpen({ newForm: activeSub === 'purchase:new' });
  }
  // Each "form:<id>" / "form:pick" arrival opens the Fill a Form tile again ({ id, n }).
  const [formSeenSub, setFormSeenSub] = useState(null);
  const [formOpen, setFormOpen] = useState(() => (formOf(activeSub) ? { id: formOf(activeSub), n: 1 } : null));
  if (activeSub !== formSeenSub) {
    setFormSeenSub(activeSub);
    const id = formOf(activeSub);
    if (id) setFormOpen((f) => ({ id, n: (f?.n || 0) + 1 }));
  }
  // Each Ask HR arrival opens the panel again ({ n, letter }).
  const [askSeenSub, setAskSeenSub] = useState(null);
  const [askFocus, setAskFocus] = useState(null);
  if (activeSub !== askSeenSub) {
    setAskSeenSub(activeSub);
    if (isAskSub(activeSub)) setAskFocus((f) => ({ n: (f?.n || 0) + 1, letter: askLetterOf(activeSub), compose: activeSub === 'ask-hr:new' }));
  }
  const [tab, setTab] = useState(() => {
    const t = tabFor(activeSub) || tabFor(initialTab);
    return TAB_META[t] ? t : 'overview';
  });
  useEffect(() => {   // overview | clock | shifts | timesheet | timeoff
    const t = tabFor(activeSub);
    if (TAB_META[t] && t !== tab) setTab(t);
    // An old 'clock' or 'shifts' address already shows Overview - rewrite it to say so.
    else if ((activeSub === 'clock' || isReimbSub(activeSub) || activeSub === 'salary-advances' || activeSub === 'performance:1on1:new' || /^(shifts|purchase|ask-hr|form|sign)(:|$)/.test(activeSub || '')) && activeSub !== tab && onSubChange) onSubChange(tab);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSub]);
  useEffect(() => {
    if (onSubChange && activeSub !== tab) onSubChange(tab);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);
  // A link opens its panel once: the Overview is mounted again on every tab
  // switch and would read what it was opened for as a new arrival.
  useEffect(() => {
    if (tab === 'overview') return;
    setOpenReimb(false); setAskFocus(null); setFormOpen(null); setFocusConfirm('');
  }, [tab]);
  // The shared read (lib/useTimeStatus): this screen, the floating timer and
  // the dashboard tiles are one request per poll (20s here - see the
  // cross-device note below).
  const { status, error: statusError, errorAt: statusErrorAt, reload: load } = useTimeStatus({ pollMs: 20000 });
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState(null);        // {ok, text}
  const [bodMode, setBodMode] = useState(null);   // 'bod' | 'eod' | null - day-message modal
  // Disclosed-monitoring consent gate (first in-punch of the day). See doPunch/actualPunch.
  const [monGate, setMonGate] = useState(null);   // { text } | null
  const [monAgree, setMonAgree] = useState(false);
  const [monBusy, setMonBusy] = useState(false);
  // A punch that could not be recorded. The day-message gate posts to Teams
  // BEFORE the punch, so by the time this can happen the person has usually
  // already SEEN a Teams message saying they clocked in - a toast that fades in
  // six seconds is nowhere near loud enough to correct that.
  // Two pieces of state, deliberately: `parked` is the punch still owed, and it
  // outlives the dialog - dismissing the dialog must not stop Nexus recovering
  // in the background, or "Retry Later" becomes "throw it away".
  const [parked, setParked] = useState(() => {
    const p = readPending();
    return p ? { kind: p.kind, at: p.at, held: true } : null;
  });
  const [lostModal, setLostModal] = useState(false);
  const [myReqs, setMyReqs] = useState([]);    // my punch-fix requests + their status
  // Employee's fix requests (add/remove a punch) awaiting approver review. Adds and
  // removes are made inline on the Time Sheet timecard now; this keeps the request
  // stack fresh when one is created (a timeclock-changed event fires on success).
  const loadMyRequests = useCallback(() => { api.timeMyPunchRequests().then(setMyReqs).catch(() => {}); }, []);
  // Decided requests (approved/rejected) can be dismissed once the employee has
  // seen them; pending ones can be cancelled. Dismissals are saved on the
  // server (Miranda, Oct 18: a browser-only dismissal came back on every
  // login); the old browser list still hides what it hid before.
  const [dismissedReqs] = useState(() => {
    try { return new Set(JSON.parse(localStorage.getItem('nx-timereq-dismissed') || '[]')); } catch { return new Set(); }
  });
  const [reqBusy, setReqBusy] = useState('');
  // Cleared requests are hidden, never deleted - Show Cleared brings this
  // period's back, so what was asked and what was decided stays readable
  // (Neil, Oct 29 2026).
  const [showCleared, setShowCleared] = useState(false);
  const dismissReq = (id) => {
    // A break change is one line made of several requests: they clear together.
    const fix = myReqs.find(r => r.id === id)?.fixId;
    const ids = fix ? myReqs.filter(r => r.fixId === fix).map(r => r.id) : [id];
    setMyReqs(rs => rs.map(r => (ids.includes(r.id) ? { ...r, dismissed: true } : r)));
    Promise.all(ids.map(x => api.timeDismissPunchRequest(x))).catch(() => loadMyRequests());
  };
  // Only the period on screen: a refusal on another period stays until it is seen.
  const dismissAllReqs = (from, to, inPeriod) => {
    setMyReqs(rs => rs.map(r => (r.status !== 'pending' && inPeriod(r) ? { ...r, dismissed: true } : r)));
    api.timeDismissDecidedPunchRequests(from, to).catch(() => loadMyRequests());
  };
  const cancelReq = async (r) => {
    const what = r.fixText ? 'this change to your breaks' : r.action === 'add' ? `the ${(KIND_LABEL[r.punchKind] || r.punchKind).toLowerCase()} at ${localTime(r.at)}` : 'this punch removal';
    if (!await dialog.confirm(`Cancel your request for ${what}? Nothing on your time sheet changes.`,
      { title: 'Cancel Request', confirmText: 'Cancel Request', cancelText: 'Keep It', danger: true })) return;
    setReqBusy(r.id);
    try {
      await api.timeCancelPunchRequest(r.id);
      toast(true, 'Request cancelled.');
      window.dispatchEvent(new CustomEvent('nexus:timeclock-changed'));
    } catch (e) { toast(false, e?.message || 'Could not cancel the request.'); }
    setReqBusy('');
    loadMyRequests();
  };
  const [, setTick] = useState(0);             // re-render for the live timer
  useEffect(() => { loadMyRequests(); }, [loadMyRequests]);
  const msgTimer = useRef(null);

  const toast = (ok, text) => {
    setMsg({ ok, text });
    clearTimeout(msgTimer.current);
    msgTimer.current = setTimeout(() => setMsg(null), 6000);
  };

  // Every failed read says so, as it always did. Only failures that happen
  // while this screen is open - not one left over from before it mounted.
  const seenStatusError = useRef(statusErrorAt);
  useEffect(() => {
    if (!statusErrorAt || statusErrorAt === seenStatusError.current) return;
    seenStatusError.current = statusErrorAt;
    toast(false, statusError?.message || 'Could not load your time clock.');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [statusErrorAt]);
  // Landing a parked punch happens from four places - the background retry, the
  // Retry button, a DIFFERENT punch flushing the queue first, and a fresh page
  // load. One routine for all of them, so they can never drift apart on what
  // counts as recovered and what the person gets told.
  async function recoverPending() {
    const held = readPending();
    if (!held) { setParked(null); setLostModal(false); return { none: true }; }
    const r = await replayPending();
    const told = r?.told;   // the floating timer shares this answer and may have said it
    if (r) r.told = true;
    if (r?.restored) {
      setParked(null); setLostModal(false);
      if (!told) toast(true, `${KIND_DONE[r.entry.kind] || 'Punch recorded'} at ${localTime(r.punch.at)}`
        + `${r.backfilled ? ' - marked as recorded offline, and your manager was told.' : '.'}`);
      window.dispatchEvent(new CustomEvent('nexus:timeclock-changed'));
      load();
      return { done: true, ...r };
    }
    if (r) {
      setParked(null); setLostModal(false);
      // Not a quiet success: the punch they were waiting on is already there,
      // went to their manager, or is missing - say which.
      if (!told) toast(!!(r.stale || r.requested), replayNotice(r));
      load();
      return { done: true, ...r };
    }
    return { stillDown: true };
  }

  // Nexus keeps trying on its own. The ordinary case is a phone that dropped one
  // packet, and that heals in seconds - so in almost every instance the employee
  // never has to do anything about it, which is the difference between a dialog
  // that hands them a problem and one that just tells them what happened.
  useEffect(() => {
    if (!parked?.held) return;
    let stop = false, delay = 4000, timer = 0;
    const attempt = async () => {
      if (stop) return;
      // Nothing pending any more = another surface (the sidebar chip, the
      // phone capsule) landed it: recoverPending clears the parked state, so
      // the "still hasn't recorded" line goes without a reload (11/17/2026).
      const r = await recoverPending();
      if (stop || !r.stillDown) return;
      delay = Math.min(delay * 2, 60000);
      timer = setTimeout(attempt, delay);
    };
    timer = setTimeout(attempt, 0);                  // first try immediately
    const soon = () => { if (stop) return; clearTimeout(timer); delay = 4000; timer = setTimeout(attempt, 600); };
    const onVis = () => { if (document.visibilityState === 'visible') soon(); };
    window.addEventListener('online', soon);         // the moment the device is back
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('nexus:timeclock-changed', soon);   // a punch landed somewhere - maybe this one
    return () => {
      stop = true; clearTimeout(timer);
      window.removeEventListener('online', soon);
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('nexus:timeclock-changed', soon);
    };
    // Keyed on the parked punch's time, not the object: the object is rebuilt on
    // every render and would restart the backoff into a tight poll.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [parked?.held, parked?.at]);
  useEffect(() => {
    const t = setInterval(() => setTick(x => x + 1), 1000); // live stopwatch
    return () => clearInterval(t);
  }, []);
  // Cross-device sync: punch state lives on the server, so a break/punch on ANY
  // of your devices must show up here without a manual refresh. Re-fetch on a
  // short poll (useTimeStatus, above), and - for the common "I just switched to
  // this device" case - instantly when the tab regains focus/visibility.
  // Same-device punches fire nexus:timeclock-changed locally.
  useEffect(() => {
    // A day message parked by bodQueue.js (the server could not be reached when
    // it was sent) goes out the moment anything can reach the server again.
    const replayBods = () => { replayPendingBods().catch(() => {}); };
    const onVis = () => { if (document.visibilityState === 'visible') { load(); loadMyRequests(); replayBods(); } };
    const onChange = () => { load(); loadMyRequests(); };   // a self add/remove request just fired
    replayBods();
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('focus', onVis);
    window.addEventListener('online', replayBods);
    window.addEventListener('nexus:timeclock-changed', onChange);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('focus', onVis);
      window.removeEventListener('online', replayBods);
      window.removeEventListener('nexus:timeclock-changed', onChange);
    };
  }, [load]);

  const [timeoff, setTimeoff] = useState(null);
  // allDay mirrors Teams' New Request toggle (Pranshu, Sep 16): on = whole
  // calendar day(s), no time fields; off = a specific window, which the
  // backend only accepts on a single day, so start/end date stay locked
  // together while it's off.
  const [toForm, setToForm] = useState({ type: 'personal', start: '', end: '', allDay: true, startTime: '', endTime: '', note: '', confidential: false, relationship: '', lossDate: '', payWith: '', familyMedical: false });
  // Past dates are grayed out by default (Neil, Oct 18 2026); "Request for a
  // Past Date" opens them for a request someone missed filing on time.
  const [toPast, setToPast] = useState(false);
  const toToday = (() => { const n = new Date(); return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`; })();
  const [toBusy, setToBusy] = useState(false);
  const [toCancelling, setToCancelling] = useState(null);
  const [toShowPast, setToShowPast] = useState(false);   // My Requests: the Earlier rows, folded by default
  // A failed load is its own state (11/17/2026): it used to become an empty
  // list, which read "No time-off requests yet." to someone with approved leave.
  const [toLoadFailed, setToLoadFailed] = useState(false);
  const fetchTimeoff = useCallback(() => api.timeOffMine()
    .then((rows) => { setTimeoff(rows); setToLoadFailed(false); })
    .catch(() => setToLoadFailed(true)), []);
  useEffect(() => { fetchTimeoff(); }, [fetchTimeoff]);
  const retryTimeoff = () => { setToLoadFailed(false); fetchTimeoff(); };
  // Paid leave balances (Oct 19 2026) - shown once HR has set them up.
  const [leaveBal, reloadLeaveBal] = useMyLeaveBalance();
  // The admins' requests on/off switch (Sep 29, Shifts settings). The
  // reasons themselves are the fixed REQUEST_TIMEOFF_TYPES list (Neil, Oct 1).
  const [toTypes, setToTypes] = useState(null);
  useEffect(() => { api.timeOffTypes().then(setToTypes).catch(() => setToTypes(null)); }, []);
  // California protected leave (Neil, 12/03/2026, backend/bereavement.py):
  // Bereavement and Reproductive Loss join the fixed list for California
  // employees only - the server says who (protectedKinds) - and stay open
  // even when other requests are switched off.
  const toProtected = useMemo(() => (toTypes?.protectedKinds || []).map(k => [k.key, k.key]), [toTypes]);
  const toRequestsOff = toTypes?.requestsOn === false;
  const toOptions = toRequestsOff ? toProtected : [...REQUEST_TIMEOFF_TYPES, ...toProtected];
  // With other requests off, the reason shown is the first protected kind.
  const toType = toRequestsOff && toProtected.length && !toProtected.some(([k]) => k === toForm.type)
    ? toProtected[0][0] : toForm.type;
  const toKind = (toTypes?.protectedKinds || []).find(k => k.key === toType)?.kind || '';
  const toPartialOk = !toForm.allDay && toForm.start && toForm.end && toForm.start === toForm.end;
  // Live preview of what "Total" will show - same math as the year-at-a-
  // glance sidebar's approved-days tally, so the two numbers always agree.
  // Specific hours count in hours (Neil, Sep 30: 8:30 AM - 5:30 PM is "9
  // hours", not "1.13 days"); whole days stay in days.
  const toTotalHours = toPartialOk && toForm.startTime && toForm.endTime
    ? Math.max(0, (toMinutes(toForm.endTime) - toMinutes(toForm.startTime)) / 60) : 0;
  const toTotalDays = toForm.start && toForm.end
    ? toDayCount(toForm.start, toForm.end, toPartialOk ? toForm.startTime : '', toPartialOk ? toForm.endTime : '')
    : 0;

  function toggleAllDay() {
    setToForm(f => {
      const allDay = !f.allDay;
      // Turning the switch off only makes sense for one day - lock end to
      // start so the time fields that appear are always valid to submit.
      return { ...f, allDay, end: allDay ? f.end : f.start, startTime: allDay ? '' : f.startTime, endTime: allDay ? '' : f.endTime };
    });
  }

  // For the Request button (ui/LoadingButton): false = a field is missing,
  // a throw = it did not send; the toast has said why either way.
  const toPay = usePayOptions({ type: toType, start: toForm.start, end: toForm.end, skip: tab !== 'timeoff' || !!toKind,
    startTime: toPartialOk ? toForm.startTime : '', endTime: toPartialOk ? toForm.endTime : '' });
  async function submitTimeoff() {
    if (toBusy) return false;
    if (!toForm.start || !toForm.end) { toast(false, 'Pick the start and end dates.'); return false; }
    if (!toPast && toForm.start < toToday) { toast(false, 'That date has passed. Choose "Request for a Past Date" to ask for it anyway.'); return false; }
    const st = toPartialOk ? toForm.startTime : '';
    const et = toPartialOk ? toForm.endTime : '';
    if (!toForm.allDay && (!st || !et)) { toast(false, 'Set the start and end times, or switch All day back on.'); return false; }
    if (st && et && et <= st) { toast(false, 'The end time has to be after the start time.'); return false; }
    if (toKind) {
      if (!toForm.lossDate) { toast(false, 'Add the date of the loss.'); return false; }
      if (toKind === 'bereavement' && !toForm.relationship) { toast(false, 'Pick who died.'); return false; }
      if (toForm.start < toForm.lossDate) { toast(false, 'The leave starts on or after the date of the loss.'); return false; }
    }
    // The Reason picker always says why; the Note under it is optional
    // (Neil, Oct 1 - "optional in terms of logic", but never labeled so).
    setToBusy(true);
    try {
      await api.timeOffCreate({ type: toType, start_date: toForm.start, end_date: toForm.end,
        start_time: st, end_time: et, note: toForm.note.trim(), confidential: !!toForm.confidential || !!toKind,
        ...(toKind ? { relationship: toKind === 'bereavement' ? toForm.relationship : '', loss_date: toForm.lossDate,
          pay_with: toForm.payWith } : { pay_with: chosenPay(toPay, toForm.payWith)?.key || toForm.payWith || '', family_medical: !!toForm.familyMedical }) });
      toast(true, toKind ? 'Sent - your manager gets a notification to acknowledge it.' : 'Time-off request sent - your manager gets a notification.');
      setToForm({ type: 'personal', start: '', end: '', allDay: true, startTime: '', endTime: '', note: '', confidential: false, relationship: '', lossDate: '', payWith: '', familyMedical: false });
      api.timeOffMine().then(setTimeoff).catch(() => {});
      reloadLeaveBal();
    } catch (e) { toast(false, e?.message || 'Could not send the request.'); setToBusy(false); throw e; }
    setToBusy(false);
    return true;
  }

  // Asks first, like the punch-request Cancel (11/17/2026): one stray tap on
  // the small Cancel took approved leave off the schedule with no way back.
  async function cancelTimeoff(r) {
    if (toCancelling) return;
    const id = r.id;
    const when = (r.startDate === r.endDate ? toDay(r.startDate) : `${toDay(r.startDate)} - ${toDay(r.endDate)}`)
      + (r.startTime && r.endTime ? `, ${hm12(r.startTime)} - ${hm12(r.endTime)}` : '');
    const what = `${timeOffLabel(r.type)} time off for ${when}`;
    // Days already taken stay on the record; only today on comes off (the server's rule too).
    const started = r.status === 'approved' && r.startDate < localDay();
    if (!await dialog.confirm(started
      ? `Cancel the rest of your approved ${what}? The days already taken stay as time off. Today and the days after come off the schedule, and you would have to ask again to get them back.`
      : r.status === 'approved'
      ? `Cancel your approved ${what}? It comes off the schedule, and you would have to ask again to get it back.`
      : `Cancel your request for ${what}? Your approver will not be asked to decide it.`,
    { title: 'Cancel Request', confirmText: 'Cancel Request', cancelText: 'Keep It', danger: true })) return;
    setToCancelling(id);
    try {
      await api.timeOffCancel(id);
      toast(true, started ? 'Canceled from today on. The days already taken stay.' : 'Request cancelled.');
      api.timeOffMine().then(setTimeoff).catch(() => {});
      reloadLeaveBal();
    } catch (e) { toast(false, e?.message || 'Could not cancel the request.'); }
    setToCancelling(null);
  }

  // The moment the punch button was PRESSED. The day-message gate opens before
  // the punch is sent, and the minutes spent writing that message are work -
  // the server backdates the punch to this stamp (bounded to 15 minutes).
  const gateClickRef = useRef('');

  async function doPunch(kind) {
    if (busy) return;
    const held = readPending();
    // THE SAME punch is already parked. Its Teams message went out with the first
    // attempt, and it carries the moment the button was really pressed - so
    // resume it instead of starting over. Re-running the gate would post a second
    // "I'm back from break" and re-stamp the punch minutes late, throwing away
    // exactly the minutes this whole thing exists to protect.
    if (held?.kind === kind) {
      setBusy(kind);
      await recoverPending();
      setBusy('');
      return;
    }
    // A DIFFERENT punch is parked - they've given up on the break end and are
    // clocking out. Land the parked one FIRST, in order: punching out moves the
    // state past a break end, after which it can never be placed and would be
    // thrown away without a word.
    if (held) {
      setBusy(kind);
      const r = await recoverPending();
      setBusy('');
      if (r.stillDown) {
        if (kind === 'in') dropCapture();
        setLostModal(true);
        toast(false, `Your ${(KIND_LABEL[held.kind] || 'punch').toLowerCase()} still hasn't recorded. `
          + `That has to go in first - ${(KIND_META[kind]?.label || 'this punch').toLowerCase()} now would lose it.`);
        return;
      }
    }
    // Early clock-in confirm (Neil, Teams 11/02/2026): more than the
    // company's window (default 10 min) before today's shift start, ask
    // before anything else. Never blocks - the server takes any punch, and
    // the manager gets a quiet bell once an early one lands.
    if (kind === 'in' && status?.earlyWarning?.shiftStartUtc) {
      const w = status.earlyWarning;
      const minsEarly = Math.floor((new Date(w.shiftStartUtc).getTime() - Date.now()) / 60000);
      if (minsEarly > (Number(w.warnBeforeMin) || 0)) {
        const when = formatHHMM(w.shiftStart, 'its scheduled time');
        const ok = await dialog.confirm(
          `You're clocking in early - your shift starts at ${when}, about ${minsEarly} minutes from now. Clock in anyway?`,
          { title: 'Early Clock-In', confirmText: 'Clock In Anyway', cancelText: 'Not Yet' });
        if (!ok) { dropCapture(); return; }
      }
    }
    // Role-flagged people (Neil, Aug 25: field workers who cannot type) skip
    // every message prompt - the punch goes straight through.
    if (status?.bodExempt) {
      await actualPunch(kind);
      return;
    }
    // Login/break prompts come FIRST - the punch happens only after the message
    // is sent or explicitly acknowledged (see BodModal's ack-to-skip).
    // Every punch prompts for its message; the "already sent" checkbox lets a
    // repeat punch skip. (BOD gates punch-in, EOD gates checkout, break gates.)
    if (kind === 'in' || kind === 'break_start' || kind === 'break_end' || kind === 'out') {
      // A sign-in that expired while the tab sat open is found before the
      // message is typed, not after (the page goes to sign in now).
      setBusy(kind);
      const live = await signedIn();
      setBusy('');
      if (!live) return;
      gateClickRef.current = new Date().toISOString().slice(0, 19);
      setBodMode(kind === 'in' ? 'bod-gate'
        : kind === 'break_start' ? 'break-gate'
        : kind === 'break_end' ? 'break-end-gate' : 'eod-gate');
      return;
    }
    await actualPunch(kind);
  }

  // Record a "already sent elsewhere" marker so the prompt doesn't nag again today.
  // Durable (Oct 16): offline, the marker parks and replays before the parked
  // punch, which the server refuses without it.
  function bodMarker(kind) {
    return bodDurable({ kind, message: '(sent outside Nexus)', sent: false,
      tz_offset_min: new Date().getTimezoneOffset() }).catch(() => {});
  }

  // ── Disclosed-monitoring consent gate ───────────────────────────────────────
  // On company-owned devices the first in-punch of the day must acknowledge
  // today's monitoring notice before it's recorded. Open the gate, and on
  // confirm record consent then retry the punch once (consented=true).
  function openMonGate(detail) {
    const m = status?.monitoring || {};
    setMonAgree(false);
    setMonGate({ text: detail?.text || m.text || '' });
  }
  // The notice is only ever raised for a clock-in: backing out of it means no
  // clock-in, so the screen share started for it stops too.
  const cancelMonGate = () => { dropCapture(); setMonGate(null); };
  async function confirmMonitoring() {
    if (monBusy) return;
    setMonBusy(true);
    try {
      await api.timeMonitoringConsent();
      patchTimeStatus(s => (s?.monitoring ? { ...s, monitoring: { ...s.monitoring, consentRequired: false } } : s));
      setMonGate(null);
      setMonBusy(false);
      actualPunch('in', true);
    } catch (e) {
      toast(false, e?.message || 'Could not record your acknowledgment.');
      setMonBusy(false);
    }
  }

  // An approved Time Sheet the person has not signed (status.signWaiting):
  // asked once the clock-in has LANDED, so the question never delays or costs
  // a punch (Pranshu, 12/01/2026). Later closes it; it asks again next clock-in.
  async function askToSign(w) {
    const ok = await dialog.confirm(
      `${w.approver || 'Your manager'} approved your time sheet for ${w.label}. It is not final, and your signed copy is not filed, until you sign it.`,
      { title: 'Sign Your Time Sheet', confirmText: 'Sign Now', cancelText: 'Later' });
    if (ok) setTab('timesheet');
  }

  async function actualPunch(kind, consented = false) {
    if (busy) return;
    // First in-punch of the day: gate on the monitoring notice if consent is owed.
    if (kind === 'in' && !consented && status?.monitoring?.consentRequired) {
      openMonGate();
      return;
    }
    setBusy(kind);
    const clickedAt = gateClickRef.current;
    const tzOffsetMin = new Date().getTimezoneOffset();
    // Held on the device from here (punchQueue.holdPunch): the location wait
    // below can take seconds, and a sign-in redirect meanwhile lost the punch.
    const { res, pos, locationOff } = await holdPunch({ kind, clickedAt, tzOffsetMin }, async () => {
      // Short geo budget on the way out so the punch fires fast and can't be lost to
      // a closing tab; full budget on the way in for the geofence check. On the way
      // IN, pair with the local agent concurrently (shared-PC device binding) so it
      // adds no latency over the geolocation wait.
      const [firstPos, pairNonce] = await Promise.all([
        kind === 'out' ? punchPosition('out') : getPosition(9000),   // out: a recent fix if a fresh one is slow
        // A break's end pairs too: back at another store PC moves you there.
        (kind === 'in' || kind === 'break_end') ? pairLocalAgent() : Promise.resolve(''),
      ]);
      // No fix: the punch goes without one, never asked or blocked; a clock-in
      // raises the red Turn On / Skip bar after it lands (Neil, Oct 21).
      const fix = await askPunchPosition(firstPos);
      // punchDurable retries and, if the server still can't be reached, parks the
      // punch for replay. The Teams message has already gone out by this point, so
      // a punch quietly dropped here is the one failure this screen must not have.
      const out = await punchDurable({
        kind, tzOffsetMin, clickedAt, pos: fix.pos, locationOff: fix.locationOff,
        extra: pairNonce ? { pair_nonce: pairNonce } : null,
      });
      return { res: out, ...fix };
    });
    if (res.ok) {
      gateClickRef.current = '';
      const p = res.punch;
      const where = p.geoStatus === 'in_fence' ? ` at ${p.workSiteName}`
        : p.geoStatus === 'out_of_fence' ? ' - Out of Location, flagged for review'
        : p.geoStatus === 'remote' ? ' - remote'
        : p.geoStatus === 'low_accuracy' ? ' - location too approximate to judge (no GPS on this device)'
        : pos ? '' : locationOff ? ' - Location Off, recorded without a location' : ' - No Location, recorded without a location';
      toast(true, `${KIND_DONE[kind] || KIND_META[kind].label} at ${localTime(p.at)}${where}.`);
      window.dispatchEvent(new CustomEvent('nexus:timeclock-changed')); // sync the global mini-timer
      load();
      if (kind === 'in' && status?.signWaiting) askToSign(status.signWaiting);
    } else {
      const e = res.error;
      // The backend can also gate the in-punch with a 409 - show the notice,
      // then retry once after the employee acknowledges (openMonGate → confirm).
      const needsConsent = e?.detail?.code === 'monitoring_consent_required'
        || /monitoring_consent_required/i.test(e?.message || '');
      if (kind === 'in' && !consented && needsConsent) {
        openMonGate(e?.detail);
        setBusy('');
        return;
      }
      // Unreachable is not the same as refused: the punch is missing rather than
      // wrong, so say so loudly instead of toasting it away.
      if (res.unreachable) {
        setParked({ kind, at: clickedAt || utcStamp(), held: !!res.queued });
        setLostModal(true);
      } else {
        // Refused, so no clock-in: the share started for it stops. Not on a
        // 409 - a state clash ("already clocked in" on another device), where
        // the person may well be on the clock (usePunchClock's own rule).
        if (kind === 'in' && e?.status !== 409) dropCapture();
        toast(false, e?.message || 'Punch failed.');
      }
    }
    setBusy('');
  }

  // Retry a punch that didn't record. Always through the PARKED copy - it holds
  // the time the button was actually pressed, so a punch recovered ten minutes
  // later still lands at the minute they punched. When nothing could be parked
  // (storage blocked), there is no copy to resume and a fresh punch is all there
  // is; the message gate is skipped, since that message already went out.
  async function retryLostPunch() {
    if (busy) return;
    const kind = parked?.kind;
    setBusy(kind || 'retry');
    const r = readPending() ? await recoverPending() : { none: true };
    setBusy('');
    // A copy that WAS saved on this device and is gone was landed by another
    // surface (the sidebar chip, the phone capsule) - never send it again.
    if (r.none && parked?.held) { setParked(null); setLostModal(false); load(); return; }
    if (r.none && kind) { setParked(null); setLostModal(false); actualPunch(kind); return; }
    if (r.stillDown) {
      toast(false, "Still can't reach Nexus. Your punch is saved on this device and goes in by itself as soon as you're back online.");
    }
  }

  const last = status?.lastPunch;
  // The server closes a shift left open past the 16h guard (staleOpenShift):
  // it shows as Missing and is fixed by request, so this page is clocked OUT.
  const staleShift = !!status?.staleOpenShift;
  const clockedIn = !!last && last.kind !== 'out' && !staleShift;
  const onBreak = !!last && last.kind === 'break_start' && !staleShift;
  const sinceSec = last ? Math.max(0, Math.floor((Date.now() - new Date(last.at + 'Z').getTime()) / 1000)) : 0;
  const days = status?.days || {};

  // Long-session guard (Jul 27): the current session's in-punch, so we can tell
  // someone clocked in 12+ hours "still working, or forgot to punch out?" -
  // last.at alone isn't the session start when the newest punch is a break.
  const [longAckAt, setLongAckAt] = useState(() => Number(localStorage.getItem('nexus:longShiftAck') || 0));
  let sessionInAt = null, sessionDay = '';
  if (clockedIn) {
    // Track the DAY KEY of the session's in-punch too: a segment (and its break
    // allowance) belongs to the day the shift STARTED, not the wall-clock day.
    Object.entries(days).forEach(([dk, d]) => (d.punches || []).forEach(p => {
      if (p.kind === 'in' && !p.voided && (!sessionInAt || p.at > sessionInAt)) { sessionInAt = p.at; sessionDay = dk; }
    }));
    if (!sessionInAt && last?.kind === 'in') sessionInAt = last.at;
  }
  const sessionHours = sessionInAt ? (Date.now() - new Date(sessionInAt + 'Z').getTime()) / 3600000 : 0;
  const showLongBanner = clockedIn && sessionHours >= 12 && (Date.now() - longAckAt) > 4 * 3600000;


  const todayKey = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  const todayData = days[todayKey];
  // Daily break allowance: 1 hour. Count against the SHIFT's day (the in-punch's
  // date), not the wall-clock day - otherwise a night shift's allowance silently
  // resets at midnight mid-shift and stops warning. Falls back to today when not
  // clocked in (nothing open to attribute the meter to).
  const breakData = (clockedIn && sessionDay && days[sessionDay]) || todayData;
  const BREAK_ALLOWANCE_MIN = 60;
  const breakUsedMin = (breakData?.breakMin || 0) + gapBreakFromPunches(breakData?.punches) + (onBreak ? Math.floor(sinceSec / 60) : 0);
  const breakLeftMin = BREAK_ALLOWANCE_MIN - breakUsedMin;
  // The 60-minute countdown framing is an India-policy concept. US hourly staff
  // never see it (Neil, Aug 24: it reads as an entitlement and invites OT) -
  // they get plain elapsed break time instead. Server decides via the OT rule.
  const showAllowance = !!status?.breakCountdown;

  // ── Current pay period (the clock widget's Pay Period total). The Time Sheet tab is the
  //    PayrollTimecard, which loads and paginates periods on its own. ────────────
  const [clockPeriod, setClockPeriod] = useState(null);
  useEffect(() => {
    if (tab !== 'overview') return;
    const refresh = () => api.timeMyPayroll('').then(setClockPeriod).catch(() => setClockPeriod(null));
    refresh();
    // Every punch - here or from the floating timer - re-reads the period so
    // the hours update the moment you punch out (Neil, Sep 23).
    window.addEventListener('nexus:timeclock-changed', refresh);
    return () => window.removeEventListener('nexus:timeclock-changed', refresh);
  }, [tab]);
  // Which hours the clock card shows - Today / This Week / Pay Period. Today
  // by default (Neil, Oct 14 2026); a pick is a per-viewer convenience, so it
  // is remembered in this browser only.
  const [hoursView, setHoursView] = useState(() => {
    try { return localStorage.getItem('nx-wd-hours-view') || 'today'; } catch { return 'today'; }
  });
  const pickHoursView = (v) => {
    setHoursView(v);
    try { localStorage.setItem('nx-wd-hours-view', v); } catch { /* storage blocked - fine */ }
  };
  // Time Sheets to Sign sits on this Time Sheet tab (Oct 16): the time sheets
  // waiting on my signature, signed in place. Reviewing other people's time
  // sheets lives only in People > Time (Oct 22) - the Workday copy is gone.
  // The count is read once for the whole Workday (the tab for a
  // time-tracking-exempt person, who otherwise has no Time Sheet tab).
  // `|| {}`: the role context is null outside RoleProvider (render tests).
  const { myEmail = '' } = useRole() || {};
  const [toSignCount, setToSignCount] = useState(0);
  useEffect(() => {
    let live = true;
    // only=sign: the count needs just the envelopes, not the review list -
    // the list is the expensive part for a manager (11/04/2026).
    const load = () => api.timesheetReviewWaiting({ only: 'sign' })
      // Envelopes waiting on my signature - the same count the to Sign card shows.
      .then(r => { if (live) setToSignCount(Array.isArray(r?.toSign) ? r.toSign.length : 0); })
      .catch(() => {});
    load();
    window.addEventListener('nexus:timesheet-review-changed', load);
    return () => { live = false; window.removeEventListener('nexus:timesheet-review-changed', load); };
  }, []);
  // Stable: TimesheetsToReview reloads whenever its onCount changes identity.
  const onSignCount = useCallback((n) => { if (n != null) setToSignCount(n); }, []);
  // Whether this person is time-tracking exempt, before /time/status answers
  // (Neil, 10/06: the Time Sheet tab showed for a moment, then vanished, on
  // every visit; 10/08: so did the clock card's skeleton). The last answer is
  // remembered per person (lib/timeTracking - the floating timer writes it
  // too, so it is usually known before Workday is ever opened). `known` is
  // null only when nothing has ever answered for this person on this browser:
  // then the tab waits and the card holds its place with a skeleton.
  const [exemptGuess] = useState(() => recallTimeExempt(myEmail));
  const exemptKnown = status ? !!status.timeTrackingExempt : exemptGuess;
  const exempt = exemptKnown ?? true;
  useEffect(() => {
    if (status) rememberTimeExempt(myEmail, status.timeTrackingExempt);
  }, [status, myEmail]);
  // A time-tracking-exempt person has no time card, but their salary
  // advances still live on their Time Sheet (Oct 29 2026 review: with the
  // Workday card gone they had nowhere to see them). Everyone else reads
  // them on their card (PayrollTimecard), so this asks only when exempt.
  const ownAdv = useTimeSheetAdvances(exemptKnown ? myEmail : '');
  const ownAdvCount = ownAdv.data?.advances?.length || 0;

  // ── The Time Clock widget (top of Overview, Oct 2) ─────────────────────────
  // The page's one headline: a greeting with today's scheduled shift, the
  // live dial, the punch buttons, then today's timeline, the running totals
  // and the week at a glance. The banners that must not be missed (a 12-hour
  // shift, a punch that did not record, a shift left open) sit inside it,
  // right above the buttons they concern. Every color comes from the brand
  // tokens so a company's own accent carries through.
  const now = new Date();
  // Today's minutes so far: finished segments plus the one still running
  // (the server counts a segment only once it closes). On a break the running
  // shift stands still at the break's start - it is not zeroed - and a shift
  // from before midnight still shows on Today (lib/workdayStats clockToday).
  const clockNow = clockToday({ days, todayKey, clockedIn, sessionDay, sessionInAt });
  const liveMin = clockNow.liveMin;
  const liveDay = sessionDay || todayKey;
  const workedToday = clockNow.workedToday;
  const periodMin = (clockPeriod?.totals?.workedMin || 0) + liveMin;
  const keyOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const dayOf = (k) => new Date(k + 'T12:00:00');
  const withLive = (k, min) => (min || 0) + (k === liveDay ? liveMin : 0);
  const avgOf = (total, n) => (n ? fmtMin(Math.round(total / n)) : '-');
  // This week, Monday to Sunday, the running shift included - the This Week
  // view below (the Overview Hours tile that used to read it went 11/08/2026).
  const weekSeries = (() => {
    const base = dayOf(todayKey);
    const monday = new Date(base); monday.setDate(base.getDate() - ((base.getDay() + 6) % 7));
    return Array.from({ length: 7 }, (_, i) => {
      const d = new Date(monday); d.setDate(monday.getDate() + i);
      const k = keyOf(d);
      return { key: k, label: formatWeekday(d, 'short'), sub: String(d.getDate()), min: withLive(k, days[k]?.workedMin), today: k === todayKey, future: k > todayKey };
    });
  })();
  const weekMin = weekSeries.reduce((a, x) => a + x.min, 0);
  const weekDaysWorked = weekSeries.filter(x => x.min > 0).length;
  const hp = (() => {
    if (hoursView === 'today') {
      return {
        total: workedToday, caption: clockNow.overnight ? 'Worked this shift' : 'Worked today',
        facts: [
          ['Breaks', showAllowance ? `${breakUsedMin} / 60m` : `${breakUsedMin}m`, showAllowance && breakUsedMin > 60],
          ['First In', clockNow.firstInAt ? localTime(clockNow.firstInAt) : '-'],
        ],
        series: [],
      };
    }
    if (hoursView === 'period') {
      // Every day of the period, start to end - the payroll list carries
      // only the days that have hours.
      const byDay = Object.fromEntries((clockPeriod?.days || []).map(d => [d.date, d.workedMin || 0]));
      const series = [];
      if (clockPeriod?.periodStart && clockPeriod?.periodEnd) {
        for (let d = dayOf(clockPeriod.periodStart); keyOf(d) <= clockPeriod.periodEnd && series.length < 31; d.setDate(d.getDate() + 1)) {
          const k = keyOf(d);
          series.push({ key: k, label: formatWeekday(d, 'narrow'), sub: String(d.getDate()),
            min: withLive(k, byDay[k]), today: k === todayKey, future: k > todayKey });
        }
      }
      const worked = series.filter(x => x.min > 0).length;
      return {
        total: periodMin,
        caption: clockPeriod?.periodStart ? `Worked ${formatMonthDay(dayOf(clockPeriod.periodStart))} - ${formatMonthDay(dayOf(clockPeriod.periodEnd))}` : 'Worked this pay period',
        facts: [['Days Worked', String(worked)], ['Daily Avg', avgOf(periodMin, worked)]],
        series,
      };
    }
    const series = weekSeries;
    const total = weekMin;
    const worked = weekDaysWorked;
    const breaks = series.reduce((a, x) => a + (days[x.key]?.breakMin || 0), 0);
    return {
      total, caption: `Worked this week · ${formatMonthDay(dayOf(series[0].key))} - ${formatMonthDay(dayOf(series[6].key))}`,
      facts: [['Days Worked', String(worked)], ['Daily Avg', avgOf(total, worked)], ['Breaks', `${breaks}m`]],
      series,
    };
  })();
  const tone = onBreak ? 'break' : clockedIn ? 'in' : 'out';
  // Today's shift track (lib/shiftTrack.js - the same math as the sidebar
  // chip and My Time), moved by this screen's own one-second tick.
  const shiftTrackNow = trackFor({ status, state: tone, now, stale: staleShift });
  // Overview's clock (Oct 2): `card` - the clock itself, which opens straight
  // onto the punch panel and the hours panel (no header band of its own, no
  // greeting line - Neil, Oct 14 2026). The `shift` / `exempt` / `week`
  // fields and the per-mount today's-shift fetch went with the Hours tile
  // (11/08/2026).
  const clockWidget = () => ({ card: clockCard() });
  // Salaried/exempt people get no clock card at all (Neil, 10/06: "if it's
  // off, please take it off so the data that's coming in is relevant") - the
  // old "Time Tracking Is Off for You" note was a card about nothing. Not
  // even its loading skeleton (10/08): the remembered answer decides before
  // the status comes back.
  // An exempt person still clocked in (the flag was set mid-shift) keeps the
  // card until they punch out (Oct 16).
  // The punch-owed alerts: beside the dial on a desktop, full width on a phone.
  const clockAlerts = () => (
    <>
      {/* Dismissing the dialog must not leave silence - the punch is still
          owed, and this is the line that stops them "fixing" it by
          punching out. It clears itself the moment the punch lands. */}
      {parked && !lostModal && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 9, flexWrap: 'wrap', padding: '9px 13px', borderRadius: 10,
          background: 'hsla(var(--color-red),0.09)', color: 'hsl(var(--color-red))', fontSize: 13, fontWeight: 600, lineHeight: 1.5 }}>
          <AlertTriangle size={14} style={{ flexShrink: 0 }} />
          <span style={{ flex: 1, minWidth: 200 }}>
            Your {(KIND_LABEL[parked.kind] || 'punch').toLowerCase()} at {localTime(parked.at)} still
            hasn&apos;t recorded.{parked.held ? ' Nexus is still trying - it will go in at that time. Don’t punch out to fix it.' : ' Retry from this screen.'}
          </span>
          <button onClick={retryLostPunch} disabled={!!busy}
            style={{ background: 'none', border: 'none', padding: 0, cursor: busy ? 'default' : 'pointer', font: 'inherit', fontWeight: 700, color: 'inherit', textDecoration: 'underline' }}>
            Retry Now
          </button>
        </div>
      )}
      {staleShift && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: '10px 14px', borderRadius: 12,
          background: 'hsla(var(--color-red),0.09)', color: 'hsl(var(--color-red))', fontSize: 13, fontWeight: 600, lineHeight: 1.5 }}>
          <AlertTriangle size={14} style={{ flexShrink: 0 }} />
          <span style={{ flex: 1, minWidth: 200 }}>
            Your clock-in{status.staleOpenSince ? ` at ${localTime(status.staleOpenSince)}` : ''} was never closed and is more than 16 hours old, so that shift shows as Missing.
            Submit a Missed Punch request with the real clock-out time - and clock in to start today.
          </span>
          <button className="primary-btn" style={{ fontSize: 12, whiteSpace: 'nowrap' }} onClick={() => setTab('timesheet')}>
            Fix My Punch Out
          </button>
        </div>
      )}
    </>
  );
  const clockCard = () => (exemptKnown && !clockedIn) ? null : (
    <div className="wd-clock-wrap" style={{ marginBottom: 18 }}>
      {showLongBanner && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginBottom: 12, padding: '12px 16px', borderRadius: 12, background: 'rgba(180,83,9,0.09)', border: '1.5px solid rgba(180,83,9,0.4)' }}>
          <AlertTriangle size={17} style={{ color: 'var(--dk-amber-ink, #b45309)', flexShrink: 0 }} />
          <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--dk-amber-ink, #b45309)', flex: 1, minWidth: 220 }}>
            You've been clocked in for {Math.floor(sessionHours)} hours - still working, or did you forget to punch out?
          </span>
          <button className="secondary-btn" style={{ fontSize: 12 }}
            onClick={() => { const t = Date.now(); localStorage.setItem('nexus:longShiftAck', String(t)); setLongAckAt(t); }}>
            I'm Still Working
          </button>
          <button className="primary-btn" style={{ fontSize: 12 }}
            onClick={() => {
              // The fix lives inline on the Time Sheet: click the red "Missing" out-cell
              // to send an approver-confirmed clock-out request.
              setTab('timesheet');
              window.scrollTo({ top: 0, behavior: 'smooth' });
            }}>
            Fix My Punch Out
          </button>
        </div>
      )}
      <section className={`wd-clock wd-clock--${tone}`} aria-label="Time Clock">
        {!status ? (
          <div style={{ padding: '22px 24px' }}><SkeletonBlocks count={2} height={20} /></div>
        ) : (
          <div className="wd-clock-body">
            <div className="wd-clock-main">
              {clockedIn ? (
                /* Working: stopwatch dial, one sweep per hour of this session.
                   On break: arc = the 60m allowance draining (red once over). */
                <SessionRing seconds={sinceSec} size={phone ? 104 : 128}
                  pct={onBreak && showAllowance ? breakUsedMin / BREAK_ALLOWANCE_MIN : (sinceSec % 3600) / 3600}
                  color={onBreak ? (showAllowance && breakLeftMin < 0 ? '#b91c1c' : '#b45309') : 'var(--wk-brand)'}
                  label={onBreak ? 'On Break' : 'This Session'}
                  sub={onBreak && showAllowance ? (breakLeftMin >= 0 ? `${breakLeftMin}m of 60m left` : `${-breakLeftMin}m over 60m`) : undefined} />
              ) : <IdleDial now={now} size={phone ? 104 : 128} />}
              <div className="wd-clock-info">
                <div>
                  <span className={`wd-state wd-state--${tone}`}>
                    <span className={clockedIn ? 'tc-live' : ''} style={{ width: 8, height: 8, borderRadius: '50%', background: 'currentColor', flexShrink: 0,
                      '--ping': onBreak ? 'rgba(180,83,9,.4)' : 'color-mix(in srgb, var(--wk-brand) 40%, transparent)' }} />
                    {onBreak ? 'On Break' : clockedIn ? 'Clocked In' : 'Clocked Out'}
                  </span>
                  <div className="wd-since">
                    {last && !staleShift
                      ? <>{KIND_DONE[last.kind] || 'Last punch'} at <b>{localTime(last.at)}</b></>
                      : 'Punch in when you start - your location is checked at that moment only.'}
                  </div>
                  {last && !staleShift && <div style={{ marginTop: 6 }}><GeoChip p={last} /></div>}
                </div>
                {/* Today's shift, start to end, a ringed marker at now (Neil,
                    11/02/2026): orange while clocked in, green once done,
                    nothing with no shift today. */}
                <ShiftTrack track={shiftTrackNow} className="wd-shift-track" />
                {onBreak && (
                  <div style={{ display: 'inline-flex', alignSelf: 'flex-start', alignItems: 'center', gap: 7, padding: '7px 13px', borderRadius: 10,
                    background: showAllowance && breakLeftMin < 0 ? 'hsla(var(--color-red),0.1)' : 'rgba(180,83,9,0.09)',
                    color: showAllowance && breakLeftMin < 0 ? 'hsl(var(--color-red))' : 'var(--dk-amber-ink, #b45309)', fontSize: 13, fontWeight: 700 }}>
                    <Coffee size={14} />
                    {!showAllowance
                      ? `On break for ${breakUsedMin} min today`
                      : breakLeftMin >= 0
                        ? `${breakLeftMin} min left of your 1h daily break`
                        : `Break over by ${-breakLeftMin} min - over your 1h daily allowance`}
                  </div>
                )}
                {!phone && clockAlerts()}
              </div>
              {/* Phone (Oct 17): the alerts take the card's full width under the
                  dial, not a sliver of column beside it. */}
              {phone && ((parked && !lostModal) || staleShift) && (
                <div style={{ gridColumn: '1 / -1', display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 }}>{clockAlerts()}</div>
              )}
              {/* The punch row is its own grid cell: under the status on a
                  desktop, the full width of the card on a phone. */}
              <div className="wd-punch-row">
                  {/* Construction Round Three (11/11/2026): the cost code for a punch-in, a full-width
                      line above the buttons, only when today's shift is on a job with labor codes. */}
                  {(status.allowed || []).includes('in') && <PunchCostCode />}
                  {/* A held punch out (private Schedule Punch Out) is cancelled first, not raced. */}
                  {(status.allowed || []).filter(kind => !(kind === 'out' && status.scheduledOut?.at)).map(kind => {
                    const M = KIND_META[kind];
                    return (
                      <button key={kind} className="wd-punch" onClick={async () => {
                          // Screen-share is required to clock in / come back from break
                          // (except for monitoring-exempt staff). The browser only grants
                          // sharing on a user gesture, so start it from within this click
                          // and WAIT: if the person dismisses the picker, block the punch.
                          // start() resolves true when a stream is live or capture isn't
                          // required here - so a false means "required but declined".
                          if (kind === 'in' || kind === 'break_end') {
                            const ok = await (window.__nexusCapture?.start?.() ?? Promise.resolve(true));
                            if (!ok) {
                              toast(false, kind === 'in'
                                ? 'You need to share a screen to clock in. Choose a screen when your browser asks, then tap again.'
                                : 'You need to share a screen to end your break. Choose a screen when your browser asks, then tap again.');
                              return;
                            }
                          }
                          doPunch(kind);
                        }} disabled={!!busy}
                        style={{ background: M.bg, color: M.fg, border: M.line ? '1px solid var(--wk-line2)' : 'none', opacity: busy && busy !== kind ? 0.55 : 1, cursor: busy ? 'default' : 'pointer' }}>
                        {busy === kind ? <Spinner size="inline" /> : <M.Icon size={17} />}
                        {busy === kind ? 'Getting location…' : M.label}
                      </button>
                    );
                  })}
              </div>
            </div>

            {/* Hours panel (Oct 2, the pattern Jibble / ZEP / Rippling use):
                ONE view at a time behind a Today / Week / Pay Period switch -
                a big total, a few quiet supporting numbers, then a single
                picture of it (today's punches, or daily bars against the
                8-hour line). Replaces a stacked timeline + metric boxes +
                separate chart that all said the same thing. */}
            <div className="wd-clock-side">
              <div className="wd-hp-top">
                <div className="wd-seg" role="tablist" aria-label="Hours for">
                  {[['today', 'Today'], ['week', 'This Week'], ['period', 'Pay Period']].map(([k, l]) => (
                    <button key={k} type="button" role="tab" aria-selected={hoursView === k}
                      className={hoursView === k ? 'on' : ''} onClick={() => pickHoursView(k)}>{l}</button>
                  ))}
                </div>
                {todayData?.flags?.length > 0 ? (
                  <button onClick={() => setTab('timesheet')} className="wd-flag">
                    <AlertTriangle size={11} /> {todayData.flags.length} item{todayData.flags.length === 1 ? '' : 's'} for review
                  </button>
                ) : (
                  <button className="wd-link" onClick={() => setTab('timesheet')}>Time Sheet <ArrowRight size={12} /></button>
                )}
              </div>

              <div className="wd-hp-head">
                <div>
                  <div className="wd-hp-total">{fmtMin(hp.total)}</div>
                  <div className="wd-hp-cap">{hp.caption}</div>
                </div>
                <dl className="wd-hp-facts">
                  {hp.facts.map(([l, v, warn]) => (
                    <div key={l}><dt>{l}</dt><dd style={warn ? { color: 'hsl(var(--color-red))' } : undefined}>{v}</dd></div>
                  ))}
                </dl>
              </div>

              {hoursView === 'today' ? (
                clockNow.punches.length
                  ? <div className="wd-hp-viz"><DayTimeline punches={clockNow.punches} date={todayKey} /></div>
                  : <div className="wd-hp-viz wd-empty">No punches yet today.</div>
              ) : (
                <div className="wd-hp-viz"><HoursBars series={hp.series} /></div>
              )}
            </div>
          </div>
        )}
      </section>
    </div>
  );

  return (
    <div style={{ fontFamily: 'var(--wk-font)', animation: 'fadeIn var(--transition-normal) ease-in-out' }}>
      {/* No module header band here (Neil, Oct 14 2026): the breadcrumb and
          the centered tabs already say where you are, and the band with its
          icon and subtitle only pushed the clock down. */}

      {/* Tabs - one job per screen (the everything-in-one page read as clutter).
          Desktop renders them centered in the top header; phones keep the
          in-page strip (ModuleTabs handles both). syncTitle: the header/page
          title above follows whichever tab is active instead of always
          reading "Time Clock". Overview always leads - My HR content applies
          to everyone regardless of time-tracking-exempt status. */}
      {/* Hiring paperwork still open: said on every Time Clock tab (Neil, 12/18/2026). */}
      <PaperworkNotice />
      <ModuleTabs
        tabs={withBadges((exempt
          /* Salaried/exempt (Charmi, Aug 21): no punch card, no timesheet -
             time off is the only surface that applies. The tab appears only
             for what the tab itself lists (reviews and signatures waiting on
             a reviewing manager) - never for the badge count alone, which
             once surfaced a stale "sent back" row of an exempt person's own
             old time sheet as a "1" over an empty tab (Neil, Oct 21 2026).
             Their own salary advances are listed there too (Oct 29 2026). */
          ? ['overview', ...(toSignCount > 0 || ownAdvCount > 0 || tab === 'timesheet' ? ['timesheet'] : []), 'timeoff', 'performance']
          : ['overview', 'timesheet', 'timeoff', 'performance']
        ).map((key) => ({ key, label: TAB_META[key].label, title: TAB_META[key].title })), counts, 'myhr')}
        active={tab} onChange={setTab} syncTitle />

      {/* While one of this page's own prompts is open (the day-message or
          break prompt, the monitoring notice, the punch that did not record)
          the message is drawn OVER its scrim (11/17/2026): in the page it sat
          underneath, so "Add a short reason." looked like a dead Send button. */}
      {msg && (
        <div role={msg.ok ? 'status' : 'alert'} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '10px 14px', borderRadius: 10, marginBottom: 14,
          background: msg.ok ? 'hsla(var(--color-green),0.1)' : 'rgba(220,38,38,0.08)',
          color: msg.ok ? 'hsl(var(--color-green))' : 'var(--dk-red-ink, #b91c1c)', fontSize: 13, fontWeight: 600,
          ...(bodMode || monGate || (parked && lostModal) ? MSG_OVER_PROMPT : null) }}>
          {msg.ok ? <CheckCircle size={15} /> : <AlertTriangle size={15} />} {msg.text}
        </div>
      )}

      {/* Overview: the Time Clock widget first, then the employee's own HR
          page (profile, hours, documents, time off, Ask HR). */}
      {/* Nexus Sign documents waiting on me, signed here (Oct 18) - Documents needs a grant. */}
      {tab === 'overview' && <DocumentsToSign focusParty={signOf(activeSub)} toastOk={t => toast(true, t)} toastErr={t => toast(false, t)} />}
      {tab === 'overview' && (
        <MyHROverview focusConfirm={focusConfirm} openReimbursements={openReimb} askFocus={askFocus} openForm={formOpen} clock={clockWidget} leaveBalance={leaveBal} onOpenTimeOff={() => setTab('timeoff')} onOpenPurchase={() => setPurchaseOpen({ newForm: false })} />
      )}

      {/* Time sheets waiting on my signature - above my own timesheet. Renders
          nothing when nothing is waiting. */}
      {tab === 'timesheet' && (
        <div>
          <TimesheetsToReview signOnly toastOk={t => toast(true, t)} toastErr={t => toast(false, t)}
            onCount={onSignCount} />
        </div>
      )}
      {tab === 'timesheet' && status?.timeTrackingExempt && toSignCount === 0 && (
        <div style={{ fontSize: 13, color: 'var(--muted)', padding: '8px 2px' }}>Nothing is waiting on your signature. Time sheets you review are in People &gt; Time.</div>
      )}
      {/* No time card when exempt - "Your Salary Advances" on its own
          (nothing when there are none). */}
      {tab === 'timesheet' && status?.timeTrackingExempt && (
        <TimeSheetAdvances adv={ownAdv} self me={myEmail} toastOk={t => toast(true, t)} toastErr={t => toast(false, t)} />
      )}

      {/* Timesheet - day list + week summary side panel */}
      {tab === 'timesheet' && !status?.timeTrackingExempt && (<>
      {/* One employee time view - the SAME payroll timecard HR sees, scoped to me.
          Editing an In/Out time or adding a missing punch here creates an
          approver-confirmed request; nothing moves on my pay until it's approved.

          My pending/decided punch requests sit above it: add/remove requests don't
          appear in the grid until approved, so this is the only place they show.
          Decided ones can be dismissed once seen; pending ones stay until decided. */}
      {/* Each request shows on the pay period it belongs to (Neil, Oct 18
          2026: six requests for last period sat on the current one) - the
          time sheet calls this with the period on screen, under its approve
          and sign panel. A request with no date shows on the current period. */}
      <PayrollTimecard selfMode toastOk={t => toast(true, t)} toastErr={t => toast(false, t)} selfTop={(pStart, pEnd) => {
        const today = localDay();
        const day = (r) => r.localDate || today;
        const inPeriod = (r) => day(r) >= pStart && day(r) <= pEnd;
        const cleared = (r) => r.status !== 'pending' && (r.dismissed || dismissedReqs.has(r.id));
        // A break change is one line, however many punches it adds or removes.
        const periodReqs = myReqs.filter(r => r.status !== 'cancelled' && inPeriod(r))
          .filter((r, i, all) => !r.fixId || all.findIndex(x => x.fixId === r.fixId) === i);
        const clearedCount = periodReqs.filter(cleared).length;
        const visible = periodReqs.filter(r => showCleared || !cleared(r));
        if (!visible.length && !clearedCount) return null;
        const decidedCount = visible.filter(r => r.status !== 'pending' && !cleared(r)).length;
        return (
        <div style={{ marginBottom: 14, display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 11, fontWeight: 700, letterSpacing: '.06em', textTransform: 'uppercase', color: 'var(--muted)' }}>Change Requests This Period</span>
            <span style={{ flex: 1 }} />
            {clearedCount > 0 && (
              <button onClick={() => setShowCleared(v => !v)} aria-pressed={showCleared}
                title={showCleared ? 'Hide the requests you cleared' : 'Show the requests you cleared from this list - what you asked and what was decided'}
                style={{ border: 'none', background: 'none', cursor: 'pointer', color: 'var(--muted)', fontSize: 12, fontWeight: 700, padding: '2px 4px' }}>
                {showCleared ? 'Hide Cleared' : `Show Cleared (${clearedCount})`}
              </button>
            )}
            {decidedCount > 1 && (
              <button onClick={() => dismissAllReqs(pStart, pEnd, inPeriod)} title="Clear every approved and rejected request from this list"
                style={{ border: 'none', background: 'none', cursor: 'pointer', color: 'var(--muted)', fontSize: 12, fontWeight: 700, padding: '2px 4px' }}>Clear All</button>
            )}
          </div>
          {visible.slice(0, 20).map(r => {
            const c = r.status === 'approved' ? 'hsl(var(--color-green))'
              : r.status === 'rejected' ? 'hsl(var(--color-red))' : '#b45309';
            const tint = r.status === 'approved' ? 'hsla(var(--color-green),0.1)'
              : r.status === 'rejected' ? 'rgba(185,28,28,0.08)' : 'rgba(180,83,9,0.1)';
            const when = r.action === 'add' && r.at ? ` at ${localTime(r.at)}` : '';
            const decided = r.status !== 'pending';
            return (
              /* Status is a PILL and free-text (your reason, the approver's note)
                 is QUOTED with a label - bare dot-separated fragments read as
                 buttons/errors ("· Reject" looked like a dead action). */
              <div key={r.id}
                style={{ display: 'flex', alignItems: 'center', gap: 9, flexWrap: 'wrap', fontSize: 13, padding: '8px 12px', background: 'var(--card)', border: '1px solid var(--wk-line2)', borderRadius: 10 }}>
                <span style={{ fontWeight: 700, fontSize: 11, textTransform: 'capitalize', color: c, background: tint, padding: '2px 10px', borderRadius: 999, flexShrink: 0 }}>{r.status}</span>
                {r.localDate && <span style={{ color: 'var(--muted)', fontWeight: 600, flexShrink: 0 }}>{formatWeekday(r.localDate + 'T12:00:00')} {formatDate(r.localDate + 'T12:00:00')}</span>}
                <span style={{ color: 'var(--ink)', fontWeight: 600 }}>{r.fixText ? `Change breaks from ${r.fixText}` : r.action === 'add' ? `Add ${(KIND_LABEL[r.punchKind] || r.punchKind).toLowerCase()}${when}` : 'Remove a punch'}</span>
                {r.reason && <span style={{ color: 'var(--muted)' }}>Your reason: “{r.reason}”</span>}
                {/* The approver's note on an approval too - it carries a changed
                    Type ("Type changed from Personal to Sick"), which an approved
                    request used to keep out of sight (Neil, Oct 29 2026). */}
                {decided && r.decisionNote && <span style={{ color: r.status === 'rejected' ? 'hsl(var(--color-red))' : 'var(--ink)' }}>Approver: “{r.decisionNote}”</span>}
                {decided && (r.decidedByName || r.decidedAt) && (
                  <span style={{ color: 'var(--muted)', fontSize: 12 }}>
                    {r.status === 'approved' ? 'Approved' : 'Rejected'}{r.decidedByName ? ` by ${r.decidedByName}` : ''}{r.decidedAt ? ` on ${formatDateTime(asUtc(r.decidedAt))}` : ''}
                  </span>
                )}
                <span style={{ flex: 1, minWidth: 8 }} />
                {decided && cleared(r)
                  ? <span style={{ fontSize: 11, color: 'var(--muted)', fontStyle: 'italic', flexShrink: 0 }}>Cleared</span>
                  : decided
                  ? <button onClick={() => dismissReq(r.id)} title="Dismiss" aria-label="Dismiss this request"
                      style={{ border: 'none', background: 'none', cursor: 'pointer', color: 'var(--muted)', display: 'inline-flex', padding: 2, flexShrink: 0 }}><X size={14} /></button>
                  : <>
                      <span style={{ fontSize: 11, color: 'var(--muted)', fontStyle: 'italic', flexShrink: 0 }}>waiting for approver</span>
                      {/* Take a request back while it's pending (Miranda, Oct 18: one
                          filed by mistake blocked the right one as "already asked"). */}
                      <button onClick={() => cancelReq(r)} disabled={reqBusy === r.id} title="Cancel this request"
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 4, background: 'none', border: 'none', flexShrink: 0,
                          cursor: reqBusy === r.id ? 'default' : 'pointer', fontSize: 11, fontWeight: 700, color: 'var(--dk-red-ink, #b91c1c)',
                          padding: '2px 6px', opacity: reqBusy === r.id ? 0.5 : 1 }}>
                        {reqBusy === r.id ? <Spinner size={11} /> : <X size={11} />} Cancel
                      </button>
                    </>}
              </div>
            );
          })}
        </div>
        );
      }} />
      </>)}


      {/* Purchase Requests (moved from Item Management, Neil Oct 22 2026) - a popup
          over Workday like Reimbursements, opened from its Overview tile or a link. */}
      {purchaseOpen && (
        <PurchaseRequestsPanel onClose={() => setPurchaseOpen(null)} openNewKey={purchaseOpen.newForm ? purchaseNewKey : 0}
          toast={(text, kind) => toast(kind !== 'error', text)} />
      )}

      {/* Performance (Oct 27 2026): my goals and 1:1s, my team's when I manage people. */}
      {tab === 'performance' && (
        <ViewErrorBoundary resetKey="performance">
          <Suspense fallback={<SkeletonBlocks count={2} height={180} />}>
            <PerformanceTab focus={perfFocus} onFocusUsed={clearPerfFocus} toastOk={t => toast(true, t)} toastErr={t => toast(false, t)} />
          </Suspense>
        </ViewErrorBoundary>
      )}

      {/* Time off */}

      {tab === 'timeoff' && (<>
      {/* Two columns on a wide window (UI pass, 12/02/2026): what you have
          and the form to ask for it on the left, what you asked for and who
          else is out on the right - nothing stretched across the screen.
          One column, in the same order, under 1100px. */}
      <div className="wd-timeoff">
      <div>
      <LeaveBalanceCard balance={leaveBal} requests={Array.isArray(timeoff) ? timeoff : null} history />
      <div style={{ background: 'var(--card)', border: '1px solid var(--wk-line2)', borderRadius: 16, padding: '16px 18px', marginBottom: 12, boxShadow: 'var(--wk-shadow)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 9, marginBottom: 14 }}>
          <span style={{ fontSize: 15, fontWeight: 700, color: 'var(--ink)' }}>Request Time Off</span>
        </div>
        {/* Labeled fields that wrap on their own (Oct 2): Reason (the type,
            Neil Oct 1 - "the first thing that says Vacation was supposed to
            be Reason"), From, To, All day; the hours row when it is part of
            a day; then a free-text Note - optional, not labeled optional
            ("it's always in our interest to get details"). */}
        {toRequestsOff && !toProtected.length ? (
          <div style={{ fontSize: 13, color: 'var(--muted)' }}>Time-off requests are turned off. Ask your manager to add your time off.</div>
        ) : (
          <div style={{ display: 'grid', gap: 12 }}>
            {toRequestsOff && (
              <div style={{ fontSize: 13, color: 'var(--muted)' }}>Only Bereavement and Reproductive Loss can be requested here. Ask your manager to add other time off.</div>
            )}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 12, alignItems: 'end' }}>
              <div style={{ display: 'grid', gap: 5, minWidth: 0 }}>
                <span style={TO_LBL}>Reason</span>
                <ReasonPicker value={toType} options={toOptions} onChange={type => setToForm(f => ({ ...f, type, payWith: '' }))} />
              </div>
              {/* DateField, never a native date box (11/17/2026): that one follows
                  the computer's region and read 20-11-2026 on an Indian laptop.
                  The form still keeps 'YYYY-MM-DD' strings. */}
              <label style={{ display: 'grid', gap: 5, minWidth: 0 }}>
                <span style={TO_LBL}>From</span>
                <span className="form-input" style={{ display: 'flex', alignItems: 'center', fontSize: 13, minWidth: 0 }}>
                  <DateField value={toForm.start} min={toPast ? '' : toToday} placeholder="MM/DD/YYYY" title="From" style={{ width: '100%' }}
                    onChange={iso => { const v = iso || ''; setToForm(f => ({ ...f, start: v, end: f.allDay ? (f.end && f.end >= v ? f.end : v) : v })); }} />
                </span>
              </label>
              <label style={{ display: 'grid', gap: 5, minWidth: 0 }}>
                <span style={TO_LBL}>To</span>
                <span className="form-input" style={{ display: 'flex', alignItems: 'center', fontSize: 13, minWidth: 0, opacity: toForm.allDay ? 1 : 0.55 }}>
                  <DateField value={toForm.end} disabled={!toForm.allDay} min={toForm.start || (toPast ? '' : toToday)} placeholder="MM/DD/YYYY"
                    title={toForm.allDay ? 'To' : 'A specific-hours request is single-day only'} style={{ width: '100%' }}
                    onChange={iso => setToForm(f => ({ ...f, end: iso || '' }))} />
                </span>
              </label>
              {/* Teams' New Request "All day" switch (Pranshu, Sep 16): on = whole
                  day(s), off = a specific start/end time on that one day. */}
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 600, color: 'var(--ink)', cursor: 'pointer', whiteSpace: 'nowrap', height: 36 }}>
                <AllDayToggle on={toForm.allDay} onChange={toggleAllDay} />
                All day
              </label>
            </div>
            <button type="button" onClick={() => setToPast(p => !p)}
              style={{ justifySelf: 'start', background: 'none', border: 'none', padding: 0, cursor: 'pointer', fontSize: 12, fontWeight: 600, color: 'var(--wk-brand-ink)' }}>
              {toPast ? 'Only Upcoming Dates' : 'Request for a Past Date'}
            </button>

            {toKind && (
              <ProtectedLeaveFields kind={toKind} form={toForm} setForm={setToForm} relationships={toTypes?.relationships || []} today={toToday} />
            )}

            {toPay ? <PayWithField pay={toPay} value={toForm.payWith} personal={toType === 'personal'} onChange={payWith => setToForm(f => ({ ...f, payWith }))} />
              : <RequestBalanceHint balance={leaveBal} start={toForm.start} end={toForm.end} type={toKind ? (toForm.payWith || toType) : toType}
              hours={toPartialOk ? toTotalHours : toTotalDays * (Number(leaveBal?.policy?.hoursPerDay) || 8)} />}

            {/* Specific hours: only offered on a one-day range, since that's
                all the backend accepts a start/end time on. */}
            {!toForm.allDay && (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 220px))', gap: 12 }}>
                <label style={{ display: 'grid', gap: 5 }}>
                  <span style={TO_LBL}>Start time</span>
                  <input className="form-input" type="time" value={toForm.startTime}
                    onChange={e => setToForm(f => ({ ...f, startTime: e.target.value }))} style={{ fontSize: 13 }} />
                </label>
                <label style={{ display: 'grid', gap: 5 }}>
                  <span style={TO_LBL}>End time</span>
                  <input className="form-input" type="time" value={toForm.endTime}
                    onChange={e => setToForm(f => ({ ...f, endTime: e.target.value }))} style={{ fontSize: 13 }} />
                </label>
              </div>
            )}

            <label style={{ display: 'grid', gap: 5, minWidth: 0 }}>
              <span style={TO_LBL}>Note</span>
              <textarea className="form-input" aria-label="Note" placeholder="Anything your approver should know" value={toForm.note} rows={2}
                maxLength={400} onChange={e => setToForm(f => ({ ...f, note: e.target.value }))}
                style={{ fontSize: 13, resize: 'vertical', fontFamily: 'inherit', minWidth: 0 }} />
            </label>

            {/* Never a question (2 CCR 11092(b)(4)(A) bars asking whether paid
                time off is for a CFRA reason): a box the person may tick. */}
            {toProtected.length > 0 && !toKind && (
              <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 13, cursor: 'pointer', color: 'var(--ink)' }}>
                <input type="checkbox" checked={!!toForm.familyMedical} style={{ marginTop: 2 }}
                  onChange={e => setToForm(f => ({ ...f, familyMedical: e.target.checked }))} />
                <span>
                  <span style={{ fontWeight: 700 }}>This is for a serious health condition, mine or a family member&apos;s (optional)</span>
                  <span style={{ display: 'block', fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                    The law may protect this time. Your manager and HR can both decide the request, HR is told if a manager declines it, and it stays confidential. Please leave out any diagnosis.
                  </span>
                </span>
              </label>
            )}

            <div style={{ display: 'flex', alignItems: 'flex-end', gap: 16, flexWrap: 'wrap' }}>
              {/* Confidential (Neil, Sep 29/30): the team sees that you're out
                  and the type ("Time off - Medical"); the note stays between
                  you and your approver. Protected leave is always confidential. */}
              {toKind ? <span style={{ flex: '1 1 320px' }} /> : (
              <label style={{ flex: '1 1 320px', display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 13, cursor: 'pointer', color: 'var(--ink)' }}>
                <input type="checkbox" checked={!!toForm.confidential} onChange={e => setToForm(f => ({ ...f, confidential: e.target.checked }))}
                  style={{ marginTop: 2 }} />
                <span>
                  <span style={{ fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: 5 }}><Lock size={12} /> Keep this confidential</span>
                  {/* One line, not three (Neil, 12/12/2026: "save room") - what the box does. */}
                  <span style={{ display: 'block', fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                    Only you and your approver see your note.
                  </span>
                </span>
              </label>
              )}
              {/* Total: a live read of what this request will count as.
                  Specific hours count in hours (Neil, Sep 30: 8:30 AM - 5:30 PM
                  is "9 hours", not "1.13 days"); whole days in working days. */}
              {(toTotalHours > 0 || (!toPartialOk && toTotalDays > 0)) && (
                <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--wk-brand-ink)', display: 'flex', alignItems: 'baseline', gap: 5, whiteSpace: 'nowrap', paddingBottom: 9 }}>
                  Total
                  {toPartialOk ? (
                    <>
                      <span style={{ fontSize: 13 }}>{formatHoursHM(toTotalHours)}</span>
                      <span style={{ fontWeight: 600, color: 'var(--muted)' }}>hour{toTotalHours === 1 ? '' : 's'}</span>
                    </>
                  ) : (
                    <>
                      <span style={{ fontSize: 13 }}>{Math.round(toTotalDays * 100) / 100}</span>
                      <span style={{ fontWeight: 600, color: 'var(--muted)' }}>working day{toTotalDays === 1 ? '' : 's'}</span>
                    </>
                  )}
                </span>
              )}
              <LoadingButton onClick={submitTimeoff} disabled={toBusy} icon={<Plus size={13} />} busyLabel="Sending…" doneLabel="Sent"
                style={{ fontSize: 13, minWidth: 120 }}>Request</LoadingButton>
            </div>
          </div>
        )}
      </div>
      {/* Shift Requests (Charmi, 09/30): swaps, offers and open-shift requests
          live here with the time-off form, not in the Shifts module. */}
      <WorkdayShiftRequests toast={toast} />
      </div>
      <div>
      {/* My requests, full width. The year-at-a-glance panel is gone (Neil,
          Oct 1: "old and useless") - the year's approved total is a tile on
          Overview. */}
      <div style={{ background: 'var(--card)', border: '1px solid var(--wk-line2)', borderRadius: 16, overflow: 'hidden', marginBottom: 24, boxShadow: 'var(--wk-shadow)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px 9px', padding: '13px 16px', borderBottom: '1px solid var(--line)', flexWrap: 'wrap' }}>
          <span style={{ fontSize: 15, fontWeight: 700, color: 'var(--ink)', whiteSpace: 'nowrap' }}>My Requests</span>
          {(timeoff || []).some(r => r.status === 'pending') && (
            <span style={{ fontSize: 12, fontWeight: 600, color: TO_STATUS.pending }}>
              {(timeoff || []).filter(r => r.status === 'pending').length} pending
            </span>
          )}
        </div>
        {timeoff === null && !toLoadFailed && <div style={{ padding: 16 }}><SkeletonBlocks count={2} height={18} /></div>}
        {timeoff === null && toLoadFailed && (
          <div role="alert" style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', padding: '14px 16px', fontSize: 13, fontWeight: 600, color: 'hsl(var(--color-red))' }}>
            Couldn&apos;t load your requests.
            <button type="button" className="secondary-btn" onClick={retryTimeoff} style={{ fontSize: 12 }}>Try Again</button>
          </div>
        )}
        {Array.isArray(timeoff) && timeoff.length === 0 && (
          <div style={{ padding: '18px', fontSize: 13, color: 'var(--muted)', textAlign: 'center' }}>
            No time-off requests yet.
          </div>
        )}
        {requestsInOrder(timeoff, toShowPast).map(r => {
          if (r.earlier) {
            return (
              <div key={r.id} style={{ borderBottom: toShowPast ? '1px solid var(--line)' : 'none' }}>
                {r.none && <div style={{ padding: '14px 16px 2px', fontSize: 13, color: 'var(--muted)' }}>Nothing coming up.</div>}
                <button type="button" onClick={() => setToShowPast(v => !v)} aria-expanded={toShowPast}
                  style={{ display: 'flex', alignItems: 'center', gap: 5, width: '100%', padding: '11px 16px', border: 'none', background: 'none', cursor: 'pointer',
                    fontFamily: 'inherit', fontSize: 13, fontWeight: 600, color: 'var(--muted)', textAlign: 'left' }}>
                  {toShowPast ? <ChevronDown size={14} /> : <ChevronRight size={14} />} Earlier ({r.earlier})
                </button>
              </div>
            );
          }
          const label = timeOffLabel(r.type);
          const { Icon: TIcon, color } = reasonLook(r.type, label);
          const days = r.startDate === r.endDate ? toDay(r.startDate) : `${toDay(r.startDate)} - ${toDay(r.endDate)}`;
          return (
            <div key={r.id} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '11px 16px', borderBottom: '1px solid var(--line)', flexWrap: 'wrap' }}>
              <TIcon size={16} color={color} style={{ flexShrink: 0 }} />
              <div style={{ minWidth: 160, flex: '0 1 240px' }}>
                <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--ink)', display: 'flex', alignItems: 'center', gap: 7 }}>
                  {label}{r.confidential && <ConfidentialBadge />}
                </div>
                <div style={{ fontSize: 12, color: 'var(--muted)' }}>{days}{toWindow(r)}{r.payLine ? ` · ${r.payLine}` : ''}</div>
              </div>
              <div style={{ flex: 1, minWidth: 120, fontSize: 12, color: 'var(--muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={r.note || undefined}>
                {r.note ? <>Note: {r.note}</> : null}
              </div>
              {r.decideNote && <span style={{ fontSize: 11, color: 'var(--muted)' }} title={r.decideNote}>💬</span>}
              {/* The requester can withdraw their own request while it's still
                  pending or before it's actually decided against, i.e. anything
                  not already rejected/cancelled (Pranshu, Sep 16 - there was no
                  way to take a request back once filed). */}
              {/* Approved leave that is over was taken: nothing left to cancel. */}
              {/* Did Not Show is the manager's or HR's to take back, never theirs. */}
              {(r.status === 'pending' || (r.status === 'approved' && leaveEnd(r) >= localDay() && r.type !== DID_NOT_SHOW)) && (
                <button onClick={() => cancelTimeoff(r)} disabled={toCancelling === r.id}
                  title="Cancel this request"
                  style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 4, background: 'none', border: 'none',
                    cursor: toCancelling === r.id ? 'default' : 'pointer', fontSize: 12, fontWeight: 600, color: 'var(--muted)',
                    // A thumb-sized target on a phone (44px), the small link on a computer.
                    padding: phone ? '0 12px' : '2px 6px', minHeight: phone ? 44 : undefined, minWidth: phone ? 44 : undefined,
                    opacity: toCancelling === r.id ? 0.5 : 1 }}>
                  {toCancelling === r.id ? <Spinner size={11} /> : null} Cancel
                </button>
              )}
              {/* Second Approval By HR (Oct 27 2026): approved by the manager,
                  still pending until HR approves. */}
              <span style={{ fontSize: 12, fontWeight: 600, minWidth: 74, textAlign: 'right', color: TO_STATUS[r.status] || 'var(--muted)' }}
                title={r.awaitingHr ? 'Your manager approved it - HR approves next' : undefined}>
                {r.awaitingHr ? 'Awaiting HR Approval' : r.statusLabel === 'Acknowledged' ? 'Acknowledged' : (TO_STATUS_LABEL[r.status] || r.status)}
              </span>
            </div>
          );
        })}
      </div>
      {/* Team Leave Calendar (Oct 27 2026): who on my team is out this month. */}
      <Suspense fallback={<SkeletonBlocks count={1} height={220} />}>
        <TeamLeaveCalendar />
      </Suspense>
      </div>
      </div>
      {/* Delegate My Approvals (Neil, Oct 20): here on Time Off, collapsed -
          it opens up for the days you are off. Renders nothing for someone
          with nothing to approve. */}
      <DelegateApprovalsCard toastOk={t => toast(true, t)} toastErr={t => toast(false, t)} />
      </>)}

      {bodMode && (() => {
        const modalMode = bodMode === 'bod-gate' ? 'bod'
          : bodMode === 'break-gate' ? 'break'
          : bodMode === 'break-end-gate' ? 'break_end'
          : bodMode === 'eod-gate' ? 'eod' : bodMode;
        // All gates hold the punch until the message is sent OR explicitly
        // acknowledged (ack-to-skip). Closing the modal cancels the punch.
        const proceed = bodMode === 'bod-gate' ? () => { setBodMode(null); actualPunch('in'); }
          : bodMode === 'break-gate' ? () => { setBodMode(null); actualPunch('break_start'); }
          : bodMode === 'break-end-gate' ? () => { setBodMode(null); actualPunch('break_end'); }
          : bodMode === 'eod-gate' ? () => { setBodMode(null); actualPunch('out'); }
          : () => setBodMode(null);
        // The "already sent" marker must LAND before the punch: the server
        // refuses a first clock-in / clock-out with no message on record
        // (Oct 16), so a fire-and-forget marker raced the punch.
        const onSkip = bodMode === 'bod-gate' ? async () => { await bodMarker('bod'); proceed(); }
          : bodMode === 'eod-gate' ? async () => { await bodMarker('eod'); proceed(); }
          : proceed;
        return <BodModal mode={modalMode} required onSent={proceed} onSkip={onSkip}
          // Closed without sending: no punch - and for a clock-in, no screen
          // share either (a break's share stays: the shift is still open).
          onClose={() => { if (bodMode === 'bod-gate') dropCapture(); gateClickRef.current = ''; setBodMode(null); }}
          toastOk={t => toast(true, t)} toastErr={t => toast(false, t)} />;
      })()}

      {/* A punch that did NOT record. The Teams message for this punch has almost
          certainly already landed, so the person believes they are clocked in -
          this has to correct that belief. But it must not hand them a job: the
          copy's whole work is to say "we are handling it, don't punch anything
          else", because every improvised recovery they could try makes it worse. */}
      {parked && lostModal && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)', zIndex: 1440, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}>
          <div role="alertdialog" aria-modal="true" aria-label="Your punch did not record"
            className="nx-popup nx-center" style={{ width: '100%', maxWidth: 480, background: 'var(--card)', border: '1px solid var(--wk-line2)', borderRadius: 16, display: 'flex', flexDirection: 'column', boxShadow: '0 24px 70px rgba(17,24,39,0.30)', fontFamily: 'var(--wk-font)' }}>
            <div style={{ padding: '15px 22px', borderBottom: '1px solid var(--line)', display: 'flex', alignItems: 'center', gap: 10 }}>
              <span className="wkc-chip" style={{ color: 'hsl(var(--color-red))' }}><AlertTriangle size={14} /></span>
              <h3 style={{ margin: 0, fontSize: 15, fontWeight: 700, flex: 1 }}>Your Punch Did Not Record</h3>
            </div>
            <div style={{ padding: '16px 22px', fontSize: 13, color: 'var(--ink)', lineHeight: 1.65 }}>
              Nexus couldn&apos;t reach the server, so your <b>{(KIND_LABEL[parked.kind] || 'punch').toLowerCase()}</b> at{' '}
              <b>{localTime(parked.at)}</b> is not on your time sheet yet. Your Teams message may already
              have gone out - that does not record a punch.
              {parked.held ? (
                <div style={{ marginTop: 12, padding: '10px 12px', borderRadius: 10, background: 'var(--wk-hover)', color: 'var(--ink)' }}>
                  <b>You don&apos;t need to do anything.</b> The punch is saved on this device at{' '}
                  {localTime(parked.at)} and Nexus keeps trying on its own - it goes in at that time,
                  not whenever it finally gets through. Please don&apos;t punch out to fix it; that would
                  end your day instead.
                </div>
              ) : (
                <div style={{ marginTop: 12, padding: '10px 12px', borderRadius: 10, background: 'var(--wk-hover)', color: 'var(--ink)' }}>
                  This browser couldn&apos;t save it either, so retry while you&apos;re on this screen. If it
                  still won&apos;t go, ask for it from your Time Sheet - don&apos;t punch out to work around it.
                </div>
              )}
            </div>
            <div style={{ padding: '12px 22px', borderTop: '1px solid var(--line)', display: 'flex', gap: 10, justifyContent: 'flex-end', marginTop: 'auto' }}>
              <button className="secondary-btn" onClick={() => setLostModal(false)}>
                {parked.held ? 'OK, Keep Trying' : 'Close'}
              </button>
              <button className="primary-btn" onClick={retryLostPunch} disabled={!!busy}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                {busy ? <Spinner size={13} /> : <CheckCircle size={14} />} Retry Now
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Disclosed-monitoring consent gate - real notice the employee reads and
          acknowledges before the first in-punch is recorded. */}
      {monGate && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)', zIndex: 1440, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}>
          <div className="nx-popup" style={{ background: 'var(--card)', border: '1px solid var(--wk-line2)', borderRadius: 16, display: 'flex', flexDirection: 'column', boxShadow: '0 24px 70px rgba(17,24,39,0.30)', fontFamily: 'var(--wk-font)' }}>
            <div style={{ padding: '15px 22px', borderBottom: '1px solid var(--line)', display: 'flex', alignItems: 'center', gap: 10 }}>
              <span className="wkc-chip"><Monitor size={14} /></span>
              <div style={{ flex: 1 }}>
                <h3 style={{ margin: 0, fontSize: 15, fontWeight: 700 }}>Before you clock in</h3>
                <p style={{ margin: 0, fontSize: 12, color: 'var(--muted)' }}>Please read and acknowledge how this device is monitored.</p>
              </div>
              <button onClick={cancelMonGate} aria-label="Close" style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--muted)', display: 'flex', padding: 4 }}><X size={18} /></button>
            </div>
            <div style={{ padding: '16px 22px', overflowY: 'auto', flex: 1, minHeight: 0, fontSize: 13, color: 'var(--ink)', lineHeight: 1.65, whiteSpace: 'pre-wrap' }}>
              {monGate.text || 'This is a company-owned device. While you are clocked in, Nexus records your worked time and may capture periodic screenshots of your work screen, the apps and windows you have open, and your overall activity level. This is used only to verify work time and activity - it never captures your keystrokes, and it stops the moment you clock out.'}
            </div>
            <div style={{ padding: '12px 22px', borderTop: '1px solid var(--line)' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 9, fontSize: 13, fontWeight: 600, cursor: 'pointer', marginBottom: 12 }}>
                <input type="checkbox" checked={monAgree} onChange={e => setMonAgree(e.target.checked)}
                  style={{ width: 16, height: 16, accentColor: 'var(--wk-brand)' }} />
                I understand and agree
              </label>
              <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
                <button className="secondary-btn" onClick={cancelMonGate}>Cancel</button>
                <button className="primary-btn" onClick={confirmMonitoring} disabled={!monAgree || monBusy}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  {monBusy ? <Spinner size={13} /> : <CheckCircle size={14} />} Acknowledge &amp; clock in
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// Lock + "Confidential" chip on a confidential time-off row (Sep 29).
function ConfidentialBadge() {
  return (
    <span title="Confidential - only you and your approver see the note"
      style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, fontWeight: 700, color: 'var(--muted)',
        background: 'var(--mist)', borderRadius: 999, padding: '2px 8px' }}>
      <Lock size={10} /> Confidential
    </span>
  );
}
