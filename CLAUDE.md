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
- **Build Mode (Neil, 11/12/2026, `docs/Build-Mode.md` section 8).** It is
  its OWN access: only an Access Group granting the `build-mode` module
  opens it - no tier does by itself, Super Administrator included, and
  never a new role. `build_mode_access_seed.apply_once` put the IT
  development team (Visesh, Pranshu, Sagar) and Neil in the "Build Mode"
  Access Group ONCE; change it in Settings, never in code. Send To Claude
  Code may start a Claude Code CLOUD session for a developer
  (`build_mode_cloud.py`, setup `docs/Build-Mode-Cloud-Setup.md`): the
  developer saves their own scheduled task's Fire URL and token once and
  the session runs on THEIR Claude subscription. This is not the AI switch
  and not a way around it: no `ANTHROPIC_API_KEY`, no Nexus credits, no
  Nexus AI feature, and the only address ever called is that developer's
  own trigger - never add another Anthropic call beside it. The trigger
  token is encrypted, never returned, never logged; one call per Send and
  no retry (a second call is a second session on the same pins); a pin
  goes to the cloud or to a terminal watcher, never both. Built the same day
  (`docs/Build-Mode.md` 8.5 - 8.10), each Neil's call: **proof on the
  pin** - a cloud session attaches the after picture and a clip
  (`cli.py clip`, `record_clip.cjs`) and the author Accepts or Reopens on
  the pin, no preview needed (`_checkable`); **Merge To Dev**
  (`build_mode_merge.py`) - Super Administrators (tier 5) only, off until
  `NEXUS_GITHUB_MERGE_TOKEN` is set, only a pin's own PR into `dev` with
  every check green, pinned to the commit that was looked at, ONE GitHub
  call never retried, the team-chat heads-up kept only when the merge went
  through, a hold to confirm - never widen who may merge and never merge to
  `main`; **everyone outside IT comes in through a TICKET**, never straight
  to Claude Code: Point At It on Create a Ticket (`tickets/pointAtIt.js`,
  the "Where:" line `build_mode_tickets.parse_where` reads back - change
  both together) and Send To Claude Code on a ticket (grant holders; ONE
  pin with its own COPIES of the pictures, so the pin's purge never takes
  ticket evidence; the ticket hears only through its activity - never a
  comment, a bell or a status change; never an Ask HR ticket); production
  builds carry **source marks** (`VITE_NX_SRC` in `deploy-cloudflare.yml`
  AND `archive-assets.yml` - the two must match); the **connector**
  (`routers/build_mode_connector.py`, `docs/Build-Mode-Connector.md`)
  reaches Build Mode pins ONLY, by Build Token, off until
  `NEXUS_BUILD_CONNECTOR=true` - never add a tool that touches anything
  else in Nexus. **Hosted previews** (11/13/2026, `build_preview.py`,
  `docs/Build-Mode.md` 8.11): a pin may carry the PR's Cloudflare Pages
  build (`*.greens-nexus-dev.pages.dev`, screen-only PRs), which always
  reaches the DEV API (`functions/api`) and signs in through the dev site's
  handoff - a single-use code plus a PKCE verifier, Build Mode grant
  checked at both ends, dev API only. Never register preview addresses in
  Entra, never point a preview at production.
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
  lets them in). Inactive is unchanged, and so is an address with no People
  row. An Act As session already running on them stays the actor's to end.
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
- **Outlook Actionable Messages** (task emails, `task_mail_actions.py` +
  `routers/mail_actions.py`): clicks are authenticated with a Microsoft Entra
  ID token (the legacy substrate.office.com token died Jun 8, 2026 - never
  bring it back). The card is emitted only when BOTH `NEXUS_AM_ORIGINATOR` and
  `NEXUS_AM_AUDIENCE` (AppIdUri, then the Entra app's client id, comma-
  separated) are set; setup is `docs/Actionable-Messages-Setup.md`.
  The signed task token in the URL is what proves an email was ours.
