---
paths:
  - "backend/timesheet_*.py"
  - "backend/routers/timesheet_reviews.py"
  - "backend/routers/timeclock.py"
  - "backend/routers/time_*.py"
  - "backend/timeclock_watch.py"
  - "backend/early_punch.py"
  - "backend/ca_*.py"
  - "backend/routers/ca_*.py"
  - "backend/break_watch.py"
  - "backend/meal_watch.py"
  - "backend/pay*.py"
  - "backend/routers/payroll_readiness.py"
  - "backend/routers/retro_pay.py"
  - "backend/holiday_policies.py"
  - "backend/timeoff_recommend.py"
  - "backend/routers/shift_breaks.py"
  - "frontend/src/components/timesheet/**"
  - "frontend/src/components/Time*.jsx"
  - "frontend/src/components/Payroll*.jsx"
  - "frontend/src/components/AddTime*.jsx"
  - "frontend/src/components/Break*.jsx"
  - "frontend/src/components/CaReview.jsx"
  - "frontend/src/views/TimeClock.jsx"
  - "frontend/src/lib/hoursText.js"
  - "frontend/src/lib/approveDue.js"
  - "frontend/src/lib/shiftBreaks.js"
  - "frontend/src/lib/punch*.js"
  - "frontend/src/lib/timeclockStore.js"
  - "backend/routers/announcements.py"
  - "frontend/src/people/**"
  - "backend/test_shift_breaks.py"
  - "backend/test_timesheet_*.py"
---

# Time Clock and Time Sheets

