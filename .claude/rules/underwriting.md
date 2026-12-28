---
paths:
  - "frontend/src/underwriting/**"
  - "frontend/src/views/Underwriting.jsx"
  - "backend/underwriting_*.py"
  - "backend/routers/underwriting*.py"
  - "backend/routers/ir_underwriting.py"
  - "frontend/src/investor/FromUnderwriting.jsx"
  - "backend/test_underwriting*.py"
---

# Underwriting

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
