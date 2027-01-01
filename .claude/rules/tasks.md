---
paths:
  - "frontend/src/tasks/**"
  - "frontend/src/views/Tasks.jsx"
  - "backend/task_*.py"
  - "backend/routers/task_*.py"
  - "backend/routers/tasks.py"
  - "backend/routers/mail_actions.py"
  - "backend/test_task_*.py"
---

# Tasks

- **Outlook Actionable Messages** (task emails, `task_mail_actions.py` +
  `routers/mail_actions.py`): clicks are authenticated with a Microsoft Entra
  ID token (the legacy substrate.office.com token died Jun 8, 2026 - never
  bring it back). The card is emitted only when BOTH `NEXUS_AM_ORIGINATOR` and
  `NEXUS_AM_AUDIENCE` (AppIdUri, then the Entra app's client id, comma-
  separated) are set; setup is `docs/Actionable-Messages-Setup.md`.
  The signed task token in the URL is what proves an email was ours.
- Task emails are BATCHED (Neil, Sep 24): an event that can wait goes into
  `task_email_queue`, and `task_notify.flush_batches` (every minute, inside
  `task_notify_loop`) sends one email per person once their OLDEST pending row
  is older than the company `batchWindowMinutes` (default 60; 0 = instant).
  Relevance is re-checked at send time (deleted / reassigned away / completed /
  muted rows are dropped; nothing left = nothing sent). Mentions, deletions,
  urgent tasks and tasks due today/tomorrow never wait. New task email events
  go through `notify_task_event` - never mail directly - so they batch too.