- Time Clock paid leave: a punch pair whose job category says Sick / Vacation
  (matched by `_leave_class` in `timeclock.py`: "Sick Day", "PTO", "Annual
  Leave"...) is its own pay class - separate "Total Sick hours" / "Total
  Vacation hours" line at the base rate, excluded from the overtime split,
  still counted in `workedMin` (the attested total) - SwipeClock parity
  (Charmi, Sep 21). No separate leave-hours table; approved time-off
  requests are NOT auto-punched.
- **Sick time belongs to one calendar year (Neil, 12/29/2026: "sick pay is a
  use it or lose it function ... there is no way this should be connected to
  2027 if it's 2026").** A sick day is charged to the year it falls in, booked
  ahead or entered late: this year's figure never holds next year's days
  (`sick.later` carries them), a 2027 request is checked against 2027's hours
  (`leave_balances.sick_fit`, the ONE check for the approver's bell and the
  recommendation), and a sick punch added in January for December draws on
  December's year. Vacation carries over and is not split by year.
- Salaried (fixed monthly pay) day bands (Neil / Charmi via Sagar, Oct 31
  2026, `timeclock._attendance_bands`): a past weekday is a full day from
  4 h worked, a half day (half the daily rate docked) from 2.5 h, absent
  (the day docked) below - whatever the person's full-day hours. The Time
  Sheet no longer prints a "Bands:" line; the day statuses say the result.
  India contractors never use these (8 h / 4 h credits, `india_contractor_pay`).
  The bands are an INDIA rule only (Neil, 11/18/2026: "Only applies to
  India"): a salaried person who does not work in India
  (`india_contractor_pay.works_in_india`) has any worked day as a full day -
  only a past weekday with no work at all is docked, and a Sick / Vacation /
  Personal day is paid leave, never docked (Charmi, 11/18/2026).

- **Hourly company holidays are unpaid** (Neil, 11/04/2026: "Holidays are
  days off for hourly employees"): `_compute_timecard` lists a holiday the
  person did not work (office closed, no pay) and credits nothing - no
  holidayPay / holidayMin, no IIF Holiday Pay line. Worked hours on a holiday
  pay as usual. Salaried holidays (`_fixed_card`) are a separate rule.
- **The Time Sheet grid lines up** (Neil, 11/04/2026, plan
  https://claude.ai/artifact/V1YPriqxVi3graoHsG3iMN): every time is drawn by
  `components/timesheet/TimeText.jsx` (hours:minutes and AM / PM in boxes of
  their own), a break is its own row, the week total a centered line, row
  actions at the row's end, NO decimal hours anywhere a person reads hours
  (`lib/hoursText.js`; exports stay numeric). No timeline bars, no late /
  variance chips. The signed PDF (`timesheet_pdf.py`) follows the same layout.
- **Leave, review and Act As (the Workday review, Neil, 12/31/2026: "Fix all
  of these issues"):** approved leave is canceled through ONE function,
  `timeclock._take_back_leave` (the employee's Cancel and the manager's): what
  is over stays, one already started ends yesterday. Leave asks the review
  guard only when it changes pay (`_guard_leave_pay`: an India contractor's
  Vacation or Sick request). Add Time asks it for real on every day it writes
  and never writes a clock-out still ahead. Acting as somebody is no way to
  decide your own time off or hours (`_is_own`), and a pay rate or a bonus is
  not opened through Act As. `leave_balances` counts a request's days inside a
  finalized period as booked, never as upcoming too. Only its OWN days: other leave in
  that period never comes off it (`_split_left`). A Mark Out cut short keeps
  `decided_at`, so the days left can still be taken back (`is_mark_out`).
- **Hours are typed the way they are read (Neil, 12/31/2026; 41:31 had gone in
  as 41.31, which is 41h 19m):** a box where HR types leave hours is
  `components/HoursBox.jsx` (`parseHours` in `lib/hoursText.js`): it takes
  41:31, -5:27 and decimals, and `HoursReading` says what will be added and the
  new balance before anyone saves. Never a number box for hours to adjust.
- **A shift's breaks are changed as one (Neil, 12/23/2026: "Adjusting breaks in
  the time card was not working properly ... bulletproof";
  `routers/shift_breaks.py`, `components/timesheet/BreakEditor.jsx`,
  `test_shift_breaks.py`).** Edit Breaks shows every break of a shift with its
  times; one save sends the breaks the shift SHOULD have, and the server moves,
  adds and takes off punches in one transaction - never a lone break punch
  added beside another (the card pairs one break at a time and hides the
  other). `seen` = the punches the sheet showed: one pressed on the clock
  meanwhile is a 409, never taken off. An employee's change is ONE request
  (`fix_id` on its rows): any part decided or cancelled decides it all, asking
  again replaces it, and a manager's save settles it. Delete Shift takes the
  breaks with it. A punch pressed on the clock is always recorded; only typed
  fixes are refused. No break is ever filled in unasked. A manager's reason is
  optional, an employee's is required.

- **Homebase lifts (Neil, 11/02/2026):** an early punch is NEVER blocked -
  it is recorded and the manager gets one grouped bell per team and day
  (`early_punch.py`, setting `earlyPunchAlertMin`, 0 = off); the weekly
  labor budget (`laborBudgetHours` / `laborBudgetAmount`) is visible on
  the planner to HR++ only (`hr_access.is_hr_for_company`) - managers get
  neither the figure nor the flag; a time-off request carries a
  RECOMMENDATION (`timeoff_recommend.py`: "Recommended: Approve" / "Check
  First" with reasons) and nothing ever approves or rejects by code; an
  announcement may target a work site (`work_site_id`; a person with an
  empty `work_site_ids` is NOT a site member) and its reads route lists
  who has not acknowledged; the planner's live strip (In / On Break /
  Late / Off) reads Late from `shift_expect` like everything else.
- Timesheets are approved through review + Nexus Sign (`timesheet_review.py`;
  ONLY THE EMPLOYEE SIGNS - Neil, Oct 16 2026). After the period's last day
  the manager (else the company's HR contact; nobody at all = the Global
  Admins) clicks Review & Approve - no signature, no submission needed - or
  Send Back with a note (back and forth, one side edits at a time -
  `guard_edit` is called from every timeclock route that changes hours; add
  it to any new one). Approval sends an envelope to the employee, its only
  signer; their signature finalizes the period, and the PDF carries the
  timestamped `approval_log`. Any change after approval (punch-fix request,
  manager edit, Nexus Sign decline) voids the envelope and reopens it to the
  manager; HR (`is_hr`) edits at any point without approval and the employee
  signs the updated card ("approved" state, `employee_approve`). HR's Unlock
  starts a new round ("unlocked"). An employee who left, or has not signed an
  approved card in `UNSIGNED_WAIT_DAYS`, is finalized by HR with a reason
  (`finalize_unsigned`) - never by hiding the signature step. The signed copy
  files to the employee's Egnyte folder (`egnyte_folder`). The old one-click
  `/my-timecard/sign` returns 410; never add a signing path around this.
  `test_timesheet_review_matrix` drives every state x actor x action - keep it
  passing so nobody gets stuck.
- **"Submit Your Time Sheet" reminders (Neil, 11/12/2026,
  `timesheet_due.py`):** ONE rule for a person's own Time Sheets waiting on
  them, read by the Daily Briefing (Action Required; "With <manager> for
  Review" under Updates), the Weekly Digest, My Briefing, My Work and the
  bell. Every pay type (hourly, salaried bi-weekly or monthly, contractors
  incl. India), the person's own local date, a period with a punch in it,
  from the period's last day until it is finalized or the next period
  closes - only the period that just closed, never an older one (Neil,
  11/12/2026); never the exempt or people who left. Each row
  carries a `cta` - one solid button (Review and Submit / Fix and Submit /
  Review and Resubmit / Sign Time Sheet) to `/timeclock/timesheet?start=
  &type=&do=submit`, which focuses Send to Manager and never submits by
  itself. The Time Sheet table leads Action Required. The bell fires on
  the last day and the day after close; Submit / Approve settle it
  (`settle_bells`). Never add a second reminder rule.
- **Approve by a deadline (Neil, 12/02/2026, `timesheet_approve_due.py`):**
  ONE rule for when a Time Sheet must be approved: the period's last day +
  N days at a time of day (default 2 days, 5:00 PM; Settings > Time & Pay >
  Time Sheet Approval Due, layered per company) on the EMPLOYEE's company
  clock, a weekend moved to Monday. It rides `approveDue` on the approver's
  payloads only (state_for's manager side, queue_row, not_reviewed, the
  Approvals row's `due`) - managers only, never the employee (Neil). The
  panel draws it directly under the approval buttons
  (`components/timesheet/ApproveDue.jsx`, words over `lib/approveDue.js`);
  it never blocks a late approval. Bells: one per approver per period on the
  last daily scan before the deadline, one once overdue (it replaces the due
  bell), rewritten in place and settled on approve / send back - never a
  daily nag, never a second deadline rule.
- **Approved, not signed yet (Pranshu, 12/01/2026; the manager's line is
  Neil's ask):** an approved Time Sheet is not final, and its signed copy is
  not filed to Egnyte, until the employee signs. ONE list,
  `timesheet_due.unsigned`, read by: the employee's "Sign Your Time Sheet"
  bell, one a day from the day after the approval (`sign_bell_for`; any
  review round ends it - `_round`); the question right AFTER a clock-in
  lands (`signWaiting` on `/timeclock/status`, Sign Now / Later - never
  before the punch, never a blocked punch); and, for everyone else,
  `unsigned_by_reader` - ONE rule for who is told (Neil, 12/28/2026: "it
  should notify them to take action"): the manager in the Daily Briefing from
  the day after the approval, the manager AND the company's HR contacts by
  priority notice from `UNSIGNED_WAIT_DAYS`, HR alone for someone who left.
  The briefing shows one item with a line a person; the notice
  (`timesheet_alerts.py`, ref `sign-stalled:<reader>`) is one a reader for
  every closed period, and comes back at 7 AM on the reader's clock while
  anything on it is unsigned, closed or not. Nothing signs or finalizes by code: HR's
  Finalize Without Employee Signature stays the one way out. A card HR
  corrected is not on the list (it is accepted by itself after the wait).
- **People > Time reads like the rest of People (round 4, Neil 12/28/2026,
  "I'm good with that").** The pages that are ROWS - Missing Punches, Time Off,
  Invoices, Extra Time - stand on one white sheet (`.nx-sheet.ta-sheet`,
  on a phone Time Off keeps its cards on the page), none repeats its tab's
  name as a title, and nothing on the sheet is a box of its own. MISSING
  PUNCHES: the sentence leads (no title under the tab); a person is a name over
  their rows with a hairline to the next (`.ta-person`) - no card and no pills
  (a count is words, and only when more than one; Missing and Check are
  colored words); Teams and Open Time Sheet are quiet links. TIME OFF: its pages
  (Requests, Calendar, Balances, Delegations, History) are one switch on the
  first line, no icons, never a side menu with a colored bar; Decide is a
  title over a hairline; the status counts are a sentence that narrows the
  register ("16 requests - 3 pending - 12 approved - 1 rejected", a count at
  zero not said). A TAB'S COUNT on Time's five tabs is a plain number, red
  while it waits on you (`.ta-count`), never a pill. THE TIME SHEET PAGE
  KEEPS ITS LOOK (Neil: only the fit this round - the grid is his 11/04/2026
  design): the one change is that the grid fits a 1440px and a 1366px window
  with the menu pinned (the cells give up a few pixels a side through a
  container query; Wage no longer sits under Edit / Add). Its boxed figures
  and cards are a later round's, with pictures first.
  `TimeAdmin.missingPunches.test.jsx`, `TimeAdmin.timeOffFilter.test.jsx` and
  `people/roundFour.test.js` pin it.
- **Time Sheets are an outcome (Neil, 12/13/2026, `timesheet_outcome.py`,
  plan https://claude.ai/artifact/TnXMmzx2552d1NW9dHyQvy):** the result is a
  Time Sheet FINAL ON TIME - final by the approval deadline
  (`timesheet_approve_due`) plus the signature wait (`UNSIGNED_WAIT_DAYS`),
  worked out from the review rounds when read, never a table of its own.
  `GET /timesheet-review/outcome` (the caller's People > Time reach) and the
  approver's / HR contact's Daily Briefing say it as ONE sentence a period
  ("15 of 22 final. 7 waiting - 6 on a signature, 1 with HR") - never
  tiles. Review All Clean's list reads Looks Normal / Needs a Look:
  `review_flag` adds the rules in `needs_a_look` (worked over an hour past
  the schedule from `shift_expect`; punches someone other than the reader
  entered) - they never block Approve, and each sheet is still ticked by
  hand (Neil, Oct 21). A pending punch fix carries `scheduleNote` (read
  against the shift that day). Waiting on a Signature lists the reader's
  people's approved, unsigned sheets and says when their time is entered
  for them (the clock-in sign question never reaches them) with Print to
  Sign. Once the deadline passes the backup manager gets the overdue bell
  too, never the due one. Nothing here approves, signs or finalizes - a new
  measure of the outcome reads these rules, never a second deadline.

- **Sick and Personal time never goes past the sick hours left (Neil,
  12/29/2026, `timeclock._guard_sick_left`).** Every way onto a Time Sheet
  asks it - an employee's request, its approval, a manager's add, edit, split,
  Add Time, Add Time From Record, its Undo and a break change - counting what is already on the open
  period (`leave_balances.open_sick_hours`). A change that adds no sick time is
  never refused, so an overdrawn sheet can still be corrected. A new route that
  writes punches calls it too. Each year's sick time is its own: late December
  entered in January is checked as the year stood before it expired. Not for
  India pay.
- **Vacation is earned at the rate QuickBooks can hold (Neil, 12/30/2026: "set
  Nexus to round down to match ... I want less work on HR and accounting").**
  Whole seconds an hour (`leave_balances.qb_hourly`), whole minutes a paycheck
  for exempt people, from 12/27/2026 by day; never back to the exact fraction,
  or paystubs and Nexus drift apart again. QuickBooks does not raise a rate on
  a work anniversary - HR does that there.
- **California vacation is its own engine from 2027 (Neil, 12/29/2026:
  "californian employees only", and 12/31/2026, of employees who sign in as
  guests: "it doesn't matter that they are external"; `backend/ca_vacation.py`,
  `docs/CA-Vacation.md`).** Off until a dated policy is saved
  (`leave.caVacation`), which in production needs Neil's written approval.
  `leave_balances.period_entries` skips the days it decides; sick time and
  everyone else stay there. Its ledger rows are `sealed` - the database
  refuses an edit or a delete - so a correction is always another row.
  What people do with it is `ca_vacation_flow.py`: a request past the hours
  free on its days is refused, a decline says whether it was for work needs,
  HR alone starts and ends a waiver, a notice goes once a crossing, final pay
  carries its due date. Its screens are `components/CaliforniaVacation.jsx`;
  HR's answers about a person (exempt, 40 hours) are dated, never overwritten.
- **A punch fix is decided in ONE list, Approvals, or on the Time Sheet itself
  (Neil, 12/30/2026: "I am confused why the action log exists if we have
  approvals ... aren't we creating approvals in two places?").** People > Time's
  Action Log is now MISSING PUNCHES: only what nobody has asked to fix, from the
  last closed pay period through today (This Week hid what payroll waited for).
  It never approves anything: the fixes asked for are one line that opens
  Approvals, and a day somebody already asked about says so. Decided Fixes keeps
  the record. Approvals carries what the Action Log had: the fix read against
  the shift, the Type the approver may change (`punchType`), several sent one at
  a time in the order of the day, and any copy's bell opening its row (`ids`,
  `approvals/focus.js`). Links to `hr-time-requests` land there (`App.jsx`), and
  a punch fix counts on Approvals' badge only. Never a second list of them.
  WAITING ON A SIGNATURE is one line, closed by default (Neil, same day); closed,
  it still says in red how many are past the wait.

- **A shift belongs to the day it STARTED, across a period line too (the Workday
  review, 12/31/2026, `test_time_core_review.py`).** `timeclock._own_punches` /
  `_period_punches` are the ONE way to read a period's punches: the 2:30 AM
  clock-out of a 11/30 shift is November's, never a lone clock-out on December
  1. Never read `[start, end]` or `[start, end + 1]` straight from
  `_live_punches` for hours, exceptions or counts. A route that changes a punch
  asks the finalized and review guards about `_time_days` (its own date AND its
  shift's) through `_guard_time_days`, after `_lock_time_sheet` - the one lock
  order: the person, their envelope, then the review / request / punch rows;
  Nexus Sign's callbacks never ask for the person. Finalize keeps the company's
  rounding, auto-lunch and paid breaks (`timeRules` in the snapshot). Only HR's
  Unlock opens a finalized period - never `revoke_approval`. Re-lock also
  compares the hours and the pay without bonuses (`pay_figures`). An early close
  ends whenever the review goes back to the manager. A punch saved offline that
  the sheet refuses becomes a punch fix request, never lost.
