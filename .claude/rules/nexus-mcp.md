---
paths:
  - "backend/nexus_mcp_*.py"
  - "backend/mcp_pictures.py"
  - "backend/routers/nexus_mcp*.py"
  - "frontend/src/components/NexusMcpTokens.jsx"
  - "frontend/src/views/ConnectAi.jsx"
  - "frontend/src/lib/assistantReach.js"
  - "backend/data_dictionary.py"
  - "backend/test_nexus_mcp_*.py"
---

# Nexus from a person's own Claude or ChatGPT (the Nexus MCP)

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
  / 320xx) leaves as one line a kind; nothing posts to the ledger; never
  Employee Compensation, loans, tax returns, PFS, leasing tenants or investor
  books. Opening any of these wider is Neil's call.
  VENDOR AND CUSTOMER RECORDS (`nexus_mcp_partners.py`, Neil, 12/29/2026:
  "claude can propose"): `intacct_records` reads the list and the Clean Up
  checks, `propose_record_changes` files up to 50 at a time for a person to
  approve in Nexus - never approved, declined or sent from here, never a tax ID,
  a bank detail or a balance. The person's OWN assistant reads their mail with
  their own connector and names the email each change came from; Nexus reads no
  mail. The rules of the push are in `vendors.md`.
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

- **The full review (Neil, 12/28/2026: "Build it all"; `docs/Nexus-MCP.md` "What
  the Full Review Found").** A PERSON'S BOOKS never leave Nexus, marked or not:
  a person's entity, one at the top of the books whose name reads as a person's
  and that nobody marked a company, and everything under it. A statement of
  under 28 DAYS is refused when lines behind it are kept in Nexus. HR PAPERS are
  named by search or a reference only to someone with HR access ("if they have
  access to HR they should see it"); Nexus Sign's own tools still only count them. A file asked for by its
  reference says "You do not have access to this file" (never its title); a
  search never hints that a hidden file matched - it carries one constant line
  about HR access instead. `search` and `fetch`
  (`nexus_mcp_chatgpt.py`) are OpenAI's own shapes over the tools a person
  already has - never a reading or a rule of their own. A change that was made
  never reads as failed (`nexus_mcp_write.MADE`), and one whose record somebody
  changed since the preview is previewed again. What an assistant must know
  stays in the first 512 characters of the instructions. Arguments are put
  right in ONE place, `nexus_mcp_args.tidy` - never per tool.

- **Time Sheets and who is out (Neil, 12/31/2026: "mark this person as did not
  show today and it should show on their time card ... Manager should be able to
  edit through the mcp easily too"; `backend/nexus_mcp_time.py`,
  `docs/Nexus-MCP.md` "Time Sheets and Who Is Out", `test_nexus_mcp_time.py`).**
  A Manager and up or an HR Editor, their own people, never themselves, through
  the Time Sheet's OWN routes - never a second way to write a punch. Previewed,
  confirmed with a code that stops when the card changed, and the employee is
  told. Hours only: no rate, no dollar, and never approving, signing, unlocking
  or deciding a punch fix. DID NOT SHOW (`time_off_marks.py`) is a Mark Out
  reason nobody can request: on the card, no more alerts, still a no-show in
  attendance (`_leave_dates(no_shows=False)`). This replaces "never punches"
  for Time Sheets only; the SCHEDULE tools still never touch one.

- **One ask and one yes on the schedule (Neil, 12/29/2026; `docs/Nexus-MCP.md`
  "One Ask and One Yes", `test_nexus_mcp_schedule_flow.py`).** "Put Maria on
  Friday 8 to 4 at Riverside and let her know" is TWO calls: the draft, whose
  answer carries `shareNext` - `schedule_share`'s own preview and one-use code
  for exactly the people and days just drafted - and, after the manager's yes,
  the share. Nothing in the SCHEDULE rule above moved: the draft tells nobody,
  the code stops when the schedule changed since (previewed again, never a
  plain refusal), and a share that needs a reason says so instead of giving a
  code. A SHARE REACHES ONLY WHAT WAS PREVIEWED: the code carries a print of
  every row its preview showed, a row edited, removed or warned about since is
  previewed again, and a row nobody was shown (a draft added between the
  preview and the yes) is never shared - only the previewed ids go to the
  publish route (`only_ids`) and the answer says how many were left
  (`leftUnshared`). Never share by range alone again. The print covers
  everything about a row its person will see (`shift_log.snapshot`, the edit
  waiting, the note, jobsite, activities) and the preview SHOWS the note, break,
  type and jobsite; it also NAMES whoever loses a waiting shift request to the
  share (the route cancels those and bells them) - never the request's note. `schedule_share` takes `people` and hands them to the publish route's
  own `emails` filter (never with a team, never an empty list); without them it
  is every unshared change in the dates for the caller's teams, and the preview
  says which and NAMES everyone who will be told. A first name is looked for on
  the caller's own planner before the whole People list (`_person`) - it only
  finds a name, the route's own scope still decides. A "who can cover Friday?"
  read (Neil, 12/29/2026: "Ok"): `schedule_who_can_cover`, for whoever may
  change the planner - free, working, off (NEVER why), time off requested or on
  a company holiday, each person's scheduled hours that week and the planner's
  own warnings for a shift there; hours only, never a rate or a dollar. A
  jobsite on a shift (Neil, 12/29/2026: "Ok"): by name from the shift popup's
  own list, checked again by the route - but the jobsite of a SHARED shift is
  changed in Nexus, because the planner moves it at once and tells nobody. An
  open shift is filled through the planner's Assign (`move_to_person`) ONLY
  while it is an unshared draft with no request waiting: Assign on a shared one
  changes what the team sees at once and decides the requests of everyone who
  asked, with bells - refused, "fill it in Nexus, Team > Shift Planner".
  Shares through an assistant are 150 a day (Neil, 12/29/2026: "Yes set the
  limit to 150"); discards keep their own 10. A time of day is read as people
  say it (8am, 4:30 PM) in `nexus_mcp_args.tidy`, for the schedule and a
  part-day time off request alike; a bare 8:00 or 4:00 that would make a shift
  run overnight is refused before anything is drafted, never guessed. What a
  refusal says goes in a data field (`whyNoCode`), never in `next`. NO PHONE NUMBERS through an
  assistant (Neil, 12/29/2026: "Don't worry about the call that doesn't need to
  be done by Claude or nexus") - the manager makes the call; never add one to
  an answer. Still not built, Neil's call: deciding shift requests or swaps,
  putting a person back On the Schedule, anything about pay or labor cost.
