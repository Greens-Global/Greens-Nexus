---
paths:
  - "frontend/src/dashboard/**"
  - "frontend/src/views/Dashboard.jsx"
  - "backend/my_work_sources.py"
  - "backend/routers/my_work.py"
  - "backend/routers/my_team.py"
  - "backend/routers/dashboard*.py"
  - "backend/routers/action_counts.py"
  - "backend/approvals_inbox.py"
  - "backend/daily_briefing.py"
  - "backend/occasions.py"
  - "backend/routers/daily_briefing.py"
  - "backend/test_my_work_sources.py"
---

# Dashboard, My Work and Clocked In Now

- **Clocked In Now is a list (Neil, 12/16/2026: "it takes us to a page that
  doesn't show all the people clocked in ... Fix as this is not really that
  helpful"; `dashboard/essentials/ClockedInSheet.jsx`).** Every Clocked In
  Now count on the Dashboard - Home's Team Pulse row, the Team Clocked-In
  tile, a stat tile or At a Glance row set to it - opens ONE sheet in place
  (the full screen on a phone): everyone on the clock grouped by the work
  site they clocked in at, the busiest first, each with their job title,
  "Since 8:02 AM" and On Break in words, and one switch to the rest of the
  team (Out, On Leave, Late). It never lands on the Time Clock or the Shift
  Planner again. The number and the list are ONE rule, My Team's
  (`routers/my_team.py`: `on_the_clock` for the count, `/me/team/today` for
  the names - direct reports for a supervisor, the reporting line for a
  manager and up) - never a second count; the old one read punches by a UTC
  date for every company (20 shown, 14 really in). A site is named only when
  the punch was INSIDE it (`my_team._site_of`; "Remote" for a remote person):
  an out-of-location punch carries the nearest site's name and that is never
  shown.
- **My Work is one list** (Neil, 11/13/2026, `my_work_sources.py`,
  `GET /me/work`, `dashboard/essentials/MyWork.jsx`): everything that is the
  caller's OWN to do - tasks, tickets, Yours To Do
  (`approvals_inbox.yours_to_do`), the Time Sheet to submit
  (`timesheet_due`, worded by the briefing's `_due_row`), courses assigned
  and policies to sign - each from its module's own rule, never re-derived.
  A new kind of personal work registers an `@source` there - never a second
  "mine" query or another personal list. A decision on someone else's
  request stays in Approvals; a form is not a source until a form can be
  assigned. A source that fails is named in `errors` ("Couldn't load
  Training") - a failed load never looks like an empty list. An approvals
  source that can make a `scope="act"` row carries `acts=True`
  (`test_my_work_sources.py` fails one that does not). My Day still empties
  at midnight; last time's open picks are OFFERED once ("Add to Today" /
  "Not Today", `POST /tasks/my-day/carry`), never moved by themselves.
  The Dashboard's Action Required tile (`my-day`) is RETIRED (Neil,
  11/13/2026) - never bring it back or add another "needs me" tile: the key
  stays in `widgets.jsx` (hidden, retired) so saved boards load, and a board
  that had it without My Work gets My Work in its place
  (`useDashboards.swapRetired`). The Daily Briefing email and My Briefing
  keep their Action Required section.
- **The headline fits the moment (Neil, 12/28/2026: "Working late, Neil." ...
  "more fun and witty without losing its professionalism" ... "not always, but
  it should feel intelligently relevant and applicable";
  `dashboard/homeGreeting.js`).** Home and every saved view: a short line, the
  person's first name and a period, in sentence case. A line is said only when
  it is TRUE of that person: "late" is past THEIR shift (the India team is on
  the clock from about 7 PM to 3 AM), by the hour only for people who keep no
  time clock, and nobody off the clock is told they are working. Wit needs a
  reason (a late night, the last hour of a shift, a Friday, a clear desk) and
  most lists hold a plain "Good morning" too. Never a joke about pay, a break
  or the person, and extra hours are never praised. A new line goes in
  `homeMoment` with a test, 15 characters or fewer where it can (it shares a 360px
  phone's row with the clock; a longer one is measured and set smaller, never cut); no AI writes them.
  A birthday or a holiday takes the headline (Neil, 12/28/2026: "Merry
  Christmas Eve! Or Happy New Year! A happy birthday on their birthday"),
  with its own small picture and an exclamation point; confetti once, on a
  birthday and on January 1. `backend/occasions.py` (`GET /me/occasion`) says
  which: a birthday only to the person themselves, on the day, and the date
  never leaves the server (nothing under Act As); fixed days by the person's
  country, moving ones (Diwali, Holi, Eid) from their company's holiday
  calendar, always on the real date. A solemn day (Memorial Day, Veterans
  Day, Good Friday) keeps the ordinary greeting.
