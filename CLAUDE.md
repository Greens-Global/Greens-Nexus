# Greens Nexus — Claude Code Guide

Internal company portal for Greens Global. React 19 + Vite frontend (`frontend/`),
FastAPI + SQLAlchemy backend (`backend/`), Supabase Postgres/storage/realtime,
Microsoft Entra ID (MSAL) auth.

## How Neil wants every change made (Neil, 12/13/2026: "I want you to always plan and build like this ... where I never have to ask this again")

For any change someone will SEE (a screen, an email, a PDF), without being asked:

1. **Look first.** Read the code, and read PRODUCTION (SELECT only) for how
   people really use the thing. In NEIL'S sessions only (Neil, 12/13/2026:
   "should only apply to me for now") that needs no prompt: the hook in
   `.claude/settings.json` lets a read-only query through when the session's
   Claude account is on its list, and still asks for any write; everyone
   else is asked as before. Never write to production for a check.
2. **Plan, then show it.** A short plan in plain words, then BEFORE and AFTER
   screenshots of the real screens with RED numbered outlines on what goes
   and GREEN on what replaced it, and a numbered key on each picture
   (`docs/Review-Screenshots.md`). Look at every picture before sending it.
3. **Ask only what is Neil's to decide** - at most a few questions, each
   with a recommendation, at the end.
4. **Build after he says go.** Then the usual checks, a PR, and the pictures
   again if anything changed.
