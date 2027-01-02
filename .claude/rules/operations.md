---
paths:
  - "frontend/src/operations/**"
  - "frontend/src/views/Operations.jsx"
  - "frontend/src/views/FacilityOperations.jsx"
  - "backend/ops_*.py"
  - "backend/routers/ops_*.py"
  - "backend/routers/operations.py"
  - "backend/routers/facility_*.py"
  - "backend/routers/unit_map.py"
  - "backend/cubby*.py"
  - "backend/test_ops_*.py"
---

# Operations and Cubby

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
  counted (autopay, the past-due line). Rate Management is five pages (Neil,
  12/31/2026, `PAGE_VIEWS`, `docs/reviews/Rate-Management-Pages.md`): each old
  page is a view of one, side by side in the bar, and its key still lands.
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
  Details show only at the facilities of the rules that turn them on
  (`ops_access.details_reach`, 01/01/2027), never at another rule's.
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
- **One filter bar on every page (Neil, 12/31/2026: "a really great filter bar
  like in accounting ... in a common way per page", `operations/OpsFilterBar.jsx`).**
  Accounting's ControlBar in one order: the period (or month) with arrows, the
  properties, ONE Filters button, what is picked in words, Clear Filters, then
  Find, Synced, Refresh and the view. A page never draws a filter of its own: it
  adds a line to `operations/pageFilters.js` (its data narrowed in `narrow`, so the
  sentence, charts and lists agree), or, when it keeps its own state, renders
  `PageFilters` with `usePageFilters`, which draws in the bar. A chart's bar or a
  figure sets those same Filters (`go`), never a second narrowing of a table. Views
  (`SavedViews.jsx`) keeps page, filters, properties and period in the person's
  profile. Page filters reset when Operations closes;
  the properties and the period are kept (Neil: yes to both).
  Saved views have their own profile key (`ops-views`, read again before every
  write); at 40 a new one is refused, never an old one dropped. The period
  arrows stop at the first and last day with daily figures. Stores another
  operator runs send past due by age with no tenants: `narrow` keeps that money
  under an age, and the page says what a tenant filter leaves out.