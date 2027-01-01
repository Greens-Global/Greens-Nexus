---
paths:
  - "frontend/src/construction/**"
  - "frontend/src/views/Development.jsx"
  - "frontend/src/views/PublicOutside.jsx"
  - "backend/construction_*.py"
  - "backend/routers/construction*.py"
  - "backend/vendor_compliance.py"
  - "frontend/src/components/PropertyJobs.jsx"
  - "frontend/src/components/PropertySubs.jsx"
  - "backend/bell_checks/construction.py"
---

# Construction

- **Construction Jobs (Neil, 11/03/2026, plan
  https://claude.ai/artifact/B5jm924fPPQ85AEDjBoSHr).** ONE Job record
  (`construction_projects`, `job_type` work_order | project) per piece of
  work, always in a company (`company_id`, walled like the rest of Nexus);
  the work lives in its home module: the Job's own task project
  (`task_project_id`, stamped from the company's "Work Order" /
  "Construction Project" template) holds schedule, milestones and the Punch
  section (Done, then the project status Verified) - Neil overrode Sagar's
  08/04 "independent of Tasks" rule; Tickets are the maintenance work
  orders (Start Job links a ticket; job complete resolves it through the
  desk's own update path); crews from Shifts placements at `project-<id>`,
  hours from `time_punches.jobsite` (hours only, never pay); forms via
  `doc_form_entries.linked_project_id` under the ONE form reach rule; money
  is read from Intacct by the job's Project-Job code (`intacct_project_id`),
  never keyed into Nexus, for `_may_see_cost` + Accounting grant + entity
  access only - change order and contract dollars follow `_may_see_cost`
  everywhere (weekly report and PDFs render them per viewer). Field writes
  use ONE idempotency mechanism: the `Idempotency-Key` in
  `nexus_idempotency_keys` (phone-made ids are only the record's own id and
  the outbox sends that id as the key; docs/Offline.md). Closeout writes to
  Asset Management only through its per-row save (`post_changes`) as the
  person closing out, under their edit permission, with fixed `cx-<record
  id>` ids that are only ever created, never overwritten, never PUT
  /workspace. "Done needs a photo" holds from Tasks too
  (`construction_tasks.punch_needs_photo`).
  AI stays off: nothing in the module waits on it.
  **Round Two (Neil, 11/05/2026, plan
  https://claude.ai/artifact/EpG2gQr8KVi1ZZRaM6zVBE):** a Target Finish
  that moves needs a reason (`change_reason` on the PATCH; kept as a
  `target_moved` activity row with before / after, read by
  `construction_health.target_moves` for the health row and the weekly
  report); a job carries `units` / `square_feet` (cost per unit and per
  square foot on Money and the dashboard's Program table, which reads the
  same `/construction/money/flags` figures as the tab); permits and
  inspections are the closeout records live from day one (`due_on` on an
  inspection = its scheduled day; the Permits tab on a
  Project; `construction_field.inspection_tick` bells the superintendent the
  day before, a Failed result bells the managers); a daily log's `subs`
  lines are the subcontractors on site (`construction_field.clean_subs`);
  punch.verified, field_ticket.signed, change_order.sent / approved /
  sent_back / declined, job.closed_out and report.published are Workflows
  events, so a change-order threshold is an automation rule, never code.
  Vendors are Intacct's, through Accounting > Vendors & Customers - never a
  Construction vendor directory (Neil, 11/05/2026).
  Meetings and Safety (Round Two item 10, no new tables): a meeting is a Note
  with source kind `construction_job`, shared with the job's people; safety is
  two Forms seeded once (`construction_safety.apply_once`) linked by
  `linked_project_id`; `construction_safety.facts` is counts and dates only.
- **Subs and their papers (Round Two item 7, 11/05/2026,
  `routers/construction_subs.py`, `vendor_compliance.py`):** a sub on a job
  is a `ConstructionJobLink` kind `sub` whose `ref_id` is the Intacct
  VENDORID (picked through `accounting_partners._get`, `note` = the trade);
  the papers are ONE row per VENDORID (`vendor_compliance`: insurance,
  workers comp and license expiry, W-9, with Intacct's name copied in) read
  by the job's Subs tab and by the vendor record's Compliance tab in
  Accounting through the same `construction/VendorCompliance.jsx`; the state
  words (missing / expired / expiring / ok) are `vendor_compliance.state`,
  the one rule; `expiry_tick` (in `field_loop`) bells the managers at 30 /
  7 / 0 days once per paper and date. Never a second compliance store, no
  contact or payment details here, nothing written to Intacct.
- **Construction, the full pass (Neil, 12/27/2026, review
  https://claude.ai/artifact/C2i5FMyuz7RFxgpC2bSYyY).** The tabs are JOBS and
  DAILY LOGS ("Project Dashboard" and "Site Activity" before; the ids and old
  addresses did not change). JOBS is a register that opens on what each job
  NEEDS, in words, worst first (`JobsList.jsx`; the 11/17 look - no tiles, no
  weather strip, no boxes): ONE rule, `construction_attention.for_jobs`, read
  by the list, the job's Overview and Daily Logs - never a second "needs a
  look" count. AT RISK (his call) is a missed milestone, an overdue RFI or 10
  points behind the schedule (`construction_health.BEHIND_POINTS`); Late is
  past the target finish. A job's tabs are the weekly ones with the rest under
  More (`lib/job.splitTabs`; the open tab always stands in the bar), and a
  state is a colored word (`StateWord.jsx`), a row's Remove quiet until it is
  touched. THE WEEKLY REPORT drafts itself Friday at 5:00 PM on the jobsite's
  clock and is SKIPPED when nothing happened that week
  (`construction_worker.week_has_anything`). A PERMIT IS ONE LINE on the
  property: the job's record adopts the property's own row by permit number
  (`construction_permits.next_list`, `number_key`), keeps every note and date,
  and hands the row back if it leaves the job; `merge_doubled_once` joined the
  ones already doubled. Managers get a bell 30 and 7 days before a permit runs
  out and the day it does (`construction_field.permit_tick`, one per job and
  day, settled when it is renewed, finaled or removed). Every ask is settled
  by its record through `bell_checks/construction.py`. A declined change order
  goes back to Draft (`/redraft`) or is voided, never a dead end. Edit Job
  sends the `modifiedAt` it opened with: a job somebody else saved is a 409,
  never overwritten. Every "today" is the jobsite's own, never UTC.
- **Drawings (Round Two item 9, 11/06/2026, `routers/construction_drawings.py`):**
  a register only, no pins. A sheet's file is a `construction_media` row of kind
  `drawing` (the one upload, `make_media`, the one Egnyte sweep, filed to
  `<job folder>/Drawings`); a new revision of a sheet number marks the current
  one Superseded (kept), bells the crew and managers once per sheet in place
  and emits `drawing.revised`. Never hard-deleted.
- **Outside parties (Round Three item 4, Neil, 11/11/2026,
  `routers/construction_outside.py`):** a LINK for a one-off action, an Entra
  GUEST for someone who works in Nexus regularly. A link
  (`construction_outside_links`, RLS) reaches ONE RFI to answer or ONE sub's
  punch list (items given to their VENDORID, `construction_punch_meta.
  sub_vendor_id`) on one job; the token is shown once and only its SHA-256
  is kept; it expires (60 days at most), can be turned off, and every write
  runs AS THE SENDER (re-checked at each use) with the outside person's name
  on the activity. Files go up through the server into the job's folder.
  Public routes are `/construction-outside/` (SENSITIVE_PREFIXES,
  TOKEN_PATH_PREFIXES, a body cap); the page is `/outside/<token>`. A guest
  reaches Construction only through an Operations grant and is then kept to
  the jobs they are on (`_may_read`); a guest is never a job manager.
  Labor cost codes (item 3): `construction_projects.labor_codes`, picked at
  punch-in on the Time Clock page, kept on the IN punch only when
  `construction_labor.check_cost_code` agrees - never a refused punch.
- **Commitments and lien waivers (Round Two item 8, 11/06/2026,
  `construction_commitments`, `construction_money.commitments_view`):** a
  subcontract or purchase order is one row per Intacct VENDORID on the job,
  kept on the Money tab by the job's managers who may see its money. Billed
  to Date is READ from the books (`/reports/buckets?by=vendor` on the job's
  Project-Job, cost accounts only) and drills to the lines - never typed;
  Committed = the live commitments, and the forecast adds only what is not
  billed yet. A new amount needs a reason (activity row, before / after);
  nothing is deleted (Void). Lien waivers are the vendor's own signed form,
  attached as received (`waivers` on the row) - Nexus never writes waiver
  wording (several states mandate statutory forms).
- **The 12/29/2026 build (Neil: "Go with your recommendations and do it all as
  one build and round", review https://claude.ai/artifact/GwXwZa1oYgunqaVdo8xjST).**
  WHO: anyone clocked in or placed at the jobsite that day may open the job
  and file its log (`_on_site`, walls first); a job manager's own log is
  Approved as filed; an executive who is an OUTSIDE GUEST gets the published
  weekly reports only (`_reports_only`, `_field_reader` on every field read);
  below a job manager, people are sent as NAMES, never addresses; crew,
  managers and the superintendent are active People rows.
  THE LOG: a log is for a named day, never after the jobsite's today; one
  draft per job, day and author; an untouched draft is discarded on close
  (`DELETE /construction/logs/{id}`); a stale save is a 409 with the saved
  log (Keep Mine / Use Theirs). The signature starts as the person's own
  name. The missing-log bell, My Work and the Overview name the owed DAY and
  open `activity:<job>:<YYYY-MM-DD>`; "needs a log" is the punched days
  before today with no submitted log, never today. The reviewers of a log
  are `construction_notify.log_reviewers` (never the author, never someone
  who left; then the company's manager tier); Offboard hands job roles on
  (`hand_job_roles`).
  THE REPORT: a redraft keeps every section a person edited, their title
  and the photos left out; with no approved log it says what the Time Clock
  saw; it lists RFIs open or touched that week; its bell opens
  `activity:<job>:week:<day>`.
  TASKS HOLD THE RULES: the punch list is read by id
  (`punch_section_id`, `verified_status_id`), never by name; Verified is set
  and taken back only by someone who may review the job, from any door
  (`construction_tasks.guard_task_change`); the Punch section cannot be
  renamed, deleted or emptied (Neil, 01/01/2027: the crew may delete an item
  they added themselves until it is verified; a Verified one, or somebody
  else's, only a job reviewer - `guard_task_delete`; nothing is made or moved
  into it already Done or Verified - `guard_new_task`); a job's project is
  never binned (a binned one is restored); the job's name, dates, archive and people carry to its
  project and meeting notes; Done taken back needs a new photo.
  MONEY: budget lines, commitments, labor codes, draws and change orders
  follow `_may_see_cost` alone (`cost_gate`); what is READ FROM THE BOOKS
  keeps the Accounting grant and entity access (`books_gate`). ONE budget
  (`construction_budget.rows`: an approved change rides its cost code's line
  or "Approved Changes") and one sum for changes
  (`construction_money.change_figures`); a draft is not pending. A draw
  funded short carries the difference. A change order WITH A SUB
  (`commitment_id`) needs no signer: Approve raises that commitment once,
  Void takes it back. A change order's envelope opens only for cost viewers,
  its sender and signer, and carries no amount.
  THE CHANGE ORDER LIMIT (Neil, 12/29/2026: "Go with your recommendations",
  `construction_change_limit.py`): one amount per company in Settings >
  Construction, off until an administrator sets it, never a number in code.
  Over it a change order is neither sent nor approved until someone other
  than its writer is named and approves it; the people offered are the job's
  managers, the company's manager tier and the Super Administrators.
  Workflows reads only a yes or no, Over the Limit, and
  `change_order.approval_asked` fires before anything goes out - the amount
  and the limit stay out of it. An employee taken off a job keeps seeing its
  project in Tasks where finished work there is theirs (his call, 12/29/2026);
  an outside guest does not.
  RECORDS: one number a register row, never cleared, continued after the
  highest in use; an RFI entered with its answer is Answered. A job's permit
  writes the property's status only from a result or date of its own, and a
  blank erases nothing (`construction_permits.known`). A job photo comes off
  by its uploader within 24 hours or a manager with a reason, never from a
  published report or a verified punch item. The job's History
  (`GET .../activity`) shows who did what; money rows to cost viewers only.
  Close Out lists what is still open and closes again after a reopen; a
  sign-off can be voided and expires in 30 days. Outside uploads check the
  token before the body and the file's first bytes.
- **The dashboard after the code review of 01/01/2027 (Neil: fix them all).** At
  Risk always says why in the needs list (`health.slow`, `missedMilestones`) -
  never beside "Nothing needs a look". A reports-only job is never judged: no
  health, needs or on-site words, only that they get its weekly report. Reviewing
  is not a tier: the queue and the money flags follow what the server says the
  person may do (`pendingReview`, `canEdit`); starting a job is a Manager's, so the
  button shows only to one. Complete and archived jobs are offered under the list
  ("Show N finished jobs"). People on site are counted on the server, before names.