- **Many tasks at once go through the import engine** (Neil, 10/31/2026):
  a pasted list in any task name box (Home's add row, My Day, the Create
  Task title, the phone quick-add) and the Create form's "Add Several"
  open `tasks/AddSeveralModal.jsx`, which sends rows to `POST /tasks/import`
  (`task_import.run_import`, `source` paste / typed, a project or none) -
  one transaction, one bell and one batched email per person, the same
  dry run first. Never add a second bulk-create path or loop POST /tasks.
  A single line typed in Home's add row, My Day or the phone quick-add is
  read by the Say It parser (`tasks/useTypedTask.js` over `sayTask.js`,
  rules, no AI - 11/13/2026): the due date, priority and assignee it
  understood show as removable chips BEFORE Enter (`TypedTaskChips.jsx`),
  and only a chip on screen is applied - nothing is set silently. My Day
  reads the date and priority only; the Create Task form keeps its own fields.
  THE FIRST TAB IS NAMED OVERVIEW (Neil, 12/28/2026: "the home page of
  tasks ... should also be renamed to Overview") - on the tab, the phone's
  bottom bar, the tour, help and What's New; its key and address stay
  `home`, and older notes here that say Home mean it. On a computer the page
  is gray and every section stands on ONE white sheet (`.nx-sheet`; the
  page was white from edge to edge) - the sentence and the page's buttons
  stay on the page, never a card per section; a phone keeps its own page.
  `lib/whiteSheet.test.js` pins both.
  Tasks Home: on a wide window the Updates card leads (left column, first
  in the DOM) and Tasks + Bookmarks stack on the right; a feed that loaded
  empty leaves Tasks on the left. A phone reads Updates, Waiting On Others,
  Tasks, Bookmarks (Neil, 12/12/2026: "Updates should come first and waiting
  on others should come second").
- **New Task has ONE door (Neil, 11/15/2026, `tasks/TaskCreate.jsx`, plan
  https://claude.ai/artifact/EzwJbKJsvrGRWwtH1Ui4Ji):** every "new task"
  button (the module's +, My Tasks, a project, a person, a team, the bolt
  and Share to Nexus, a form entry) renders `TaskCreate` - never
  `CreateTaskModal` or `QuickCreateTask` directly. A computer gets the full
  form as before; a phone gets the chip composer (`QuickCreateTask`: name,
  note, Due / Assignee / Project / Priority chips opening phone pickers in
  the sheet - `composerPickers.jsx`, typed words fill the same chips) and
  then "Task Added" with Open and Add Another (keeps date, people and
  project; never the priority). Its `defaults` must keep one identity while open (state or a
  memo). Full Details on a phone groups the form (When, People, Where...)
  and turns a missing field red only after Create is pressed.
- **Tasks, the 12/16/2026 review (Neil: "Looks good go ahead and do this
  all", plan https://claude.ai/artifact/WpanrFokSqnmDiPF3xM6Mc).** Small
  calls on a mature module - keep them. Date groups read Overdue, Do Today,
  Do in the Next 7 Days, Do Later and No Due Date LAST (`lib.js`). A project
  list's Task column takes the free width (never under 280px; a width a
  person set is kept) and the people column is headed "Assignee". In a list
  an extension is plain words beside the date ("extended once"); the pill
  stays on the open task only. Home's sentence adds up: "N more in the next
  30 days" names what the other phrases leave out (`homeRules.tileCounts`).
  Manage opens on its first tab, Task List. Rephrase with AI is drawn only
  where AI is on - `GET /task-ai/status` over `ai_switch.enabled()`, read
  through `tasks/aiStatus.js`; never a button that can only answer with an
  error. New Task on a computer: nothing is red when the form opens; Create
  always answers, and pressed with something missing it turns that field red
  and says "Still needed: ..." beside the button, as on a phone. Group: None
  is one list titled All Tasks. A portfolio is renamed, changed or binned by
  its owner or a Manager and above (`task_projects._may_run_portfolio`;
  adding and removing projects stays as it was). A private task is refiled
  into another project only by someone who may open it up
  (`_require_open_up_for_refile`). On time is judged by the PERSON's own day
  (`task_due._completed_day(t, tz)`, `item_due.zone_for`), in the record and
  in Performance alike. The delta sync re-reads a 30 second overlap
  (`DELTA_OVERLAP_SECONDS`) so a row committed late is never skipped. A
  comment, a file, a version and a checklist line are removed with a press
  and hold. Left as they are on purpose: a done task is never late (the
  12/10/2026 test), and "this week" is 7 days on My Tasks and 6 on Home,
  each matching its own label.
- **Tasks, the 12/22/2026 review (Neil: "build all three").** The rules it
  settled - keep them. MAKING A PROJECT PRIVATE MAKES ITS TASKS PRIVATE
  (Neil: "yes"; `task_projects._make_tasks_private`): every task in it that is
  open to everyone, its subtasks and its binned ones; opening the project
  again changes no task, and a person may still open ONE task to everyone.
  A change of project takes the whole subtree along, single or bulk
  (`tasks._refile_subtree`, one step with Move To), and is refused when a
  private subtask is not the mover's to open up. A feed, a file or a link
  that NAMES a task asks who may open it first (`_openable_tasks` for many,
  `may_be_named_on_task` for a person): thread replies, the Updates card, the
  export, templates and the email links (`mail_actions._user_on`). An emailed
  reply passes the drawer's own check (`require_task_role`); a refused one
  from somebody on the task rings a bell, never an email. PATCH merges custom
  field values - a field is cleared by sending it EMPTY, never by leaving it
  out - and a select option keeps its id when it is renamed. The next copy of
  a repeating task keeps who RAISED the work (never who ticked it), brings
  every level of subtasks, and a finished copy somebody reopens stays open.
  Every clock-out stops the task timer at its own time
  (`tasks.stop_timer_at_clock_out`), after the punch is saved. A per-person
  screen setting under a new name needs a line in `task_prefs.SCREEN_NAMES`
  (`test_task_prefs.py` reads every `useTableValue` and fails one that is
  missing); Reset Columns is one server call. Editors in the task sheet are
  keyed by task, and typed words survive a refused save. A Cubby team's task
  counts for its finisher in Performance and on the person page too
  (`cubby_tasks.not_their_work`), and Cubby is READ before a push that failed
  is sent again.
- **Tasks screens, 12/22/2026 (Neil, PR #1631).** The bulk action bar is ONE
  line, always (Neil: "still keep it one line"): when the words do not fit,
  Dates, Duplicate and Delete become icons (named on hover) and the label
  buttons read + Label / - Label - measured (`BulkActionBar.jsx`), never
  wrapped onto two lines and never cut off. Row Colors is not a header
  button: a project's rules are under the project's "..." menu > Row
  Colors... (its editors), My Tasks' own beside Group (List, Board and
  Calendar). A comment with no reactions has no reaction line: Add Reaction
  waits in the comment's hover tools, and the reactions show under the
  comment once there is one.
- **A job's schedule is the job's (Neil, 12/29/2026, `construction_tasks.py`).**
  A task project a live Construction job points at cannot be deleted, its
  Punch section cannot be renamed, deleted or emptied, and only someone who
  may review the job sets or takes back Verified on a punch item - asked in
  Tasks' own write paths through `construction_tasks.guard_task_change`, one
  extra statement and only for a task with a project and a section.
- **Tasks, the 01/01/2027 review (Neil: "Fix all these issues").** His
  decisions, and the rules the fixes settled - keep them.
  MOVING ONE DATE OF A REPEATING TASK NEVER MOVES ITS SCHEDULE (Neil: "keep the
  original schedule"): `scheduledOn` on the rule, set by one listener on
  `Task.due_on` (`tasks._keep_schedule`), so every path that moves a date is
  covered; the next copy is counted from it, and `recurrence.js` mirrors it. A
  NEW rule starts from the date the task has. A rule is checked before it is
  stored (`_check_recurrence`) and each series rolls on its own, logged when it
  fails. A date proposed or approved keeps the series' order, as an edit does.
  A TEMPLATE SAVED FROM A PRIVATE TASK (or holding a private subtask) IS ITS
  MAKER'S ALONE, a manager's neither, and the tasks made from it are private
  (`task_config.template_open_to`; the mark is never taken from a request).
  A PROJECT template starts as private as its project: Only Me from a private
  one, until the person picks Everyone (`create_project_template`).
  AN APPROVER WHO CANNOT OPEN A TASK may still answer its date question, in
  Approvals: who asks, the title and the two dates, nothing else
  (`respond_due`; 404 for everybody else). FINISHING TASKS IN BULK sends each
  person ONE "completed" email (`task_notify.notify_bulk_completed`). A Missed
  task is closed, never counted as Completed and never told to Cubby as done.
  A task pushed by the one it waits on is not asked about; a move held for
  approval pushes nothing until it is approved.
  WHO CAN SEE A TASK is said by `shareRules.taskSight`, the server's own rule -
  never guessed from its project or collaborators; managers see every task, so
  the words name them. Sharing changes ONE person at a time (`PUT` / `DELETE
  /task-projects/{id}/members/{email}`), never the whole list. An outside guest
  gets only the teams, fields and forms of their own projects and tasks
  (`task_util.guest_reach`).
  In the browser a save on its way is laid over whatever the server sends
  (`TasksContext` `layEdits`) and one task's saves go out in order - never write
  a row to the store around it. Duplicate in the batch bar is the import engine
  (`source: "copy"`), a new manual order is one call (`PUT /tasks/order`).
  Someone with view-only access is offered no Complete, editor, drag or
  checkbox. A reply to a Nexus email nobody reads rings its writer one bell
  (`task_inbound._tell_unmatched`).