- **Contact Directory** (`routers/directory.py`, Oct 2026): contact fields
  only, never `hr._serialize`; availability (off / leave / holiday / punch /
  shift) is computed per call in `_availability`, the roster is cached per
  company-wall key. Teams presence dots need the `Presence.Read.All`
  APPLICATION permission with admin consent on the Entra app
  (`docs/Teams-Presence-Setup.md`); until then `/directory/presence` answers
  `enabled: false` and the UI shows no dots - never treat that as an error.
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
- **Home time zone (Neil, 11/13/2026):** `/roles/me` carries `home_zone`
  (`item_due.zone_for`: the shift preset's zone, else the company's / the
  tenant's team zone, else California). The Dashboard clock
  (`worldClockZones.headerClocks`) shows it, with a green house, ABOVE the
  big clock (Neil, 12/15/2026: above it and fainter) whenever the device reads differently; California, the
  company's clock (Neil, Sep 28), still shows when it differs from both.
  The Dashboard's header right is ONE Customize menu (Edit Layout, the
  views, the view's own actions) - never a view picker or a "..." beside it.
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
- **Header search finds what you can open** (Neil, 11/13/2026,
  `components/search/useNexusSearch.js`): besides tasks, jobs, KB and pages
  it reads tickets (`GET /task-tickets/search?header=true`, the list's own
  `ListScope` - an Ask HR ticket is found only by its requester or filer and
  is never kept in Favorites or Recent), notes (`GET /notes/search`, own and
  shared), the Documents library (`GET /documents/library?q=`, no packet
  envelopes), people from the curated directory for everyone, and Quick
  Actions (`quickCreate.findActions`, run by the bolt's own `pick`). Each
  source reuses its module's access rule and fails quietly by itself; a new
  source never widens what a person could already open.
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
- **One Vendor (Neil, 12/05/2026, `backend/routers/vendor_book.py`,
  `components/VendorPick.jsx`, plan
  https://claude.ai/artifact/2ATVB5Ee6F7EA7tSvCbeuz).** A vendor is one of
  Intacct's (never a second vendor directory), and ONE box names it on a
  ticket's Resolve and Log Maintenance, a property's Vendors and Warranties
  rows and a purchase request. It is a name box first - what is typed is
  kept, as before - and for someone who may pick from the books
  (`vendor_book.may_pick`: a Manager and above, the Accounting grant, a desk
  agent, an Asset Management editor) it offers Intacct's vendors with their
  papers in WORDS from the one rule (`vendor_compliance.state`: current,
  expiring, expired, nothing on file). Papers WARN, they never block a pick
  (Neil). A pick keeps the VENDORID beside the name
  (`task_tickets.maintenance_vendor_id`, `ticket_maintenance_records.vendor_id`,
  `requisitions.vendor_id`, an asset row's `vendorId`) through
  `vendor_book.clean_pick` - only with a name, only from someone who may
  pick; a name retyped with no id is a typed name again. The picker carries
  a name, an id, active or not and the papers words - never a contact, a
  date field or a payment detail - and books that do not answer find
  nothing, they never fail a form. The vendor record in Accounting has a Work
  tab (`GET /vendor-book/{id}/work`, `accounting/VendorWork.jsx`): its
  tickets, jobs and properties, each by its own module's rule, a section the
  caller could not open left out. Construction's sub picker stays its own (a
  sub MUST be on the list). A purchase request also takes an optional
  expected cost and property (the ticket picker's properties,
  `property_links.require_linkable`). A new place that names a vendor uses
  `VendorPick` and `clean_pick` - never a second picker or a typed-only box.
- **One Person (Neil, 12/05/2026, `backend/person_holds.py`,
  `components/PersonHolds.jsx`, plan
  https://claude.ai/artifact/2ATVB5Ee6F7EA7tSvCbeuz).** What Nexus has handed
  a person is ONE list, each row from its own module: direct reports, the
  settings that name them (the 11/14 `roles_held`), open tasks, tickets
  ASSIGNED to them (never an Ask HR ticket, never the ones they raised),
  assigned training, items, the assets that name them Asset Manager
  (`equipment_reminders.asset_manager_email`, the row's own answer), live
  construction jobs, workflows that run as them, Knowledge Base pages they
  own and access groups. A new kind of thing a person can hold registers a
  `@holds` there - never a second "what does this person have" query. A row
  is a count in words and a way in; a thing is NAMED only where the reader
  could open it in its own module (a job behind the wall is counted, not
  named; a private asset is not there). Never in it: logins, pay. Read by the
  person, HR for them and their manager line (`may_read`; anyone else gets
  "not found"), on the person record's Job tab and in Offboard's review -
  the same component, so the two never disagree; a source that fails is
  named ("Couldn't load Tickets"). Nothing changes by itself: Offboard's
  Remove From Access Groups is an Administrator's press and hold, one group
  at a time through Roles & Access's own route and checks, never a job role
  (Change Role), never under Act As. The away line
  (`components/AwayHint.jsx`, `GET /person-holds/away`) sits under a task's
  and a ticket's assignee beside the local-time line: approved whole-day time
  off or leave over the due date (today when there is none), the DATES only -
  never the type or the note - muted, never a block. An asset's PM / Asset
  Manager stays a typed name; the contact beside it carries the person's
  email once someone presses Confirm It Is Them or picks from People
  (`asset/lib/managerPeople.js`, `ContactCell`, the bulk Set Asset Manager) -
  the match is offered, never applied by itself. A name that opens a person's
  card is `components/PersonLink.jsx` (plain words unless People knows the
  email). A ticket's property shows "Also open here" from the tickets already
  in hand (`alsoOpenHere`) - never a new read.
- **Filing follows the record (Neil, 12/05/2026, plan
  https://claude.ai/artifact/2ATVB5Ee6F7EA7tSvCbeuz).** A sealed Nexus Sign
  copy is filed by what it is ABOUT - ONE rule, `esign._signed_folder`: a
  folder frozen at send, then the special kinds as before (a Time Sheet's
  own folder; life events, HR letters and reviews file themselves), then a
  signed CHANGE ORDER to its job's folder (`construction_changes.signed_folder`
  = `<job folder>/Change Orders`, the job folder by
  `construction_worker.media_folder`, so a pinned property folder leads), then
  an envelope about an employee WHO SIGNED IT to that person's folder
  (`_subject_signer`), then the sender's, then the default. A folder that
  cannot be worked out falls to the next step - a paper is never filed
  nowhere and never held. The envelope panel says what it is about and opens
  it (`about` on `GET /esign/requests/{id}`, `esign._about`, by
  `record_kinds.resolve`); a signed change order opens its signed copy in
  Nexus Sign. The Documents library rows carry `aboutRefs` (record refs,
  `documents._stamp_about`: a change order's job, a document's or
  envelope's person; an HR packet row its `employeeId`; a form entry its own
  links) - each there only for someone who could open that record - and
  `lib/papersAbout.js openPapers(ref)` opens the library on the papers of one
  record ("Papers about <name>", Show All Documents); the way in is
  `components/PapersLink.jsx` (a job's Overview, a person's Documents tab, an
  asset's Forms), drawn only for someone with Documents. Form entries show ON
  the record they are linked to (`components/RecordForms.jsx` over
  `GET /forms/entries?ticket=|asset=|project=`, the ONE form reach rule;
  title, who, when and state - never the answers; nothing drawn when there
  are none; never on an Ask HR ticket). Never a second filing rule, a second
  "about" store or a per-record documents list.
- **Offboarding handover backstop is a setting** (12/05/2026,
  `routers/hr_handover.py`, Settings > Hiring & Onboarding > Offboarding
  Handover): a leaver's open work goes to the person named on the Offboard
  form, else their supervisor, else the person picked there
  (`task_projects.handover_fallback`, nexus_settings
  `offboarding.handover_fallback`); the address in the code
  (`HANDOVER_FALLBACK_EMAIL`) is only the default and the last resort when
  the picked person has left. Only someone on the People list who works here
  can be picked. Never write another person's address into a rule - make it
  a setting.
- **A ticket's maintenance cost is the desk's** (Neil, 12/06/2026:
  "Maintenance cost should not be on the ticket for all"; `routers/tickets.py`
  `_sees_cost`, `test_ticket_cost_privacy.py`): `ticket_to_dict` never
  carries it; `_desk_side` fills it only for whoever reads the ticket's
  internal notes (the desk) and its assignee, and the Activity line that
  names the figure (`maintenance_changed`) follows the same rule. Never its
  requester, a watcher, a pending approver or an outside guest. The vendor's
  NAME stays on the ticket. A route that hands one ticket back uses
  `_dict_for`. Asset Management (the desk and the asset's managers) and the
  vendor's Work tab keep their own rules.
- **Live tickets and kept replies** (11/13/2026): a ticket change pings
  `task_events` with `kind="ticket"` and nothing else (`ticket_events.py`,
  SessionLocal hooks in `database.py`, after commit, in a thread, one a
  second per worker); `TasksContext` routes the ping by `kind` - a ticket
  ping refetches tickets, a task ping never does. The 60 s poll stays as the
  fallback. An unsent ticket reply is a draft (`tickets/ticketDrafts.js`
  over the task draft store: per person, words only, 7 days, cleared on
  send) - closing the drawer keeps it.
- **A person's time zone and working hours** (11/13/2026, `person_zone.py`):
  `nexus_employees.time_zone` / `work_start` / `work_end`, set by the person
  under My Profile > Date & Time (`PUT /myhr/profile`); every "what is this
  person's zone" reader prefers the stored zone and infers as before when it
  is blank. `components/LocalTimeHint.jsx` says "It is 9:40 PM for Priya"
  under an assignee outside their hours - a quiet line, never a warning.
  Dark Mode and Theme follow the account (`lib/appearancePrefs.js`, profile
  prefs `appearance`; localStorage still paints first).
- **The installed app** (11/13/2026): the manifest carries four shortcuts
  (`?do=new-task` / `?do=new-ticket` run the bolt's own action after
  sign-in - `lib/appLaunch.js`), the app icon's badge is the bell's Needs
  Action count (`lib/appBadge.js`, no new request), and Share to Nexus (the
  manifest's `share_target`): `public/sw.js` answers the one
  `POST /share-target`, keeps the words and files in the `nexus-share`
  cache and sends the app to `/?share=1`, where `ShareToNexus.jsx` starts a
  ticket, a task or a note through the module's own form. Nothing uploads
  until that form saves; never route a share through the outbox.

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
  buttons. Check every mockup against this list before showing it.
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
  familiar"): 72% of the window, never under 960px or over 1320px, never
  wider than the window less 40px - ONE rule, `RECORD_SHEET_WIDTH` /
  `recordSheetPx` in `tasks/components.jsx`. The task sheet's edge still
  drags and Expand still fills the window.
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
- **Every amount on every Accounting report drills down to its ledger lines
  and on to the source transaction; columns resizable** (Charmi, call of
  10/27/2026, item 17 - asked before and it did not stick, so it is a house
  rule now; no one should have to ask for it on a new report). A figure that
  is posted opens the lines behind it: on Reports through `drill.js`
  (`requestReportDrill` - the General Ledger lines, `LedgerSearch.jsx`), on
  any other screen in the side panel (`LinesPanel.jsx` with `lineQuery` from
  `reportModel.js`; Open in Reports for the full grid). The lines read like
  Intacct's General Ledger (Doc, Memo/Description, Entity, Vendor, Customer,
  Item, Employee, Department, Debit / Credit, running Balance on a
  drill-down, totals) and every line opens its transaction (`EntryDetail`
  `panel`: right-side panel with Open Full). Every report column takes a
  `ColumnResizer` with `useColumnWidths('<table key>')` so each person's
  widths are kept.
  The edge works like Excel, one way everywhere (Neil, 12/16/2026,
  `columnFit.js` the ONE set of rules): double-click fits the contents
  (figures in full; words up to about 50 characters, the longer few end in
  "..."), a second double-click shows every line in full, Shift +
  double-click fits every column, a drag stops before a figure is cut, and
  a width saves by itself - it never makes a view "Unsaved". A table that
  draws its own plain headings gets the same edge from `<EdgeTable>`
  (`columnEdges.jsx`) - never a second resizer. Only a figure that is worked out rather than posted
  (a variance, a percent, a budget, a projection, a computed cash-flow line)
  may stay plain - say which and why in the PR.
- **Accounting reports read one way (Neil, 12/09/2026, the readability pass,
  plan https://claude.ai/artifact/5mGedf6waD69zV1bdma289;
  `components/accounting/ReportsTab.jsx`, `LedgerSearch.jsx`, the "readability
  pass" block at the foot of style.css).** Looks and layout only - never a
  figure. Column headings are Title Case words (never 11px capitals), the sort
  arrow shows on hover or when sorted. The OPEN section row stays under the
  headings and the bottom line (Net Income, a Total) stays at the foot of the
  box; Gross Profit and Operating Income sit in statement order
  (`reportModel.inStatementOrder`), in exports too. A zero is a pale dash that
  still opens its lines. What a report has to say is a NOTE object
  (`reportModel.reportNote`: `text`, an optional `why` opened from a link,
  `warn` for a real warning in the warning color with its icon) drawn as a
  quiet line - never a boxed strip - and a new consumer reads `note.text`, never
  the note as a string. A comparison column is NAMED (`compareNames`: "Nov
  2026, Full Month", "2025 Same Days", "Prior 8 Days"); the dates stay in the
  line under the title. The toolbar is the shared `ControlBar keepWords` with
  Export `trailing`: a button keeps its word and the least used controls move
  into More. Refresh is the one exception (Neil, 12/15/2026: "remove the word
  Refresh and just show the icon"): on a row it is its icon alone, still
  named Refresh for the tooltip and a screen reader, and the More menu, which
  lists words, still says it (`SyncButton`, `.acct-refresh-word`). Sync Now on
  Monthly Recurring Income reads the same way (Neil, 12/15/2026: "Make Sync
  Now icon-only too"); both tooltips lead with the button's name. Flux has no wash and no pill: the review state is a colored word
  and Review / Explanation are pinned right while the box has room for the
  figures beside them (Review alone when it is tight - measured, `data-flux-pin`). The ledger lines
  fold the columns with nothing in the loaded lines (and Account on one
  account's lines) behind ONE line with Show All Columns
  (`foldLineColumns`; never a column being filtered or sorted, never Date,
  Entry or an amount; the export keeps every column) and pin the amounts right
  when the lines are still wider than the box. Kept on purpose: the filter box
  under every heading (10/22), the banding (12/02), Book where each screen has
  it (12/06). Two calls Neil made after it (12/09/2026): "vs
  Prior Period" is the last EQUIVALENT period - ONE rule,
  `reportModel.priorRange`, read by the Income Statement, Flux Analysis and
  Report Builder: the month, quarter or run of days just before, and for a
  year to date (the Year-to-Date period, or typed dates from January 1) the
  same days of the year before, never "the 342 days before". And the 811xx
  accounts (interest, dividends, other income) are Other Income, never
  Operating Expenses: an account's section is the accounting app's
  (`intacct_accounts.section` / `chart_of_accounts.report_section`) and is
  corrected THERE - never re-sectioned in a Nexus screen.
- **Accounting reports can be read as a Flow (Neil, 12/10/2026,
  `components/accounting/flowModel.js`, `FlowView.jsx`):** the Income
  Statement, the Statement of Cash Flows and Spend by Vendor carry a Table /
  Flow switch in the report's title line (kept in the config as `chart`, so a
  memorized report opens the way it was saved; it never re-reads the ledger).
  The Flow is a Sankey drawn from the report's OWN rows, one amount column at
  a time (the Total unless another is picked) - never a second read or a
  second calculation of a statement. Every node and band carries its row and
  opens the same lines its figure opens in the table; the picture carries names and
  short amounts only, and the account number, the exact figure and its share
  show on hover or focus (Neil, 12/10/2026); a grouped node ("12
  More Accounts") opens nothing and says to read the table. Amounts on the
  other side of an account are Offsets so every band reads one way; an income
  statement whose steps go below zero is drawn as what came in and what it
  paid for, and says so. A report that is a list of balances (Balance Sheet,
  Trial Balance, ledgers) stays a table - a new Flow is one
  builder in `flowModel.js` and one `FLOW_REPORTS` entry. Exports stay the
  table. Colors are the `.acct-flow` tokens (the underwriting kit's checked
  steps); no box, no tiles.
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
- **The left navigation moves one way (Neil, 11/01/2026):** the strength
  is a setting - the company default under Settings > Branding > Brand Color
  (`navMotion` on the branding config), a person's own under My Profile >
  Appearance (profile prefs `nav.motion`) - resolved by `lib/railMotion.js`
  (reduced motion is always Off) and written to `<html data-rail-motion>` +
  `--rail-lift`. `Sidebar.jsx` owns only the two pills (translateY) and the
  `is-opening` / `is-pop` beats; every visual is the "Rail motion" block in
  style.css: transform and opacity only, `--ease-spring` on the icon lift
  (on the way up only - it settles back ease-out) and the one-time pop (on
  the glyph inside `.nav-ico`, so it composes with the lift) alone - the
  pills, the flyout, the count bump, the cascade and the chevron ease out -
  Bold capped at 1.26, cascade 14ms a row,
  nothing loops, nothing on touch, the phone drawer untouched, the folded
  rail never peeks. The sidebar tooltip (`NavTip`) is the light flyout card.
  It folds when you click outside it - except in the top header (a header
  click folding it re-measured the tabs and ate the first click on More) -
  unless the person keeps it open: the pin at the end of the open rail's top
  row, the same setting as My Profile > Appearance > Sidebar (Neil,
  11/12/2026: "keep auto-fold, but fix it"). Keyboard users get Skip to
  Content (`.nx-skip-link` -> `#nx-main`) as the first Tab stop, and the
  bell's closed panel is `inert` (`NotificationBell.jsx`). The bell's panel is 620px (Neil, 11/13/2026) and
  shows ONE scroll bar: while it is open the page's own bar and html's
  stable gutter are taken off and the body is padded by the same width, so
  nothing behind it moves.
  The phone menu (`MobileMenu.jsx`) opens on ONE row - the Nexus N and
  "Nexus" (tap = Dashboard) on the left and the close button on the right
  (Neil, 12/02/2026: "isn't showing Nexus at the top or the logo", reversing
  his 11/13/2026 "no N tile or wordmark") - then the web's own time clock
  under it (`SidebarClock`, the same component as the computer's sidebar,
  never a phone copy or the old chip; Neil, 11/13/2026), then the modules: no
  photo, name, job title or tier mark (Neil, 11/13/2026: "Not adding any
  value just adding bloat"); the header's photo is the way to the profile.
  The N is sized to the icons under it, never larger (Neil, 12/02/2026:
  "shrink the size of the icon ... more symmetrically appropriate"): 24px on
  the rail and 26px in the phone menu, so its drawn width is the module
  icons' width, centered on their column, with "Nexus" starting where the
  module names start (`.sidebar .dk-mark`, `.mobile-menu-brand` in style.css).
- **Quick Actions is the bolt (Neil, 11/12/2026, mock
  https://claude.ai/artifact/KKVpfc4ZqEjyaTUF3DDoDj):** the green bolt in
  the top header (where the "+" Create menu was, Oct 29 2026) starts things
  from any screen, in two steps: the top row is four icons, one tap each -
  New Task, New Ticket, New Note, New Board, in that order (Neil) - then one
  row per group, and a group row slides to its own list (New, Request,
  Send) with a line back. Every row STARTS something that is yours (a thing
  you make, ask for or send) through the module's own create flow; a place
  to go is the left menu's and search's job, and the punch stays on the
  left menu's clock - never a row here. The list, the one visibility rule
  and the layout are `lib/quickCreate.js` (a group of one shows as that
  action; a group the top row already covers is left out; a person who
  cannot use one of the four gets the next action they can); the button and
  menu are `components/QuickCreate.jsx`. A new action = one `ACTIONS` row
  whose `go` / `compose` / `run` opens the module's own form - never a form
  in the header, never a third step, never a second quick menu.
  Scan a Tag (Neil, 12/11/2026: "a great addition to the quick actions",
  never a tile in the phone's top bar) is the one row with no group, first
  under the four icons, where a camera is (every phone; a computer with
  one): it opens Item Management's ONE scanner in place - an item's tag
  opens the item, a site or equipment tag its Report a Problem sheet. The Dashboard's
  Quick Actions widget is RETIRED (Neil, 11/13/2026): `quick-actions` stays in
  `widgets.jsx` (hidden, retired) so saved boards load - never bring it back. The bolt is
  green, never yellow or orange (Live accent): `icons/BoltIcon.jsx`, the
  two-block shape FITTED to the pixels of Neil's reference - corners and each
  corner's rounding solved until the outlines overlap 97.5%: its tight waist,
  its lean - then every corner's rounding halved (Neil, 11/13/2026), never
  redrawn by eye; a THIN 3D OBJECT - stacked slices make solid side walls
  joined to the face at every corner, never a flat copy behind it like a
  shadow - with ONE solid green on the face, no gradient (Neil, 11/13/2026:
  "remove the gradient and keep the slab styling"). It sits on the SAME
  plain tile as the bell and Help - no edge, no shadow, no tile of its own
  ("it feels a bit out of place compared to the other icons") - and only a
  faint green on hover / open marks it. On a phone the menu is a
  sheet measured from the header itself, never `position: fixed` (the
  production CSS drops the header's unprefixed backdrop-filter, so "fixed"
  lands below the screen in Chrome). Still off on purpose (Neil, Oct 29
  2026): 1:1s, Ask HR, Passwords, Send for Signature, Workflows.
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
- **Passwords is a Dashboard tab and ONE list (Neil, 11/18/2026, plan
  https://claude.ai/artifact/3vdxK7zcuFPeiKkVvKc1xu; `frontend/src/credvault/`):**
  the module that was Credentials (Credential Vault before 10/28/2026) left
  the left menu and is the Dashboard's last tab - Home, Approvals, Notes,
  Links, Passwords. The stored grant, the view id and every server name stay
  `credvault` / `vault_*`; the address reads /passwords and /credentials,
  /credvault and every bell still land (`lib/routes.js passwordsSub`). The tab
  shows only for administrators and holders of the grant, which is still
  given on purpose and never part of a default bundle (Neil, Oct 14 2026).
  The screen is a search box, one sentence and one row per login
  (`LoginList.jsx`): search IS the filter (every word typed is looked for
  across name, username, site, department, location, company, type, tier,
  owner and state - the exceptions are Department and Company, below); the sentence IS the menu
  (its phrases are the old collections; a phrase at zero is not shown); one
  button a row (Open, or Copy with no site; User / Password / Code on hover,
  and always on a touch screen); a state is words on the row's own line; a
  login opens as a sheet from the right, never a side pane; Personal is a
  locked section of the same list, never a tab, reached by the sentence's
  last phrase, Personal Vault (Pranshu, 12/03/2026: it was a fold at the
  list's foot nobody found) - pressing it shows that section alone and
  asks to unlock at once.
  Activity, Trash, Export for an Audit (who can open what, health by
  department, what rotates next - the old Overview's numbers), Select
  Several and the sorts are under "..."; never bring back tabs, stat tiles
  or the on-screen health table. A request for a login is decided in
  Dashboard > Approvals - Approve asks for the vault's code there
  (`lib/approvalActions.js` PREFLIGHT, `credvault/vaultCode.jsx`); the vault
  has no Approvals tab. Two things follow the module to its new home and
  must keep doing so: an outside guest has no Dashboard, so for a guest the
  `credvault` view still renders by itself with its own Requests sheet
  (`views/CredentialVault.jsx`, the NAV item's `dashTab`); and Build Mode
  captures nothing on the tab (`dev_notes._blocked`, `BuildModeApp`). People
  see "Passwords" for the place and "login" for one entry - never
  "Credentials" or "vault" in new copy (the Personal Vault keeps its name).
  Security rules from the 12/01/2026 pass (Neil): Passwords refuses Act As
  (`credvault._not_acting`, and the Approvals source lists nothing under it) -
  a person's logins are their own; every Personal route, the list included,
  is behind the unlock; Approve asks for the same code and step-up as Share;
  the words for a request's length come from the server (`duration_label`),
  never the requester; every code we send is counted atomically per try and
  capped at 10 an hour; a code never rides in a bell (bells are phone
  pushes); a guest from outside the company lists only the logins open to
  them; every copied secret goes through the screen's `clip()` (wiped after
  30 seconds, retried when Nexus gets the focus back).
  **Department stands on the first line** (Neil, 12/18/2026: "make the UI easy
  to filter the departments at the top it's weird to hide it all in the ..."):
  one Department picker after the search box (`LoginList.jsx` `data-dept-pick`,
  `vaultModel.deptCounts`), every department in sight with its count, the SAME
  pick as a department offered under the search; not on Personal or the Trash,
  not with one department. Company stands beside it only while the logins in
  sight are at two or more companies (`data-company-pick`,
  `vaultModel.companyCounts`; a login open to every company counts in each),
  and the two picks hold together (`picksOf` / `withPick`: one pick per kind).
  These two are the only pickers - never add another. The list OPENS on the
  person's own department when they can open a login in it, else All
  Departments; Administrators and Super Administrators open on All; the last
  pick in this browser wins (`vaultModel.defaultDept`, kept per person under
  `nexus:vault-dept`); a link to a login or a phrase leaves the list whole; a
  search inside a pick says how many more are elsewhere, with Show All.
  **Ankush's feedback (12/08/2026, built inside the rules above - no filter
  dropdown, no rail, no tiles):** search stays the one filter, and while you
  type it offers the departments, companies, owners, locations, types and
  tiers that match with their counts; a pick narrows to EXACTLY that value
  and is named beside the sentence with Clear (`vaultModel.suggestFacets` /
  `inFacet`; sorted by Department the list is one titled group per
  department, and a heading does the same pick). The register names the
  Company when more than one is in sight. A tick box on every row a person
  may edit (hover or focus on a computer; "..." > Select Several on a touch
  screen) brings a bar fixed to the bottom of the window - Edit and Move to
  Trash. Edit is `BulkEdit.jsx` > `POST /credvault/credentials/bulk-update`:
  every field starts as "Leave As It Is", Company / Department REPLACE each
  login's company and department rows (people and Access Groups stay), and
  every login goes through the single edit's own `_apply_update` - never a
  second edit path. `+ New` says Company Login / Personal Login with
  "password" in each line, and the add form asks for six things (Name,
  Username, Password, Link, Company, Department) with the rest under More
  Options. **Own department only** (`credvault._dept_reach`): an
  Administrator, a Super Administrator and a Full grant file a login under
  any department; everyone else only under their own or one they head - an
  edit keeps what the login already has. A department is read by NAME (Neil,
  12/18/2026): the same department at any company that has one, inside the
  caller's company scope, is theirs too (Priyanka, GGCon > Accounting, files
  Greens Global logins under Greens Global > Accounting), and a company row is never a
  restricted person's to add. The department head's code still applies on
  top. **The audit export sends itself** (`vault_monthly.py`,
  `credvault.monthly_audit`, switch `credvault_monthly`): on the first daily
  run of a month, everyone who manages Passwords gets last month's file by
  email and a bell with the counts (added, changed, moved to the trash,
  deleted) - one file per company wall, never a Personal Vault row, never a
  password; a month is the company's own Pacific month; the mark
  (`vault_monthly_audit`) moves BEFORE anything is sent, so a crash loses a
  month's mail rather than sending it twice. `GET /credvault/summary` is the
  same counts for Activity and the manual export's Summary sheet.
  **The Personal Vault is encrypted in the browser** (Neil, 12/01/2026: "Yes,
  with a recovery key"; `credvault/personalCrypto.js`, WebCrypto only): a
  random AES-GCM vault key per person, wrapped by the Personal Vault password
  and by a one-time recovery key (PBKDF2-SHA256, 600,000 rounds, each split by
  HKDF into the wrapping key and a separate VERIFIER - the server checks only
  the verifier, stored hashed, and hands out the password-wrapped key after
  it matches). Each entry is ONE blob of the whole entry; the server stores
  salts, wrapped keys and blobs (`vault_personal_auth.vault_keys` /
  `recovery_hash`, `vault_personal_credentials.blob`) and can read none of it.
  The recovery key is shown once and nothing saves until "I saved my recovery
  key" is ticked. Forgot the password: the recovery key re-wraps the same key
  under a new password; without it, after the SMS / email code, the person can
  only START OVER (hold to confirm) - every entry deleted. Nobody, a Super
  Administrator included, can read or recover it. An entry still under the old
  server key converts on the person's first unlock (`GET` / `POST
  /credvault/personal/convert`, all or nothing, ids kept). The key lives in
  memory only (never local / session storage or IndexedDB) and is forgotten
  on lock. Never add a server-side decrypt path for a converted entry, never
  send the password or the wrapping key to the server, never log a blob, key,
  salt or verifier.
  **Passkey unlock** (12/03/2026, Pranshu): a passkey's WebAuthn PRF output
  takes the place of PBKDF2 - HKDF splits it into a wrapping key and a
  verifier exactly like the password, and the SAME vault key is wrapped once
  more per passkey (`vault_personal_auth.passkeys`: id, PRF salt, wrapped
  key, verifier hash). The server hands that wrapped key out only after its
  verifier matches and never checks a WebAuthn signature (the verifier IS the
  proof). Adding one needs the PASSWORD's verifier too, so a stolen session
  cannot plant one; a new vault (start over) and a new password through the
  recovery key both empty the list (a passkey planted by whoever knew the old
  password must not outlive the reset). Offered once per browser after a password unlock (the
  raw key bytes are wiped right after); Personal > Passkeys lists, adds and
  removes. Never an OTP unlock - a code cannot open a vault the server
  cannot read.
- **The Act As bar (Neil, 12/02/2026, `components/ActAsBar.jsx`):** while
  acting as someone, a solid orange bar (`--wk-live-bar`, cobalt for an
  orange / red brand) is FIXED across the very top of the window on every
  screen - above the left menu, the header and the New in Nexus bar, PDF
  Tools included: "Acting As", the person, "everything you do is recorded as
  <first name>'s", the end time, Switch Person and ONE white Exit Act As
  button, no close button. Switch Person opens the profile menu's own Act As
  finder (`ActAsFinder switching`): the list and the new session are asked
  for as the REAL person (`api.*AsSelf`, no session header - the server
  refuses a start from inside a session), the new session starts BEFORE the
  old one ends (RoleContext `switchActAs`), so a refusal changes nothing.
  The browser tab reads "Acting As <name> - ...". Its height is
  `--nx-actas-h`, the news bar's `--nx-news-h`, and style.css adds the two
  into `--nx-announce-h`, which everything under them follows - never set
  `--nx-announce-h` directly, and never move Act As back under the header.
  The yellow priority notice (`components/PriorityBar.jsx`) stands in the
  page, not over it: it writes its own measured height to `--nx-notice-h`
  and `.viewport-flush` takes that off too (12/05/2026: with a notice up,
  Tickets and Tasks ran 54px past the window and a ticket's reply box in
  the side pane was cut off).
  On a computer it hangs from the header (Neil, 12/14/2026: "should feel
  more integrated below the top navigation bar"): one flush strip, square
  corners, no shadow, one hairline under it, its icon under the module's
  name and its X under the profile button (`.nx-pn-bar.is-desk`); Open is
  its one solid button, Show All and Clear All quiet words - never a
  rounded card against the header's line again. The phone keeps its banner.
  The red Location Is Off bar (`LocationNoticeBar.jsx`) hangs the same way
  (Turn On solid, Skip a quiet word) and the Nexus Status line lines up under
  them (`.nx-hdr-strip`, the same `--nx-pn-pad`) - the bars under the header
  share one left edge (Neil, 12/14/2026). Phones keep their own. The red
  bar's colors are the `--ln-*` tokens beside `--pn-*` (deep red in Dark
  Mode, as the yellow turns deep amber) - never a fixed color in the bar.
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
- **Full Screen (Neil, 10/31/2026):** a working surface that needs room
  (the workflow builder, Operations) takes `components/FullScreenButton.jsx`
  - `useFullScreen('<module>')` folds the left navigation away and trims the
  page margins (`html.nx-fullscreen` in style.css), remembered per module in
  this browser, computers only. The header stays (it carries the module's
  tabs). Give another module the same button, never a second mode. The choice
  follows the ACCOUNT (Neil, 12/14/2026): profile prefs table `view-size`, one
  true / false per module, which `routers/task_prefs.py` keeps for that table
  alone (`_clean_switches`; 12/16/2026 - it used to drop every one, so a
  choice lived only in the browser it was made in). A new per-person choice
  that is not a column arrangement uses a name the route already knows
  (`view`, `layout`, `data`) or gets its line in `task_prefs.SCREEN_NAMES` -
  any other name is dropped, with a line in the server's log.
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
- **Marketing (Neil, 12/02/2026, plan https://claude.ai/artifact/2YT3fzsgEPRKKoK2Uk4sq6):**
  there is no SEO Research tab (its old address lands on the default tab -
  `tabForSub`); Leads is Cubby's leads, read-only (Sagar, 12/03/2026,
  `marketing_leads.py`, `leads/LeadsPage.jsx`) - never sample leads. Production never shows a sample figure:
  samples appear only where `SHOW_SAMPLES` (`marketing/shared/samples.js`:
  dev and local) is true, and production shows "Connect Google" or a plain
  state instead. There is no Marketing bell: budget alerts are main-bell rows
  made server-side after the Google Ads sync, one per month, updated in place.
  "Findings" (the Marketing Analyst before) live on Insights only - rules in
  `insights/insightEngine.js` over CONNECTED sources only (Cubby, Google Ads,
  Business Profile), never a sample input and never AI wording; the lead
  rules compare this month so far with the same days of last month
  (`useLeadSummary`, `GET /marketing/insights/summary`) and stale Cubby
  leads (still New after 3+ days) are a Finding, never a bell; the line
  under the title says the period and properties they cover. "+ New" in the
  module header (`<ModuleActions>`, `shared/MarketingTabBar.jsx` `newItems`)
  holds create actions only - never Set Budget, Edit Campaign or a "Quick
  Actions" list. The 11/17 look applies: sentences, not tiles; `.mktg-card`
  is a top hairline, never a box.

- **Google reviews from a person's own Claude or ChatGPT (Neil, 12/22/2026,
  `backend/nexus_mcp_marketing.py`, `docs/Nexus-MCP.md` "Google Reviews", plan
  https://claude.ai/artifact/X6kgu7zb5dTixzUfJWzDBh).** An assistant has
  EXACTLY its person's Nexus access (Neil: "only same access that they would
  have in nexus"): the Marketing grant and `marketing_reach`, asked at every
  call - never an assistant-only setting or a second rule. A reply is previewed,
  confirmed with a one-use code, and stopped when the review changed on Google
  meanwhile; several at once are 10 at most, 3 stars and up. No AI mark on
  Google; Nexus says "using Claude" (`replied_via`). ChatGPT has the same
  access as Claude (Visesh, 12/23/2026; Marketing only before) - never a list of its own. Leads, posts, photos, the listing
  and ad changes are not on the MCP.

- **The schedule, approvals and Operations from a person's own Claude or
  ChatGPT (Neil, 12/24/2026: "control shifts and other aspects through Claude
  or ChatGPT"; "harness it so people don't abuse it even accidentally";
  `docs/Nexus-MCP.md` "The Harness", `test_nexus_mcp_areas.py`).** The person's
  own access, by the module's own route functions, asked at every call - never
  a second rule. Every limit is in ONE file, `backend/nexus_mcp_areas.py`,
  counted apart from the 100 a day for everything else; an area is turned off
  for everyone with `NEXUS_MCP_AREAS_OFF`. SCHEDULE (`nexus_mcp_schedule.py`):
  a change is a DRAFT nobody is told about; only `schedule_share`, a day note
  and a confirm reminder reach people, each after a preview and a one-use code
  that stops when the schedule changed meanwhile. Never a day that has passed,
  Save Without Sharing, Clear Week, shift types, teams, settings, weather
  calls, swaps, labor cost, pay or punches. APPROVALS
  (`nexus_mcp_approvals.py`): `approvals_waiting` reads
  `approvals_inbox.collect` and names time off, shift, task, ticket and
  equipment asks - every other kind is a count. `decide_time_off` is the ONE
  decision, one request at a time; a confidential request, protected leave,
  HR's second approval and every other approval are decided in Nexus.
  OPERATIONS (`nexus_mcp_operations.py`): `facility_numbers`, read only, counts
  and percents - never a tenant, a dollar figure or a write to Cubby. Why
  somebody else is off, and an employee's time off note, never leave Nexus.
  Another tool, decision or limit is Neil's call.

- **More of Nexus from a person's own Claude or ChatGPT (Neil, 12/25-26/2026:
  "Everything except draft a knowledge base seems good to do now - build it all
  together and do properties as well"; `docs/Nexus-MCP.md` "What Real Use
  Showed" and the sections after The Harness).** The person's own access by the
  module's own rule, asked at every call - never a second rule. PROPERTIES
  (`nexus_mcp_assets.py`), CONSTRUCTION jobs (`nexus_mcp_construction.py`) and
  the FILES on a task or ticket (`nexus_mcp_files.py`) are read only, each
  behind an allow-list of fields: never a dollar figure, a file link, a code or
  account number, a vendor's contact details, and never a file from a ticket's
  internal note. EVERYDAY reads (`nexus_mcp_everyday.py`): My Day, who is in
  (never why somebody is away), Nexus Status, the person's notes. A person may
  ask for THEIR OWN time off (`nexus_mcp_timeoff.py`, the form's own route, a
  preview and a code; protected and confidential leave stay in Nexus). Tasks
  take subtasks, a description and a start date; a ticket is filed with its
  team, topic and property from the form's own choices; pictures go on a task
  comment or a ticket. A confirm code lives 30 minutes; `my_work` is the whole
  of My Work as titles and due dates, a document to sign only a count;
  connecting Claude or ChatGPT again ends that person's older connection;
  `assistant_usage` is for Super Administrators. Ready-made commands
  (`nexus_mcp_prompts.py`) are words, no access. Not built on purpose:
  drafting a Knowledge Base page, announcements, status posts, kudos, reading
  Teams. Another tool, decision or limit is Neil's call.

- **Asking the data from a person's own Claude or ChatGPT (Neil, 12/26/2026:
  "ready to start adding accounting and ops reports where we can start asking
  the data"; "Any information that comes out should provide the sources to the
  mcp so we can back validate any mess ups"; `docs/Nexus-MCP.md` from
  "Accounting Reports" to "Deeper Task and Ticket Edits").** EVERY ANSWER
  CARRIES ITS SOURCE (`backend/nexus_mcp_source.py`): the place in Nexus that
  shows the same thing, when it was read, and for a figure the companies,
  period, book and system behind it; a row carries its record's code and
  address. A new tool returns one - never a figure with nothing behind it.
  ACCOUNTING REPORTS (`nexus_mcp_accounting.py`) are read only, for people with
  the Accounting grant, through `routers/accounting.py`'s own route functions
  and entity access, with their own off switch (`NEXUS_MCP_AREAS_OFF=accounting`):
  the statements, cash, spend by vendor, an account's ledger lines and one
  entry. Pay stays out at line level (the payroll journal, and a line booked
  to a person on ANY journal; the ledger's own sums for a result are never
  given, since a hidden line would be the difference); an entity that is a
  PERSON is left out of every read; a member's capital account (300xx / 310xx
  / 320xx) leaves as one line a kind; nothing writes to the books; never
  Employee Compensation, loans, tax returns, PFS, leasing tenants or investor
  books. Opening any of these wider is Neil's call.
  OPERATIONS REPORTS (`nexus_mcp_ops_reports.py`) give dollars at the facility
  and unit-type level (rent roll, revenue, past due by bucket, rates,
  rent increases, move-ins and move-outs) behind `ops_access.reach` - never a
  tenant, never a write to Cubby. ONE SEARCH (`nexus_mcp_records.py`,
  `search_nexus` over `record_kinds`, each kind by its own module's search)
  and VENDORS (`vendor_book.may_pick`; contact details only with the Accounting
  grant; never bank, tax id or a dollar figure). NEXUS SIGN status, What's New
  and announcements (`nexus_mcp_company.py`): HR documents (by kind, or ABOUT
  an employee or candidate, whatever door sent them), Time Sheets and reviews
  are counted, never named; nothing is sent or signed, and a read never runs
  the screen's expiry or records a view. A person's own
  ITEMS, purchase requests and reimbursements (`nexus_mcp_requests.py`);
  `request_purchase` is the Workday form's own route behind a preview and a
  code. Tasks take a move, a section and a checklist; a ticket its priority,
  status and resolution by the ticket screen's own rules. Another tool,
  decision or limit is Neil's call.

- **The Nexus Map (Neil, 12/09/2026, plan
  https://claude.ai/artifact/UzreP78WktssPAv7TMBEv3; `frontend/scripts/nexus-map/`,
  `frontend/src/nexusMap/`).** What's New > Map is a picture of THIS copy of
  Nexus that draws itself: every build reads the code (`read.mjs`: the screens
  `App.jsx` routes to, who imports what, the addresses in `api.js`, the
  server's routes, tables and Automations jobs - rules, NO AI) and writes
  `/nexus-map.json` (`plugin.mjs`, in `vite.config.js`), so dev redraws on
  every merge, production on every release and a pull request's preview shows
  its own. The screen joins that file with the left menu (`Sidebar` NAV - the
  map's names and headings are the menu's), What's New's place list
  (`lib/changelogPlaces.js`) and the updates the page already holds (Changed
  Lately) - never a second sitemap, never a hand-kept drawing, never a stored
  coordinate (`layout.js` works every place out from the width). The file is
  PUBLIC (it ships with the site): module keys, counts, plain names of outside
  systems and Automations job labels only - never a table name, a server
  address or a server file name (`reader.test.js` fails one). Kept by hand,
  and only these: one plain sentence per module (`nexusMap/about.js` - a new
  left-menu module with none fails the test, so it gets its sentence in the
  PR that adds it) and the reader's small tables (`config.mjs`: which folder
  or server file family is whose, which view folds into which module, the
  outside systems and where the code reaches them, `JOB_HOMES`). A reader that
  throws never fails a build (the tab says the map is not here). Not for an
  outside guest (it names every module). Open <Module> shows only for someone
  the left menu would let in. The 11/17 look: a circle, a name and one quiet
  line; hairlines under headings; a dimmed node is dimmed by COLOR, never
  opacity (it must still hide the lines behind it).
  Three more, each Neil's call (12/09/2026: "Add open pull requests to the
  map / Server side detail for IT / And a map note posted on each pull").
  **Being Built** is a third view beside Connections and Changed Lately: the
  modules with a pull request open on GitHub, in the live accent (work in
  progress), each row a link to the pull request. `GET /nexus-map/pulls`
  (`backend/nexus_map.py`) reads GitHub with the token What's New already
  uses (`changelog_prs`) - never a second token or setting - one list call
  every two minutes per worker and a pull request's files once per head
  commit; no token = `enabled: false` and the view is simply not offered,
  never an error. For everyone inside the company (titles, author names, the
  link), never an outside guest, never an email address. **Under the Hood**
  is the IT team's section on a picked module or outside system: its server
  files and their routes, tables, jobs, screen folders and the evidence
  behind each line. It is the reader's PRIVATE output
  (`scripts/nexus-map/detail.mjs`), written into the server's own package
  by both API deploy workflows (`backend/nexus_map_detail.json`, gitignored,
  `continue-on-error` - a reader that throws never fails a deploy) and
  handed out by `GET /nexus-map/detail` only to an Administrator and above
  or a Build Mode grant holder (`nexus_map.may_see_detail`). The public file
  still never carries any of it, and it is never committed. A server shipped
  without the file shows no section. **The map note** is ONE comment on each
  pull request into `dev` or `main` (`.github/workflows/nexus-map-note.yml`,
  `scripts/nexus-map/note.mjs`): the modules the pull request touches and
  what would change on the map (a module, a connection, an outside system,
  routes, kinds of records, jobs), rewritten in place on every push and found
  by its `<!-- nexus-map-note -->` mark. It is a note, never a required
  check, and its token is given only to the posting step. Which module a
  FILE belongs to is ONE rule in two languages - `scripts/nexus-map/homes.mjs`
  `homeOf` and `nexus_map.home_of` - and both run
  `backend/nexus_map_home_cases.json`: change the rule, add the case, change
  both. The reader's tables stay in `config.mjs`; the server never keeps a
  copy of them (it reads the `homes` table out of the detail file).
  **Round 2 (Neil, 12/09/2026: "Build it", plan
  https://claude.ai/artifact/8VAedKnexrTivHk6dUpdcZ, PR #1411) - for people
  who are not engineers.** It supersedes the three views above: Changed
  Lately and Being Built are ONE view, **Changes** (`show=changes`; the old
  words still land on it) - being built (open pull requests, the live
  accent), testing (merged to `dev`, not on `main`: `testing` on `GET
  /nexus-map/pulls`, from GitHub's compare in the same two-minute read, a
  merged pull request's files asked once; without it, the updates still on
  the dev site) and live (updates in production, by `stageOf`), with one
  strip of the three counts. Testing is a dashed ring in the brand color and
  live a filled one - orange stays "being built" only, and copy never names
  the brand color. The top sentence is words (modules, pages, one server and
  one database, the outside systems most used); routes, records, lines and
  tests live in Behind It and How to Read This Map's foot. A tie keeps its
  DIRECTION: the reader writes `ab` / `ba` on each link (`HOW_ORDER`: what a
  gets from b), the panel says **Gets From** / **Gives To** in the words of
  what the giving module keeps (`about.js KEEPS`, one phrase per module,
  enforced by `reader.test.js` like `ABOUT`), and a picked module draws its
  six strongest flows each way with arrowheads (`LINES_EACH_WAY`). At rest
  one sentence says what most of Nexus leans on (`leansOn`, flows weighed);
  what is DRAWN at rest is the 12/16/2026 rule below (it replaces "nothing
  is drawn at rest"). An update made from a change is
  stamped when What's New publishes it (`nexus_map.stamp` in
  `generate_changelog_from_commits`): `mapModules` (its files through
  `home_of`, no extra GitHub call) and `mapChanges` (the map note's own
  lines, read back from the hidden `<!-- nexus-map-data {...} -->` line
  `note.mjs` ends the comment with - keep the two in step);
  `backfill_updates` stamps 10 older ones (last 90 days) a run, and a map
  that cannot be read never stops a publish. Every update has **See on the
  Map** (`?tab=map&update=<id>`: its modules lit, at most four that lean on
  each outlined) and "On the Map: ..." lines; the panel lists **How the Map
  Changed**. **Follow <Module>** saves `map:<key>` among What's New's
  follows (`changelog_reach._matches` matches it against `mapModules`).
  Every term is explained where it appears (`Term.jsx` over `about.js
  GLOSSARY`, placed on the page so a panel cannot cut it off); the map has a
  List view (`MapList.jsx`, `as=list`; a phone opens on it); a module's tabs
  open from its Pages; and **Take the Tour** is a LOCAL tour
  (`nexusMap/tour.js`, offered once a browser) run by What's New's
  `TourHost`, which takes a whole tour in the event and records nothing for
  one marked `local`.
  **The wheel (Neil, 12/16/2026: "still gimmicky and not graphically sexy.
  Let's get it really good and clear"; he approved the pictures).** On a
  computer (760px of map and up) the map is a WHEEL (`layout.js layoutWheel`,
  `wheelCurve`): the left menu's groups down two arcs with names on the
  outside, Under Every Module as a short list in the middle, the outside
  systems in rows beneath - still worked out from the width alone. A tie is
  a curve INSIDE the wheel, so no line runs through a name. At rest every
  module tie is drawn FAINT with no arrowhead (`.nxmap-line.is-rest`); a pick
  or hover draws that module's flows strong, with arrowheads, as before. The
  map has the whole width: the side panel is there only for a picked module
  or when How to Read This Map (the legend line under the map) is pressed,
  and on a computer that panel is the guide alone. What is changing (Being
  Built Now, Testing on the Dev Site, How the Map Changed, Changed Lately)
  is listed UNDER the map in Changes (`MapPanel.jsx ChangeLists`), never in
  Connections. The tools are the first line under the tabs, ending in the
  module's buttons. A phone keeps its columns, List view and sheet.
- **What's New is in the top bar (Neil, 12/16/2026: "What's new doesn't have
  it's navigation in the top navigation bar"; "Give this UI and UX a full
  pass"; `tasks/ChangelogView.jsx`).** On a computer the header carries the
  tabs - Latest, Timeline, Map, Status, and for those who manage updates
  Manage LAST with the waiting count as a plain number (it replaces Pranshu's
  10/16/2026 "Manage is a button", which a phone keeps) - and the page never
  repeats "What's New". Every tab's first line ends in Follow and ONE "+ New"
  (Update, Feature Request, Incident, Known Issue, Planned Window - each row
  only for someone who may make it; a reader gets New Feature Request);
  Status has no "+ New" of its own. LATEST is a front page
  (`LatestRegister`), not cards: the week in one sentence whose phrases
  narrow the list ("12 updates this week - 7 bug fixes, 3 new features"),
  then - set apart from the sentence, beside the module's buttons - ONE Show
  switch: All Updates, For You, and "2 New" (since your last visit) when
  there is any (Neil, 12/16/2026: "easy to get lost as they just follow the
  text"). A choice between ways to see the list is drawn as a control (`Seg`,
  the Tasks module's segmented switch), never as words running on from the
  line; Group by is the same switch, and what the list is narrowed to is
  named beside the list's title, each with its own way out. Then The Week's
  Biggest Changes (three at most, by rule - `headlinesOf`: new features
  first, then the most files changed, never a copy to production), then
  Every Update. Neil's second pass (12/16/2026: "it should say who the
  developer was", "put the PR number on it", "it should start with what the
  change is", then "too busy ... simplicity and clarity"): ONE UPDATE IS ONE
  ROW that STARTS with its kind (`KindWord`) - the kind is the only color on
  the row - then the title and one line of what it is, then where it landed,
  who built it (`Builders`) and the PR number (opens GitHub), each one quiet
  line. Never bring back on a row: the change list, "Also <modules>", the
  time, a column headings row, bars in the side lists. The list is cut by
  Day (the default), Kind, Place or Developer (`sectionsOf`, kept in this
  browser); a group of 9 or more opens on 6 with Show N More. The page reads
  as parts: a part's name is large with a wide gap over it, a day sits over
  a darker rule, rows are parted by the faintest line, and the side column
  stands behind a line of its own. Beside the list (under it when there is
  no room): Last 14 Days (a small column chart whose days jump to that day),
  Who Built It (a name narrows the list to theirs), Where the Work Went (a
  place narrows the list) and Coming Next (the Map's open pull requests into
  `dev`, never for a guest) - each a name and a number. A row says in WORDS
  what a card said with chips (Breaking Change, an issue's state, Going
  Away, the version, "Action Required: ..." in red) and opens the update,
  where the change list, reactions and comments live. WHO BUILT IT IS PEOPLE
  ONLY (Neil, 12/16/2026: "People only ... everyone uses Claude"): the
  assistant GitHub lists as a co-author is never a developer on an update -
  ONE rule on the server, `changelog_prs.people_only` (when an update is
  drafted and whenever one is read), so Latest, the Timeline and the opened
  update all say the same. WHERE an update landed is `placeOf`; when its
  words name no place it is the module most of its files are in
  (`mapModules`), and only then Across Nexus (Neil, 12/16/2026). Timeline is one filter line with the
  rest under More Filters and one count ("3 of 5 updates"). Manage's
  numbers are one sentence, never tiles. STATUS keeps every module's row
  with its 90-day marks - Neil, 12/16/2026: "the graphical UI looks better
  and more professional" - never fold the quiet modules away. Phones keep
  their cards and their own header (a follow-up). Tests that need the phone
  layout call `changelogTestWindow.onPhone()`.
- **Dev is told apart, and the release stays on GitHub (Neil, 12/21/2026,
  `components/DevBar.jsx`, `lib/devTab.js`, `release/ReleaseTab.jsx`,
  `release_readiness.py`).** On the dev site only (the SERVER says,
  `lib/devSite.js`): the blue Development Environment bar - never a close
  button (Neil) - with the updates not in production, the alerts dev held back
  in the last 7 days (Administrators) and Open in Production (a phone gets one
  thin line - Neil: "I don't want it so big" - whose name opens the same facts,
  `components/DevSheet.jsx`); and the browser
  tab reads "DEV · Nexus" with a blue icon. How many updates are on `dev` and
  not on `main` is ONE count, `testingTotal` on `GET /nexus-map/pulls` - the
  bar, What's New > Latest (Coming Next) and Release read it, never a second
  one. What's New > Release (Super Administrators, `GET /whats-new/release`)
  says whether dev is ready: the checks on dev, production fixes missing from
  dev, new database tables, what is waiting and who built it. It READS only: a
  part GitHub would not answer is named and is never "ready". A person merges
  the release on GitHub - never add a "sync to production" button, a merge to
  `main` or a token that can write to it (the dev site is the thing being
  tested), and never a copy of production into dev on demand (it would wipe
  testing under way).
- **What's New > Builders (Neil, 12/16/2026: "Administrators", "its own" tab,
  keep Written With Claude; `builders/BuildersTab.jsx`,
  `routers/builders.py`).** Who built Nexus: share of the code in Nexus
  today (git blame), lines added, commits and pull requests (All Time / 90 /
  30 days), Written With Claude, the last 12 weeks and who built each module.
  Its own tab before Manage, for Administrators and Super Administrators only
  (`GET /whats-new/builders`, a 403 for anyone else, never a guest). Counted
  by both API deploys (`frontend/scripts/builders/count.mjs`, full history,
  the pull requests' authors through the workflow's own token) into
  `backend/builders_stats.json` - gitignored, never in the website, and a
  count that fails never fails a deploy. Claude's own commits are credited to
  whoever opened the pull request they shipped in. A new developer is one
  line in `count.mjs PEOPLE` and one in `changelog_prs.GITHUB_PEOPLE`. The
  11/17 look: sentences and a register, no tiles, pills or medals.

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
- Time Clock paid leave: a punch pair whose job category says Sick / Vacation
  (matched by `_leave_class` in `timeclock.py`: "Sick Day", "PTO", "Annual
  Leave"...) is its own pay class - separate "Total Sick hours" / "Total
  Vacation hours" line at the base rate, excluded from the overtime split,
  still counted in `workedMin` (the attested total) - SwipeClock parity
  (Charmi, Sep 21). No separate leave-hours table; approved time-off
  requests are NOT auto-punched.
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
- **The Tickets desk is queues, not tiles** (Neil, 10/31/2026): the main
  page's tabs (`tickets/queues.js`, in this order: Mine, Unassigned, Needs
  Reply, Due Soon, Waiting, All Open, Done, then To Route / To Approve /
  Preventive when non-empty (Preventive, 11/03/2026: the live tickets a
  preventive schedule filed, its count the overdue ones in red when any),
  then the person's saved views, then Raised by Me, then "+ View")
  are filter presets over the tickets TasksContext holds, counted over the
  WHOLE workspace (no count pill on Done, All Open or Raised by Me).
  Only Mine, Unassigned, Needs Reply and All Open stand as tabs, in that
  order, and the desk OPENS on Mine (Neil, 12/05/2026 - it replaces his
  11/06/2026 order, which led with Needs Reply; four tabs because the bar
  was "too cluttered"); the rest, in the order above, sit in ONE "Other
  Queues" dropdown, and Save View is in the ... menu (no "+ View" tab). A
  tab's count is a plain number, red only when something in it is late -
  never a pill. Create is the last control in the toolbar.
  The bar, calmer (Neil, 11/13/2026): Reports is the header's LAST tab (a
  place, not a way to show the queue; a queue tab returns to List or Board,
  whichever was on screen); the toolbar is search and Filters on the left,
  then View (List / Board, the side pane, Group By, columns), ... (saved
  views, Export) and Create on the right - no List / Board / Reports
  switch. On Reports Filters, the range (This Week ... Custom), Export CSV
  and Create stand on that one line (12/09/2026). Phones unchanged. The
  server's `needsReply` flag on every `GET /task-tickets` row (`_needs_reply`
  in routers/tickets.py) decides Needs Reply; the client copy in queues.js
  is only a fallback for a row that arrived without the flag and must stay
  identical to `_needs_reply`. The row's Next Clock
  (`ticketMeta.nextClock`) is the ONE SLA wording on the list - red only
  when overdue. The side pane (a row opens beside the list, ↑ ↓ Enter and
  Previous / Next step the queue) is a per-person layout stored with the
  list's columns (`useTableValue('tickets-v3', 'layout')`), desktop List
  view only; phones, the Board, Reports and Support keep the popup drawer.
- **Tickets: whose move is it (Neil, 12/05/2026, plan
  https://claude.ai/artifact/CRsnsLqUareskwDQJKTinx).** ONE derived rule,
  `tickets/move.js` `moveOf` - no new status, nothing stored: a live ticket
  is Your Move (the desk owes an answer - the server's `needsReply` - or it
  was reopened, or a waiting ticket's follow-up day has come), In Progress,
  or Waiting (Waiting for User / Vendor, On Hold, an approval pending). Mine
  and Unassigned read as people and sentences grouped by it
  (`tickets/MoveList.jsx`: the requester's face, the reason in the row's own
  line, the Next Clock words, three quiet buttons on hover; the 11/17 look -
  hairlines, no card, no pill; "Show This Queue as a Table" under View keeps
  the table), the ticket's header line says it, the phone rows and My Work
  on the Dashboard read it. Never write a second "does this need me" test:
  add a case to `moveOf`. The server reads it in ONE place, the assign
  picker's count (`routers.tickets._is_their_move`); both run
  `backend/ticket_move_cases.json` (`test_ticket_move_parity.py`,
  `move.parity.test.js`) - change the rule, add the case, change both.
  Neil's five calls: (1) Mine leads and is where the desk lands (someone off
  the desk with nothing assigned lands on Raised by Me - `landingQueue`);
  (2) a ticket has no Done button - every field saves at once, with Undo;
  (3) **a waiting ticket comes back**: `task_tickets.follow_up_at`
  (`ticket_followup.py`) - two business days out at 9:00 AM on the ticket
  company's clock unless a person picks another day; when it comes the
  ticket is Your Move again and its assignee gets ONE bell; leaving the
  waiting states by any path clears it (`ticket_sla.set_status`). NOTHING
  is ever closed, resolved or reopened by code. Tickets already waiting
  got a day once, without a bell (`backfill_once`); (4) **a requester's
  reply rings the main bell and the phone** with its first words, and a
  ticket taken or handed away tells whoever had it - one
  `nexus_notifications` row per kind, ticket and person, rewritten in place
  (`ticket_bells.upsert`), never for an Ask HR ticket (it refuses one
  itself); these three bells do not read the per-person ticket notification
  preferences; (5) the popup stays the default, the side pane one click
  away. Unread is per person: `task_ticket_seen` (RLS on dev and prod), the
  caller's own `seenAt` on every row, stamped by `POST /task-tickets/{id}/seen`,
  never under Act As. Assign shows who is carrying what and who is away
  (`GET /task-tickets/assignees/load`, the caller's own list scope, dates
  only for time off) and takes one optional hand-off note - desk-side like
  an internal note, never shown to the requester. `GET
  /task-tickets/{id}/context` is the requester's other open tickets and
  Solved Before by RULES (the same stored help topic, no AI), every row one
  the caller's own list would show. A row's quick actions and Nudge OPEN
  the ticket ready to act (Nudge fills a draft) - nothing is sent in one
  click from the list. The keys (R, N, E, T, A, /, ?) go through
  `useListKeys.listOwnsKey`; `TicketKeysSheet.jsx` is the one list of them.
  Reports follows the 11/17 rule: a sentence and plain rows
  (`ticketReportRange.reportWords`), sections as titles over hairlines -
  never bring the tiles back.
  The ticket itself, on a computer, is the conversation (`TicketDrawer.jsx`):
  one thread (`TicketThread.jsx`: the request, replies and events, a "New
  since you last looked" line) over ONE reply box (`TicketComposer.jsx`:
  Reply / Internal Note / Resolve; Send keeps the ticket open, Send and Wait
  sends and sets Waiting for User), the details in a column beside it
  (`TicketDetails.jsx`), every other action under "...". No tabs, no footer
  row, no second reply box; a resolution is written in the reply box, never
  a popup. The phone keeps its card (`TicketPhoneCard.jsx`) with the same
  sentence under the subject and Send and Wait under its reply box.
  A note's words and a reply's words are TWO drafts in the one kept draft
  (`ticketDrafts.toLane`: `body` is the side on screen, `other` the side
  that is not): the switch SWAPS them and never carries a note across, on
  the computer and the phone alike, so a note for the desk cannot go out to
  the requester; Reply and Resolve share theirs. The ticket's own Assignee
  field is the list's `AssignPicker` (the load, the hand-off note,
  Unassign) - never a plain people picker there. The requester's "N tickets
  this year" line opens them in place from the list already held.
  `tickets.restyle.test.js` fails an uppercase label or a colored bar in
  any ticket screen.
  **An address typed in a reply is not a mention** (Neil, 12/16/2026:
  "Fix that issue too then in tickets"; `routers.tickets._mention_reaches`,
  `test_ticket_mentions.py`): the editor makes a mailto link of every email
  address typed, and a mention puts its person on the ticket and tells
  them. A mention reaches someone already on the ticket, or a member of
  staff on the Nexus People list - the people the reply box offers after
  "@", the same test an emailed reply passes. Anyone else (a vendor's
  address, a person who left, a guest not on the ticket) stays a plain
  link: nobody is added and nobody is told.
  **A collaborator is staff on the People list** (Neil, 12/16/2026: "Fix
  the Collaborators field too"; `routers.tickets.require_collaborators`,
  `test_ticket_collaborators.py`): the same test, asked by the server
  wherever a person names collaborators - a new ticket (`_clean_intake`),
  an edit (`update_ticket`, an Ask HR ticket too) and a walkthrough. Only a
  NEWLY added name is asked about, so a ticket that already carries someone
  still saves and they can still be taken off; you may always add yourself.
  One name that is not staff refuses the save (a 400) - nothing is dropped
  silently. A ticket made from a task leaves the task's outside
  collaborators behind (`CreateTicketModal`). Names the server adds itself
  (the filer, a mention, Follow on a property) keep their own rules.
- **Boards are notes** (Neil, 11/02/2026): a whiteboard is a `nexus_notes`
  row with `kind='board'`, its drawing JSON in `scene` (2 MB cap, type
  `nexus-board`, never through the HTML sanitizer), a PNG `thumb_url`, and an
  optional `source` (the task / ticket / walkthrough / file it marks up).
  Images are files in the private `task-files` bucket under
  `notes/boards/<noteId>/`, never data URLs in the scene. The engine is the
  self-hosted Excalidraw package in `frontend/src/notes/board/Board.jsx`,
  reached only through `notes/board/engine`'s `import()` and split by the
  build into its own lazy chunk - NO manual chunk for it (11/02/2026: a
  manual chunk dragged its shared dependencies in and put 3 MB on first
  paint; `scripts/check-bundle-size.mjs` now fails when the engine is in
  the entry's static graph or first paint passes 3,000 KB); its fonts are copied by
  `scripts/copy-excalidraw-assets.mjs` on build, English only, nothing from a
  CDN (the CSP is self only). Clean look by default, Sketch per board
  (`scene.js` `applyLook`). Live drawing rides the Notes encrypted transport
  (`notes/collabTransport.js`; elements in `Y.Map('elements')`, our
  `boardSync.reconcile` = newest version wins); viewers follow saves because
  `GET /collab` is editors only. "Mark Up" on any image or PDF goes through
  `lib/markup.js` (`openMarkup` -> a new board with the picture placed and
  `source` set; "Attach to <source>" posts a PNG back through the existing
  task / ticket attachment calls). A board in a note is the `boardEmbed`
  node (anchor with `data-type="boardEmbed"`, allowed by `_NoteSanitizer`).
  Never add a second drawing engine, a second markup path, or a Whiteboards
  module - boards live in Notes. jsdom cannot load the engine: tests get the
  global mock in `frontend/vitest.setup.js`. Users never see the word
  Excalidraw. **The engine is behind `notes/board/engine`** (Neil,
  11/02/2026: it must stay replaceable): `engine/index.js` is the contract
  and `loadEngine()`, `engine/excalidraw.jsx` the ONE file that imports the
  package - `scripts/check-engine-imports.mjs` (in `npm run lint`) fails any
  other; Board, the exports and the live session know only the Engine
  object. When the chunk does not load the board shows its last picture
  read-only with Retry (`engine/fallback.jsx`, never blank, never a throw to
  the boundary); every save goes to an IndexedDB draft first
  (`board/draft.js`, offered back on open with Restore / Discard, cleared
  when the save lands); `scene.js compact` runs before a save and a scene
  still over 2 MB is refused with a notice, never sent as a 413.
  **The markup bar** (Neil, 11/06/2026, `board/MarkupBar.jsx`,
  `board/markupTools.js`): an editor's short tool set (Select, Move Around,
  Pen, Highlighter, Arrow, Box, Text, Comment, Eraser, six inks, three
  widths) reaching the engine only through the adapter's `markup` member. A
  Comment is a numbered pin made of ordinary board elements
  (`customData.nexusComment`), so it saves, syncs and exports like any
  shape. ONE tool bar, the best of both: the engine's own tool strip is
  hidden everywhere and its other tools (ellipse, diamond, line, image,
  laser pointer) are under More Tools (Section - the engine's frame - is on
  the bar itself since 11/12/2026); a computer keeps the engine's
  hints and properties panel, a phone opens that panel above the dock from
  Style. Never bring back a second tool strip.
  **Running a meeting on a board** (Neil, 11/10/2026: "copy from the best of
  the best"; "comment - yes, votes - named, measure - yes"): every piece is
  ordinary board elements or the board's own live document - no new table, no
  second channel. Sticky Note is a tool (`board/stickies.js`: paper + words +
  author line, `customData.nexusSticky`; Tab writes the next one beside it;
  Sort by color / author / word into labeled columns; Make Tasks sends the
  selected stickies through `AddSeveralModal` - the import engine, never a
  loop - and links each sticky to its task). The meeting kit
  (`board/meet.js`, Run the Meeting) lives in the board's Yjs map `meet`: a
  shared timer (the starter's clock), NAMED dot votes (one map row per voter;
  each person sees only their own dots until Show Results stamps
  `customData.nexusVotes` and a "2 Votes - Ana, Bo" line), Private Writing
  (new stickies stay in the author's own tray, this browser only, until the
  host reveals them) and Bring Everyone Here (awareness `summon`; people
  follow the presenter's `view` through the adapter's `follow` member).
  Comment pins are THREADS (`board/threads.js`, `customData.nexusThread`:
  replies, Resolve / Reopen); an @mention of someone who can open the board
  sends a bell through `POST /notes/{id}/board-mentions` (one rollup per pin,
  link `notes:<id>~<pin>`) - the ONE exception to Notes' "a mention notifies
  nobody", board comments only. Measure (`board/measure.js`, More Tools):
  Set Scale over a known length, then Measure Length / Measure Area label in
  feet and inches from the nearest scale; the numbers live on the elements
  and refresh when one is moved. Ink to Shape (`board/inkShape.js`, a switch
  in the pen's tray) turns a pen stroke that reads as a line, box, circle,
  diamond or triangle into the clean shape. The Storage Site Kit (Diagram >
  Pictures) places the KB drawings (`kb/components/drawings.jsx`) as board
  images stored like any picture (`kit-<name>`). Six more templates: Retro,
  Kickoff, SWOT, Fishbone, Site Walk, Weekly Huddle.
  **Six lifts from Claude Whiteboards** (Neil, 11/12/2026: "Do all 1-6
  together"; plan https://claude.ai/artifact/VSwYrjHekNh4fhf4vUWd2k). All
  ordinary board elements and rules - no AI, no new table. SECTIONS
  (`board/sections.js`): a section is the engine's frame and the ONE way a
  board groups things - Section is on the main bar ("Section can join the
  main bar"); Sort puts each group of stickies in a named section they
  BELONG to (`frameId`; `customData.nexusSortFrame`), never under loose
  headings, and never touches a section someone drew; a new sticky lands
  fully inside the section under it (`placeInSection`). THINGS RIDE ALONG
  (`board/rideAlong.js`): a comment pin belongs to the item it was put on
  (`customData.nexusOn = { id, dx, dy }`) and moves with it, as does a
  vote's result line; `Board.jsx`'s `commit` and its `local` change hook
  both run `rideAlong`, so a new way of moving things gets it for free -
  whoever moves an item moves its riders, everyone else receives both.
  WRAP UP (`board/wrapUp.js`): the board as a Note by RULES - sections as
  headings, stickies with their authors and votes, open comment threads as
  Open Questions, tasks made as record links, the board embedded on top -
  shared with the same people as the board ("can be shared with the same
  people as the board", `wrapUpPeople`), a Record Card on the board
  (`customData.nexusWrapUp`) opening it, and pressed again it updates that
  Note. A vote still under way is private and never in it. ARRANGE
  (`board/arrange.js`): Tidy Up for any selection or a whole section, Align
  and Space Evenly - the same elements MOVED, never made again; boxes joined
  by arrows stay with Diagram > Tidy Up. TALK TO THE BOARD: `useDictation`
  (lib/voice.js) - each sentence a sticky, no button where the browser has
  no dictation. Every template opens with a title and what it is for
  (Blank and Grid stay empty); a plain process longer than
  `graph.CHAIN_WRAP` (6) boxes wraps to the next line. A sticky's words are
  found among DELETED elements too (`withStickyText`): the engine's repair
  deletes an empty text, and before 11/12/2026 that lost what was typed on
  a new sticky - the engine stand-in in the unit tests repairs nothing, so
  check sticky changes in a real browser.
  Import (the markup bar's Import button, `board/boardImport.js`): a picture
  or every page of a PDF (`pdfPage.renderPdfPages`, 40 at most) goes in
  BEHIND the drawing and LOCKED, stacked top to bottom, and the Pen comes up;
  a PDF pasted or dropped on the board comes the same way, a picture pasted
  stays the engine's own paste. Widths: Fine / Medium / Bold plus a 1-24
  custom slider (a number in the same `size` pref). Snap and Align (the
  engine's object snapping, Alt+S, Ctrl held skips it) is on by default, a
  per-person pref set through the adapter's `setStyle`.
- **Frontline reach (Neil, 11/02/2026, from the Pebb audit):** Nexus installs
  on the phone (`public/manifest.webmanifest`, `public/sw.js` - push plus the
  offline app shell, see Field offline below) and pushes the BELL: a Web Push
  goes out for every `NexusNotification` row with a named recipient through
  the `after_insert` listener in `backend/push.py` and the leader-only
  `push_loop` (off the event loop); broadcasts never push; never add a
  second push path or push anything that is not a bell row. Push is OFF
  until `NEXUS_VAPID_PRIVATE_KEY` / `NEXUS_VAPID_PUBLIC_KEY` /
  `NEXUS_VAPID_SUBJECT` are set on the server (Neil sets Azure app settings;
  never generate or commit keys); `nexus_push_subscriptions` and
  `nexus_push_outbox` need RLS on dev and prod. People reach each other on
  Teams, never an in-app chat: every Teams link goes through
  `lib/teamsLinks.js` and the two buttons are `components/PersonActions.jsx`
  (hidden for externals and yourself). Announcements publish from
  `announcements_publish.py`'s loop (claimed once with a conditional
  UPDATE), fan out per the post's `notify` (Bell / Bell and Teams / Bell and
  Email - the bell is the push in every mode, never a second push), hide
  scheduled posts from staff, and keep images and files in the private
  `task-files` bucket (a new post uploads under `announcements/new/`, an
  edit under `announcements/<id>/`). Existing posts are stamped published by
  the migration (`notified_at = created_at`) so a release never re-bells them. The planner's scheduled
  labor line is `GET /timeclock/schedule/labor` (hours from
  `shift_attendance._paid_minutes`, rates from the payroll history by day,
  fixed pay counted not priced, managers never see pay).
- **Field offline (Neil, 11/03/2026: FULL OFFLINE for field work now -
  replaces "offline is deferred"; `docs/Offline.md`):** `public/sw.js` keeps
  the app shell (the build writes its file list - `scripts/offline-manifest.mjs`,
  `OFFLINE_SCREENS`): pages NETWORK FIRST (never stale online, the saved copy
  only with no signal), `/assets/*` cache first, the API NEVER cached; a new
  deploy takes over once its files are saved and the "new version" bar asks
  for the reload. What the field reads offline is `lib/offline/store.js`
  `readThrough(name, fetcher)` - per person (account + Act As), cleared on
  sign out, a different person and every Act As change; never show a cached
  copy to anyone else. Every field change goes through the ONE outbox
  (`lib/offline/outbox.js`, the punch-queue rules made general: an id made on
  the phone sent as the idempotency key, saved before it is sent, retry while
  unknown, park on no signal / 401 and replay on online / visible / sign-in,
  a 409 kept for Keep Mine / Use Theirs - never a silent overwrite - and any
  other 4xx Not Sent with the server's words); a kind registers in its own
  module and gets ONE loader line in `lib/offline/kinds.js`. The server side
  is `backend/idempotency.py` (the `Idempotency-Key` header, table
  `nexus_idempotency_keys`, RLS on dev and prod, 7-day purge in
  `reminders_loop`); a route with its own key keeps it (Forms' `entryKey`).
  Never add a second outbox, a second offline cache, a caching rule for the
  API in the worker, or a retry layer on top of api.js's GET retries.
  Nothing is queued under Act As. The emergency switch is the build variable
  `VITE_OFFLINE_SHELL=off` + a redeploy (the worker empties its caches and
  answers nothing, push stays; never unregister it - runbook in the guide).
  `bodQueue` / `punchQueue` keep their own (time-window) rules.
- **Forms are templates (Neil, 11/02/2026, `docs/Forms.md`):** a field form
  (inspection, incident report, vehicle check, checklist) is a `DocTemplate`
  with `doc_type='form'` - the same field list plus form-only keys (`section`,
  `showIf`, `formula`, `repeat`) and types (photo, gps, scan, rating, yesno,
  live signature), built and reviewed under Documents > Forms. Entries are
  their own table (`doc_form_entries`, RLS) with the ONE reach rule in
  `backend/form_audience.py` (shared with announcements: a person with no
  allowed sites is not a site member); a submitter never reviews their own
  entry, and nothing changes an entry's state by itself. Crews fill a form
  from Workday's Fill a Form tile, the shift card (`showOnShifts` for the
  shift's site), the header's Quick Actions (Request); photos and
  signatures go to `task-files/forms/<entryKey>/`; the same `entryKey` sent
  twice is one entry. `form.submitted` / `form.reviewed` are emitted through
  `workflows.emit` at the two choke points in `routers/forms.py` with the
  answers FLAT on `extra`; the Insights Forms card carries counts, never
  answers. Never add a second form engine, a second entry store or an
  offline path outside the punch-queue pattern (the outbox above is that
  pattern; Fill a Form already uses it - `forms/formsOffline.js`).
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
- **Kudos on Teams (Neil, 11/12/2026, `perf_kudos_teams.py`,
  `docs/Kudos-Teams-Setup.md`):** a kudos posts as its sender to the
  company's CHANNEL (Settings > Performance > Kudos on Teams,
  `performance.kudos_teams_target`; the old chat id still resolves),
  @mentioning the recipient, and keeps its message id. Reactions and
  channel replies come back as the ONE thanks row (`perf_kudos_thanks`,
  `via='teams'`) - never a second reaction store; a Nexus thanks claps on
  the post as that person through the ticket Teams queue (`kudos_react` /
  `kudos_unreact`). Graph change notifications (`/webhooks/teams/kudos`,
  `teams_subscriptions`) and polling (`kudos_teams_loop`) call the same
  `sync_one`. Reading needs the delegated read scopes
  (`bff_session.GRAPH_KUDOS_*_READ_SCOPES`); without them it waits.
  Kudos from a closed ticket (Neil, 11/12/2026: "shouldn't be too obvious
  or people will always do it"): `tickets/TicketKudos.jsx` is ONE quiet line
  under the satisfaction stars - only for the requester, only on a resolved
  or closed ticket, only after a 4-5 star rating, only when another Nexus
  person (not an outside guest) worked it, never on an Ask HR ticket
  (`kudosOffered` is the rule). It opens the ordinary `GiveKudosModal` with
  the assignee picked; no prompt, no bell, no second kudos path.
- **People is a register, and a person is a page (Neil, 12/27/2026: "Still
  seems messy ... get this really really right", then "Yes build round 1, go
  with all your recommendations"; `people/PeopleRegister.jsx`,
  `people/registerModel.js` the ONE set of rules, `views/HR.jsx`).** On a
  computer the People tab is one row a person across the whole page, everyone
  on one scroll - never the 330px strip of twelve names beside the record
  again: name and job title, department, company, reports to, location,
  started, and Status in WORDS only when something is going on
  (`stateWords`: "Probation ends 01/09/2027", "Leaving 01/15/2027",
  "Paperwork not done", a checklist's "3 of 12, 2 late" - red, amber or the
  live accent only when it needs someone; nothing is said about someone with
  nothing going on). No dot, no pill, no capital "EXTERNAL" tag (it is said in
  the row's own line: "Family, external"). A heading sorts its column (kept in
  this browser) and a narrow page drops columns by name. The first line is
  search, Company (only with more than one), Department, then "..." (Export as
  CSV, Records Audit, Removed People) and + New. THE SENTENCE IS THE FILTER
  (`sentenceCounts`): each phrase narrows the list, counted over what the
  search and the pickers leave, pressed again it lets go, and a phrase at zero
  is not said - it replaced the Worker Type and Status boxes, the Current /
  Inactive tabs and the nine-count summary; never add a filter box back. The
  probation lenses (Neil, Oct 29 2026) are said after "on probation" once it
  is pressed. A PERSON OPENS ON A PAGE OF THEIR OWN with an address
  (`/hr/hr-p:<id>`, `personSub`): the header's Back line returns to the list
  where it was left, and the arrows beside the name (J / K) walk the list in
  the order it was sorted, keeping the tab. Everything in People opens a
  person through `openPerson(id, tab)` - never `setSelectedId` followed by a
  sub change. On that page: no Active pill (a state is said only when it is
  not the ordinary one), Actions is a quiet menu so the one solid button is
  the real next step, what is not on file is ONE line a section (`ReadFacts`
  in `OverviewTab.jsx`), and More Details, Probation and Role History are
  drawn only when they hold something. The nine tabs are unchanged (round 2:
  every tab in Overview's language, and Work Logs, Assets and Checklists only
  when they hold something). Phones keep their list and record (round 4).
  `registerModel.test.js` and `HR.register.test.jsx` pin it.
- **Where Workday and Performance put things (Neil, 12/16/2026).** Workday >
  Overview on a computer: the face card leads the left column ("put the face
  card in the top left where Time Off is"), Time Off right under it, then My
  Equipment; My Documents sits under My Schedule at the same width ("Move My
  Documents under My Schedule"). A phone's order is `TimeClock.jsx`'s and did
  not change. Performance: Kudos is the full width of the page right under
  the score ("should be full width and under My Score so it's more
  prominent") - on a person's own page under My KPIs, where the score was
  (`MyHome`'s `under`), and on a team member's (`PersonPerformance`'s) - never
  back in the right column with My 1:1s.
- **Performance: whose, KPIs, and a page that feels like a win (Neil,
  12/21-22/2026: "not just your direct reports, although that should be
  directly at the top"; "make this feel fun and exciting and not horrible ...
  compliant but the culture of it should be good and feel like a real win").**
  WHOSE: `performance.over` is the ONE question "may this person lead that one
  here" - a goal, a KPI, a 1:1, feedback, a plan: anyone above them in the
  line (every manager, all the way down), or a PRINCIPAL for anyone on staff
  (`performance.principal`: the job title on People is Founding Principal,
  Managing Principal or Principal; never a guest). Never `is_direct_manager`
  for a new rule. It never opens PAY: a bonus line and a bonus plan keep
  `is_above` / HR. An improvement plan is read by its writer, the manager, HR
  and a principal, not the whole line. My Team (`TeamPeople.jsx`,
  `teamTree.js`, `GET /performance/people`) is one list: Direct Reports first,
  each opening to their team, then Everyone Else for a principal; Add Goal is
  on every row; a column nobody has anything in is not drawn.
  KPIS are ONE list (`perf_kpis.py`, `Kpis.jsx`) behind a goal's measure, a
  person's page and their review: Nexus's own numbers (`perf_metrics`), a
  storage site's (`site:*`, from the daily Cubby counts - percents and counts
  only) and ones entered once a month (`manual:*`). A manager, a principal or
  HR gives one to their own people; a whole ROLE is HR's or a principal's
  only. The role's scorecard (bonuses) wins over a person's target, which
  wins over a role's. The site is never guessed: Nexus suggests, whoever saves
  confirms. A goal on a site figure or an entered KPI runs from where it stood
  and is done the day it gets there; a Nexus rate is judged over its period.
  THE PAGE (`MyHome.jsx`, `perf_wins.py`): opens on what went well by RULES (no
  AI) and praises only what happened - someone on an improvement plan reads
  the facts, never "Good quarter". A goal somebody else set asks I'm In or
  Talk It Over (`asked_by` / `accepted_at` / `talk_at`; new terms ask again);
  a goal reached is stamped once, tells the manager and shows one card with
  confetti; My Wins fills itself and starts the self review. The teammate
  reads the SAME status their manager reads, in plain words without red -
  never softened into something else, never a ranking against other people.
  A reminder to somebody on a time clock waits until they are on it
  (`performance.may_remind`). A principal may write a review in the manager's
  place or add a SECOND REVIEW beside it (`PerfReview.second_reviews`) - the
  manager's rating is the official one. `test_perf_people_kpis.py` pins it.
  CHANGED AFTER THE FACT (Neil, 12/22/2026: "Set up a way to edit all actions
  in performance"; `EditLine.jsx`): a pencil on the row, edited where it is
  read. A 1:1's action item - words, whose it is, due date, or taken off - by
  whoever added it, whoever it is for, or the manager; its Task changes with
  it through the task module's own update, and stays in Tasks when the item is
  taken off. A 1:1's day and time by the manager: just this one, or it and
  every one after (length, how often and title with it). The meeting keeps
  its agenda, notes and items; Teams moves FIRST and a refusal changes
  nothing in Nexus; "every one after" ends the old Teams series the day
  before and makes a new one, so past ones stay on both calendars. One moved
  by itself keeps its place in the series (`moved_from`) - the next one never
  lands on the slot it left. A talking point and a win by whoever wrote it. A goal's progress
  update by whoever wrote it, nobody else: the note on any, the number on the
  newest only (the goal moves with it), and it says "edited". Reviews,
  feedback, kudos and started plans are records and keep their own rules.
- **Federal forms (Neil, 11/02/2026, `backend/federal_forms/`,
  `docs/Federal-Forms.md`):** Form W-4, Form I-9 (Section 2 by HR) and the
  Direct Deposit Authorization are filled and signed in Nexus Sign - from
  the hiring packet (`HrPacketSetting.federal_forms`, US employees only)
  or one at a time from the person's Documents tab (HR++). ONE package:
  the official PDFs are bundled with their SHA-256, fields come from each
  PDF's own widgets (`maps/*.json`, `prepare()`), editions are pinned
  (`editions.py`: a lapsed edition REFUSES to send, HR is belled 60 days
  ahead), answers are checked by `formats.py` / `rules.py`. SSN, routing
  and account numbers are `sensitive` fields: encrypted at rest
  (`enc:` via `secret_box`), masked to every other party, never in a bell,
  email, log or on the person record, printed only into the sealed PDF,
  which is restricted (`prints_pay`, Pay & Benefits only, never an email
  attachment, every open a `viewed_final` event). This deliberately
  reverses the old "W-4 / I-9 / direct deposit live outside Nexus" notes.
  Never add E-Verify, remote examination, state forms or a second
  template path without Neil.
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
  before the punch, never a blocked punch); the manager's Daily Briefing
  line per person; and, from `UNSIGNED_WAIT_DAYS` on, the HR contact's, with
  the button to that Time Sheet. Nothing signs or finalizes by code: HR's
  Finalize Without Employee Signature stays the one way out. A card HR
  corrected is not on the list (it is accepted by itself after the wait).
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
- HR signing order (Neil, Oct 22 2026): the company NEVER signs before the
  employee - no pre-signed or countersigned document is ever sent out. An
  offer letter is signed by the candidate only (no company signer, no Signs
  Once; HR's Verify And Send is a review, not a signature); hiring packets,
  separation packages and every other HR packet are signed by the person
  FIRST and countersigned by the company after (a Signs Once signature goes
  on only when its turn comes after the person, never at send).
  `hr_packet_docs.signing_flow` applies this to every packet, old saved
  configs included - never add an order around it.
  HR letters (`hr_letters.py`) are signed by the company signatory only and
  the employee never signs (Neil, Oct 27 2026) - a letter is the company's
  statement, not a pre-signed document sent for the employee's signature.
- **Checklists reach everyone and have one owner (Neil, 12/21/2026,
  `hr_checklists.py`, `components/HrChecklists.jsx`).** Onboarding starts from
  Hiring AND when someone is added in People (`start_when_added`: ours, with a
  company, starting soon or started in the last 14 days); the board names
  anyone who joined in the last 90 days with none (`without_list`) and starts
  it, or an Onboarding Audit once they are settled in. A step has ONE owner:
  the department's head, the backup only when the head is not active (never
  both), HR for a department with nobody, and one Global Admin last - never
  all of them; two people share a step only when someone picks two. A step 3
  days late (`ESCALATE_DAYS`) is on the head of HR's reminder too, and HR's
  backup's when it is the head's own. An employee's own step is their
  manager's once they left, and on any exit but a resignation or retirement:
  scheduling a termination must never reach the person. Nobody who left keeps
  a step, a reminder or an open onboarding list (`close_for_leaver`, the daily
  pass). What a person does sticks: a step handed over in Tasks
  (`task_reassigned`), one unticked after Nexus ticked it (`signal_off`).
  Paper from before someone last left never ticks a rehire's steps
  (`evidence_since`). A checklist's day is Pacific, never UTC.
  HR cancels one itself (Neil, 12/24/2026: "so we don't have to go to the
  codebase"): Cancel on each row of People > Checklists and on the person's
  Checklists tab. Its tasks go to the Recycle Bin (`bin_tasks`) - never marked
  completed, which credited people with steps nobody did; steps really done
  keep theirs unless HR picks Remove Everything (a test, a duplicate, a
  mistake), and Reopen brings them back (`unbin_tasks`). One start at a time per
  person (`one_at_a_time`). The board's rows share one grid
  (`hrChecklistBoard.css`) and carry `photoUrl` themselves - the People
  directory leaves out who left.
- **Onboarding emails are one series (Neil, 12/24/2026, `hr_life_email.py`,
  `hr_setup_email.py`, `hr_setup_send.py`).** Offer, Paperwork, Account, First
  Day: each shows its step at the top right of the green bar (`_tracker`; every
  other HR letter leaves `step` at 0 and shows none). All are from Human
  Resources and the company, never a person (`hr_sender`: From name, sign-off,
  Reply-To the company's `HR_MAILBOX`); the offer LETTER is still signed by
  whoever Offer Comes From names. Your People names the same three everywhere,
  in this order: the manager (the primary point of contact), IT Support, then
  HR by name at the company's mailbox with no phone. The footer strip names
  nobody. GGCon only provides contractors to Greens Global, so its people get
  the Greens Global message (`SPEAKS_AS`) - only an email with a document to
  sign names GGCon. Never a tinted box with a colored bar down its side, here
  or in any HR letter. The series keeps its cards and tiles.
  Provision emails the temporary password on its own, then the username -
  never both in one email, and the password is never stored, logged or left in
  Sent Items (why that one email shows Nexus as its From name). The First Day
  email goes from 6 AM their time, once (`hr_setup_emails`), and waits for a
  manager. `test_hr_setup_email.py` and `test_hr_setup_send.py` pin it.
- **Required training by department (Neil, 12/24/2026,
  `hr_onboarding_training.py`):** the onboarding Learning Paths are the one
  list. Training, the checklist's Required Training steps (signal
  `course:<id>`, ticked when the course is passed) and the First Day email all
  read it - employees and contractors alike, new hires only, and only a
  PUBLISHED course. Change a path in Manage > Learning Paths, never a second
  list in a checklist template or an email.
- **Other numbers (Neil, 12/24/2026, `person_phones.py`,
  `people/OtherPhones.jsx`):** beyond Mobile Phone (sign-in codes and texts go
  there, never to another) and Work Phone (`office_phone`, the one Outlook
  shows), a person may have up to ten (`nexus_employees.other_phones`), each
  with a kind and Everyone / HR Only (Home and Personal Mobile start as
  HR Only). HR edits them on the record, the person in Workday. `shared()` is
  the one rule for everybody else - an HR Only number never reaches the
  Contact Directory, an export or a manager's team view.
- Probation (Neil, Oct 27 2026, `hr_probation.py`): JSON on the person
  (`nexus_employees.probation`); `{}` = Not Tracked. Only new employees, by
  start date: new hires (a hired candidate, or added in People with a start
  date whose end is not already past) start by themselves, and a ONE-TIME
  startup pass (`backfill_existing`, nexus_settings mark) started every
  existing employee still inside their window (start + their length not
  passed); past the window or no start date stays Not Tracked. Contractors,
  externals and guests are never tracked. The backfill sends nothing - one
  normal reminder each comes from the daily pass (`remindedFor`).
  Length = company setting (Settings > Hiring & Onboarding > Probation,
  layered through `scoped_settings`) or the person's own; end = start +
  calendar months. A manager's Confirm / Extend / End is a RECOMMENDATION;
  only HR++ (company HR contact, administrator, Full People grant) finalizes.
  Confirm / Extend send a Documents letter through Nexus Sign as a
  `probation` life event, the employee its ONLY signer (company signatory
  printed, never signed); End opens the existing Offboard flow - never a
  second separation path. Confirm ticks ON-33 via the `probation_confirmed`
  signal. The reminder (once per end date) runs in `reminders_loop`.
- **California protected leave (Neil, 12/03/2026, `bereavement.py`,
  `test_bereavement.py`):** Bereavement (Gov. Code 12945.7) and Reproductive
  Loss (12945.6) are request reasons for California employees ONLY (the
  Handbook's `employee_handbook.applies`), filed even when self-service
  requests are off, always confidential (the relative, the date of the loss
  and the note never reach the team or a bell). A request the law protects
  when filed (30 days employed, a covered relative, within 3 months of the
  loss, 5 days per loss, Reproductive Loss 20 days in 12 months) is
  ACKNOWLEDGED - no manager may decline or cancel it, Second Approval By HR
  is skipped; only HR for the person declines one (any kind, always with a
  note, through `/hr-decision`). Unpaid unless the PERSON picks their own
  Vacation or Sick hours (`pay_with`, `bereavement.draw_type`) - the US
  paid bereavement balance stays off (Neil, 11/02/2026). HR MAY ask for proof
  of a death within 30 days, never of a reproductive loss, never required,
  and Nexus never stores the document - only what HR saw (`proof_kind`).
  Nothing approves, declines or pays by itself; never a second eligibility
  rule.
- **Employee Handbook (Neil, 12/02/2026, `employee_handbook.py`):** Workday >
  My Documents shows ONE link, the handbook's FOLDER (never a file - a file
  link keeps opening the old handbook), to California EMPLOYEES only: "Only
  California, only employees." Never a contractor wherever they are, never an
  employee in another state or country; hourly, salaried and time-tracking
  exempt alike ("this has nothing to do with time"). Where a person works is
  the State on their People record when one is picked, else
  `work_state.resolve`; unknown = not shown. The folder is Settings > Hiring &
  Onboarding > Employee Handbook, never in code: its Egnyte PATH lists the
  files in My Documents, opened through `/myhr/egnyte-documents/file` like
  every other document there (`employee_handbook.may_read`; Pranshu,
  12/02/2026 - no new tab, no line under the name); a share link is the
  fallback and opens Egnyte in a new tab. Never widen who sees it without
  Neil.
- Accounting dashboard (Sep 22): the Accounting view's Overview / Cash /
  Performance / Close / Data tabs are the Nexus face of the finance dashboard
  in Nexus Accounting. Figures come ONLY through `backend/routers/
  accounting_dashboard.py` -> the accounting app's `/api/internal/dashboard`
  (internal key), never the accounting database. The calculation modules in
  `frontend/src/accounting/dashboard/model/` are compiled from the accounting
  repo's `src/lib/finance/dashboard/*.ts` - change them THERE, then re-emit
  with tsc (see the accounting repo's CLAUDE.md), never edit the .js by hand.
  Writes carry the caller's name; each tab shows one section at a time.

- **Feature requests are tickets** (Oct 23 2026, `feature_requests.py`): a
  request from What's New is filed as a `feature_request` ticket through
  `tickets.file_ticket`, and every such ticket (whatever door) gets a What's
  New status card (`changelog_feedback.ticket_id`). The card's comments ARE
  the ticket thread (`/task-changelog/requests/{id}/comments` ->
  `post_ticket_comment`) - never store request comments anywhere else. Each
  new request is posted to the "Nexus - Feedback and Bugs" Teams chat via the
  ticket Teams queue (`kind='feedback_chat'`), as the requester if they are in
  the chat, else the assignee, else `NEXUS_FEEDBACK_CHAT_POSTERS`.
  ONE status story: the request status (What's New Manage) leads and
  `push_status_to_ticket` moves the ticket (Shipped = Resolved, Declined =
  Closed, the rest Open / In Progress; no ticket email for it - the What's
  New bell is the notice); a ticket resolved / closed / reopened by ANY path
  moves the request via the before_flush hook in `feature_request_sync.py`
  (wired in `database.py`) - do not add per-route sync calls.
- Accounting entity access (Neil, Sep 25): the Accounting grant opens the
  screen; WHICH entities a person reads is `nexus_access_scopes` rows with
  module `accounting` (Accounting > Access tab, Full level). No rows = every
  entity; an entity brings its sub-entities. Every new accounting read MUST
  take `Depends(entity_scope)` and pass its entities through `_limit` (or
  check them against `_with_children`) - `routers/accounting.py` is the
  reference. One entity always travels as `location`: the accounting app reads
  `locations` only when there are several. Anything that only exists
  consolidated (the dashboard tabs, the accounting app) takes
  `require_unlimited`.
- **People are entities too (Neil, 12/17/2026: "Entities in accounting can
  also sometimes be people or a husband/wife").** An entity in Accounting >
  Entities may be an Individual or a Married Couple (`legal_entities.PERSON_TYPES`,
  `entityWords.js`): it names its people (each with their own entity's code
  when they keep books of their own - the two pages point at each other),
  lives in a state, holds no company-only fact (`COMPANY_ONLY`, refused by
  `_check_person`), is never Dissolved or Sold and is owned by nobody - what
  it owns is recorded on each entity it owns. No Social Security number,
  ever - an employer EIN only. Names that read as people are only OFFERED
  (Review Them); nothing is marked by itself. Who may read a person's books
  is unchanged (the entity access rule above) until Neil decides otherwise.
  An entity's number is a quiet line under its name, never the lead (Entities
  and Management Fees).
- **Investor Relations reads Intacct live** (Neil, 11/11/2026,
  `investor_books.py`, `routers/investor_books.py`, `investor/Books.jsx`): a
  deal IS an Intacct entity (`ir_funds.intacct_entity`, e.g. 67000 Greens
  Austin, LLC) and an investor IS their own partner equity accounts
  (`ir_investors.intacct_accounts`: 300xx "(E&C)", 310xx "(Contribution)",
  320xx "(Distribution)", one family per NAME - the numbers do not line up).
  Capital, cash, book equity and revenue are read through the accounting
  proxy, never keyed or stored; a figure needs the IR read gate AND the
  Accounting grant AND the entity in the caller's entity access. Import
  makes the deal and a linked profile per member and never invents a
  commitment amount. A member's Capital Account is their accounts' balance;
  their MEMBERSHIP % is the operating agreement's, typed on the deal's
  members (kept on `ir_commitments.membership_pct`, a commitment with no
  amount made if needed) - never worked out from the capital. The investor
  portal (`GET /portal/books`) shows an investor their OWN capital account
  and membership, live, on the deals the portal already shows them - no
  Accounting grant, never another member's accounts. Remove Sample Data
  (Dashboard) deletes only what the demo seed made.
- Personal financial statements (`routers/pfs.py`, Sep 2026) are the most
  sensitive records in Nexus: owners and the explicit `pfs` grant only
  (`bypass_level="owner"` - an administrator's role does NOT open them). Never
  store a full Social Security number, never log a figure, keep the audit rows.
  **One ledger account is counted once (Neil, 12/17/2026: a home's loan was
  entered on the property AND as a liability line - "build around it so these
  things can't happen again").** A property's loan IS a liability: it is in
  total liabilities from the property and listed, read-only, at the top of the
  Liabilities tab. ONE rule, `pfs.ledger_claims`: an account (entity + GL
  code) adds to its side once - the property's value and loan first, then the
  other lines in order; a line whose accounts are all counted elsewhere leaves
  its group (`countedElsewhere`, "Counted once, as the loan on ..."). Every save
  asks the same rule (`counted_elsewhere` -> a 409; Add From the Ledger skips
  and says so; the picker greys the account out, `pfsCountedOnce.js`). A loan
  kept by hand that carries a property's name is only SAID (a second loan on
  one house is real). Never a second "is this counted twice" test.
- Leasing (`routers/leasing.py`, Sep 2026): a tenant is an Intacct customer;
  rent received is what posted to the lease's income accounts for that
  customer in that month - never key a payment into Nexus. A tenant who leaves
  is ENDED (`/replace`), never overwritten. Nothing is emailed to a tenant
  automatically.
- **A lease's property comes from Asset Management (Neil, 12/15/2026: "it
  should really connect with asset management ... we shouldn't have to
  re-enter all property details and it should be validated by that Google
  Maps setup as always"; `components/accounting/LeaseProperty.jsx`,
  `LeaseMatch.jsx`, `place_links.py`, `routers/leasing.py`).** On a lease
  (or CAM charge) the property is PICKED from the place index - found by
  name, street or city - and the only thing typed is the Suite or Unit
  (`leases.space`). The address, county and Google Maps check are read from
  the property, never typed again. What the list calls the lease is ONE rule,
  `place_links.lease_label` (the street, the suite, the city; the property's
  name when it has no street) with `lease_region` (the county) - the server
  writes both on every save (`_place_fields`; whatever the screen sent is
  ignored) and READS a tied lease with the property's address as it is now
  (`_follow_places`), so an address corrected in Asset Management shows on
  the lease with nobody saving it. The browser shows the same words before
  the save (`leaseLabel`, `countyText`, `spaceIn`) and both run
  `backend/lease_place_cases.json` - change the rule, add the case, change
  both. A property the saver cannot open keeps the name the lease has, and a
  private property's name is never refreshed for others. Landlord fills from
  the property's owner only when the box is empty (a sublease keeps what was
  typed). A place not in Asset Management is added THERE (the form links to
  it) - never a quick-add in the lease form; Type It Instead keeps the two
  typed boxes, as does someone without Asset Management. Leases typed before
  are tied through Match Them: `GET /leasing/property-fits` suggests the ONE
  property whose own street address the typed name leads with
  (`place_links.lease_fits` - rules, no AI: the street number, then a word of
  the street or its initials; a parcel with its own street is its own answer;
  two places it could be are no suggestion), a fit on the street address
  starts ticked and one on the number alone does not, and `POST
  /leasing/property-ties` ties only what a person ticked, each under the
  single save's checks. Nothing is tied by itself. Check It Now (for someone
  who may edit Asset Management) saves the Google Maps link on the PROPERTY
  through Asset Management's own row save (`POST
  /property-assets/{id}/map-link` -> `_apply_changes`, with its Activity Log
  line) - never on the lease, never a second write path.
- **The Monthly Recurring Income page keeps its height for the table (Neil,
  12/15/2026: "The bottom paragraph explaining everything in the page ...
  it's taking away from the size of the page").** The explanation is How to
  Read This beside the legend (`HOW_TO_READ` in `LeasingTab.jsx`, a small
  popover of term and sentence rows), the three figures stand on the tabs'
  own line, and what the list is still missing is sentences on one line
  (`.acct-quiet-lines`). Never a paragraph under the table again.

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

- **Organizational Chart: who is on it (Neil, 12/24/2026, `OrgChartTab` in
  `views/HR.jsx`, `components/orgchart/tree.js`).** A principal with no manager
  (`isTop`, the server's `performance.PRINCIPAL_TITLES`) stands at the top, team
  or not; No Manager lists only people who are NOT on the chart. External users
  never clutter it: a card says "4 external" and opens just theirs, and the
  External Users button opens the one list where any of them is placed (pick or
  drag); "Show everyone on the chart" there is the old all-at-once view. Their
  number never re-sorts the chart. The Contact Directory's chart stays staff
  only.
- **Settings is one tab (Neil, Oct 23 2026, plan
  https://claude.ai/artifact/UGtPmeFBrfU6wXhd474erx; `views/AdminConsole.jsx`).**
  Every setting has ONE scope - the organization, one company, or an
  organization default a company may override - and the screen shows it: a
  rail of SUBJECTS (`SUBJECTS`), a Scope picker ("Every company" or one
  company) and under each subject its setting GROUPS (`GROUPS`), all open -
  no accordions, nothing behind a click. With a company picked, each subject
  shows its company face (the old Company Settings tabs, spread over the
  subjects they belong to: Profile / Departments / Holiday Calendar under
  Companies, sites under Locations, Roles under People & Access, Checklists
  under Hiring & Onboarding, the policy under Workforce Analytics); subjects
  with nothing per company sit under "For every company" in the rail. The
  sub is `<subject>[:<group>][@<companyId>]`; every pre-merge key
  (`global`, `global-<category>`, `company`, `access`, `actas`) still lands
  (`resolveSub`). A new setting = one `GROUPS` entry (subject, face, scope,
  keywords, and `needs` - who may open it, exactly what its save route
  demands: the role tier, an Access Group grant, `people` for an /hr route;
  `mayOpen` is the ONE visibility rule, so never hide a group from inside
  its panel instead) + one `renderGroup` case; the panel stays the
  component its module owns - never a second copy. Panels draw controls with
  `components/settings/SettingsUI.jsx` (Neil, Oct 25 2026: "world class") -
  `SwitchRow` / `SettingRow` / `NumberBox`: title and description left,
  control right, hairline rows; a switch saves on click, typed fields save
  through the group's one `SaveRow` (see "Settings saves one way" under
  Frontend conventions); a group made of rows sets `flush: true`.
  Styles are the `.nx-set-*` rules in style.css; never hand-roll another
  switch. Settings holds what defines the shape
  of a module or a company and is changed rarely by an administrator; a
  module keeps what its managers maintain daily (Tasks > Manage, KB
  collections, Accounting's own tools stay put). Copy says "Settings >
  <subject>", never "Global Settings" / "Company Settings". A setting a company
  may override layers defaults <- tenant row <- `<key>:<company_id>` through
  `backend/scoped_settings.py` (the pay rules and time-off reasons use it;
  Shift Settings and Payroll Readiness have the same shape of their own) -
  readers resolve by the EMPLOYEE's company (`_round_min(db, email)`,
  `_break_cfg_for`, `_compute_timecard`), so a company with no override
  reads the tenant row exactly as before. The leave start date layers the
  same way (`leave_balances.cutover(db, company_id)` / `cutover_for`). ONE
  email logo chain (`email_theme.logo_for`): the recipient's company logo,
  else the module's own logo setting, else Email Appearance, else the
  wordmark - a mail with no recipient at hand keeps the theme's.
  Copy that sends someone into Settings names the subject in full
  ("Settings > Hiring & Onboarding", never "Settings > Hiring"):
  `scripts/check-settings-paths.mjs` (in `npm run lint`) reads the subjects
  from `SUBJECTS` and fails any other name. A link from the server names the
  place as the screen reads it - view `admin-console`, sub
  `<subject>[:<group>]` - and `test_automation_setting_links.py` fails an
  Automations job whose link names a subject or group Settings does not have
  (12/05/2026: all 43 opened People & Access).

- **India Contractor pay (Neil, Oct 27 2026, docs/India-Contractor-Pay.md -
  never change these numbers without Neil).** Contractors on fixed monthly
  pay who work in India, at a company with Settings > Time & Pay > India
  Contractor Policy on (default on for an India company), for months from its Policy
  Starts (default 11/01/2026): credit by hours (8 h full, 4 h half), the
  month-end pool (reading B) buys back missing half days at 4.5 h each with
  a 1.5 h round-up, and approved Extra Time pays 1.35 x daily / 9 - the
  automatic weekend pay and its Rs 500 floor are gone for them. ONE
  calculation: `india_contractor_pay.reconcile`, called from `_fixed_card`;
  claims in `routers/extra_time.py` (approver = the HR contact, else the
  Super Administrators; HR - administrator / owner / Full HR grant - only within
  the contractor's company scope, `extra_time.hr_for`; never your own;
  Review & Approve waits for every claim). For them only, an APPROVED
  Vacation / Sick time off request is paid leave with no punch (Oct 27
  2026, `india_contractor_pay.requested_leave`); Sick and Vacation each
  draw only from their own balance bucket, never borrowing; a leave punch
  on the same day wins, never both.
  A finalized month carries `indiaPolicy` in its snapshot and never
  re-prices; everyone else keeps the old fixed-pay rules exactly.
- **India pays from Nexus starting December 2026 (Neil, 12/08/2026: "close
  November. December will be the first invoiced month").** ONE date,
  `timesheet_review.REVIEW_INDIA_FROM` (12/01/2026): an India pay period that
  ENDS on or after it is reviewed and signed like anyone's
  (`outside_review(db, email, emp, end)` - ask it per PERIOD; with no `end` it
  answers for the person) and its signature drafts the contractor's invoice;
  one that ended before it was paid outside Nexus, never asks an approver,
  and is closed out by HR with "Paid outside Nexus"
  (`close_out_outside_nexus`, `closeout_india_periods.py`: dry run first, run
  by a person, never on its own). A closed-out period drafts NO invoice
  (`contractor_invoices.no_draft`). Close a person's earlier months BEFORE
  their Employment Type becomes Contractor - the India Contractor policy
  applies by that field from 11/01/2026 and an open November would re-price.
- **A contractor's invoice accounts for its amount (Neil, 12/08/2026:
  "mention days off and paid leave etc as applicable and make it very clear
  in the accounting of the amount"; `routers/contractor_invoices.py`).**
  Every figure is a line with the days it is for and the rate
  (`policy_lines` for an India Contractor month, `fee_lines` for any other
  fixed fee, `hours_lines` by kind of hours with paid Sick / Vacation /
  Personal and their days), and under the total "Days in <Month>"
  (`policy_days`) says how the working days were spent - worked, paid leave
  by kind, made up from extra hours, off without pay with the reason, days
  paid, company holidays. All of it is frozen in the invoice snapshot from
  the finalized card - never recalculated - and money is written only at
  render (the rupee sign depends on the font). The lines ALWAYS add up to
  the amount: lines that do not are never printed (the invoice keeps its one
  line). HR's Approve & Send stays the only way one goes out. The PDF follows
  the 11/17 look: hairlines and weight, no boxes, no uppercase labels.

- **Workflows (Oct 28 2026, `backend/workflows/`, `frontend/src/workflows/`,
  guide `docs/Workflows.md`)** is the ONE cross-module automation engine.
  A module tells it what happened with one `workflows.emit(db, "<key>",
  subject=row, actor=..., changes=...)` line at its choke point (the service
  function, not each route; inside the transaction, never `after_commit`)
  and never builds a second queue, bus or engine; entities, events, actions
  and list sources are registered in `workflows/packs/<module>.py`, and the
  builder draws only what `GET /workflows/catalog` returns. The committed
  `workflows/catalog.lock.json` must be regenerated whenever a registration
  changes (`c.load_packs(); c.write_lock(...)`, see the guide) - the catalog
  test fails otherwise. Tasks automation rules stay the in-request engine
  for task edits and are listed under Workflows > Automations. Every action
  runs as the workflow's owner; no chaining by default (`caused_by_run`,
  depth 2 at most). Eight tables (`workflows`, `workflow_versions`,
  `workflow_events`, `workflow_runs`, `workflow_run_steps`,
  `workflow_waits`, `workflow_approvals`, `workflow_subject_marks`) need RLS
  on dev and prod - run `get_advisors` after each release.
  The integration pass (12/05/2026) added four events - `envelope.signed`
  (emitted in `esign._finalize`, never for a Time Sheet or a performance
  review), `course.completed` (`kb_training._finish`),
  `purchase_request.decided` and `reimbursement.decided` - and three
  actions that call the module's own function as the owner: Post An
  Announcement (Administrators), Assign An Item (one named free permanent
  item) and Ask For A Form (a bell that opens the form; it assigns nothing).
  Sending a Nexus Sign envelope stays NOT offered: the excluded-record
  acknowledgment and the signing order are a person's call.
  The builder's canvas (Blueprint, Neil, 10/30/2026) is a computed layout of
  the definition - `frontend/src/workflows/canvas/layout.js`; never store
  node coordinates, and the list's `shape` (`workflows/shape.py`,
  mirrored in `canvas/shape.js`) carries step kinds only.

- **Notes (Neil, Oct 29-31 2026, `routers/notes.py`, `frontend/src/notes/`).**
  Dashboard > Notes (the page), Quick Note (the slide-over from Quick Actions'
  New Note, or `quickNoteKeys()` - Ctrl+Alt+N / Ctrl+Cmd+N) and the
  dashboard's Notes widget read and write the same rows (`nexus_notes`,
  `nexus_note_versions`, `nexus_note_presence` - each needs RLS on dev and prod). A
  note is private to its owner and the Nexus People it is shared with
  (404, never 403, to anyone else); a mention notifies nobody. Saves carry
  the rev they were read with (409 = Keep Mine / Use Theirs); editors
  co-type live over an ENCRYPTED Realtime channel (the module docstring has
  the rules). Voice notes, videos and dictation (`lib/voice.js`,
  `notes/noteMedia.jsx`) work on the web and the phone alike: on the web
  they sit, named, on the toolbar's SECOND line (Pranshu, 11/29/2026: the
  formatting is one line above them, its less-used tools under More
  Formatting when the pane is narrower than the whole line) - never scrolled
  out of sight - and in the "/" menu; on a phone they ride
  the bar above the keyboard. Dictation is the browser's own speech
  recognition (no AI, no key); a browser without it shows no microphone.
  Make a Task works on the page and in Quick Note. A new editor feature goes
  in BOTH the web toolbar and the phone bar (`NoteEditor.jsx`).
  The page starts things from ONE "+ New" (Neil, 11/12/2026,
  `notes/NewMenu.jsx`: Note, Board, Note From a Template..., Import a
  File...) - never a second create button in the bar. Today's day in the
  list carries a gentle green wash and keeps its place in the current month
  even before anything is written in it; every other day is plain.

- **Meeting Notes (Neil, 11/12/2026, `routers/meetings.py`,
  `frontend/src/notes/meetings/`, `docs/Meeting-Notes.md`).** A Teams
  meeting's notes are a Notes note (source kind `meeting`, one
  `nexus_meeting_notes` row per person per occurrence, RLS on dev and prod)
  made from the person's own calendar. Teams transcribes; Nexus LINKS, never
  copies: the transcript is read through Graph when opened (15 minutes in
  memory), the recording is reached through the meeting chat - never write
  either to the database or storage. The join link and transcript are only
  for the invite's people, whoever the note is shared with; externals and
  Act As are refused. A line written during the meeting carries `data-at`
  (Unix seconds, `meetings/meetingClock.js`, in every Notes schema) - keep
  it in the sanitizer. Graph lookups reuse `routers/meeting_files.py`. A
  summary is AI, behind the switch.
  Phase 2: highlights (action items / decisions / questions) are RULES in
  `meeting_highlights.py`, computed per read, never stored; Last Time reads
  the series' previous note (`series_id`) and its open tasks through
  record_links' task walls; the Transcript Ready bell is OPT-IN per person
  (`meeting_notes.alerts:<email>`) and its pass (`meeting_ready_loop`) asks
  Teams for the transcript LIST only, never the words, and bells once.
  WHO HAS IT: the `meeting_notes.access` nexus_settings row (per database)
  - `"everyone": true` on dev and prod since 11/12/2026 (Neil: "Open it to
  everyone now"), after a testers-only start; `meetings.may_use` reads it,
  never a code default. Set `"everyone": false` to go back to the listed
  `emails` only.
  Phase 3 (Neil, 11/12/2026): meetings outside Teams are transcribed ON THE
  DEVICE - Whisper in a Web Worker (`notes/meetings/capture/`), the
  browser's own speech service only as the fallback. This is NOT the
  Anthropic key and spends nothing (Neil chose it); never move it to a
  server or a paid API. The text lives in `nexus_meeting_transcripts` (RLS
  on dev and prod) - words only, NEVER the audio; every session needs the
  consent box (refused without it, who and when kept). The runtime and model
  come only through `functions/ml/[[path]].js` (pinned versions, runtime
  SHA-256 checked, listed files only) - never a CDN in the page, never a
  `blob:` script (`env.useWasmCache = false`). The consent question sets
  `backToClose={false}`: over the phone's note sheet, taking its Back entry
  off closed the note.

- **Documents (Neil, 10/31/2026, plan https://claude.ai/artifact/VZxM4iUKKnmPfxsNvxxPdJ,
  `routers/documents.py`, `components/DocumentsBrowser.jsx`,
  `lib/documentLibrary.js`).** Four tabs: Documents (one library, `documents-browse`;
  the old Dashboard, My Documents and HR Records tabs and their subs land here),
  Templates, Nexus Sign (its own tab, unchanged - Neil's call) and PDF Tools.
  `GET /documents/library` is every document and envelope the caller may see, one
  row each, no content, and never a second access rule: documents as
  `list_documents` filters them, an envelope for its parties and sender and for HR
  readers as `/esign/requests` lists it, its people only for those who could
  already see them. HR packet rows stay behind `/hr/packet-documents`. A row
  opens beside the list (`DocumentSidePanel.jsx`). Status words live in
  `rowStatus`; the screen says Signed while Nexus Sign and the sealed PDF keep
  Fully Executed. Templates have ONE status (`_template_state`: draft, published,
  changes, archived) and ONE Publish: publishing a draft is the only step that
  makes it usable, a document is made from the published wording
  (`_released`) exactly as an HR packet prints it, and a template live since
  before this is released as it stands on first use or first edit.
  **Nothing asks for a name before it exists** (Neil, 11/11/2026): New
  Document and New Template open a blank draft in the builder at once; the
  name (and a template's category) is asked on Close in
  `docRibbon/NameOnClose.jsx`, filled in with the first line or
  "Document - MM/DD/YYYY" (`lib/untitled.js`), and a blank, unnamed draft
  that is the caller's own (`mine` on the GET) is not kept. Every way in
  (a document, a sheet, a template, a file, Word, starters, Letterheads) is a
  row of the toolbar's ONE "+ New" (Neil, 11/13/2026; the split button is
  retired).
  **On a phone** (Neil, 11/13/2026: "absolutely sucks on mobile") the
  builder is one header row - Close, the name and save state, Send and the
  Document Menu (`docRibbon/PhoneBar.jsx` `PhoneMenuSheet`: the SAME
  `docMenus` the computer's menu bar draws, never a phone copy of a command)
  - the page, and `DocPhoneBar` on the keyboard (the Notes phone bar's look:
  undo, bold, lists, alignment, a picture; Aa for styles, link, table, page
  break and All Formatting). The ribbon waits until All Formatting or a
  command that needs one of its boxes (`openOnRibbon`) opens it, then slides
  sideways (`RibbonBar scroll`) with Done. The Files tab bar and the status
  bar step aside while a document is open.

- **Sheets and live editing (Neil, 11/05/2026, `routers/documents.py`
  "Working together", `frontend/src/sheets/`, `frontend/src/docLive/`).** A
  spreadsheet is a Document of kind `sheet` (content = the workbook snapshot,
  `type: 'nexus-sheet'`) - folders, tags, the library, archive and versions
  are a document's; no templates, merge fields or Word export (it downloads
  as .xlsx / .csv in the browser). **A sheet prints, downloads as a PDF and
  goes to Nexus Sign** (Neil, 12/01/2026: "Sheets can be exported to pdf and
  signed", reversing the 11/05 "no PDF export or signing"): the PDF is made
  IN THE BROWSER, where the formula engine lives (`sheets/pdf.js`, pdf-lib,
  no server route) - letter paper, the used columns fitted to the page
  width, hidden and filtered rows left out, frozen rows repeated on every
  page, the sheet's name, tab, date and "Page 2 of 5" on each; charts are
  not drawn and the screen says so. File > Download as PDF uses the person's
  last setup (This Tab / Every Tab, Landscape / Portrait, gridlines - the
  Print panel, kept in this browser; the panel shows the first page as it
  will go out, drawn by `notes/board/pdfPage`, and its choices are
  `data-nx-noguard` - never unsaved work); File > Send For Signature and the
  library panel's Send For Signature (`docLive/sheetOut.js`, the saved copy,
  every tab) hand the PDF to the Send wizard through PDF Tools' own note
  (`ESIGN_PREFILL_PENDING`) with NO `sourceDocumentId`: the envelope is a
  snapshot and the sheet stays an editable draft - never mark a sheet final
  because a copy of it was sent. The engine is ours
  (`sheets/`, own formula engine, no new dependency); rows and columns have
  stable ids and formulas are stored by those ids, so concurrent inserts and
  deletes keep every formula pointing at the right cell. The owner (or an
  administrator) shares with Nexus People, Can Edit / Can View
  (`documents.shared_with`); a share opens the document wherever it sits; an
  editor changes title and content only. Editors type together live over the
  SAME encrypted Realtime transport Notes uses (`notes/collabTransport.js`,
  key from `GET /documents/{id}/collab`, editors only, rotated when an editor
  leaves) through ONE hook, `docLive/useLiveSession.js`; every live save
  carries `ydoc` + `yepoch` + `rev` (409 merges and resends; a save outside
  the session drops the state). Every editable draft document opens live in
  the Document Builder (`LiveDocumentGate`; `docLive/docModel.js`: pages,
  header and footer as Yjs fragments); remote typing is never saved, scanned
  for {{tokens}} or tracked as a change by the receiver. A viewer, a final
  document, a template or a failed session gets the builder as it was;
  `VITE_DOCS_LIVE=off` + a redeploy turns live Docs off. Never add a second
  live channel, a second sheet engine or a sheet store outside `documents`.

- **Sheets on a phone (Neil, 12/01/2026, `sheets/PhoneBar.jsx`,
  `docLive/SheetWorkspace.jsx`):** the same shape as the Document Builder's
  phone editor - ONE header row (Back, the name, the save state, Share and
  the Sheet Menu), the grid, and `SheetPhoneBar` on the keyboard (the Notes
  phone bar's look: undo, redo, bold, currency, percent, fill, sum, a row
  below; Aa opens italic, underline, alignment, wrap, decimals, a column and
  Format Cells). The computer's toolbar is not drawn. The menus are DATA
  (`menus` in `SheetEditor.jsx`): the computer's menu bar and the phone's
  Menu sheet (`PhoneMenuSheet` over `sheets/phoneMenus.js`) draw that ONE list - a new
  command goes in the list, never in a phone copy; the phone leaves out only
  the keyboard hints and Help. Variables and Version History sit in the
  menu's Sheet row; Full Screen is a computer's. Every bar button runs the
  editor's own command (`run`), so the bar owns no behavior. A second tap on
  the selected cell opens it for typing (a phone has no double-click). The
  bar steps aside under any dialog, the Files tab bar and the "Files" trail
  line while a sheet is open. A viewer gets the grid and no bar.

- **PDF Tools (Neil, 11/02/2026, `frontend/public/pdf-editor-app/`,
  `views/PdfEditorModule.jsx`, `views/pdfTools/`, `routers/pdf_tools.py`).** A
  static engine in a same-origin iframe, under Documents > PDF Tools. The shell
  reaches it ONLY through `nexus-bridge.js` (postMessage both ways, origin and
  source checked), which reaches the engine ONLY through `window.__pdfEngine`
  and its `pdf-engine:*` events. Every save and export goes through the engine's
  one save layer and `_verifyOutput`: bytes that do not open are never offered,
  and a redaction really removes the content from every output. A test of
  redaction must inflate every stream and decode hex strings - pdf-lib writes
  text as `<...> Tj`, so a plain search of the file finds nothing and proves
  nothing. Egnyte keeps old versions, so a redacted file never goes back in one
  click: Save Back opens the dialog and its warning. Nothing is uploaded to a
  third party, no CDN (the CSP is self only), no AI path. Each open, save, send,
  redact, protect and export writes one Audit Log row through
  `POST /pdf-tools/events` (name, page count and places only, never the file).
  On a touch screen (Neil, 11/13/2026: "You can't drop") the start is no
  drop box: Choose a File, then tiles for Take a Photo (the camera hands the
  picture to `#fileInput`, so it opens as a PDF the ordinary way), Egnyte and
  Documents (`nexus-bridge.js` mountLanding puts them in that row) - and the
  phone drops the PDF Tools title card. The computer keeps the drop box.
  Unsaved work: `setInlineDirty` for navigate() and `usePopGuard` for Back and
  Forward, which App's popstate listener asks first (`runPopGuard`) - never a
  second popstate listener, because Chrome runs a window's listeners in the
  order they were added, capture or not, and jsdom does not. Engine tests are
  `e2e/tests/pdf-tools.spec.mjs` (their own CI job, real browser, real files).
  The 12/16/2026 review (Neil: "Do it all as one big PR"; review
  https://claude.ai/artifact/9ZfWsn7kwajuBtizfDFDuZ): a form is filled ON THE
  PAGE, one box over each field (`_fill`, `_renderFormFill`), never a list of
  field names - a Save pressed before Done writes the answers first and the
  page tools wait (`_guardStructural`). Edit Text and Whiteout PAINT OVER the
  old words and say so (the tool note, and a question at Save); only Redact
  removes. Every page tool takes ONE undo step and gives it back when it fails
  (`pushDocSnapshot` / `_abandonSnapshot`); a page's own history is reseeded
  whenever its markups move (`_reseedUndo`). One page-range reader
  (`_pageRangeProblem` + `parsePageRange`). A dialog that must refuse an answer
  stays open and says why (`_toolModal`'s `check`). The engine tells the bridge
  what happened (`pdf-engine:opened`, `pdf-engine:asking`) - the bridge never
  guesses from clicks. The six signature styles are fonts in
  `pdf-editor-app/fonts/` with their licenses beside them, never a system font
  alone and never a web font. The engine's look follows the 11/17 rule
  (`pdfTools/pdfToolsLook.test.js` fails capitals as decoration, an orange
  Save, an arrow in a button's name, a native confirm). Each fix has a test in
  section 15 of the engine spec.
  The measuring pass (Neil, 12/16/2026: "Now do the measuring tools pass"):
  a measurement is ONE thing - its line or outline, its label, its arc or
  circle, its leader and its cutouts go on the page together
  (`_addMeasureParts`), move together (`_followStart` / `_followStep`), and
  are one Undo; a new one cannot be grabbed while a measuring tool is armed.
  An area's figure is worked out from what is DRAWN (the outline less its
  cutouts, `_cutoutAreaPx`), never from a number kept at the time, so moving,
  resizing or deleting either one keeps it right. Every change of scale -
  Set Scale, Calibrate, the scale a file carries - goes through
  `_applyScaleChange`, which asks ONCE and counts every sheet it will touch;
  each sheet keeps its own scale and a measurement is judged against its own
  sheet's. A count numbers from 1 per group per sheet and a marker goes
  exactly where it is clicked. A label that is hidden is left out of the
  saved file too. Store Scale in This Page is gone (every scale change
  already keeps the sheet's scale, and it wrote nothing to the file). Each fix has a test in section 16 of the engine spec.

- **PDF templates (Pranshu, 12/18/2026, `backend/pdf_templates.py`,
  `components/PdfTemplateSheet.jsx`).** A PDF form (a W-4, a vendor form)
  becomes a Documents template WITHOUT being retyped: Fields And Template in
  PDF Tools (or Save > Save As Template) hands the engine's built PDF to the
  field sheet, and the template's content is
  `{type: 'nexus-pdf', file: {path, name, pages}, fields: [...]}` - the file
  kept byte for byte (the format cannot break) and the boxes placed on it, in
  page fractions exactly as Nexus Sign's own fields. A box is a signer's
  field (text, a number or a date through the text box's `format`, checkbox,
  dropdown, choice, signature, initials, name, date signed; `role` is the
  signer key a signature block would name, `employee` = the person) or a
  Variable (`type: 'merge'`, any template variable). `pdf_templates.py` is
  the ONE reader of the shape: `signature_roles`, `content_tokens`,
  `render_document` and `build_envelope` ask it, so a PDF template is picked
  in an HR packet like any other, its variables follow the packet's Filled
  By choices, one nothing fills becomes the person's text box (FillBox), and
  the envelope carries the stored file itself. Saving is publishing (from
  PDF Tools and from Edit Fields under Templates). The file path is the
  SERVER's record only (`own_path`: what `store()` wrote, nothing else in
  the bucket) - a template PATCH keeps the stored file, and a Document never
  takes `nexus-pdf` content from a client (it would name any stored file).
  A checkbox on a form that draws its own box carries `mark: 'x'` (an X when
  ticked, nothing when not); every other envelope still prints `[x]` / `[ ]`.
  Nobody types a document from a PDF template (409) and it has no Word
  export. Not built: sending one by itself from Nexus Sign.
  `test_pdf_templates.py` pins it.

- **Nexus Sign: fewer steps, a fuller envelope (Neil, 12/01/2026, plan
  https://claude.ai/artifact/SrdhZmAKeoHdsiJGyXr4xR, `components/ESign.jsx`,
  `components/esign/`).** A document that arrives attached (from the Document
  Builder, the library, PDF Tools) opens the Send wizard on Recipients &
  Fields - Document stays one click back - and after Send the screen lands on
  Sent Requests with the new envelope open. The envelope panel shows the
  paper beside the trail (`esign/EnvelopeDocument.jsx` over
  `GET /esign/requests/{id}/document`): the SOURCE pages with each field's
  place, signer and signed / waiting - never a value written in a field and
  never the sealed copy, which keeps its own gates and its `downloaded` row.
  Send Again (`GET .../again`) starts a NEW envelope in the wizard from the
  same PDF, fields and people, each still open to change, for an envelope
  Nexus Sign itself sent; no access code is carried over, and an envelope
  another module sent (`link_kind`) or one made from a template is sent again
  from there. Change Expiration (`PATCH .../expiration`) is a sender's, on an
  envelope still out, today the earliest day, one `expiration_changed` row on
  the trail, nobody emailed; it never brings back an expired envelope. The
  panel's state is words in its own color, never a pill. `esign/PdfDoc.jsx`
  is the ONE page drawer - the wizard, the signing screen, the envelope panel
  and the Document Builder's Preview - never an iframe on the browser's PDF
  viewer. Preview is one toolbar row ending in Send for Signature, with one
  Export menu (PDF, DOCX, Open in Word, Save as Template), and its Print
  prints the PDF itself (`lib/printPdf.js`). The trail is never rewritten: an
  old "1 parties" row is read as "1 party" on screen only.

- **Nexus Sign: faster sending and tracking (Neil, 12/01/2026, the same
  plan, `components/esign/`).** SUGGESTED FIELDS (`suggestFields.js`): a PDF
  that arrives with no fields is read for its own Signature, By, Date, Name
  and Initials lines - plain text matching in the browser, NO AI, nothing
  uploaded - and a field is placed on each; one signature line is one
  signer's block, the first for the first signer, the next for the next
  signer added; one sentence says what was placed, with Undo. Only a label
  followed by a colon or an underline counts - never a word in a paragraph.
  SEND TO MANY (`sendMany.js`, `SendManyPanel.jsx`) is a switch on
  Recipients & Fields, not a second wizard: a list of people (typed, or
  pasted from a spreadsheet, 100 at most), the fields placed once for Each
  Person, ONE ENVELOPE A PERSON through the ordinary `POST
  /esign/requests/pdf` - each its own record and trail, so never a batch
  route that skips that route's checks. A person who could not be sent stays
  on the list with the reason; those sent leave it, so Try Again never sends
  twice. A row's note (a unit, an account) goes after the envelope's name.
  SENT REQUESTS (`sentRequests.js`): each row's own line says whose turn it
  is and for how long ("Waiting on Jordan Avery, 4 days" - from the last
  signature before them, else the send), Longest Waiting is the default
  order (kept in this browser), what is still out can be ticked and reminded
  together through the ordinary Remind, and Download CSV writes the rows on
  screen. Rows are parted by hairlines with the state as words - no card, no
  colored bar, no pill; the filter buttons stay as they are.

- **Nexus Sign follows the 11/17 design rule (Neil, 12/01/2026: "Restyle
  nexus sign to the 11/17 rule is ok").** The Send wizard, Inbox, Sent
  Requests, Drafts and the envelope panel carry no uppercase eyebrow, no
  pill around a state, no colored bar down a row or a recipient, no card
  around each template, signer or field type: labels are weight (`FL`), rows
  are parted by hairlines, a state is words on the row's own line ("Your
  turn to sign", "expires in 2 days"), the field types are an icon and a
  word. A signer's color stays where it does a job - the numbered dot and
  that person's fields on the page - and nowhere else. The step pills, the
  filter buttons and the upload box are controls and stay. Looks only: no
  step, legal wording or record changed. `ESign.restyle.test.jsx` fails an
  uppercase eyebrow or a colored side bar coming back into Nexus Sign.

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

- **Operations reads one way (Neil, 12/27/2026: the review
  `docs/reviews/Operations-Review-2026-12-27.md`, "1. Yes 2. Yes 3. Yes";
  `views/FacilityOperations.jsx`, `operations/Headline.jsx`,
  `operations/OpsTabs.jsx`).** ONE choice of properties and ONE period cover
  every tab, kept in the person's profile (`opsPrefs.useOpsDashboard`) - a
  figure and the list it opens always cover the same places and days. A tab
  that works on one facility at a time (`ONE_FACILITY`, a pricing page about
  one facility, Ops Budget) follows the one property picked, else the facility
  it was last on; never a second filter store, never a State dropdown (a whole
  state is a Quick Pick). Another module opens Operations on a facility
  through `facilityChoice.openFacility` / `saveFacility` - a hand-off taken
  once. The first line ends in Synced, Refresh and the view icons on every tab
  (`barEnd`). A page opens on a sentence (`Headline`), never tiles; a section
  is `ops-sec` (a title over a hairline), never `dash-card` (popovers only); a
  state is colored words; Export and Columns are quiet words on the title's
  line; an empty list is one line; a long table keeps its headings in place.
  Green is rented and ours, gray is vacant, last year or going out. A store
  another operator runs with no report is never shown as zeros and never
  counted (autopay, the past-due line). Decided and still to build: Rate
  Management's 12 pages become about 5 once Miranda has checked the list
  (`docs/reviews/Rate-Management-Pages.md`; old keys keep landing).
- **A facility access rule limits everything in Operations (Neil, 12/27/2026,
  `ops_access.py`, `test_ops_access_everywhere.py`).** A rule that names
  facilities limits the figures, reports, exports, emailed files, rates and
  rent changes, not only tenant details; no rule = every facility, as before,
  and Administrators are never limited. Every Operations router carries
  `Depends(ops_access.reached)`: a request that names a facility outside the
  rule - in the query, the body, or through a record of it (`OWNERS`) - is a
  404 before anything runs. A list or total is narrowed with `limit` /
  `narrow_summary` on a COPY (the summary and the insights are shared), a
  report that is emailed goes out per person through `by_reach`. A new route
  takes the same dependency; a new record type gets its `OWNERS` line; Ops
  Budget has facility ids of its own (`_mine`). A rule may name a store
  another operator runs ("tp:" ids).
- **Rent increases and street rates, the 12/27/2026 rules.** A tenant's FIRST
  letter and Mark Notified are refused once they leave fewer than the
  strategy's notice days (`ops_revenue_reconcile.Notices` knows who was told
  and when; only their letter binds Cubby's date). "Hold rent increases" on a
  tenant's comments keeps them out of new batches, letters, the checklist, the
  import file and a push (`holds`); so does a lease the last sync shows moving
  out or changed (`not_to_tell`). A rent typed in Cubby by hand counts as in
  Cubby: its batch is not canceled and its tenant not in a second one; Not
  Entered, after a fresh read of Cubby, is the way back. Review & Push approves
  only the rates the approver had on screen (`seen`), says when a rate is
  already in Cubby, reads Reverted only once the old rate is back, asks the
  Owner for over 10% on the STANDARD rate too, and never re-sends an
  unconfirmed push. Never add a door around it (`/rates/entered` is gone).
- **Cubby's copy is never wiped by an empty answer (12/27/2026,
  `cubby_sync.py`).** An answer without its list, or a rent roll, unit list,
  lease list or customer list gone empty when the last copy had rows, fails
  that facility and keeps the last good copy and its history. A running sync
  beats every 30 seconds; three silent minutes is dead. A balance belongs to a
  unit AND a customer: a former tenant's debt is theirs, on every screen and
  in every report. Occupancy is rented storage units out of rentable ones,
  everywhere.
- **Operations > Tenants (Neil, 11/17/2026, `routers/ops_tenants.py`,
  `ops_access.py`, `frontend/src/operations/Tenants.jsx`, plan
  https://claude.ai/artifact/3muEVfH7rFHGcC8MNyE4TP).** Cubby stays the single
  source of truth. Nexus keeps a READ-ONLY copy of tenant contact details,
  gate codes, second contacts and vehicle plates in `ops_tenants` /
  `ops_lease_extras` - written by the 15-minute sync, never editable in
  Nexus - and opening a tenant record re-reads that tenant LIVE from Cubby
  (the stored copy, with its time, when Cubby does not answer). The
  `cubby_*` tables and their blobs stay stripped: never put contact details
  there, or every Operations screen and report starts showing them. Never
  stored: date of birth, ID numbers, card or bank numbers. Gate codes are
  stored encrypted and shown plainly (internal only). Access is
  `ops_access.reach`: Administrators and above see every facility and tenant
  details; everyone else needs a rule in `ops_access_rules` (Settings >
  Operations > Tenants And Facility Access), by role or by person, that names
  the facilities (since 12/27/2026 the rule limits all of Operations, see
  above) and turns Tenant Details on - no rule, no tenant details.
  A tenant's NAME is fine for everyone in Operations (Neil, 12/06/2026: "A
  name is fine for all in operations") - the unit map, the tenant search, the
  rent roll and the ledger name tenants with Tenant Details off; the rule
  gates contact details, gate codes, second contacts and plates, never a name.
  The two tables are in `audit_capture.NOISE_TABLES` and are written with
  plain table statements so a phone number never reaches the change log;
  every record open writes one AuditLog row. What Nexus plans in bulk (rates,
  rent increases) goes to Cubby as an import file; only small single actions
  (a note, a task, a move-out notice) may go directly, each behind its own
  switch.
- **Pushing rent increases and street rates to Cubby (Neil, 12/09/2026,
  `ops_cubby_push.py`, `routers/ops_revenue.py`, `routers/ops_cma.py`).**
  This reverses the 11/17 "bulk goes as an import file" line for rates and
  rent increases: both go DIRECTLY through Cubby's API, and a rent increase
  batch may ALSO go as Cubby's Tenant rates import file (Download Cubby
  Import File: sheet "Tenant rates", "Lease ID 🔒" and "🖊 Edit rate" in
  dollars). Who: a Manager and above BY TIER (`ops_cubby_push.may_push`,
  never a grant); below that, Mark Entered in Cubby stays. The Push to
  Cubby switch (default off) is flipped by Super Administrators only, every
  flip audited - Administrators do not see it in Settings (Neil, 12/09/2026).
  Street rates: an Operations Full grant counts as the Owner for a change that
  needs the Owner, and a queued change whose approver left or fell below
  Manager bells the Operations Full holders who reach the facility, else the
  Super Administrators (`_who_can_act`) - both Neil's, 12/09/2026. Only the PRODUCTION API writes (`writes_allowed_here`) -
  dev and a laptop read the same Cubby, so they refuse before any HTTP.
  Every write is checked live first (a lease moved out, a rent that changed
  or a change already scheduled HOLDS the row; a street rate Cubby changed
  since approval holds it) and READ BACK after: Confirmed only when Cubby
  holds what was sent; a call with no answer is Not Sure It Landed and is
  read, never sent again. Cubby's rent change date is accepted unless it is
  earlier than the batch's effective date or today plus the notice days -
  then the row is held for a person. Cubby sends the tenant's notice;
  Nexus's letters print Cubby's date, and once Cubby confirms it mails the
  notice (`CUBBY_SENDS_NOTICE`) Nexus stops printing letters for rows in
  Cubby - one notice, never two. The 15-minute sync confirms or flags every
  sent or imported row (one bell per batch, in place). A batch is Applied
  only when every row is confirmed or entered. Only the rates that change
  are sent. Rate plans (Economy / Premium tiers) stay on hold and feed no
  proposed rate. Never add a push path around `require_push`, never resend
  an unknown row, never move a write to dev. Nothing is pushed under Act
  As. A street rate change marked "push immediately" whose read of Cubby
  before sending failed stays Approved, says nothing was sent and waits for
  a person to press Push Now - the hourly queue never sends it (Neil,
  12/09/2026: "Keep it that way and make sure it cannot fail").
- **Knowledge Base filing and links (Neil, 11/02/2026):** a page APPLIES TO
  many departments (`kb_documents.departments`, the original comma column,
  read through `kb_core.departments_of`; default = its collection's
  department) - it is shelved in ONE collection and shows under "Also
  Applies Here" in every other department's collection and in the
  department filter on search and `/kb/pages`. An import is filed by RULES
  with no AI (`kb_filer.py`: type from the shape of the text, departments
  and collection from names in it, tags already in use, each with a reason
  the import screen shows); with AI on, Nexus's picks win where it gave one.
  The link graph (`kb_graph.py`: See Also both ways, embeds, pages taught in
  the same course, same collection, shared departments and tags) is walked
  at read time inside the reader's wall - search's "Linked to These
  Results", Ask Nexus's extra sources (the answer step stays behind the AI
  switch) and the page rail's "Around This Page" - never a second index or
  a model-built graph. `test_kb_filing_graph.py` pins it.
- **Training due modes and escalation (Sagar, 11/03/2026, `kb_daily._due_for`,
  `run_escalations`):** an assignment rule or plan is due either WITHIN
  `due_days` of the person's start date (else today) or BY ONE DATE for
  everyone it covers (`due_date` - company-wide, department-wide), with
  `due_days` as the GRACE for someone who joins after that date (their copy
  is due that many days from their start, never a date already past). A
  rule with `new_hires_only` is the onboarding track: only people who start
  on or after the rule's own day, nobody already here. `escalate_days` on a
  rule raises a course still not done that many days after its due date to
  the person's manager (nobody = the company's HR contact), once, then
  weekly, stamping `kb_course_assignments.escalated_at` for Compliance; the
  pass runs under the `kb_daily` Automations switch. A course's
  `default_due_days` only fills a hand assignment with no date picked.
  `test_kb_training_due.py` pins all of it.
- **Learning paths and the catalog (Neil, 11/07/2026: "missing role based
  paths and departmental trainings"):** a training plan IS a learning path
  with a `kind` (onboarding | role | department | custom), ordered `stages`
  (names; each item carries its `stage` index) and `open_enrollment`
  (anyone may start it from the catalog - `POST /kb/plans/{id}/enroll`,
  source `self`, no due date; a rule or hand assignment still sets one).
  "Role path" = kind role with `audience.job_titles`; "department
  training" = kind department with `audience.departments` - the audience IS
  the targeting, never a second field. A path's New Hires Only (Neil, 12/15/2026,
  `kb_training_plans.new_hires_from`, `kb_daily._new_on_path`) narrows that
  audience to people who start on or after the day it was ticked - nobody
  already here; someone who just started is added by name. A course carries `level`
  (foundations | core | advanced) and `tags`, part of the draft until
  Publish, and shelves in the catalog by its first `departments` entry.
  `GET /kb/catalog` is the ONE list (published courses, active paths,
  `for_me` = the audience names the caller); grouping lives in
  `frontend/src/kb/training/catalogModel.js`. Training's screens are My
  Learning (`training`), Catalog (`catalog`), Compliance and, for authors,
  Courses; a path is `path:<id>`; a course opens on its Course Home
  (outline, what you learn) before the lessons. Manage > Learning Paths
  (`manage/Plans.jsx`) suggests a path for every job title and department
  in People that has none. The Academy plan is the onboarding path
  (`kb_academy_seed.apply_paths_once`, four stages). The look (Neil,
  11/07/2026: no "styling rectangles"): no tile grid, no stat boxes, no
  colored side bars, no uppercase eyebrows - a shelf is a titled list, a
  path carries its LADDER (`training/cards.jsx` `PathLadder`: one segment
  per stage, filled as the stage is done, the live accent on the stage in
  hand), a course or path opens on a title page (`kb-lead`), levels and
  kinds are words. `kb_daily._assign_course` flushes after its insert so
  two paths covering one course in a pass assign it once.
- **Figures in pages and courses (Neil, 11/07/2026: "graphics and visual
  elements, not just text"):** a `figure` block is a diagram drawn from
  DATA - `kb_blocks.FIGURE_KINDS` steps | timeline | compare | sizes | bars
  | stats | layout | cycle, drawn by `kb/components/Figure.jsx` - never an
  image file: crisp at any width, theme-aware, no storage, no license.
  Authors insert one from Add Block > Figure (the editor node keeps it and
  edits its JSON in place); the Academy package writes one as a
  ```` ```figure ```` fence (`kb_md`, rules in `kb_seed/academy/README.md`);
  `kb_blocks._clean_figure` keeps only known keys, short strings and finite
  numbers. A figure goes where it says something faster than prose (a
  sequence, a ladder of days, things to scale, numbers side by side) and
  its words pass the same content checks. `kb_academy_seed.apply_content_once`
  (11/07/2026) runs whenever the package's digest changes
  (`kb_academy.digest`, kept as the mark's value): a page or course the
  package has and the database does not is created as a draft, the
  package's lessons (new ones included) replace those of every imported
  course nobody has saved since the first run (`_untouched`: `updated_at`
  within a minute of `created_at`, never published), and only the figures
  go into an unedited lesson of a course somebody saved - DRAFTS only.
  A course typed into by hand and then put into the package the same way
  (production's Self-Storage and RV & Boat courses, 12/15/2026) is listed
  with the exact state it held (`kb_seed/academy_known_courses.json`,
  `_matches`): while it still reads so, it takes the package like one nobody
  saved. Never widen that file to a course whose typed words are not in the
  package - a person's edit would be lost at the next Publish. Pages changed
  after the 12/15/2026 refresh take their text through a refresh of their
  own (`refresh_rule_pages_once`, 12/16/2026), and a refresh that moves a
  course's page pins stamps the course again when it was still the importer's.
  AN OLDER RELEASE PUTS NOTHING BACK (12/16/2026): a production deploy
  restarts the outgoing release in the staging slot for a few seconds, and
  it wrote its own older lessons over the drafts the new release had just
  filled. The pass keeps every package digest the database took
  (`kb.academy_content_seen`) and a release carrying an EARLIER one changes
  nothing - so a wording is brought back by changing the package (a new
  digest), never by shipping an old one again. A lesson that already holds
  the package's figures is no change and makes no draft, and a draft that
  is exactly the live course was emptied once (`clear_unchanged_drafts_once`).
  SCREENS (Neil, 11/07/2026: "realistic screenshots, not real"): the
  `screen` figure kind (`kb/components/Screen.jsx`) draws a Nexus screen
  from data - device computer | phone | card, the module, tabs and header
  buttons, parts in order (tiles, card, clock, table, form, list, banner,
  dialog, sheet, bell, toast, text) and numbered callouts - in the app's
  own vocabulary, fictional names only, never an image of a real screen.
  The Nexus Fundamentals course teaches with 28 of them. The seventh
  course, Property & Vendor Management for Storage Sites (managers; not on
  the new-hire plan - `plan.json` lists a subsequence of `kb_academy.ORDER`),
  reads Asset Management, Tickets and the vendor Compliance tab the same way.
  KEEPS UP and the REFRESHER (Neil, 11/07/2026: "automatically stays current
  as the modules evolve"; a billion-dollar program): a course carries
  `teaches` (Nexus modules, matched to What's New entries' `module` through
  `kb_currency.same_module`); the daily `kb_currency.run` flags a published
  course (`review_flag`, one owner bell) when a Released entry about a taught
  module is newer than `reviewed_at`; Publish and `POST
  /kb/courses/{id}/reviewed` clear it; `GET /kb/learn?module=` feeds the Help
  panel's Learn This Screen card. `kb_refresher` is spaced repetition:
  `kb_refresher_items` (RLS on dev and prod) seeded from passed courses'
  banks, three due questions a day (`/kb/refresher/today`, `/answer`),
  the interval doubling to 60 days on a right answer and back to one on a
  wrong one; never a score, never chased; the card is `training/Refresher.jsx`
  on My Learning and the `refresher` Dashboard widget. Courses 8 to 10
  (Fundamentals of Accounting, Intacct Fundamentals at Greens, Leading With
  Nexus) are for managers; `departments` on a course.json shelves it.
  Pull nothing from the web into a course: an outside
  image has a license and teaches nothing about our sites. DRAWINGS (Neil,
  11/07/2026: "a drawing of what they look like") are the one illustration
  library: `kb/components/drawings.jsx`, line drawings by name on a 200 x
  110 canvas in one style (ink line, soft body fill, green glass, one
  accent), shown by the `drawing` and `drawings` figure kinds;
  `kb_blocks.DRAWING_NAMES` is the same list (its test keeps them equal) and
  the content test fails a name that does not exist. A new drawing goes in
  both lists; never a second illustration path or an image file. The
  library also holds the site itself (the fence, the gate, the buildings,
  inside a unit, the roll-up door, the hasp, the cylinder core) and the
  three shapes of space from above (drive-in, pull-through, angled).
  THE LESSON PAGE (Neil, 12/16/2026: the self-storage and RV courses "still
  look bad from a layout and content perspective"): a lesson is ONE reading
  column - words, tables and figures share both edges
  (`.kb-lesson-article`, `--kb-measure`) - never prose at one width and
  tables and figures at another. A figure has no box and a gallery no tinted
  tiles; a table has no tinted header; a callout in a lesson is an icon and
  words between two hairlines. `sizes` is one row a size (the floor to scale
  on the left, its name and what fits on the right). A `drawing` with
  `callouts` NUMBERS its parts and names each in a key
  (`drawings.jsx DRAWING_MARKS`: where each mark stands, in the key's order -
  a lesson may name fewer parts, never more; `drawings.test.jsx` reads the
  package). `plan-site` is a whole site from above. The lessons of those two
  courses share one shape (`kb_seed/academy/README.md` "The shape of a
  lesson"): a lead paragraph with no heading, 3 to 5 plainly named sections,
  one Key Points, a picture in every lesson, never the same facts as a
  figure and a table.

  A COURSE READS LIKE DOCUMENTATION (Neil, 12/24/2026: the courses "look
  cheap and unprofessional compared to the documentation module"): the
  course home and the lesson are built from Documentation's OWN page parts
  (`.docs-article`, `.docs-crumb`, `.docs-h2`, `.docs-lede`, `.docs-facts`,
  `.docs-gains`, `.docs-toc` in `style.css`) at Documentation's type scale
  (15 body, 18 section, 32 title) and in the brand's color - `.kb .kb-course`
  in `kb.css` only places them; never a second set of page parts, sizes or
  an accent of its own. The lesson is Documentation's three columns: the
  lesson list (one line a lesson, a check when done), the article (the path,
  the title, the summary, a facts strip - not on a phone, whose strip already
  says it), On This Page from the lesson's `headings`. Nothing in the course
  is sticky (`.viewport` never scrolls itself). The rest of the Knowledge
  Base keeps its green (Neil, 12/24/2026). A lesson may carry `part`
  (front matter `part:`, or "part" on a page or checkpoint entry in
  course.json; kept by `_norm_lessons`, sent by `_course_learner`): the
  outline and the lesson list name a part once, over its first lesson, as
  Documentation's index groups its pages. `Blocks` stamps a heading with
  `data-h` (its words as a slug) so a lesson's closing lists are dressed by
  name: Key Points as Documentation's What You Get panel, Common Mistakes as
  its Good To Know rows, Try It Now as ticked rows. THE PICTURES
  (`kb/components/Screen.jsx`) are drawn as Documentation's are
  (`support/docShotKit.jsx`): the app's own menu in its groups (My Desk,
  Work; a module from further down joins under Modules and is lit), the
  header with Quick Actions, the bell and Help, the app's sizes (12 label,
  13 body, 15 title), brand marks with a white ring beside what they name,
  the key in ringed numbers, on Documentation's mist panel - never a second
  look for a Nexus screen.

- **Corrective Action (Neil, 12/07/2026, `hr_incidents.py`,
  `hr_incidents_catalog.py`, `routers/hr_incidents.py`, `frontend/src/incidents/`,
  process https://claude.ai/artifact/2YCFFMizm7HVTo7X4kTAW8).** HR > Incidents.
  MANAGERS run it: the employee's manager line (or HR for the company) writes
  the incident AND picks the level on one sheet - Nexus suggests it from the
  12 months before (`suggest`: Coaching, Verbal, Written, Final, Termination
  Review; another level needs a one-line reason) - then issues the notice
  themselves. HR gets a COPY (a bell when issued and when signed or refused,
  every case in HR > Incidents, HR Notes, Void); nothing waits on HR ("it all
  doesn't have to go first to HR"). ONLY the exceptions go to HR first (Neil
  confirmed the list): an item that always holds (harassment, threats,
  fitness for duty, honesty or falsified time, a missing deposit, tenant
  data...), sick call-ins, three days of no call / no show, a yes to the
  screening question, and a Final Written Warning, a suspension or a
  termination (`HR_FIRST_LEVELS`); HR does the protected-reason check, then
  hands it back to the manager to issue; a suspension or termination also
  needs a Super Administrator. Employees only (never a contractor). The
  notice is delivered the manager's way each time: Nexus Sign (link_kind
  `corrective_action`, the employee signs FIRST, then the manager; kept out of
  the broad envelope lists like a performance review) or printed (Print and
  Download PDF any time; record Signed or Refused to Sign - a witness is
  required - and attach the scan). The notice never carries the screening
  answer, pay notes, evidence or HR's notes; HR's review is stripped from
  every response to anyone else. Pay is never priced here - a case points at
  the Time Sheet. Nothing is deleted (Void keeps every row). Six tables, RLS
  on dev and prod at release; the routes are on `auth.TEAM_ALLOWED_HR_ROUTES`
  (each checks its own reach). Counsel reviews the notice before the first
  production notice.
- **Employee Compensation (Neil, 12/01/2026, `routers/accounting_compensation.py`,
  `components/accounting/CompensationReport.jsx`):** what a person COST is the
  Intacct ledger's (the lines carrying the employee); what they are PAID is
  the pay setup in People, read by `GET /accounting/compensation/pay` through
  Pay & Benefits' own history rule (`hr.rate_history_list`) - never a second
  history rule, never the ledger for a rate. Neil's calls: whoever opens the
  report (Accounting at Full, the identity check, no entity limit) also sees
  pay and pay history - no new grant; Annualized Base is the hourly rate x
  2,080 hours or the monthly salary x 12 (`COMP_ANNUAL_HOURS`), and a currency
  is never converted or added to another. A rate is compared only with the
  same kind of pay in the same currency (else the row says what changed).
  Pay never lands on a ledger row whose People code names somebody else
  (`withPay`). A person working here with a pay rate and nothing on the
  ledger is a row that says so. Cost Per Hour Worked, Burden %, Overtime %
  and Change From Prior Year % are worked out, so they do not drill down -
  and Cost Per Hour shows only when Time Clock has hours for every month of
  the person's in the range (`hourParts`). What is missing is said in plain
  lines above the table - no tiles. **Import Earlier Pay History** (Pay
  Changes; also needs `hr_comp` at Editor) writes `payroll_rate_history`, the
  table every Time Sheet is priced from, under ONE rule: every imported day
  is before the first day Nexus has for the person and the last imported
  rate is the one Nexus already has from then, so no priced day changes
  (`plan_pay_history`; `test_accounting_compensation_pay_import.py` walks
  the punch days). Never loosen that rule - a change from a day Nexus
  prices goes through People > Pay & Benefits.
  **The 12/17/2026 pass (Neil: "see an individual employee in a very clear
  manner ... how much of a bonus we want to give and what they've earned to
  date as well as what may have been spent on their behalf"; he approved the
  pictures).** This report is Accounting's and management's reading of a
  person; People stays HR's - the pay setup is read from it, never changed
  here. The same ledger lines are read TWO ways. Intacct's layout is
  unchanged and still ties to Intacct's own report (the Intacct Layout
  button on a person, every old column under Columns). Beside it every cost
  line has a KIND and ONE place adds the kinds up, the server's `with_totals`
  - never a screen: `paid` (wages, and FEES booked to the person, a fee paid
  through another vendor naming the vendor), `onTop` (benefits, employer
  payroll taxes, workers' comp), `support` (every other expense line carrying
  the person - fuel, materials, software) and `allIn`, the three together.
  Cash advances (63306) are SHOWN, given less repaid, never counted as cost.
  Burden % is `onTop` over gross pay - support is not burden. The employee's
  side (deductions, taxes withheld, Net Pay) is the PAYROLL JOURNAL's alone
  (`PAYROLL_JOURNALS`): read from every journal, Net Pay was 51,272 high for
  2026. Net Pay is worked out (it opens how it is made, never ledger lines),
  is "Not known" when the payroll journal carried nothing for the person -
  never a guess - and a difference from what payroll credited to Payroll
  Liability is said (`netPayGap`). LIKE FOR LIKE: a period still running is
  read through today (Pacific) and compared with the same days a year before
  (`through`). The list opens on ten columns that fit, by name; what it has
  to say is one sentence, what is missing one link, the long note How to Read
  This. A NAME opens the person on a PAGE of their own
  (`CompensationPerson.jsx`, `GET /accounting/compensation/person`), never a
  side panel: the period's cost and its three parts, Pay Today, the bonuses
  given year by year with the reason where one was added on a Time Sheet,
  Year by Year, Line by Line against the same days before, Month by Month,
  and Open With (an advance owed, vacation not taken, reimbursements waiting,
  equipment in hand - read-only, shown to whoever opens the report, no new
  grant, never counted as cost). The period figures on that page are the
  LIST'S OWN ROW, so the two never disagree; a read that answers for more
  than the one employee shows nothing (424). **Bonuses** (the view, and Work
  Out a Bonus on a person) is a SCRATCHPAD: what is typed stays in that
  browser for that person (`compensationPerson.js readBonusDraft`), is never
  saved to anybody, sent or paid, and paying a bonus stays on the Time Sheet
  - never add a save, an approval or a payment to it without Neil. A bonus's
  payroll taxes are the person's own rate in the period (none for a
  contractor or pay in another currency), and rupees are never added to
  dollars. NOT CHANGED until Charmi confirms how they are booked (Neil,
  12/17/2026): Health Insurance (Company) is still the debits on 61903 and
  the 401(k) company contribution every line on its account. The columns are
  ONE list a view (`compensationColumns.js`), the panels
  `CompensationPanels.jsx`; a new figure is a line in `compensationModel.js
  LINES` and a sum in `with_totals`.

- **Expense Roll (Neil, 12/02/2026; named Monthly Recurring Expenses until
  Neil renamed it 12/16/2026, with Monthly Recurring Income now Income Roll
  and its own Income Roll view now All Income; keys stay `mre` / `mri`;
  `routers/accounting_mre.py`,
  `routers/accounting_mre_months.py`, `components/accounting/MreTab.jsx`,
  `mreExceptions.js`, plan https://claude.ai/artifact/MfGzNC58tf3XCepkbu2fB6).**
  COVERED: a payment on a line that is not monthly covers its whole period
  from the month it posts ("It should highlight the whole year that applies
  to that payment so it doesn't look like payments are getting missed") -
  those months read Covered, the line says "Covered May 2026 to Apr 2027",
  and the next one is due the month after; the server judges it, never the
  screen. Over is red with an arrow. A MONTH NOTE is one row per line and
  month (`recurring_expense_month_notes`, RLS on dev and prod): the note and
  an optional reason, who reviewed it and the figure they saw, and the task
  made for it - every month opens (its ledger lines when something posted,
  its note either way) and a noted month carries a dot. EXCEPTIONS is the
  months that are off, sorted by what to do, by RULES (no AI): Fix The Line
  (the line's own amount or variance is out of date - a change is suggested
  with its effect and nothing changes until its button is pressed), Needs A
  Look (a note, Create Task through New Task's one door, Mark Reviewed) and
  Waiting On The Books (the month just ended reading Missed, until the
  15th). A month is To Review or Reviewed, nothing else; a reviewed month
  comes back by itself when the ledger figure changes. The button counts
  Needs A Look only. A Missed month is handled in Exceptions, never in
  Completeness, which keeps to how the line is set up. Never add a second
  note store, a state beyond the two, or a fix that applies by itself.

- **Tax Returns (Neil, 12/22/2026, `components/accounting/tax/`,
  `routers/accounting_tax_returns.py`): our books on the lines of each
  company's return, to project a year and to check the CPA.** It replaced the
  eight draft tax reports (their links land here). Reports > Tax Returns,
  `tax-returns:<year>:<entity>`. Our figures are NEVER stored: the ledger is
  read live and laid on the form by ONE engine (`engine.js buildReturn`), a
  form is one data file (`forms/*.json`: Form 1065 with the December 2025 Form
  8825, 1120-S, 1120, CA 568 for a single-owner LLC), an account's line is by
  account NUMBER (`accountMap.js`, from the workpapers behind the filed 2025
  returns) unless a person changed it (`accounting_tax_lines`: this company's
  row, then every company's). A new form or line = the JSON file and
  `backend/tax_forms.py` together (`test_tax_forms.py`). What a company files
  and on which book is `accounting_tax_profiles` (seeded once from its 2025
  return, then changed on the screen); a company with no book set shows no
  figures - never guess one. The CPA's PDF is read IN THE BROWSER
  (`readReturn.js`, rules, no AI) and is never uploaded or kept - a return
  carries Social Security numbers, and the server refuses text that looks like
  one; only the line amounts a person saw are saved, with their notes and
  typed estimates (`accounting_tax_returns`, rev guarded, both tables RLS).
  Why a line differs (`explain`) and what to ask (`checks.js`) are rules, and
  each is a question for the CPA - never a verdict or a change to a figure. A
  projection is the closed months as posted plus, for each month left, what is
  already posted or the same month last year (`project.js`). The page reads
  like the form (`tax.css`): number, dots, figure, a quiet check when the CPA
  agrees, words only where a line differs. Round two (Neil, 12/23/2026: "make this functional and amazing"):
  the running year's list says where EVERY company is heading (each read by
  month, four at a time, `readRunning`, laid by `projectReturn`), never "so
  far". Add CPA Returns takes every PDF at once (`manySheets.jsx`): whose it is
  is the name at the head of most of its pages (`companyOf`), its form, year and
  book are on the paper, a person looks and saves, and each goes through the
  single return's own save - still nothing uploaded. Worth Asking opens every
  open question in one place to copy; nothing is sent. The books are read once a
  company and year; the map, a typed figure and a form line are worked out in
  the browser. A typed "rest of the year" is KEPT as the line's whole year, so a
  month closing never counts it twice. Only years with whole books are offered
  (`yearsOf`: six companies' Intacct books begin January 2024). `netGap` is the
  one answer to "how far is net income", null when a return does not say - never
  a guess. A new layout of the CPA's PDF is a made-up case in `tax.test.js`,
  never a real return in the repository. Personal returns (Form 1040) are
  not here yet - Neil's phase two. Nothing is written to Intacct, sent or
  filed.

- **Reclassify Transactions (Neil, 12/18/2026; Urmi asked, built 12/22/2026,
  `routers/accounting_reclassify.py`, `components/accounting/ReclassifyTab.jsx`).**
  Accounting > Trackers, beside Ask My Accountant, for Accounting at Full only:
  any account's lines for a period (This Year by default), many ticked at once
  and given a new account, department or location. Neil's calls: any GL
  account, no second approver, the push limit is AMA's setting (200 at most),
  every batch kept (`accounting_reclass_batches`: who, when, each line as it
  was), and a bookkeeper (the AMA Bookkeepers list - Nexus has no Controller
  role) may Undo or Edit & Push Again. There is ONE write path: a batch stages
  AMA's own change records (`AccountingAmaLineReview`) and goes through AMA's
  preview and push, editing the ORIGINAL Intacct entry and reading it back -
  never an amount or a date, never a second push. Undo is a new batch that
  puts each line back as the batch found it, previewed and pushed the same
  way. Never add a reclass write around it.

- **The journal entry editor (Neil, 12/23-24/2026: "change, add lines, change
  amounts, everything, as long as it all remains in balance and works with
  Intacct as intended. Absolute accuracy 100%"; `backend/entry_edit.py` the
  rules, `routers/accounting_entry_edit.py`,
  `components/accounting/entryEditor/`, guide `docs/Journal-Entry-Editor.md`).**
  ONE editor for an Intacct entry: Edit Entry on every screen that opens one,
  Open Journal Entry in Ask My Accountant, and + New for a NEW entry (Manual
  Journal Entries, a journal's own page). It is the ONE place an amount, a
  line or a date changes and an entry is made - never a second write path.
  Who: the people who may push (`ama_review.may_push`), on a computer, inside
  their entity access. No second approver (Neil, 12/24/2026). On for all of
  them; `NEXUS_ENTRY_EDIT_BOOKS=false` is the emergency switch, never a list of
  testers. Money is whole cents and a side; debits equal credits and every
  entity balances; a line is matched by its Intacct number, never its place; a
  reconciled line and the bank's own line never change. Only what the review
  showed is posted, ONCE, then read back line by line; an answer that never
  came is Check In Intacct and is never sent again. A new entry has no number
  until it exists: what its journal held is noted before the post, a lost
  answer is settled by finding the entry, and one Intacct already has, line
  for line, is refused. History is kept for good; Put Back is a new change.
  **Reconciled and closed are said in words** on every entry (Neil,
  12/24/2026: "make very clear"; `EntryStatus.jsx`, `GET
  /accounting/entry-editor/status`): a period is closed by Intacct's own open
  date for the entity or the date in AMA Settings, and what Intacct did not
  answer is Not Known - never "open", never "not reconciled". A new screen
  that shows an entry uses `EntryDetail` and gets all of it. Dev never writes
  to Intacct (`dev_guard.py`) - a live test is production's, on a throwaway
  entry Neil approved.

- **Nexus Status (Neil, 12/10/2026, `routers/status.py`, `frontend/src/status/`,
  `docs/Nexus-Status.md`, plan https://claude.ai/artifact/NxH8dvarVc2NXHxorNEj8L).**
  What is broken or planned, told once by IT: What's New > Status (everyone
  inside; never a guest), one quiet line on a module a live post names, the
  Help panel and the ticket form with Me Too (one "Fixed" bell per person,
  rows locked), a line on What's New > Latest. It REPLACED Known Issues (moved
  in once; `PUT /help-center/known-issues` answers 410) - never a second
  "known issues" list. The modules are the left menu's (`statusModel.COMPONENTS`
  from `Sidebar` NAV). The `status` grant posts (Editor) and removes (Full);
  an Administrator is Full by tier. A Down incident sends ONE Teams message and
  ONE email to the grant holders - never a text message (Neil). The 90-day
  marks come from the posts, never from measuring; nothing is resolved by
  code. Neil, the same day: a post may be about LOCATIONS (work sites; Status
  Editors - IT and Maintenance) or ONE CONSTRUCTION JOB (its managers and
  superintendent; read only by those who may open the job), name the systems
  out (internet, phones, a gate, power...) and TELL THE PEOPLE AFFECTED
  (`routers/status.audience`: the site's people by allowed work sites and its
  shift groups, or the job's people, plus Also Tell - never a guest or a
  tenant): one bell a person rewritten in place, one "Fixed" word, Teams or
  email when picked. Never a second announcement path for an outage. The copy outside Nexus (`functions/status-feed.js`, KV `NEXUS_STATUS`
  + secret, the API's `NEXUS_STATUS_MIRROR_*`, the uptime probe) is headlines
  only - never a person, an email or a count - and feeds the red reconnecting
  bar; off until Visesh sets it up.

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

## Asset Management module

`frontend/src/asset/` (the module, mounted by `views/AssetModule.jsx`) and
`backend/routers/property_assets.py`. The data is real: 24+ properties,
vehicles and equipment with their records (warranties, inspections, plans,
utilities, AHJ, vendors, maintenance, permits, timeline) and an activity log.

- **Saves are per row** (Oct 21 2026): `useNexusStore` diffs the store before
  and after every change (`lib/diff.js`) and `lib/sync.js` POSTs only the rows
  that changed to `/property-assets/changes`; each row carries the `_rev` it
  was read with and a row the server changed since comes back in `conflicts`
  (the tab re-pulls and says so). Never bring back a whole-portfolio save from
  the client - `PUT /workspace` is an officer's seeding tool only.
- **Privacy and scope are the server's**: `GET /workspace` returns only the
  assets the caller may see (`private` assets are officers' alone -
  `property_links.can_see_private`; `nexus_access_scopes` rows for
  `property-asset` narrow the rest) and every row write is checked the same
  way. Only an officer sets or clears Private.
- **Company is a field, not a wall** (Neil, 11/03/2026): every asset carries
  `companyId` (`property_links.property_company` reads it; the old guess is
  only the fallback). Administrators SEE every company's assets - never add
  a company wall to the asset reads. Only ASSIGNING a company is limited to
  the companies the saver may use (`_check_company`, refused per row).
  A ticket on a property files under the property's company (Neil,
  11/03/2026) - ONE rule, `ticket_property_company.resolve`, called by
  `file_ticket`, Batch Create and the re-point on edit; a blank company or
  a filer / requester / assignee who could not see that company keeps
  today's company; preventive `trusted_company` still wins.
- **A property may pin its Egnyte folder** (Neil, 11/03/2026): `egnyteFolder`
  on the asset (Details > Egnyte Folder, Find Folder lists name candidates
  from `GET /property-assets/{id}/egnyte-folders`), checked on the row save
  (`_check_egnyte_folder`: inside the property roots, normalized, no '..').
  Construction files go to the pinned folder FIRST; a pinned folder Egnyte
  says is missing never falls back to a name match or the root - the sweep
  HOLDS the files (`egnyte_status='held'`) until it is back or re-pinned.
- **One Place (Neil, 12/05/2026, `backend/place_links.py`, plan
  https://claude.ai/artifact/2ATVB5Ee6F7EA7tSvCbeuz).** A property CARRIES
  its connections on its own row: `companyId`, `entityCode`,
  `cubbyFacilityId` (one Cubby facility) and `workSiteIds` (work sites from
  the Location Library). `place_links.py` is the ONE rule every module reads
  (`property_for_facility`, `facility_for_property`, `property_for_site`,
  `sites_for_property`, `entity_code`, `deals_for`, `marketing_site`) - never
  a second match, in any module. A confirmed connection always wins; the old
  match (the ticket rules' override map, the site model, the exact name)
  answers only for a facility nobody has confirmed, so a release changes no
  ticket, unit list or map by itself. Nothing connects by itself: Nexus only
  SUGGESTS (plain rules, no AI) and a person confirms, under Settings >
  Companies > Property Connections (`routers/place_connections.py`,
  `asset/settings/PropertyConnections.jsx`) or on the property's own Details.
  One facility is one property and one work site is one property; a parcel
  with nothing of its own reads its lead property's. Connections are written
  ONLY through Asset Management's per-row save (`place_links.check_row`
  inside `_apply_changes`; a row saved without the keys keeps what it has) -
  never a second write path. A private property, or one outside the caller's
  asset scope, is never named ("a property you cannot open"). An investor
  deal's property stays on the deal (Investor Relations' own save); Google
  listings and ads campaigns stay matched in Marketing and a property reads
  them through its facility - never store either twice.
  The property's page shows the whole place from ONE read, `GET
  /property-assets/{id}/place` (`place_view.for_property`): Connected To under
  the name, then Operations (unit counts only - never a dollar figure or a
  tenant), On Site Today, the tasks in the facility's Tasks project and
  Marketing and Underwriting (the deals about the property or its facility -
  name, kind and stage, never a figure; `place_view.underwriting`) on the
  rail (`asset/components/asset/PlaceLines.jsx`). Each
  section is read by ITS OWN MODULE'S access rule and is null - not drawn,
  never "you may not see this" - for anyone that rule would not let in; a new
  section does the same and never widens what a person could already open.
  Another module opens Operations on a facility through
  `operations/facilityChoice.js openFacility`.
  The same read from the other side: Operations with one facility picked
  shows ONE line under its filters - the property, its open tickets, the
  facility project's tasks, its jobs, who is on site, Report a Problem -
  from `GET /facility-ops/places?ids=` (`place_view.for_facility`,
  `operations/FacilityPlaceLine.jsx`), and Needs Attention adds unassigned
  tickets and, only when Cubby's own count shows none, overdue Nexus tasks
  (`facilityPlaces.placeAttention`) - never a second count of the same work.
  A place's NAME is a link wherever it appears (leases, the shift card's
  site, Marketing's picked property, an investor deal): ONE index, `GET
  /property-assets/place-index` (`place_view.index`, only the properties
  the caller may open; asked only by someone with Asset Management), read
  through `lib/placeIndex.js` (`PlaceIndexProvider` at the screen's root,
  `usePlaces()` in a row) and drawn by `components/PlaceLink.jsx` - plain
  words when there is no answer. Never match a name in a screen. A lease
  carries its property (`leases.property_asset_id`, picked on the lease
  form); until one is picked it opens the one property on its ledger
  entity, and nothing when two keep those books
  (`place_links.property_for_lease`). A Tasks project opens from anywhere
  through `tasks/openTask.js openTaskProject`.
- **Files are URLs**: photos and documents go browser -> the PRIVATE
  `asset-files` bucket (`lib/upload.js`) and the record keeps the canonical
  URL; the save refuses a new data: URL. `asset_files_migrate.py` moves the
  old inline ones.
- **Map points come from the server**: `asset_geocode.py` looks each address
  up once (Nominatim, paced, never a private asset) and keeps `geo` on the
  asset; the browser never geocodes.
- **Google Maps is the main way in** (Neil, 12/02/2026): a property's
  address and a vehicle's / machine's home base come first from the Google
  Maps link (`AssetMapLinkField.jsx` over the shared `WorkSiteLinkPanel`,
  `POST /property-assets/resolve-link` = the work-site reader); a typed
  address stays the other way, with "Find It in Google Maps". The link's
  point is the SERVER's (`asset_geocode.place_from_link` on the row save,
  the geocode loop for short / older links; `geo.source = 'link'`) - never
  taken from a tab. A changed link that cannot be read refuses the row; an
  older one never blocks a save (`badLink`, the address places it). No
  paid Google API (Neil's call).
- The strip is Overview / Maintenance / Records / Timeline; the seven record
  collections live under Records as a segmented control; `view` still holds
  the collection key, so deep links from bells, Critical Items and the
  Activity Log land on the right table.
- **Every open asset is a URL** (Oct 21 2026): `/property-asset/a:<id>:<view>`
  (`assetSub` / `parseAssetSub` in `lib/navigation.js`; the portfolio stays
  `/property-asset/asset-portfolio`, the shell's default sub). The module's
  state writes the segment and a segment arriving from outside (a pasted
  link, Back) sets the state - keep both effects; never navigate by setting
  `activeId` from a URL anywhere else.
- **The street line is the street**: `splitAddress` (`lib/dataNormalization.js`)
  peels "City, ST ZIP" off `address` into city / state / zip / county on every
  load and on create, keeping the original line as `addressRaw`. Add Asset is
  one screen (class, name, one address line, type, stage); everything else is
  filled on the asset.
- **Nothing is deleted by code, ever** (Neil, Oct 21 2026 - the release must
  lose no data): the activity log is append-only (the GET bounds what a tab
  sees, the database keeps everything); Delete Forever works only from the
  Trash, a live asset is moved there instead, and the log stays; a stamped
  row is written only with the `_rev` it was read with - a save without one
  (a cached copy, an old tab) is a conflict, never an overwrite, and deletes
  carry `deleteRevs`; a change the server did not keep leaves no log entry;
  only a NEW `data:` file URL is refused (a legacy path or outside link is a
  link); what the migration or geocoder did to a row travels with a tab's
  next save (`_carry_over`); `PUT /workspace` is refused on a deployed API
  unless `NEXUS_ASSET_SEED_PUT` is set; the save queue keeps a batch through
  404 / 405 / 429 / 401 (a deploy window) and drops only 400 / 403 / 413 /
  422, with a notice. The release runbook with the backups, the bucket and
  the verify lists: https://claude.ai/artifact/MZR3srrjuzCQQYHTMERgNU .
- Equipment and vehicles pair with Item Management (`AddItemModal`) - do not
  build a second warranty/serial system there.
- **The top menu (Neil, 11/17/2026 redesign):** the portfolio's header tabs
  are Overview (the landing tab, `asset-overview`), Properties
  (`asset-portfolio` - old links keep working), Fleet, Development,
  Maintenance, Dates, Activity (`lib/navigation.js` `PORTFOLIO_TABS`). Fleet
  and Development hide when empty, Maintenance until `useTabSignals` says the
  person may see it; a plain number after Maintenance / Dates (ModuleTabs'
  opt-in `count`), never a pill. Every tab's first row ENDS in "+ New" (Property /
  Vehicle / Heavy Equipment / Import) and "..." (Trash, Import, Export as CSV),
  on the same line as the tab's own first line (Mine / Everyone, the tab's
  sentence) - never a row of their own (Neil, 12/09/2026); only Properties
  puts its view's name on the left. An open asset's Back line
  names where it came from (`useTrailCrumbs`), never a bare arrow; its tabs
  are Overview, Maintenance, Records (a dropdown of the collections with rows
  plus "Add ..." for the empty ones), Timeline (only with rows), Activity;
  `AssetTitleBand` walks the list it was opened from ("< 7 of 23 >", J / K).
- **Properties is a register, not a page of cards:** List by default (the
  mode kept per person, `useTableValue('asset-portfolio', 'mode')`),
  Gallery and Map one click. ONE query model, `lib/portfolioQuery.js`:
  filters, FACETED counts, the smart search's phrase rules (no AI, like
  sayTask), the suggested views and the presets other tabs open
  (`goTab('properties', { preset })`), the view in the address
  (`asset-portfolio~<encodeView>`; the search words are never written),
  group sums. A parcel group is one row whose numbers SUM its parcels. "CA" and
  "California" are one state; managers are matched case- and space-blind; My
  Properties matches the signed-in name / email (`myNames`, the Overview's
  rule). Saved views are per person (`useTableValue('asset-portfolio',
  'views')`); sharing is Copy Link - never a shared-views store. Bulk Set
  Company / Asset Manager / Stage goes through the store, one row save and one
  Activity entry per asset (`lib/assetPatch.js` keeps the snapshot in step).
  RETIRED: the Needs Attention band on the portfolio, its chips and the red
  unseen-log badge, and the "Need a Company" chip (Neil approved) - replaced
  by the needs line under the summary, bulk Set Company and the Company
  filter's No Company. Data Gaps opens from the Missing Key Details view,
  Flagged from "Review N flagged fields"; never bring the band back.
- **Preventive maintenance (Neil, 11/03/2026, Construction plan phase 5).**
  Tickets ARE the work orders - no second queue. A preventive schedule is a
  `property_maintenance_services` row with `kind` calendar / floating /
  meter (`''` = the old service set from a resolved ticket), set under the
  property's Maintenance > Preventive Maintenance and run by the SAME daily
  scan (`maintenance_services.run_daily`, reminders_loop, switch
  `maintenance_services`) - never a second scheduler. Each occurrence files
  ONE ticket through `tickets.file_ticket` as whoever last saved the
  schedule; `property_maintenance_occurrences` (unique schedule + due key)
  is the idempotency key. A preventive ticket carries `service_id`,
  `pm_due_on` (Overdue) and `equipment_asset_id`; closing it by any path
  writes its maintenance record and moves a floating schedule on
  (`maintenance_pm_sync.py`). Meter readings are read from the asset's
  record (`odometer` + the odometer / vservice logs, `hours`), never typed
  twice. Scan to Request: site / equipment tags are `/tickets/place/<p>[/<a>]`
  (`maintenance/placeLink.js`), recognized by the ONE Items scanner and
  printed by the Items TagSheet; `routers/maintenance.py` holds the place
  sheet, Report a Problem, the walled roll-up and Workday's My Work.
  Review rules (11/03/2026): the ticket's company is the TEAM's
  (`file_ticket(trusted_company=)`, the team must be the property's
  company); a preventive ticket = `service_id` AND `pm_due_on` (a
  ticket-born service keeps its old behavior); a schedule save carries its
  `rev`; an occurrence already filed rolls the schedule on; the NEWEST meter
  reading counts (a drop rebases, a jump past 3 intervals waits for Confirm
  Reading); every date is the company's team-zone day
  (`maintenance_services.local_today` / `TodayCache`); resolving a
  preventive ticket by ANY path needs a photo (`require_finish_photo`).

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

## Underwriting module

`frontend/src/underwriting/` (mounted by `views/Underwriting.jsx`) and
`backend/routers/underwriting.py`; guide `docs/Underwriting.md` (Neil,
12/08/2026: "the first thing we plan in when we are thinking about
acquisitions or modifications ... generate an entire package for us to
review and tinker with"). Finance > Underwriting. Deal analysis for self
storage, RV and boat storage and every other income a storage property can
carry, with construction and phase planning.

- **Access is the `underwriting` grant** (Viewer reads and tinkers on screen
  with nothing saved, Editor saves, Full deletes from the Trash and keeps the
  shared Library; an Administrator needs no grant; never an outside guest).
  `lib/moduleCapabilities.js` has the level words.
- **The engine is the browser's** (`underwriting/engine/`: `run.js` the
  month-by-month model, `analyze.js` the verdict, `expr.js` the formula
  parser - never `eval`, `waterfall.js`, `strategies.js`, `starters.js`,
  `market.js`). The server stores a scenario's `model` and the headline
  figures worked out at the last save, so Deals and Compare never run a
  model; it computes nothing. Percents are stored as typed (6.5);
  `result.metrics.*` percents are ratios. One figure = one row in
  `defaults.js METRICS`; the rail, the rules, Compare, the package and the
  formulas all read that list - never a figure worked out in a screen.
- **Saves carry a rev** (a scenario's, the deal's, the market study's): an
  older one is a 409 the person settles (Keep Mine / Use Theirs), never an
  overwrite. A deal goes to the Trash; only Full deletes from there.
- **The look is the 11/17 rule, hard**: the deal is READ in sentences
  (`read.js` - the one place the words are written, for the screen and the
  package), then titled sections over hairlines. No tiles, no pills, no
  boxed sections, no colored bars. The verdict is a word in its color.
- **The market study is the DEAL's, not a scenario's** (`uw_deals.market`,
  its own `market_rev`, `PUT /underwriting/deals/{id}/market`, not on the
  Undo trail). `engine/market.js marketFigures` is the ONE place its figures
  are worked out - the tab, the read, the rules, the package and the Excel
  file read it. It moves no dollar by itself: it adds six figures a rule or
  formula can read (no study = no figure, and the rule says so) and warnings.
  Surveys are kept, never overwritten. COMPARABLE SALES (12/09/2026) are in
  the same study (`sales`, 60 at most): what each sold for, its size, cap
  rate and day; `marketFigures().sales` holds our price a sq ft
  (`ourPricePerSf`, the engine's own Price per Sq Ft) and our exit cap rate
  against them. Averages count each sale once. Sales stay with the deal - a
  saved Competitor Set leaves them out. Bringing competitors in
  (`mergeCompetitors`) never doubles one up. From Operations reads
  Operations' own competitor tables read-only under Operations' own rule
  (`ops_access.reach`) - never a second competitor store there, never a
  write back.
- **AI is DORMANT here until Nexus AI is on** (Neil, 12/09/2026: "AI enabled
  features that are dormant until we connect Claude or other token based AI
  models"). Three helpers (`underwriting_ai.py`: draft the thesis and
  questions, read competitors from pasted text, fill a new deal from an
  offering memorandum) sit behind the ONE switch (`ai_switch.py`): off,
  `/underwriting/me` says `ai: false`, the screen shows one quiet line
  (`ai.jsx AiOff`) instead of a button, and each route answers 424. Never an
  Underwriting switch, key or setting. Every model call goes through
  `underwriting_ai._complete` - another token-based model is wired there
  only, and only on Neil's word. A helper returns a DRAFT: the server saves
  nothing, and nothing reaches the model or the study until a person ticks
  it. `test_ai_switch.py` and `test_underwriting.py` pin it.
- **The package is built in the browser** (`package/build.js` sections ->
  `pdf.js` pdf-lib, `xlsx.js`); a new section is one builder and one
  `PACKAGE_SECTIONS` row. The Excel file holds values, not formulas.
- **One chart kit (Neil, 12/09/2026: "more visuals that are relevant and
  clear ... very professional"; `underwriting/viz/`, guide "Graphics").** A
  picture is a spec (`viz/specs.js`, plain data, nothing when there is
  nothing to draw) -> `viz/layout.js layoutChart` -> two painters of the
  same list: `viz/Chart.jsx` on screen and `package/pdfCharts.js` in the PDF
  (vectors), so the picture reviewed is the picture sent. A new picture is a
  spec builder; a new kind goes in `layout.js` only when none fits. Never a
  second chart library here (no recharts under `src/underwriting`), never an
  image of a chart in the PDF, never a stat tile. A picture sits beside its
  table and never replaces the figures. One axis. Ours is green; the hues
  (`--uw-s1`..`--uw-s5`, `uw.css`) go out in their fixed order, never cycled;
  the neutral (`--uw-s0`: loans, what comes out, the lower side) only
  touches green; red and orange are never a series. The palette passed the
  color check in order, light and dark - re-run it before changing a step.
  Words never wear a series color. `viz/viz.test.jsx` holds the rules.
- **The Library** (`library.js LIBRARY_KINDS`, the server's `LIBRARY_KINDS`
  - keep the two in step): pieces of a MODEL are extracted and applied by
  `extract` / `applyItem`; a kind marked `market` (Competitor Sets) is the
  study's and goes through `toCompSet` / `mergeCompetitors` instead.
- **Packages received (Neil, 12/09/2026: "upload packages received and it
  should strip the data ... I'd like to use my tokens on that and build that
  into the mcp"; "Token route is good").** A package (`uw_packages`: the files
  a broker or seller sent, in the private `task-files` bucket under
  `underwriting/`) sits on a deal's Received tab or waits on no deal (Deals).
  What is read out of one is a READING (`uw_readings`) in ONE format
  (`underwriting_reading.py clean`, `engine/reading.js`), every figure with
  its source (file and page, or sheet and cell), whoever read it: `rules` in
  the browser (`intake/sheetReader.js`, `intake/pdfReader.js` - no AI, no
  tokens, nothing uploaded to read), a person's own `assistant` through the
  Nexus MCP (their tokens; Nexus calls nobody), or `nexus_ai` (dormant behind
  the ONE switch, through `underwriting_ai`). **A reading is a DRAFT: filing
  one changes no deal, model or market study** - a person goes through it
  (`intake/ReadingReview.jsx`) and keeps what they tick, one undoable change.
  The seller's figures go only where the model keeps what was PRESENTED
  (`inPlace`, `tax.currentTax`); the seller's income and expense lines are
  never put into our expenses; our own price and the deal's name and place
  are never ticked to be replaced. `underwriting_file_reading` is the Nexus
  MCP's ONE writing tool and all it writes is a draft (Editor; `docs/
  Nexus-MCP.md`) - never widen it, never hand a file link out through the
  MCP (text in parts, a scan's page as a picture), never add a reader that
  saves without a person. A new fact = one row in `underwriting_reading.FACTS`
  and one in `reading.js FACT_DEFS`.
- **One of our own places (12/09/2026, `underwriting_own.py`,
  `routers/underwriting_own.py`, `OurPlaceSheet.jsx`).** A deal may be tied to
  a property (`uw_deals.property_asset_id`) and a facility
  (`uw_deals.facility_id`) - ONE check, `routers.underwriting._check_places`:
  only by someone who could open that place in its own module, the same
  refusal whether it is missing or not theirs; the tie moves no number. A
  facility's units come in as a reading with source `operations` (unit types,
  counts and rents added up - NEVER a tenant, a unit number or a move-in
  date; cents to dollars; the "as of" day on the facility's own clock) and it
  is a DRAFT like any other. Nothing is ever written to Operations or Cubby,
  and what Operations held is never printed as the seller's. Operations' own
  rule decides the facilities (`_ops_reach`); someone outside it gets an
  empty list, never a name. A deal is the record kind `deal` (search, [[
  links, Mentioned In, Quick Actions > New > Deal) and the property's page
  lists its deals (`place_view.underwriting`) - each only with the
  `underwriting` grant and never with a figure. The words for a kind and a
  stage live in `engine/defaults.js` AND `routers/underwriting.py`
  (`KIND_LABELS`, `STATUS_LABELS`; `test_underwriting.py` keeps them equal).
  Packages Received in the package, the PDF and the workbook read ONE view,
  `package/received.js receivedView`.
- **Twelve months from our own books (Neil, 12/09/2026: "Trailing twelve
  months read is OK also"; `underwriting_books.py`,
  `routers/underwriting_books.py`).** A deal tied to one of our properties
  may bring in its Intacct entity's last twelve WHOLE months as a reading
  with source `books` - a DRAFT like any other. PULLING it takes all of: the
  Underwriting grant (Editor to file), a property the caller could open in
  Asset Management, that property's entity (`place_links.entity_code`), the
  Accounting grant AND the entity in the caller's entity access - anyone
  short of one sees no button and gets one reason that names no entity. Once
  filed it is kept on the deal for everyone with Underwriting (Neil's call),
  so it says in its own notes that these are our books, and it is never
  worded as the seller's (`engine/reading.js readerOf`). Operating expenses
  leave out depreciation, amortization, interest, income tax and the "other
  expense" section (named in a note); one line an account with its source;
  nothing annualized or estimated; no NOI fact. Only the server files a
  `books` reading - never the browser's packages route, never the Nexus MCP
  (no books tool, and a reading leaves there as counts only). Nothing is
  written to Intacct. `test_underwriting_books.py` pins it.
- **The Nexus MCP and Underwriting**: the Underwriting tools ride the one
  server and its sign-in (`routers/nexus_mcp_oauth.py`).
  `underwriting_file_reading` is a change like any other there: listed and
  run only on a connection that may make changes (`NEXUS_MCP_WRITE`, the
  person on `NEXUS_MCP_WRITE_USERS`, Can Make Changes on the token or the
  grant) - never by the Underwriting grant alone.
- **Key dates, When to Sell, Make Tasks (12/09/2026, guide "Key dates,
  tasks from open questions, when to sell").** A deal's key dates are the
  DEAL's (`uw_deals.dates`, saved through the deal's PATCH with its rev,
  cleaned by `_clean_dates`; the kinds' words live in `dealDates.js` AND
  `routers/underwriting.py DATE_LABELS`, kept equal by `test_underwriting.py`).
  `dealDates.js` is the one place their sentences are written; a date that
  slipped is red WORDS on the row's own line. They move no number and send
  NO reminder - no bell, email or task by itself; a reminder is Neil's call.
  When to Sell (`engine/whenToSell.js`) is `runModel` with the hold set to
  each year - never new math; a return that is simply highest for the
  shortest hold is said as a trade against profit and no year is offered.
  Open Questions become tasks ONLY through `tasks/AddSeveralModal.jsx` (the
  import engine) - never a loop of task creates, never by themselves.
- **Demo deals (Neil, 12/10/2026, `engine/demos.js`, `DemoSheet.jsx`).**
  + New > Demo Deal adds a made-up example of each kind (model, market
  study, key dates, a Downside) through the ordinary routes. A demo
  (`uw_deals.demo`) is its ADDER'S ALONE - every deal read goes through
  `visible_deals` / `_deal_or_404(db, id, user)`, so no list, search, chip,
  MCP tool or route shows anyone else's - and is never tied to one of our
  places. Remove Demo Deals moves the caller's own to the Trash. The kind
  marks, verdict icons and stage ladder (`marks.jsx`) are the module's look -
  icons in a line, never a tile or a pill.
- **Start the Raise (Neil, 12/10/2026, plan
  https://claude.ai/artifact/7iqqnPCdnAi6oDWDxL6FNn, `routers/ir_underwriting.py`,
  `underwriting/raise.js`, `StartRaiseSheet.jsx`, `DealRaise.jsx`,
  `investor/FromUnderwriting.jsx`).** An Underwriting deal Under Contract (or
  Closed) becomes ONE Investor Relations deal (`ir_funds.uw_deal_id`, unique) -
  never a demo, never twice - for someone with Investor Relations at Editor
  AND the Underwriting grant. The person ticks the terms it starts with; the
  figures are the SAVED scenario's (`raise.keptFrom`, the rev checked - a
  scenario changed since is a 409), worked out by the engine, never twice.
  The PLAN kept (`ir_funds.underwritten`: the headline as Underwriting saved
  it and the years of income, debt service and cash to investors) is read
  only by Investor Relations readers who ALSO hold the Underwriting grant
  (`GET /investor-relations/funds/{id}/underwritten`) - never in the deal
  list, never the investor portal. The waterfall is the DEAL's own editable
  tiers (`ir_funds.waterfall`; Neil: operating agreements read differently),
  copied from the scenario as a starting point. Update From Underwriting keeps
  the plan again and leaves the deal's terms alone. Someone without Investor
  Relations hears nothing on the Underwriting deal, not even whether a raise
  started. Nothing is sent to anyone.
- Six tables (`uw_deals`, `uw_scenarios`, `uw_library`, `uw_activity`,
  `uw_packages`, `uw_readings`): made on dev and prod with RLS on
  (12/09/2026, ahead of the first deploy). A NEW `uw_` table still needs RLS
  on both at its release.

## Markets & Rates

**Today's US rates and the stock indexes are ONE read (Neil, 12/21/2026,
`backend/routers/markets.py`, `frontend/src/lib/marketRates.js`): `GET
/markets`.** The Dashboard's Markets & Rates widget (everyone signed in may add
it - the data is public; never placed on a board by itself), Underwriting (the
Capital tab's lines, four rule figures, the package's "Rates on" line) and
Accounting > Loans ("variable rates under today's SOFR", the refinance line)
all read it through `readMarkets` / `useMarketRates` - never a second fetch of
a rate. Rates are the New York Fed, the Treasury and Freddie Mac; the indexes are the
last close from the St. Louis Fed's FRED, a day behind and said so - all free,
no key (Neil, 12/21/2026: "I want a free solution nothing chargeable": never a
paid market data feed or key). FRED stalls a User-Agent it does not know, so
its read sends httpx's own. It must never
fail (Neil: "bulletproof and doesn't fail ever"): sources read at once with
short timeouts, each keeping its last good value for a day, one read at a time
per worker, a failed source left alone for five minutes, every number checked
on the server (`rate`) and again in the browser (`cleanMarkets`), and the route
always answers 200. A new source is one `SOURCES` row with a parser that raises
on anything it does not recognize. Read only: nothing is stored but the
Refinance Spread (Settings > Accounting, `accounting.refi_spread_pct`, default
2.00%, Accounting Full or an Administrator).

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
  20-10-2026 on an Indian laptop (Neil, Oct 19). `npm run lint` (CI) fails on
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
