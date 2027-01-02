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
  - "frontend/src/lib/realSky.js"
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
- **The headline knows your day (Neil, 12/28/2026: "Working late, Neil." ...
  "more fun and witty without losing its professionalism" ... "not always, but
  it should feel intelligently relevant and applicable" ... "take it from good
  to great"; `dashboard/homeGreeting.js`).** Home and every saved view: a short
  line, the first name and a period, in sentence case.
  - TRUE of that person or not said. "Late" is past THEIR shift (the India team
    is on the clock from about 7 PM to 3 AM), by the hour only for people who
    keep no time clock; nobody off the clock is told they are working.
  - Wit needs a reason, and most lists hold a plain "Good morning" too. A line
    that could puzzle someone carries its reason as a `note`, one short true
    sentence before the count ("Your time off starts tomorrow.").
  - Never a joke about pay, a break or the person; extra hours are never
    praised. Only VACATION is greeted as time off. For ten days after a full
    day of sick, bereavement, parental or any other leave the greeting is
    plain (`quiet`; the kind of leave is never sent), and an absence nobody
    explained gets "Welcome back", never "Look who's back".
  - A birthday, a work anniversary, a first day or a holiday takes the headline
    with an exclamation point (`backend/occasions.py`, `GET /me/occasion`):
    told only to the person themselves, nothing personal under Act As, and a
    birth date never leaves the server. One that fell on a weekend is told on
    Monday to someone who was not here for it. A start date of January 1 is a
    placeholder, never an anniversary. Fixed holidays by the person's country,
    moving ones (Diwali, Holi, Eid) from their company's holiday calendar, on
    the real date. A solemn day (Memorial Day, Veterans Day, Good Friday) keeps
    the ordinary greeting. Confetti once a day, never while `quiet`.
  - The picture (`GreetingMark.jsx`) is one hand-drawn family - brand green,
    one gold, midnight - and plays once, never loops; only a day or a moment
    with a picture of its own has one.
  - EVERY OTHER TIME THE WEATHER STANDS THERE (Neil, 12/31/2026: "it should
    instead dynamically show the weather of the day at that moment based on
    that users location"; `WeatherMark.jsx`, `GET /weather/here`): the icon is
    the sky there now, pointing at it says the temperature and the place, a
    click opens the forecast. Where: the device's position if already allowed,
    else their work site, else a city in their time zone, always named. Home
    never makes the browser ask - the popup's Use My Location does. No answer,
    no icon.
  - A new line goes in `homeMoment` with a test, 15 characters or fewer where
    it can (on a phone it shares one row with the name and the clock).
    ON A PHONE THE HEADLINE IS ONE LINE AND HAS NO PICTURE (Neil, 12/31/2026:
    "This icon is messy on mobile ... make the greeting fit on that line
    correctly always"): measured and set smaller to fit, never cut
    (`headlineFit`); under 16px the name takes its own line. The picture
    and the weather stay on a computer. No AI writes them.
- **Insights tells a person only what their own access shows (code review,
  01/01/2027; Neil: "Fix all of these in one PR").** The board opens to every
  supervisor, so a block is never built on that alone
  (`routers/dashboards.py`): Accounting and Passwords figures only for a
  caller those modules admit (`_accounting_reach` with the person's entities,
  `_vault_open`), every block and its drill-down inside the company wall, and
  anything that depends on more than the wall (assets) cached under the
  person, never in the shared entry. A count and its drill-down read ONE
  helper. "Today" is the team time zone's date (`_today`), never UTC's, and
  who is on the clock is My Team's rule.
- **An Outlook calendar is a person's own:** `/dashboards/agenda` answers
  nothing under Act As, as Meeting Notes does.
- **Home counts a thing once:** the approvals number already holds the
  documents to sign, so `useAttention` takes them out of it, and a document
  still with an earlier signer is not counted (`dashboard/signatures.js`).
- **Where the Dashboard opens** is `landingView` (`useDashboards.js`): the
  person's default view, else Home; only someone with no view of their own
  starts on their OWN department's.
- **A Daily Briefing the mail service refused writes no log row** - the row is
  what stops the next 15-minute scan from trying again. Part-day time off is
  told with its hours, never as a day out, in the briefing and My Team.
