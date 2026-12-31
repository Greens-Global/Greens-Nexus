---
paths:
  - "frontend/src/components/DiscussInTeams.jsx"
  - "frontend/src/lib/teamsLinks.js"
  - "backend/department_teams.py"
  - "backend/timeoff_*.py"
  - "backend/teams_*.py"
  - "frontend/src/components/CelebrationPref.jsx"
  - "frontend/src/teamsGraph.js"
  - "frontend/src/components/Teams*.jsx"
  - "backend/test_department_teams.py"
  - "backend/test_timeoff_calendar.py"
---

# Discuss in Teams, department Teams, time off in Outlook

- **Discuss in Teams (Neil, 12/05/2026, `components/DiscussInTeams.jsx`,
  `lib/teamsLinks.js discussInTeams`):** ONE button takes a record's
  conversation to Teams - a task (left of Share; a phone has it as the
  first row of More Actions) and a ticket (a row of its "..." menu, and of
  the phone's More). It is a plain Teams link: one chat with the people on
  the record (a task's assignees and collaborators; a ticket's requester,
  assignee and collaborators - Nexus People only, never a guest, never
  yourself, 20 at most), named after the record, its link already typed.
  Nothing is sent until the person presses Send in Teams, nothing is
  stored, no permission or setup, no cost. Not drawn when there is nobody
  else to talk to; NEVER on an Ask HR ticket. Never a second Teams button
  on a record (no Meet, no "post to a channel"), and never an in-app chat.
- **Department Teams (Neil, 12/24/2026, `department_teams.py`,
  `docs/Teams-Membership-Setup.md`):** whoever joins a department in People
  joins its Microsoft team; a PRIVATE channel is by job title, level left off
  (Operations - Managers = Area Managers and the Technical Manager; IT
  Development Team = the IT Development titles; IT Support Team = the IT
  Support titles). Set on the department (Settings > Companies > Departments)
  by an Administrator who is in that team or channel themselves. It RECONCILES
  every 5 minutes - never add a call to Provision, Offboard or a role change.
  It takes out only someone Nexus itself put in (`added_by_nexus`) who left or
  moved, never an owner or anyone added by hand; a changed setting takes nobody
  out; never a guest. Waits quietly until the Graph permissions have admin
  consent; dev never writes. `test_department_teams.py` pins it.
- **Birthdays and work anniversaries in Teams (Neil, 12/30/2026,
  `teams_celebrations.py`):** one post at 9:00 AM the person's own time, on the
  day, in the channel their daily messages go to, tagging them. It goes out
  under NEIL'S name, else their manager's where Neil cannot post ("it should be
  me as the managing principal sending this out or their manager"). Every line
  asks the team to join in ("That's the best one"), no emoji, never an age; the
  lines take turns by channel. People who post no daily message are skipped,
  except the five Neil placed (`PLACED`) - "except natasha who is basically an
  external contractor". Never a guest, never someone who turned it off (Profile
  > Date & Time) or is on leave that day (a vacation or personal day still
  counts), and a birth date never leaves the server. A birthday and an
  anniversary on one day are one post. Production only.
  `test_teams_celebrations.py` pins it.
- **Time off in Outlook (Neil, 12/05/2026, `timeoff_calendar.py`,
  `docs/Outlook-Calendar-Setup.md`):** OFF until a company turns it on
  (Settings > Time Off & Leave > Time Off in Outlook, `timeoff.outlook`
  through `scoped_settings`, by the EMPLOYEE's company). An approved request
  is one all-day "Out of Office" event (Show As: Out of Office) on the
  person's own calendar - Outlook and Teams show the status from it. The
  event NEVER says why: no type, no note - a bereavement reads like a
  vacation - and the tracking table keeps none of it. Time off changes
  status in six places, so the loop RECONCILES approved requests against
  `time_off_calendar_events` every two minutes (cancel, decline, a leave cut
  short, the switch turned off) - never add an enqueue call per route. It
  uses the Calendars.ReadWrite application permission Shifts already has;
  never an automatic email reply (that needs a mailbox-settings permission),
  never a paid Graph call. Graph is faked in `test_timeoff_calendar.py`.