5. **Once he has said merge, never ask again** (Neil, 12/16/2026: "If I have
   said merge you should never ask again"). A pull request he said to merge
   goes into `dev` the moment its checks are green - no second question, and
   no repeating the question in every update while the checks run. Say it
   once it is done. Red checks are fixed first, never merged over.

Keep the reply simple: what I found, what I propose, the pictures, the
questions. No walls of text.

## Rules by module

The rules of each module are in `.claude/rules/<module>.md`, moved out of this
file word for word on 12/28/2026 (it had reached 300,000 characters, twice what
Claude Code reads well). They carry the SAME weight as this file: every
"(Neil, <date>)" decision in them stands, and "this file" in either place means
both.

- **Read a module's file BEFORE planning, mocking up or changing anything in
  it.** Claude Code loads one by itself when a file it covers is read, written
  or edited - but not for a plan, a mockup, a question, a search or a change
  made with a shell command. In those cases open it yourself from the list
  below. Work that crosses modules reads every file it touches:
  `node .claude/hooks/rules-for.mjs <path> ...` names them. A subagent is told
  in its prompt which ones to read.
- **A new rule goes in its module's file**, never here, unless it binds every
  module. A new module gets its own file with a `paths` list and a line below.
- `frontend/scripts/check-claude-rules.mjs` (in `npm run lint`) fails a file
  that has grown too long, a path that matches nothing and a file missing from
  this list. At `git commit` a hook names the files that cover the change:
  check the work against them.

- `build-mode.md` - Build Mode. Pins, cloud sessions, Merge To Dev, hosted previews, the connector.
- `app-shell.md` - The app shell. Header search, left navigation, the bolt, the Act As bar, notice bars, Full Screen, the home clock, the installed app.
- `dashboard.md` - Dashboard, My Work and Clocked In Now. My Work, retired tiles, the Clocked In Now sheet.
- `vendors.md` - One Vendor. The one vendor picker, papers in words, the vendor record's Work tab.
- `people.md` - People, the org chart and One Person. The People register and person page, what a person holds, offboarding handover, zones, phones, Contact Directory.
- `hr.md` - HR. Signing order, federal forms, checklists, onboarding emails, probation, protected leave, the handbook, Corrective Action.
- `performance.md` - Performance, kudos and Workday's layout. Whose performance, KPIs, Kudos on Teams, where Workday puts things.
- `time-sheets.md` - Time Clock and Time Sheets. Leave punches, pay bands, holidays, review and signing, reminders, deadlines, breaks.
- `india-pay.md` - India Contractor pay and contractor invoices. The 8 h / 4 h credits, Extra Time, the December 2026 start, invoice lines.
- `shifts.md` - Shifts. One expected-start rule, the Shift Planner grant, trading, no-shows, weather, calendar.
- `workforce.md` - Workforce Scorecard and the desktop agent. The weekly scorecard, monitoring privacy, sites, stretches, Time on Tasks.
- `tasks.md` - Tasks. Task emails, the import engine, New Task's one door, the December reviews, Outlook Actionable Messages.
- `cubby-tasks.md` - Cubby tasks in Nexus Tasks. How Cubby tasks arrive, who has them, what goes back to Cubby.
- `tickets.md` - Tickets. Queues, whose move it is, cost privacy, live tickets and drafts, mentions and collaborators.
- `boards.md` - Boards. Whiteboards as notes: the engine, markup, stickies, meetings, sections.
- `notes.md` - Notes and Meeting Notes. Notes, Quick Note, live co-typing, Teams meeting notes, on-device transcription.
- `field-offline.md` - Frontline reach and field offline. Push, announcements, the service worker, the one outbox, idempotency keys.
- `forms.md` - Forms. Field forms as templates, entries, reach, review.
- `teams-outlook.md` - Discuss in Teams, department Teams, time off in Outlook. The one Teams button, department teams, Out of Office events.
- `screen-lock.md` - The screen lock. Computers only, no PIN no lock, the server's 423, requests that wait, the way back in.
- `settings.md` - Settings is one tab. Subjects, groups, scopes, layered settings, links into Settings.
- `workflows.md` - Workflows. The one automation engine, emit, packs, the catalog lock.
- `documents.md` - Documents, Sheets and where papers are filed. The library, templates, the builder on a phone, sheets, live editing, filing follows the record.
- `pdf-tools.md` - PDF Tools and PDF templates. The PDF engine and bridge, redaction, measuring, PDF templates.
- `nexus-sign.md` - Nexus Sign. The Send wizard, suggested fields, Send To Many, Sent Requests, the look.
- `passwords.md` - Passwords. The Dashboard tab, one list, approvals, the encrypted Personal Vault, passkeys.
- `marketing.md` - Marketing. No sample figures in production, Findings by rules, leads read-only.
- `nexus-mcp.md` - Nexus from a person's own Claude or ChatGPT (the Nexus MCP). Reviews, schedule, approvals, Operations and data questions through the MCP.
- `nexus-map.md` - The Nexus Map. What's New > Map: the reader, the wheel, the server detail, the map note.
- `whats-new.md` - What's New, Builders, the dev site's marks and feature requests. Latest, Timeline, Manage, Builders, the dev bar, feature requests are tickets.
- `nexus-status.md` - Nexus Status. Incidents and planned work told once, the audience, the public copy.
- `accounting.md` - Accounting: reports and entity access. Every amount drills down, how reports read, the Flow, the dashboard, entity access.
- `accounting-entities.md` - Accounting: people as entities and personal financial statements. Individuals and couples, PFS privacy, one ledger account counted once.
- `accounting-leasing.md` - Accounting: leases, Income Roll and Expense Roll. Leases and their property, Monthly Recurring Income and Expenses.
- `accounting-compensation.md` - Accounting: Employee Compensation. Cost from the ledger, pay from People, the person page, pay history import.
- `accounting-tax.md` - Accounting: Tax Returns. Tax returns and their lines.
- `accounting-journals.md` - Accounting: reclassify and the journal entry editor. Reclassify Transactions, editing entries.
- `investor-relations.md` - Investor Relations. Deals and investors read Intacct live, membership, the portal.
- `operations.md` - Operations and Cubby. How Operations reads, facility access, tenants, rent increases, pushing to Cubby.
- `knowledge-base.md` - Knowledge Base and Training. Filing and links, training due modes, learning paths, figures and lessons.
- `asset-management.md` - Asset Management and One Place. Per-row saves, privacy, property connections, the register, preventive maintenance.
- `construction.md` - Construction. The Job record, subs and papers, drawings, outside parties, commitments.
- `underwriting.md` - Underwriting. The engine, market study, packages received, charts, Start the Raise.
- `markets.md` - Markets & Rates. The one read of rates and indexes.

## Run locally

```
# backend (terminal 1) — uses its own SQLite unless DATABASE_URL is set in backend/.env
cd backend && uvicorn main:app --reload --port 8000

# frontend (terminal 2) — talks to localhost:8000 by default
cd frontend && npm run dev
```

Local backend identity comes from `backend/.env`: `NEXUS_SKIP_AUTH=true` +
`NEXUS_DEV_EMAIL=<your work email>`. Change the email to impersonate a different
role for testing. `NEXUS_SKIP_AUTH` is refused on Azure — it can never deploy.

Verify frontend changes compile with `npm run build` before committing.

Before pushing, run what CI runs: `ruff check backend/` and, in `frontend/`,
`npm run lint` and `npx vitest run`. Backend tests run ONE FILE PER PROCESS
(`python -m pytest test_x.py` or `python -m unittest test_x`): most files bind
`database` to their own throwaway SQLite when they are imported, so in a run
of several files the later ones work on the first one's database - a file
that empties tables would empty the wrong ones (Sep 29: a multi-file run
cleared people and roles in a local `greens_nexus.db`). `backend/conftest.py`
turns the request rate limiter off for pytest runs; its own tests switch it on.

## Git workflow (non-negotiable)

- `main` = production. `dev` = integration; every merge auto-deploys
  (Cloudflare Pages frontend ~1 min; Azure backend ~4 min, **restarts the dev API**).
  Server deploys go one at a time and never backwards (Neil, 12/28/2026,
  `docs/Deploy-Order.md`); `GET /version` says which commit is live.
- One branch = one task, not one module. Born from fresh `dev`, merged via PR
  within a day or two, then deleted. If it can't merge by tomorrow evening, the
  task was too big — split it.
- Every merge into `dev` or `main` posts itself to Teams, IT > -Announcements
  (Neil, 12/22/2026, `backend/merge_chat.py`, `docs/Merge-Notices.md`), as the
  person who merged. Never also post a merge by hand; start the PR description
  with a plain sentence of what changed - that first paragraph is the post.
- Never commit directly to `dev`/`main`. Never commit `.env*` files.

## File ownership

**Nobody owns any files** (Neil, 11/13/2026: "It doesn't matter that it is
Visesh's module or that asset management is Neil's module. Remove those
limitations permanently"). Every file is open to whoever is doing the work -
Item Management, the bell, Asset Management and the rest included.
`backend/code_owners.py` keeps its mechanism with an EMPTY `OWNERS` list, so
Build Mode holds no pin for anyone and the build-notes skill refuses no
commit; add an owner back only if Neil asks.
**Neil has the final say** (Oct 28 2026): he is head of the company. A
decision he gave (the "(Neil, <date>)" notes in this file and in code
comments) is never changed or undone without discussing it with him first.
Shared files (`backend/models.py`, `backend/main.py` migrations list,
`frontend/src/api.js`, `App.jsx`/`Sidebar`): **append only, never reorder**,
keep the diff minimal.

## Backend conventions

- Copy patterns from `backend/routers/items.py` — it is the reference
  implementation for endpoints, permissions, and notifications.
- **Notifications are created server-side only** (see `_notify` in `items.py`).
  Employees get 403 on the notifications POST API, so client-side
  `addNotification` for workflow events silently fails — never rely on it.
  Target notifications at a specific `recipient` email; empty recipient =
  broadcast to all managers (avoid unless intentional).
- **A notice that asks someone to act is settled once its record moves on**
  (Neil, 12/10/2026, plan https://claude.ai/artifact/9jMyb2Anwm4GsbekLNvpjt):
  settled = `actioned` true, priority 0 and into the recipient's Closed list
  (`bell_settle.close`; Neil, 12/11/2026 - Restore brings it back), never
  deleted. Nothing is settled by AGE (Neil, 12/11/2026: "I don't think
  anything should auto clear") - only when its record says nobody owes a
  move. `bell_settle.settle(db, ref_id=...)` is the ONE
  helper; its before_flush hook settles by any path for Nexus Sign (envelope
  no longer out, a signer done), reimbursements (a status change), policies
  (a KbSignature) and HR packets (voided / expired; completed = the signing
  asks only - completion rings the next step under the same id). Behind it,
  `bell_reconcile.py` (every 30 minutes, in a thread, Automations switch
  `bell_reconcile`) asks each registered kind "does this person still owe a
  move?" and settles only on a plain no - a check that cannot tell answers
  None. A new action notice carries its record in `ref_id` and registers a
  `@check` in `bell_checks/<module>.py` - never a second cleanup loop.
  A LEAVER's open asks go to their backup (Neil, 12/11/2026, `leaver_asks.py`,
  run by Offboard after the reports move): the backup is
  `task_projects.resolve_handover_target`, the person who gets their tasks;
  where a module stores who may act (a reimbursement's approver, a workflow
  approval's list, a Time Sheet's reviewer) the record moves with the notice;
  a signature is never moved - the envelope's sender gets "Pick a New
  Signer". A new kind with a stored approver gets its line there.
- One notification per workflow/order, updated in place — never one per item.
  Multi-row updates that batch notifications need `with_for_update()` row locks
  (concurrent requests otherwise race the dedupe; this bit us hard).
- Sessions run with `autoflush=False`: uncommitted changes are NOT visible to
  queries in the same request — sibling-count queries must exclude/add the
  current row manually.
- **Never do blocking I/O on the async event loop.** Background loops (the
  `*_loop` tasks started in `main.py`'s lifespan) and any `async def`
  endpoint/middleware must push synchronous DB queries and outbound HTTP
  (Microsoft Graph) into a thread via `await asyncio.to_thread(...)` —
  copy `reminders_loop` / `long_session_loop`. A sync call left on the loop
  freezes the WHOLE worker (every request it is serving, CORS preflights
  included) for the call's full duration. This caused instance-wide ~16s
  freezes that looked like "random slow modules" and CORS/502 storms (Aug 2);
  the fix was moving the `task_notify` / `ticket_notify` scans into `to_thread`.
- New columns: add to the model in `models.py` AND an
  `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` line in BOTH of `main.py`'s
  migration lists (SQLite AND Postgres). Model columns missing from the live DB
  break every SELECT with a 500.
- New indexes: declare them on the model (`index=True`, or an `Index(...)`
  appended to `models.py`) - no migration line. `main._ensure_model_indexes`
  creates, on the next boot, any index the models declare and the live
  database lacks (11/29/2026: production was missing 55, `tasks` every one
  of its own). It never builds a UNIQUE index (rows that already repeat
  would fail it) - those it lists in the boot log for a person to settle.
- New tables: define the model; `create_all` creates it on startup — but with
  **RLS disabled**. You MUST `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` on BOTH
  dev and prod as part of the release. The backend bypasses RLS via the
  privileged `DATABASE_URL`; RLS only locks out the public anon key, so a new
  table without it is fully exposed to anyone holding that key. Run
  `get_advisors` after every release — this gap recurs.
- **AI is OFF - Nexus never spends the Anthropic key unless Neil or Visesh
  explicitly turns it on (Neil, Oct 29 2026: "we cannot afford it").**
  `ai_switch.apply()` runs first thing in `main.py` and blanks
  `ANTHROPIC_API_KEY` for the whole process unless the server carries
  `NEXUS_AI_ENABLED=true` - an Azure app setting only Neil or Visesh sets.
  Every AI feature then reads as "not set up". Never add another way to turn
  it on (a code default, a database row, a Settings switch), never read the
  key under another name or call the API around the switch, never add a
  standalone script that calls Anthropic, and never add credits, auto-reload
  or billing anywhere or suggest doing so - ask Neil. `test_ai_switch.py`
  pins it.
- **A 401 is read by the app as a dead sign-in** (11/26/2026,
  `frontend/src/lib/session401.js`): only the sign-in check's own answers
  (`auth.py`, worded as that file expects) and the level gates'
  "Insufficient permissions" may be a 401. A route's own refusal - a wrong
  password or code, an outside service rejecting OUR key - answers 400, 403
  or 424, never 401: a 401 the app does not recognize is sent again with a
  fresh token and then leaves the page for Microsoft sign-in.
  `test_session_401.py` pins the wording.
- **A person who left cannot sign in** (12/05/2026, `auth.apply_external_policy`,
  `test_left_person_sign_in.py`): Offboard ends a leaver's sessions, and the
  identity gate now refuses the NEXT Microsoft sign-in too - a 403, never a
  401 - when EVERY People row for the address says Left (a rehire's new row
  lets them in), or when its only People row was Removed From Nexus (Neil,
  12/29/2026). Inactive is unchanged, and so is an address with no People row. An Act As session already running on them stays the actor's to end.
- **Every statement is a round trip (12/07/2026).** The production API (Azure
  West US 2) and its database (Supabase, us-west-1) are apart: about 27 ms a
  statement, measured, whatever the statement costs to run. A list that asks
  one question per row is slow however fast each question is - count the
  statements, not the milliseconds (`Server-Timing` on every answer says how
  many a request sent). Read a list's related rows in ONE statement
  (`GET /requisitions` reads every history together) and a list's people
  together (`item_due.Zones(db).expect(emails)` works every borrower's zone
  out in a handful of reads). A read whose answer depends on the database
  alone and is asked for several times in one request goes through
  `request_memo.get(db, name, load)` (the backup-manager roster): kept on the
  session for that request, cleared by anything the session writes - hand out
  a copy when the value can be changed. An answer that is megabytes of plain
  JSON is registered with `json_response.rendered_in_thread` (the same bytes,
  off the event loop, walked once). The pool checks a connection before use
  only when it has sat idle for `NEXUS_DB_PING_SKIP_SECONDS` (default 10; 0 =
  before every use, as `pool_pre_ping` did).
- Photo URLs from clients must pass `_validate_photo_url` (Supabase storage only).
- **Evidence buckets are PRIVATE** (Sep 22): `checkout-photos`, `item-photos`,
  `return-photos`, `ticket-evidence`, `qa-evidence`, `task-files`,
  `ir-documents`, `construction-media`, `asset-files` have `public = false` on dev and prod (`document-images`
  stays public: e-sign signers load it with no login). The database still stores the canonical
  `.../object/public/<bucket>/<path>` URL; browsers open it only through
  `GET /files/view?u=<url>` (`routers/files.py`, signed-URL redirect, login
  required). `api.js` rewrites those URLs to the viewer on every response and
  back to canonical on every JSON request, so screens never see the
  difference - do not build a second path, and never make a new evidence
  bucket public. A new protected bucket goes in BOTH `PROTECTED_BUCKETS` lists
  (`routers/files.py`, `frontend/src/lib/storageView.js`) and gets
  `update storage.buckets set public = false` on dev and prod.
- **Rate limiting** (`RequestRateLimit` in `middleware_hardening.py`, Sep 22):
  per-minute budgets keyed on the session/bearer for signed-in callers, per IP
  for anonymous ones, tighter on credential-taking routes, plus a per-IP
  ceiling. In-process per worker, so it is a flood backstop. `/health` and
  `/version` are exempt; a new public probe endpoint goes in `EXEMPT_PREFIXES`
  and a new credential-taking route in `SENSITIVE_PREFIXES` (30/min, always
  per IP whatever headers it carries) - or in `SHARED_SOURCE_PREFIXES` when
  its real callers share an address (Outlook's action servers, GitHub).
- **Confidential HR tickets are invisible by default** (Oct 2026): a
  `task_tickets` row with `confidential_desk` set is hidden from EVERY ORM
  query by the `do_orm_execute` hook in `database.py`. A query sees it only
  when it opts in with `.execution_options(include_confidential=True)`, and
  only after `ticket_confidential.may_read` says the caller may (HR-audience
  routing: the company's HR contact, administrators and Full HR inside their
  reach). A new ticket reader, count, export or code generator must know
  this - a missing opt-in silently drops the row, a blanket opt-in leaks it.
- **Approval badge counts come from one place**: `approvals_inbox.collect`,
  read by `routers/action_counts.py`. A new approval kind registers an
  `@source` in `approvals_inbox.py` - never a separate count query, or the
  badge and the inbox disagree.
  The stray work is registered too (12/05/2026, the integration pass): a
  schedule to confirm, a weather call and an announcement to acknowledge, an
  interview to give (today, tomorrow or never ended) and a sub's papers
  expired or expiring for the job's managers are `acts=True` sources, so
  they stand in Yours To Do, My Work, the badge and the Daily Briefing
  (`daily_briefing._yours_to_do_rows` reads `yours_to_do` for every kind the
  briefing does not word itself - `_OWN_TODO_SOURCES` lists those it does).
  The Dashboard's own announcements count is gone - it would count the same
  thing twice. Left out on purpose: form entries to review (a form has no
  "needs review" switch yet) and recurring-expense exceptions (worked out
  from the ledger in the browser).
  On a phone Approvals is `approvals/ApprovalsPhone.jsx`: one card, two
  decisions, the Filter sheet; the desktop list is unchanged; no bulk
  approve on a phone (Neil, 11/02/2026).
- **One Record Reference (Neil, 12/05/2026, `backend/record_kinds.py`,
  `frontend/src/lib/recordKinds.js`, plan
  https://claude.ai/artifact/2ATVB5Ee6F7EA7tSvCbeuz).** A record is named
  `<kind>:<id>` everywhere, and the kinds are ONE list, the same on the
  server and in the browser (`test_record_kinds.py` keeps the two in step):
  note, task, job, kb, ticket, property, facility, person, document, vendor,
  deal (an Underwriting deal, 12/09/2026: by the `underwriting` grant, never
  a figure in its line), investment (an Investor Relations deal, 12/10/2026:
  by Investor Relations' own read gate, never a figure in its line).
  That list feeds the [[ links, header search, Mentioned In and a From line.
  A new kind = one `_add` in `record_kinds.py` (its `get`, and a `find` when
  it has no search route of its own) and one row in `lib/recordKinds.js`
  (name, icon, how it opens) - never a second pattern, a second "open this"
  switch or a per-screen search. `GET /records/search` finds the kinds with a
  `find`; `GET /records/resolve?refs=` names a record for a chip or a From
  line. Each kind is read by ITS OWN MODULE'S access rule - a property by
  Asset Management's, a facility by `ops_access.reach`, a person from the
  curated directory (never for an outside guest), a document by the library's
  rule, a vendor by the Accounting grant and the caller's entity access - and
  a record the caller may not open is simply not there (no name, no "you may
  not see this"). The PLACES a link is written in stay notes, tasks, tickets
  and their comments (`record_links.py`); a link may POINT at any kind, and
  Mentioned In (`components/MentionedIn.jsx`) now also stands on a job, a
  Knowledge Base page and a property. A vendor opened from elsewhere lands on
  its record in Accounting > Vendors (`nexus:open-vendor`, pending kind
  `accounting-vendor`).
- **Tiers (Neil, 11/02/2026, `docs/Roles.md`):** the role KEYS stay
  `employee | supervisor | manager | administrator | owner` (levels 1-5);
  the words people see are Employee, Supervisor, Manager, **Administrator**
  (4) and **Super Administrator** (5) - never "Global Admin" / "IT Admin"
  (`frontend/scripts/check-role-copy.mjs` fails the lint). An Administrator
  is company-walled only while the walls switch is ON (`auth.company_scope`;
  Pranshu, 11/11/2026 - walled with the switch off hid every untagged
  record, e.g. most of the Items catalog); once armed, only level 5 or a
  member of a group flagged `is_global_admin` passes the walls
  (`auth.is_global_admin` - no level-4 fallback). With the walls off
  an Administrator still never adds an entity scope row, changes their own
  or another Administrator's limits, or changes a shared group / job role
  (`auth.bound_by_super_rules`) - nothing set up then widens their reach
  once the walls are armed.
  Exception - TICKETS (hotfix 11/04/2026, Pranshu with Neil's approval):
  an Administrator sees and works every company's tickets; ticket code reads
  `ticket_roles.company_scope` / `ticket_roles.assert_company`, never
  `auth.company_scope`, for a ticket record. People pickers, departments,
  approvers and desk settings stay walled; Ask HR tickets stay HR's. Only a Super
  Administrator flags or touches a flagged group, sets the walls, or grants
  administrator / owner. The five Super Administrators (Neil, Visesh,
  Charmi, Pranshu, Sagar) were set ONCE by `super_admins_seed.apply_once`
  (mark `roles.super_admins_set_2026_11_02`); change them in Settings, never
  in code. Under a person's name the screen shows their JOB TITLE, never the
  tier; the tier is a mark only (`components/TierMark.jsx`: Super
  Administrator a filled shield, Administrator an outline shield, Manager a
  small people glyph, nothing for others), fed by the `tier` field on the
  people payloads (`auth.tier_of`). `useRole()` exposes `myLevel`, `myTier`,
  `myTitle`.
  Grant levels (Pranshu, 11/12/2026): a grant is Viewer, Editor or Full -
  Owner is retired (a stored `:owner` reads as Full; one-time pass
  `super_admins_seed.retire_owner_level_once`, mark
  `roles.owner_level_retired_2026_11_12`, also drops the dead `development`
  / `purchase` grants). Deleting a person and the Workflows organization-wide
  controls are Super Administrator by tier, no grant. Tier checks are
  unchanged: a Full grant never replaces a Manager or Administrator check.
  The Level Guide (Roles & Access > Matrix, "What does this unlock?") reads
  `lib/moduleCapabilities.js` - the ONE source of the level descriptions;
  a PR that changes a gate changes that file too.

## Frontend conventions

- **No "Claude rectangle" design - anywhere, ever (Neil, 11/17/2026: "Never
  want to see this design").** It applies to every screen, email, PDF, mockup
  and artifact made for Nexus, and it outranks any older rule that calls for
  pills, chips or cards. Never: a colored bar, rail or stripe beside or on top
  of a heading, card, row or section (a left or top border used as an
  accent); stat tiles or KPI boxes (a grid of boxed numbers, colored top
  edges); a bordered box or tinted panel around each section or list ("one
  card per section"); a boxed info strip ("Today", callouts); a pill or tag
  box around a count or a state ("Waiting 4 Days", "Due Today"); uppercase
  eyebrows. Instead: hierarchy from type size and weight, whitespace, and
  hairline dividers between rows; numbers as words in a sentence or one quiet
  line ("9 need your action - 2 overdue - 3 due this week"); a state as plain
  colored text in the row's own line ("24 days overdue" in red). Buttons stay
  buttons. Plain cards are fine where they have a place, and a pill only where a
  dropdown or a better filter would not make sense (Neil, 01/01/2027).
  Check every mockup against this list before showing it.
- All server calls go through `frontend/src/api.js` — add new endpoints there.
  It already retries idempotent GETs on 5xx/network with backoff and debounces
  the "reconnecting" banner; do not add a second retry layer on top.
- **Never let a screen render blank.** The whole app is wrapped in
  `RootErrorBoundary` (`main.jsx`) and each view in `ViewErrorBoundary`; the gap
  where MSAL is mid-interaction is filled by `AuthBusyFallback` (`App.jsx`). Any
  new top-level surface or provider that can throw must keep a boundary above it
  — a crash without one unmounts React to a white screen. For pending data show
  a skeleton/loader via `AsyncState.jsx` (`AsyncSection` / `SkeletonBlocks`),
  never nothing. New high-risk views get a render-smoke test (`*.test.jsx`, run
  in CI) so a crash-on-render is caught before merge.
- **Content on its way is the skeleton (Pranshu, 11/29/2026):** rows of a
  rounded square and a few lines, hairlines between, every bar carrying the
  one sheen (`.nx-skel`) in step - `LoadingState` / `ViewLoading` for a
  screen or section, `SkeletonBlocks` where the caller knows the rows. The
  ring (`Spinner`) is for something being DONE (a button working, signing in,
  building a preview); never hand-place a ring for data that is loading. A
  `label` that says what is being done is drawn as one quiet line; one that
  only says "Loading ..." is for screen readers.
- File uploads: use the existing Supabase upload helpers (they set
  `cacheControl: '31536000'`; image paths are unique and cached immutably).
- Cross-view navigation uses the `nexus:navigate` window event
  (`window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view, sub } }))`).
- Tab strips use the `.scroll-tabs` class (hidden scrollbars, mobile swipe).
- **The module bar lives in the top header (Neil, 11/06/2026):** the module's
  name (the page trail, with the pages above a record), its tabs and its
  buttons (`<ModuleActions>`) - a page never repeats the module or tab name as
  a title of its own, and a module with one tab shows no tabs.
  Back is a small "← Operations" line OVER the module's name (`ModuleBar`'s
  `back`), never a bare arrow beside it; inside a module it names the page
  you came from (a tab, or a record's "Portfolio") - phones keep their arrow.
  `scripts/check-module-headers.mjs` (in `npm run lint`) fails a new
  `view-title-group`; record pages that name the record are on its list.
  The module's TABS come first in the header (Neil, 11/12/2026, navigation
  review): below 1600px the account pill is the photo alone and the search
  starts at 200px (140px below 1181px, where the tabs sit closer) on EVERY
  screen - by window width, never by whether the module has tabs, so the
  search stands in the same place on every module; it still widens to 440px
  on focus (`--hdr-search-w`). The Back line may widen the name column up
  to 220px (Neil, 11/12/2026: short names like Team cropped it), never
  more; a longer place ends in "...".
  On a phone (900px and under) the module's name line is hidden when the
  module's tabs stand on the page (Item Management's are its bottom bar) -
  Neil, 12/11/2026: "hide the module name on phones"; the rule is
  in style.css beside `.page-trail--bar`. A deep trail ("< Portfolios"), a
  name sharing its row with the module's buttons and a module with no tabs
  keep it; hidden for the eye only, screen readers still read it.
- **One line under the tabs (Neil, 12/09/2026, plan
  https://claude.ai/artifact/4edoMmqgS61F1VnfVrjcA5):** a module's buttons
  never stand on a row by themselves. They end the page's first line - the
  filters, the search, the sentence - either by putting that whole line in
  `<ModuleActions>` (`marketing/shared/FilterRow.jsx` is the pattern: one
  flex child, `order: 0`, filters left and buttons right) or by drawing the
  buttons at the end of the line the page already has. A page never repeats
  its module or tab name as a title, and counts are one sentence, never tiles.
  Phones keep their own layout.
- **"+ New" is the one create button (Neil, 11/13/2026: "let's stick with
  that instead of + Create ... consistent across Nexus"):** a module's main
  create button says "+ New" - never "+ Create", "Add <Thing>" or "New
  <Thing>" - through `components/NewButton.jsx`: one thing to start = it
  starts it (aria "New <Thing>"); several = its menu (icon, name, one short
  line). Tasks, Tickets, Notes, People (Person / From Hiring...), Hiring
  (Candidate, Opening), Asset Management, Passwords (Company Login / Personal
  Login / Import From a Spreadsheet...), Training (Course),
  the Knowledge Base (Page), Forms, Construction (Job), Investor Relations
  (Deal, Investor), Workflows, Google Posts and Links use it. An empty state's
  button may name the thing ("New Job"); "Add Field" / "Add Condition" rows
  inside a form and a form's own confirm button are not create buttons and
  keep their words. Item Management (Item / Import From a CSV...) and
  Documents (Document / Sheet / From a Template... / Open a File...; Template
  / From a Word File... / Add Starter Templates / Letterheads) use it too -
  Neil, 11/13/2026: the Documents split button is retired.
  People > New > From Hiring (`people/FromHiringSheet.jsx`) never hires
  anyone itself: it lists the candidates at Offer and Decision and opens
  the candidate's card in Hiring (`hr-hiring-<id>`), where Send Hiring
  Packet and Mark Hired By Hand live.
- **Popups are sheets from the right** (Neil, 11/01/2026): on a desktop,
  every popup that is a record, a form or a workspace is a SHEET - docked to
  the right edge, the full height, rounded only where it meets the page -
  that slides in from off screen (`nx-slide-in`, 320ms, `--ease-out`) while
  the scrim fades, its body's first rows cascading in a beat behind the
  frame (`.nx-cascade`, only while the shell carries `is-entering`, the
  first 500ms), and slides out in 220ms with the scrim (the exit waits
  `MOTION.md`; a centered card `MOTION.exit`). The SIZE is the
  72% rule (Neil, 12/18/2026: "this window is a 60 ... we agreed on 72";
  it was Pranshu's 60% rule of Oct 15 2026): `width: max(72vw, <caller's
  width>)`, at least ~420px, never wider than the viewport, and **the width
  is for content, not blank space** (Pranshu, Oct 21 2026) - the popup body is a
  flex column and the one part that should take the remaining height (the
  notes textarea's wrapper, the list, the table, the preview) carries
  `className="nx-fill"` so it grows into the space. The shared `Modal` in
  `tasks/components.jsx` does all of this by default (`placement="sheet"`);
  so do `marketing/shared/Modal.jsx`, the task drawer, and every
  class-styled `.modal-overlay > .modal-content.nx-popup` / credvault
  `.cv-modal.nx-popup` through style.css's "Sheets" block. A QUESTION - a
  confirm, an alert, a prompt, "Save your changes?", "Delete this?" - stays
  the centered card: `placement="center"` on the shared Modal, the class
  `nx-center` on a generic `.modal-content`, `center` on the credvault
  Modal, and `ui/dialog.jsx` (DialogHost) - a card sized to its
  words, never the 72% popup (Neil, 12/23/2026: "this box is way too big").
  The shared Modal's center card takes the caller's width (480px unless it
  says), no minimum height, in the middle of the screen; `.nx-center` opts a
  box out of style.css's 60% `.nx-popup` rule; a hand-built question box
  (a "Save your changes?") carries `nx-center` and its own small width. A sheet opened over a
  sheet slides in on top and the one beneath recedes and goes `inert`
  (`lib/sheetStack.js`, `data-nx-under`) until the top one leaves; the top
  is what paints on top - highest z-index, then later in the document - so
  every sheet passes its own z (a drawer under a Modal never recedes it).
  Phones keep the full-screen bottom sheet; nothing here applies under 641px.
  Never a small fixed-width box floating mid-page with empty space around it.
  **Exception - the Workday panels are 85%** (Sagar, Oct 27 2026): Ask HR
  (`views/MyHR.jsx`), Reimbursements (`components/Reimbursements.jsx`) and
  Purchase Requests (`PurchaseRequestsPanel` in
  `components/PurchaseRequests.jsx`) are whole workspaces, not single forms -
  `width: 85vw`, now also sheets from the right (the full height), same
  420px floor and phone sheet. Do not "fix" them back to 72%; the forms they
  open on top (e.g. New Purchase Request) stay on the 72% rule. A click
  outside these three never closes them - it nudges the popup and lights up
  its close button (`lib/usePopupNudge.js`); Close, Cancel and Escape close.
  **Exception - the Help panel** (Neil, 11/04/2026): a long Ask Nexus
  answer or a guide article opens it to a full-height sheet on the right at
  `min(720px, 100vw - 40px)` - a reading width, not the 72% rule - with a
  Shrink / Expand button; short answers keep the small card
  (`support/HelpWidget.jsx`).
  **Exception - a task and a ticket open at the standard record width**
  (Neil, 12/11/2026: "standardize it so it feels professional and
  familiar"): 72% of the window at a MINIMUM (Neil, 12/31/2026: "make it 72% at
  a minimum" - no pixel cap, his screen is 3840px), never under 960px, never
  wider than the window less 40px - ONE rule, `RECORD_SHEET_WIDTH` /
  `recordSheetPx` in `tasks/components.jsx`. The task sheet's edge drags
  wider, never narrower than that, and Expand still fills the window.
- **Type (Neil, 11/12/2026, DESIGN.md "Type"):** the font is Inter, bundled
  with the app (`src/fonts.css` - never Google Fonts or a second family), and every
  text size is on the scale - `FS` in `lib/typeScale.js` (meta 11, label 12,
  body 13, read 14, title 15, section 18, page 24, figure 32) or the `--fs-*`
  tokens. `scripts/check-type.mjs` (in `npm run lint`) fails a new off-scale
  size; old screens move over one module at a time (`SNAP`: 12.5 rounds up
  to 13), then `--update` lowers its baseline. Off-scale on purpose (the 16px
  phone fields that stop iOS zooming) = `type-ok: <why>` on the line.
- Match the existing inline-style idiom and Inter font; reuse `TYPE_META` /
  status-badge patterns rather than inventing new chip styles.
- **Settings saves one way (Oct 23 2026):** a switch, a select, a chip list
  or a reorder saves on change, with a toast; a form with typed fields keeps
  a draft beside the saved value (`lib/useDraft.js`) and has ONE Save row at
  the group's foot (`components/SaveRow.jsx`: Save disabled until something
  changed, Discard Changes beside it, "Use the Default" on the left for a
  company's own copy of a layered setting) - never a Save per card or per
  field, never a save on blur. Every form says `useGroupDirty(dirty)`
  (`lib/groupDirty.js`), so the Settings shell asks before the subject, the
  scope, the top tab, the module or the browser tab changes; the hook is a
  no-op wherever else the panel renders.
- **Closing a popup never loses work without asking (Neil, 12/22/2026: "if we
  click done without save it doesn't ask us if we want to discard or keep
  editing ... make sure this is not an issue across anything in nexus").** ONE
  guard for the whole app, `lib/dialogGuard.js`: a click outside, Escape, the
  X, Close and DONE all ask "Discard Unsaved Changes?" while the popup holds
  work a save has not taken. What counts is `lib/dialogEdits.js`: each field
  against what it held before, cleared when a write carrying its value lands
  (`api.js`) or the popup's own Save was pressed - so a popup whose work is
  saved closes without a word. A new popup gets it for free; what it must do:
  its X is named (`aria-label="Close"`, `scripts/check-close-buttons.mjs` in
  `npm run lint`), work its fields cannot show (a picked card, a KPI) is said
  with the Modal's `isDirty`, and a picker that is not a form field calls
  `noteEdit`. A Done that loses nothing (a finished step, a picker's own Done)
  carries `data-nx-keeps`; a sheet of filters or of choices that apply as they
  are made takes the Modal's `noguard`; one that asks in its own words (the
  ticket sheet) takes `asks`. The question offers Save only when the popup
  passed `onSave` - never a Save button that only closes. Cancel does not ask:
  it says what it does. Never a second guard per screen.
- **Hold to confirm (Neil, Oct 30 2026, plan
  https://claude.ai/artifact/MU1RMFQ9nHYxSB31XjDwQ1, PRs #883-#884):** an
  action that cannot be taken back (delete forever, void, offboard, end
  access, finalize) is confirmed by pressing and holding `ui/HoldButton.jsx`,
  never a plain click-to-confirm. `HOLD_RECORD_MS` (1.2 s) for one record,
  which holds right on its row with no dialog; `HOLD_MAJOR_MS` (1.8 s) for
  many records or other people, inside `dialog.confirm(msg, { hold: true,
  onConfirm })` so the dialog says what goes. `onConfirm` may return a
  promise (a refusal shows under the button) or `{ undo }` (an Undo toast,
  `dialog.undo`). Keyboard holds work, and a click with no press behind it
  (assistive tech) falls back to the ordinary confirm - keep both. Never
  lengthen the holds or add a second confirm component.
- **A button that does work carries its own answer (Neil, 12/08/2026, the
  Roll, options https://claude.ai/artifact/TTiB8zyQjegYbUyrzeJnon):**
  `ui/LoadingButton.jsx` - the label rolls up into a ring and the working
  word, the ring becomes a check in the same spot while the word rolls on
  ("Creating…" to "Created"), then the label comes back. Success always
  rolls forward (up); only a refusal rolls back (down), and a save that
  threw also nudges the button - the caller still says why. The timing is
  the rule, in the component, never per screen: an answer inside 120 ms
  shows no ring, a ring that shows stays 320 ms, the check holds 1.6 s, and
  `onDone` (the check has been seen, 450 ms) is when a form closes. The
  button never changes width. Drive it with a promise from `onClick`
  (resolve `false` = nothing happened; reject = it failed; resolve a
  FUNCTION = what to do once the check has been seen, such as closing the
  form - the button takes no other press until then and runs it at once if
  the form goes away first) or with `busy` / `done`; a reply box whose
  parent owns ONE `busy` for several buttons reads them from `usePressed`
  (the pressed button alone gets the ring, the box emptying is the check).
  A form that also submits from the keyboard closes at once from the keys
  and shows the check from the button. It is on Settings' Save (`SaveRow`),
  New Task (both forms), what is sent to a person - a ticket's Send, Send
  and Wait, Add Note and Resolve, Send for Approval, Kudos, a feedback
  ask, a task's Comment and a comment's Reply, Ask My Accountant's Reply,
  Nexus Sign's Send (one envelope; Send To Many keeps its count), Send
  Field Ticket - and the requests from Workday: a purchase request, a
  reimbursement, time off, a daily log, a draw, Report a Problem. A new
  button that saves, creates, sends or submits uses it - never a
  hand-written `busy ? 'Saving...' : 'Save'`, a second ring-in-a-button or
  a Lottie file; older buttons move over one module at a time. Not for a
  row's quiet actions, an icon-only button, a switch that saves on change,
  or Hold to Confirm.
- **Nexus Green and Midnight (Neil, 12/04/2026, DESIGN.md, plan
  https://claude.ai/artifact/AhtRYm7GecH7p79qjg7GxJ):** green is the front
  door - the sign-in gradient (`--wk-hero-*`, `heroStops` in
  `lib/brandAccent.js`) on the phone header (900px and under), the phone's
  status bar (`theme-color` `data-nx-phone`) and every email's header band
  (`email_theme.Theme.band()` - a new email's band calls it, never a
  hand-typed color); midnight (`--wk-midnight`) is the weight - Home's summary
  card and the initials avatar. The phone header's buttons are DEEP TILES, all
  44 x 44, 10px corners, 8px apart, the bolt on the same tile with a white
  stroke round it (Neil, 12/11/2026 - the white tile is gone), NEXUS centered
  between the groups - a new header button takes the same tile, and the sizes
  are re-measured on the build before a change ships. Never a green header on
  a computer, a green or midnight left menu (Neil: "Don't do the left menu")
  or a colored strip.
- **Live accent (Neil, 11/02/2026, DESIGN.md "Live accent"):** green stays
  the brand (primary buttons, active nav, links, the N tile, anything done);
  orange means "in progress / now" only - a running shift, progress still
  moving, the current-time marker, a live mode switched on (Act As, a
  company picked in Settings > Applies To). Use the `--wk-live` family in
  style.css (`--wk-live` for bars / outlines / icons, `--wk-live-ink` for the
  rare orange text, `--wk-live-tint` / `--wk-live-line`), never a hand-picked
  orange. Orange is never a button, never a warning (warnings stay yellow +
  icon, orange never on yellow), never small body text, never a count badge.
  A company whose brand is orange / red gets the family in cobalt
  (`liveCollides` in `lib/brandAccent.js`) - read the tokens and it comes for
  free. `ui/ProgressTrack.jsx` is the only progress bar for new work.

## Domain rules

- **Transient items** = checkout/return lifecycle (`item_checkouts`):
  pending → approved → pending_receipt → allocated → returned. Due dates count
  from handover, not request.
- **Permanent items** = assignment lifecycle (`item_assignments`):
  pending_acceptance → active → return_initiated (normal/dead/lost/reassign) → closed.
  Items carry `assigned_to_email` as the current pointer; history lives in the
  assignment rows. Per Neil: Items and Assets are ONE concept — equipment
  warranties/serials belong on the `items` table, do not build a parallel system.
- Photos are evidence: checkout handover, receipt, and return require them
  (lost-item reports are the exception). Permanent-assignment ACCEPTANCE photo
  is optional (Neil, Jul 17 — one-click accept); assignment returns still
  require one.
- People pickers: always the curated Nexus People list (`getPeopleDirectory()`
  → `/myhr/directory`), never M365/GAL-derived lists. Backend approver/allocator
  endpoints filter role-holders against `nexus_employees`.
- Every image-upload widget must accept Ctrl+V clipboard paste (see
  `imageFromPaste` in `inventory/ui/upload.js` / `filesFromPaste` in
  `tasks/lib.js` for the pattern) with an "or press Ctrl+V…" hint.

## Asana — removed (Sep 2026)

The Asana workspace is gone and the two-way sync, import, OAuth, webhook and
rescue code has been deleted. **Do not rebuild any path to Asana.** The data
was deliberately kept: every `asana_*` table and row (task/comment/attachment/
activity links with their Asana gids, the project map, import jobs, user
tokens) and every Asana-derived column (`synced_with_asana`,
`original_asana_url`, `asana_option_gids`, `employees.asana_id`) stays as a
permanent record of where each task came from - never drop them, and keep
their models and migration lines. Imported content still renders as before
(`[Asana · Name]` comment authors, read-only "Calculated in Asana" fields,
`asana` entries in a task's due-date history).

Rows that still point at Asana-hosted files or pages have dead links (1,834
on dev at removal, ~600 of them files only Asana ever stored). The read-only
`GET /asana-legacy/audit` (`backend/asana_legacy.py`, manager-only, no UI)
lists every one and counts the archived rows. The custom-status merge that
used to live in the sync is `backend/task_status_dedupe.py`; the API's
public-URL helper is `app_url.public_base`.

## Gotchas

- **Review screenshots (Neil, 12/11/2026: "I like these screenshot styles
  ... make them like this" - `docs/Review-Screenshots.md`).** A change shown
  for checking is a BEFORE (`dev`) and AFTER (the branch) pair per surface,
  real components in a real browser with sample data, 1440 px at 2x: RED
  numbered outlines on what goes, GREEN on what replaced it, and a numbered
  key on each picture (inside a sheet, never behind its dimmed page). Look
  at every picture before sending it. Review pictures only - never a design.
- The shared dev database (Supabase `greens-nexus-dev`) backs the live
  dev.nexus site — if your local backend points at it via `DATABASE_URL`,
  SELECT freely but only mutate rows/tables you created.
- **Check against REAL data (Neil, 12/11/2026: "Always use production if
  you can't see the real data").** When a screenshot, mockup or check needs
  real records and the local or dev data cannot show them, read PRODUCTION
  (Supabase `greens-nexus`, SELECT only) and copy what is needed into a
  throwaway local database for the screenshot - never invent sample rows
  when the real ones can be read. Reading only: never write to production
  for a check, and never point a local backend at the production database
  (its background loops send email, ring bells and push to Cubby).
- DevTools "Disable cache" makes image caching look broken — uncheck it before
  judging load behavior.
- The root README describes an old static site — ignore it; this file and
  `git log --oneline` are the real documentation.
- Use American English spelling everywhere — code, comments, UI copy, email/
  notification templates, docs (e.g. "color" not "colour", "behavior" not
  "behaviour", "organize" not "organise", "license" not "licence").
- Use US date and time format everywhere in user-facing UI, copy, and exports:
  dates as MM/DD/YYYY (never ISO YYYY-MM-DD or DD/MM/YYYY) and times as 12-hour
  with AM/PM (never 24-hour) - Charmi/Visesh, Aug 4. Use the shared helpers in
  `frontend/src/lib/datetime.js` (formatDate / formatTime / formatDateTime)
  instead of ad-hoc toLocale*/Intl.DateTimeFormat calls so it stays consistent
  app-wide. Date BOXES are `DateField` (`tasks/components.jsx`), never a native
  `<input type="date">` - that one follows the computer's region and shows
  20-10-2026 on an Indian laptop (Neil, Oct 19). In a form use `ui/DateInput.jsx`
  (`DateInput`, `DateTimeInput`): people PICK a date, never type it (Neil,
  12/30/2026: "so they can't mess up the date"), a Date of Birth included
  (`birth` opens it on the years). `npm run lint` (CI) fails on
  any NEW native date box or toLocaleDateString / toLocaleTimeString /
  Intl.DateTimeFormat call (`frontend/scripts/check-dates.mjs`; older code is
  in its baseline and may only go down).
- **UI text casing (Neil, Jul 28 — supersedes any earlier sentence-case note):
  Titles, headings, tab labels, and buttons use Title Case** ("Punch In",
  "Start Break", "Time Sheet", "Request Time Off"). So do status labels,
  chips and column headers ("In Progress", "On Hold", "Awaiting Approval" -
  never "In progress"; Neil, Sep 30). Body copy, hints, empty states, and
  descriptions stay sentence case.
- **American English, US formats, no exceptions (Neil, Oct 17 2026 - raised
  more than once):** every user-facing string, server-built ones included
  (notification titles and bodies, priority notices, emails, PDFs), shows
  dates as MM/DD/YYYY - never interpolate a raw ISO `2026-10-04` (route it
  through `us_date` / `_us_day` on the backend, `formatDate` on the
  frontend) - times as 12-hour AM/PM, and American spelling. Notice titles
  are Title Case like any other title. The time record is a **"Time Sheet"**
  in copy (two words, capitalized in titles) - not "timecard", "time card"
  or "timesheet"; identifiers and route keys (`timecard`, `timesheet`) stay.
- Never use em dashes in user-facing copy — plain hyphens ("-"). Em dashes
  read as AI-generated (Visesh, Jul 28).
- **Talk to Neil in Pacific time (Neil, 12/12/2026: "I'm based out of Orange
  County, you know this").** Every date and time a session reports to Neil -
  in chat, a PR, a status update, "it should finish around ..." - is Pacific
  (California), MM/DD/YYYY and 12-hour AM/PM, never UTC or a server's clock.
  Convert CI and GitHub timestamps (they are UTC) before saying them.
