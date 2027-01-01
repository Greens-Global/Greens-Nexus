---
paths:
  - "frontend/src/asset/**"
  - "frontend/src/views/AssetModule.jsx"
  - "frontend/src/views/PropertyAsset.jsx"
  - "frontend/src/maintenance/**"
  - "backend/routers/property_*.py"
  - "backend/property_links.py"
  - "backend/place_*.py"
  - "backend/routers/place_connections.py"
  - "backend/asset_*.py"
  - "backend/maintenance_*.py"
  - "backend/routers/maintenance.py"
  - "backend/ticket_property*.py"
  - "backend/construction_permits.py"
  - "frontend/src/lib/placeIndex.js"
  - "frontend/src/components/PlaceLink.jsx"
  - "frontend/src/operations/*lace*"
  - "frontend/src/operations/facilityChoice.js"
---

# Asset Management and One Place

## Asset Management module

`frontend/src/asset/` (the module, mounted by `views/AssetModule.jsx`) and
`backend/routers/property_assets.py`. The data is real: 24+ properties,
vehicles and equipment with their records (warranties, inspections, plans,
utilities, agencies, vendors, maintenance, permits, timeline) and an activity log.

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
- **One permit, one row (Neil, 12/27/2026: "if it's the same it should say
  this already exists").** A permit is its NUMBER on a property (letters and
  digits only; "N/A" is not a number): `construction_permits.number_key` on
  the server, `asset/lib/permits.js numberKey` in the browser - change both.
  Asset Management's New Permit says "This permit already exists" with Open
  It and will not save; a job's form says the same for one on the job, and
  for one on the property's own list says adding it USES that row
  (`own_twin`), never a second. The server refuses a new double by any path
  (`already`, `newly_doubled`); a list that already holds one still saves.
  Every screen, date and count reads `mergedPermits` - never `asset.permits`.
  The property's authorities are "Agencies" everywhere people read, never
  "AHJ" (Neil, the same day); the stored key stays `ahj`.
- **The 12/27/2026 pass (Neil: "a full ui and UX pass").** A size is read
  from the words on file by its FIRST number (`format.toNumber`), one that
  cannot be right is left out of totals and named to fix (`lib/sizes.js`), and
  the edit form shows the words, never the number kept beside them. A
  property and its parcels sharing a date count once (`criticalItems.dateOnceKey`,
  `datesModel.countOnce`). A blank timeline phase is the phase above it
  (`timelineFields.phasedRows`). Nothing on file is one faint dash
  (`tabParts.Faint`), a missing photo the asset's icon (`shared/AssetPhoto.jsx`).
  Every tab of an open asset but Overview has the one-line title band
  (`AssetTitleBand compact`). Maintenance lists the tickets themselves, Fleet
  keeps vehicles and equipment apart, Activity is one line a change, Mark All
  asks first, and a table on a phone reads as rows (`.am-table`).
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
- **The 01/01/2027 review (27 fixes, one PR).** What is an EDIT is told by
  identity in `useNexusStore` - the very object that was loaded is never one -
  not by a flag: a flag re-sent every asset each time someone came back to the
  module. Details sends only the fields changed since the form opened
  (`detailSave.touchedOnly`), and both it and Push Fix write through
  `lib/detailSave.js applyDetail`. Anything that leaves the open asset goes
  through `guarded` in App.jsx, and other unsaved work on it joins with
  `editGuard.hold` (the photos). A permit or timeline row is kept by POSITION:
  a popup carries the row it opened on and `locateRow` finds it again before a
  write. Undo is `assetPatch.revertChanges`; a new date action needs its label
  in `UNDOABLE_FIELD_KEYS`. A log entry about a record carries its `recordId`.
  Save waits for an upload. On the server: a Delete Forever that did not remove
  the asset keeps its records; a restore gives up a connection another
  property took meanwhile and says so (`dropped`); `meterAt` (the server's
  stamp) dates the reading kept on an asset; a schedule keeps its day of the
  month in `due_day` and files nothing while its property is in the Trash.
