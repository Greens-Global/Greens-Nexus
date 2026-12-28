---
paths:
  - "backend/workforce_scorecard.py"
  - "backend/routers/workforce_*.py"
  - "backend/work_patterns.py"
  - "backend/agent_stretches.py"
  - "backend/computer_usage.py"
  - "backend/screenshot_*.py"
  - "desktop-agent/**"
  - "frontend/src/components/workforce/**"
  - "frontend/src/components/Workforce*.jsx"
  - "frontend/src/components/Monitoring*.jsx"
  - "frontend/src/components/Screenshots*.jsx"
  - "frontend/src/components/TimeTrackingAdmin.jsx"
  - "frontend/src/lib/workforceAccess.js"
  - "frontend/src/lib/timeTracking.js"
---

# Workforce Scorecard and the desktop agent

- Workforce Scorecard (Neil, Oct 10 2026, `workforce_scorecard.py`): hourly
  staff are scored weekly on punched hours vs. expected hours. Expected =
  published shift > shift preset > country standard day (US 8h, IN 9h, Mon-Fri,
  full-time only; part-time with no shift = "No Schedule", never guessed).
  Holidays and approved time off excuse the day; Sick / PTO punches are leave
  that covers it; only days before the person's own local today are scored.
  Access is the `workforce-scorecard` grant (viewer = DIRECT reports - Neil:
  the default; editor = whole reporting line; full = company); the Monday
  email goes to every grant holder with people in scope.
  The screen and the email are built by the same `build_report` - never add a
  second calculation path.

- **Desktop agent sites, stretches and Time on Tasks (Neil, 12/07/2026, the
  Time Doctor gap review, plan https://claude.ai/artifact/29Mux9RpQUq2VsJk9QNJX5).**
  No browser extension: the agent reads the address bar itself
  (`desktop-agent/src/siteprobe.ps1` UI Automation, a Mac's own answer) and
  keeps the HOSTNAME only - `agent_stretches.clean_host` on the server too;
  policy `track_sites`. `agent_stretches.py` keeps idle / unusual (machine-
  regular input or pointer-only twitches on one window - rules, no AI) /
  offline stretches, upserted per agent id, only on a live shift, clipped to
  the clock-in. NOTHING changes a punch or a Time Sheet: idle rings ONE bell a
  day to the manager / backup manager only if they may already see monitoring
  (Employee Tracking grant or Administrator), and flags stand in Monitoring
  Alerts. **Nobody sees their own monitoring data - ever** (Neil, 12/07/2026:
  "I do not want each person to see their own activity ... Remove and never
  let that happen"): no Workday tile, no "my" route, no self-view of
  activity, sites, stretches or screenshots anywhere; every monitoring read
  stays behind the Employee Tracking grant (`test_agent_stretches`
  `test_nobody_sees_their_own_monitoring_data` pins it). Ratings layer per
  company (`app_rating_companies`).
  A task timer stops at clock-out; Time on Tasks is `GET /tasks/time/report`
  (projects' `billed_to`). Work patterns in the Scorecard are `work_patterns.py`.
