---
paths:
  - "backend/shift_*.py"
  - "backend/routers/shift_*.py"
  - "backend/weather_*.py"
  - "backend/routers/weather*.py"
  - "backend/holiday_*.py"
  - "frontend/src/components/Shift*.jsx"
  - "frontend/src/components/shift*.js"
  - "frontend/src/components/shifts/**"
  - "frontend/src/components/MyShifts.jsx"
  - "frontend/src/components/TeamShiftGrid.jsx"
  - "frontend/src/components/useShiftRequests.js"
  - "frontend/src/views/Shifts.jsx"
  - "frontend/src/holidays/**"
  - "frontend/src/lib/shift*.js"
  - "backend/routers/timeclock.py"
  - "backend/test_shift_*.py"
---

# Shifts

- **Shifts (Oct 14-15 2026, PRs #589-#594, plan https://claude.ai/artifact/1cU9Zec3fXwyWUrEEAadbN).**
  ONE expected-start / Late rule: `backend/shift_expect.py` (earliest live
  placement for the day - a weather-cancelled day is none, never the preset;
  a day with no placement in a planner week where the person HAS a shared
  shift is a day off, never the preset (11/23/2026, Vicki Hale showed Late
  on her day off); else the usual-hours preset on its working days; the
  live strip also excuses approved time off and holidays as the no-show
  scan does; grace from the shift type,
  else the company's `defaultGraceMin`; zone placement -> shift type -> the
  company's team zone). `timeclock._shift_start_for`, My Team, the Workforce
  Scorecard and the no-show scan all read it - never add a second rule.
  **Shift Planner grant (Pranshu, 11/10/2026):** below Manager, the
  Access Group module `shifts` runs the planner (`SHIFT_GRANT` in
  `routers/timeclock.py`): Viewer / Editor / Full act only on the teams the
  person is named Scheduler on (Editor builds and shares, Full adds Clear
  Week, Import and team members), Owner acts as a manager inside Shifts for
  their company's people (swap decisions, weather calls, rename / archive).
  The rank rides the user dict (`_shift_rank`) from the shift dependencies
  only; it never opens Time Sheets, pay, labor, shift types or Settings.
  `test_shift_planner_grant.py` pins it.
  Shift settings are PER COMPANY (`routers/shift_requests.get_settings(db,
  company_id)` = defaults <- tenant row <- sparse company override;
  `settings_for(db, email)` for a person) and shift types / groups carry
  `company_id` ('' = shared); writes go through `_require_company_manage`.
  Trading (swaps, offers, open-shift requests), releasing a shift to the open
  pool and cross-team open shifts are OFF by default (Neil) - switches in
  Settings > Shifts & Scheduling, per company. `shift_attendance.py`: the no-show
  scan (every minute, in a thread; one rollup bell per team and day to the
  manager, backup manager and group schedulers, one email, resolved in
  place; `noShowAlertMin`, 0 = off) and `actuals()` (On Time / Late / Left
  Early / No-Show / Excused per person-day, from `_day_summaries`; a Sick/PTO
  punch is not a clock-in; non-managers get status words only).
  `shift_rules.py`: rest, days in a row, daily OT (people on the CA rule),
  weekly OT on the PAYROLL week (Sunday), week caps on the display week;
  rules WARN, never block; Share runs `_publish_review` first and a reason
  is required (per the warned person's company) only for rule warnings and
  approved-off / holiday conflicts - the reason is stored only on the warned
  shifts' `shift_change_log` rows and never shown to staff. Every schedule
  write records to `shift_change_log` through `shift_log.record`.
  `shift_calendar.py` writes shared shifts to Outlook (Graph app-only
  Calendars.ReadWrite, `docs/Outlook-Calendar-Setup.md`; waits quietly until
  consent is granted) - OFF by default (Neil, Oct 15: an event filled the
  whole working day): a company turns `outlookCalendarOn` on, and every tick
  `queue_switched_off` takes events off calendars whose company or person
  has it off. Never rename the key back to `outlookCalendar` (every settings
  save stored that one as true), `routers/shift_ical.py` is the signed personal feed,
  `shift_confirm.py` the confirm-my-schedule ask and nudge,
  `shift_offboard.py` clears a leaver's future shifts. Weather (the
  `weather_watch.py` advisory, the `weather_call.py` call and its notices)
  applies ONLY to people in departments with Weather Calls on
  (`hr_departments.weather`, Settings > Companies > Departments; on for
  Construction by default, off for every other department - Neil, 10/29/2026):
  `weather_scope.py` is the one rule every weather path reads - never add a
  second one. New shift tables rely
  on `_enable_rls_everywhere`; run `get_advisors` after each release.
  Holidays (Neil, Oct 30 2026): a country-tagged company holiday applies only
  to people in that country, and a person with no country of their own takes
  their company's (`holiday_policies.person_country` / `company_countries`) -
  every holiday reader passes `person_country`, never the raw field. The
  planner's day header names the holiday; Fill Automatically, the bulk add
  and Copy Week leave each person's company holidays empty
  (`skip_holidays`, on by default, `timeclock._holiday_days`) and say how
  many they skipped.
