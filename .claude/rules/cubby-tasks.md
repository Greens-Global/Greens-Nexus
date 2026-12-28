---
paths:
  - "backend/cubby_*.py"
  - "backend/routers/cubby_tasks.py"
  - "backend/ops_cubby_push.py"
  - "frontend/src/tasks/lib.js"
  - "frontend/src/tasks/views/board.jsx"
  - "backend/routers/tasks.py"
  - "backend/task_due.py"
  - "backend/briefing_stores.py"
  - "backend/daily_briefing.py"
  - "backend/test_cubby_*.py"
---

# Cubby tasks in Nexus Tasks

- **Cubby tasks in Nexus Tasks (Neil, Oct 30 2026, `backend/cubby_tasks.py`,
  Settings > Operations > Cubby Tasks).** After each 15-minute Cubby sync
  (`cubby_sync.run_claimed` calls `cubby_tasks.after_sync`), every open
  Cubby task becomes ONE Nexus task linked by Cubby's id (`tasks.cubby_task_id`
  + `cubby_task_links`): in the facility's project from the Settings map
  (no project = skipped and counted, never guessed), assigned to the people
  Cubby has it assigned to - the assignee is NOT in Cubby's API, it comes from
  Cubby's reporting warehouse (`cubby_warehouse.task_rows` / `manager_rows`,
  names matched to Nexus people by work email).
  A task assigned to a Cubby TEAM goes to EVERYONE on it (Neil, 12/14/2026:
  "everybody in ops can still pick it up"): the team comes from the
  automation's step with that title and its people from Cubby's daily roster
  (`cubby_warehouse.team_steps` / `team_member_rows`, `cubby_tasks._Teams`),
  read every sync - never a team kept in Nexus. A roster that cannot be read
  moves nobody. Whoever takes one in Nexus ("Take This Task", or any change
  that takes the team's names off) keeps it: the sync never puts the team
  back, and the rest of the team stay on as collaborators (Sagar, 12/15/2026)
  who get no email for following a Cubby task. The
  facility's store manager may give its Cubby tasks to one person at any
  time, also after somebody took one (`store_managers_of`, read by
  `require_task_role` and `taskRoleFor`). A Cubby due date is Cubby's:
  nobody is asked to confirm it and moving it is never an extension
  (`task_due.settle_agreement`). A task with no person and no team goes to the facility's store
  manager (Settings). The task's name ends with the unit ("10th - Call Past
  Due Tenants - B123", `named`), and open Cubby tasks are their own "From
  Cubby" section on My Tasks, every project list, the Board (a folded row
  under the columns, the last lane when grouped) and a person's tasks
  (`lib.js groupTasks`, `ctx.cubbySection`; `views/board.jsx`) - nothing to set up for a new
  store. A team's task counts for whoever finished it, not for all of them
  (`not_their_work`). A task
  made in Nexus never goes to Cubby; only Cubby's own fields (title,
  description, due date) refresh, and only the ones Cubby itself changed.
  A description or due date edited in Nexus goes to Cubby (Neil, 11/12/2026;
  built 12/14/2026, `cubby_tasks.push_edits`) behind its own "Send Edits to
  Cubby" switch (default OFF, production only, no backlog when turned on) -
  never the title for now, never comments or assignees.
  A team's task, or one the store manager has by default
  (`cubby_task_links.by_default`), NEVER emails or rings the bell by itself
  (Sagar, 12/14/2026): the Daily Briefing lists them, one line per store with
  the first three to handle (`daily_briefing.cubby_default_rows`); only a mention, an assigned comment
  or an automation rule still emails. Other Cubby task emails always wait for
  the hourly batch (`hold`), and more than 5 reminders in a day are one
  summary (`REMINDERS_EACH_MAX`).
  Done both ways for Cubby tasks only: closed in Cubby closes it here;
  closed or reopened in Nexus by ANY path is queued by the before_flush hook
  (`cubby_tasks.wire`, in `database.py`) and sent by `cubby_task_push_loop`
  through `ops_cubby_push.set_task_status` behind ITS OWN "Close Tasks in
  Cubby" switch (default OFF, production only - dev shares the real Cubby;
  never the rate-and-rent Push to Cubby switch).
  Every Nexus write goes through `routers.tasks._create_task` / `update_task`
  as the facility project's owner - never a second write path.
