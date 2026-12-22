# Underwriting

Deal analysis for self storage, RV and boat storage and every other kind of
income a storage property can carry (a house, an office, retail, a cell tower,
a billboard, a land lease), with construction and phase planning. It is the
first place a purchase or a modification is planned: start a deal, and Nexus
hands back a whole package to review and change.

Neil, 12/08/2026. Finance > Underwriting in the left menu.

It is a screening model for our own decisions. It is not investment advice, an
appraisal or an offering document, and nothing in it is sent to anyone.

## Who has it

The `underwriting` grant (Settings > People & Access > Roles & Access), from
Supervisor up. Never an outside guest.

- **Viewer** opens every deal, its scenarios and the Library, changes any
  number on screen to see what it does (nothing is saved) and downloads the
  package.
- **Editor** also starts deals, saves them, adds scenarios, keeps the market
  study, moves a deal to the Trash and keeps their own Library items.
- **Full** also deletes a deal forever from the Trash and changes or deletes
  Library items other people shared.
- An **Administrator** needs no grant.

## How it is put together

- **A deal** is one property and one decision (Acquisition, Ground-Up
  Development, Expansion or Modification, Conversion, Refinance or Hold
  Review) at a stage (Screening, Underwriting, LOI Out, Under Contract,
  Closed, Passed).
- **A scenario** is one whole set of inputs for that deal. A deal has a base
  case and as many others as it needs (40 at most). Each keeps its own model.
- **The market study** belongs to the deal, not a scenario: the competitors
  are the same whatever strategy is tried.
- **The Library** keeps the pieces worth using again.

The engine runs in the browser (`frontend/src/underwriting/engine/`), so a
change shows its effect as it is typed. The server
(`backend/routers/underwriting.py`) is the store: it keeps each scenario's
model and the few headline figures the engine worked out at the last save, so
the Deals list and Compare never run a model. Every save carries the `rev` it
was read with; a save against an older one is a conflict the person settles
(Keep Mine / Use Theirs), never an overwrite. Nothing is deleted by code: a
deal goes to the Trash, and only a person with Full deletes it from there.

Nothing here calls Intacct, and nothing writes to another module.

## The tabs of a deal

| Tab | What it holds |
| --- | --- |
| Summary | The deal in a few sentences, the chart, the purchase, timing, the key dates, what the seller presented beside our own Year 1, the thesis and the open questions (Make Tasks). |
| Received | The packages a seller or broker sent, their files, and what was read out of each. See "Packages received". |
| Income | The income components (unit mix or leases), lease-up, rent growth, other income. |
| Expenses | Operating lines (a year, a unit, a square foot or a share of income), the management fee, property tax with reassessment on sale. |
| Market | Competitors, their rate surveys, new supply, comparable sales and the trade area. See below. |
| Build | Phases: what each builds, its budget, when it starts (a month, after another phase, or when occupancy reaches a level), how long it takes. |
| Capital | Loans (acquisition, construction, refinance), the exit, and the equity split with its waterfall. |
| Returns | Year-by-year cash flow, When to Sell, the price that reaches a target, two-way sensitivity tables, what moves the result most, the waterfall. |
| Logic | The rules a deal must pass, our own named numbers and our own figures written as formulas. |
| Scenarios | Scenarios side by side, and ready-made strategies to try in one click. |
| Package | The whole analysis as a PDF and an Excel file, section by section. |

The results rail beside the input tabs gives the verdict (Pursue / Works at a
Lower Price / Pass), each rule against its figure, the headline numbers and
what to check. Received, Market, Returns, Scenarios and Package take the whole width.

### Income components

Self Storage and RV and Boat Storage are unit mixes (count, size, occupied,
in-place and street rate, the phase that builds them). Residential, Office,
Retail, Cell Tower, Billboard, Land Lease and Other Income are leases (rent,
bumps, term, renewal odds, downtime). One deal can carry any mix of them.

### Strategies

Scenarios > Try a Strategy makes a new scenario from the open one: Build
Everything at Once, Phases Back to Back, Build as It Fills, Start a Year
Later, Do Not Build, No Debt, Downside Case, Upside Case. Only the ones the
deal can use are offered.

### Rules, numbers and formulas

A rule is a figure, a comparison and a value ("Levered IRR at least 15%"),
must-have or nice-to-have. The verdict is every must-have rule passing; when
one fails, Nexus looks for the highest price at which they all pass. A named
number ("Rent Bump" = 4) can be used in any formula; a formula
(`stabilized_noi / total_cost - 0.02`) becomes a figure of its own that a rule
can test. The formula language is arithmetic, comparisons, `and` / `or` /
`not`, and `min`, `max`, `abs`, `round`, `floor`, `ceil`, `sqrt`, `pow` and
`if(test, a, b)` - evaluated by our own parser (`engine/expr.js`), never
`eval`. A name it does not know is an error shown beside the line, never a
silent zero.

Today's rates (12/21/2026, `GET /markets`, `lib/marketRates.js`) are four more
figures a rule or a formula can read: Exit Cap Over the 10-Year
(`exit_cap_over_t10`), Loan Rate Over the 10-Year (`loan_over_t10`, the first
loan with a rate), 10-Year Treasury Today (`t10_today`) and SOFR Today
(`sofr_today`). Like the market study's they move no dollar, and with no rates
read there is no figure (a rule on one then does not pass). The Capital tab
says each loan's rate and the exit cap rate against today's 10-Year, and the
package's Debt section ends with one line, "Rates on <date>: ...". The saved
headline is worked out with the rates the screen had at the save.

## The market study and competitor tracking

`engine/market.js` is the ONE place the market figures are worked out
(`marketFigures`); the tab, the read, the rules, the package and the Excel
file all read it.

- **Competitors.** Name, operator, address, miles away, rentable square feet,
  units, year built, website, status (Open, Under Construction, Planned,
  Closed) and notes.
- **Rate surveys.** A survey is one competitor's rates on one day, for the
  sizes the study tracks, with where it came from (Website, Called, Visited,
  a broker, Operations, pasted text), its occupancy and the special on offer.
  Surveys are kept, never overwritten: the newest is "the market", the ones
  before it show how it moved.
- **Sizes tracked.** Each is compared with the unit type on Income named like
  it ("10x10 Climate" and "10 X 10 climate" are one size) unless it is tied to
  one by hand. Sizes From Our Unit Mix adds one for every unit type.
- **What it works out.** For each size: the competitors' average, low and
  high, how many were surveyed, ours against the average and the change since
  the survey before. Overall: our street rates against the market weighted by
  our own units, the competitors' occupancy, the storage the area has a
  person today and with everything planned plus what this deal adds, and how
  old the newest survey is.
- **Set Our Street Rates** puts the competitors' average (or a percent over or
  under it) on every matched unit type of the open scenario. It is an ordinary
  change: Undo brings the old rates back.
- **The trade area** (radius, population, households, income, growth, the
  source) is typed from a demographics report. Nexus does not look it up.
- **Comparable sales** (12/09/2026). Recent sales of properties like this
  one, typed from a broker, a county record or a data service: the property,
  the place, the day it sold, the price and the rentable square feet, and
  when known the cap rate, the source, miles away, units, occupancy when
  sold, year built, buyer, seller and notes (the last seven under the row's
  More About It). A study keeps 60. Nexus works out each sale a sq ft and a
  unit, the average, low and high a sq ft, the average cap rate of the sales
  that give one (and says how many do), and sets OUR price a sq ft - the same
  Price per Sq Ft as the rail (`ourPricePerSf`) - and our exit cap rate
  beside them. Every sale counts once in an average; a sale with no size has
  no price a sq ft and none is made up. One sentence says it (`read.js
  salesRead`), the table is edited in place, and one picture ranks the sales
  a sq ft with ours among them.
- **What gets flagged** is set per deal: the square feet a person at which the
  area reads as full (9 unless changed), how far above the market our rates
  may sit (10%), when a survey is old (90 days), and how far above the
  comparable sales' average our price a sq ft may sit (10%,
  `area.priceOverCompsPct`). Two more are fixed: an exit cap rate more than
  half a point under the sales' average ("We sell at a 5.5% cap; the
  comparable sales average 6.4%.") and a newest sale more than 18 months old.

The study moves no dollar by itself. It adds six figures a rule or a formula
can read - Our Rents vs. Competitors (`rent_vs_market`), Storage Sq Ft per
Person (`sf_per_person`), Competitor Occupancy (`comp_occ`), New Supply
Coming (`new_supply`), Our Price vs. Comparable Sales (`price_vs_comps`, 0.08
= 8% above their average a sq ft) and Comparable Sales Cap Rate (`comp_cap`)
- and warnings on the rail. With no study, or no sales for the last two, a
rule on one of them says it has no figure.

**Bringing competitors in** never doubles one up: a competitor already on file
(by name) gets the new surveys.

- **From Operations** reads the competitors Nexus already tracks around our
  own facilities, with their latest rates, read-only. It follows Operations'
  own access rule (`ops_access.reach`): someone who could not open a facility
  in Operations is not offered it here.
- **From a Saved Set.** Save These to the Library keeps a market's competitors
  and their surveys as a Competitor Set for the next deal there. Comparable
  sales are not part of a set: they stay with the deal they were gathered for.
- **Read From Pasted Text** is an AI helper (below).

The study saves by itself with its own rev (`PUT
/underwriting/deals/{id}/market`), is not on the Undo trail, and is carried in
the package (Market and Competitors, with Comparable Sales under it when
there are any) and the Excel file (Market, Rate Surveys, and Sales when there
are any).

**In the sensitivity tables** (12/09/2026): `sensitivityGrid` and `tornado`
take the study (`opts.market`) like every other run, so a figure that reads
the market answers in a table what it answers on the rail - a formula of ours
built on one included. Returns > Sensitivity offers Our Rents vs. Competitors
under Show once the study has rates to compare, and Our Price vs. Comparable
Sales once it has sales with a price and a size (they are the market figures
a driver there moves: Rental Rates and Purchase Price), and a rule on either
turns the cells that miss red. The study still moves no dollar in a table.

## The Library

Playbooks (a whole set of assumptions a new deal starts from; one can be the
default, for every deal or one kind), unit mixes, other income, expense sets,
build budgets, capital stacks, rule sets, logic (named numbers and formulas)
and competitor sets. An item is private until it is shared. Applying one
either replaces what is there or adds to it, and what belongs to this deal
(the price, the state, the thesis) is left alone.

## The package

Built in the browser, from the scenario on screen: Summary and Verdict, Thesis
and Open Questions, Property and Unit Mix, Market and Competitors, Year 1:
Broker vs. Ours, Packages Received, Sources and Uses, Construction and Phases,
Annual Cash Flow, Debt, Returns and Waterfall, Sensitivity, Assumptions. Any
section can be left out. The sections carry the same charts as the screens
(see Graphics), drawn as vectors. The Excel file adds the cash flow month by month, the
rate surveys as rows and a Received sheet; it holds values, not live formulas.
Summary ends with the deal's Key Dates when any are on file (the same
sentences the screen reads, then every dated row), and Returns carries When
to Sell (the read, its picture and a row a year) once the heavy part
(`packageExtras`) is worked out. The workbook has the dates on Summary and a
When to Sell sheet.

**Packages Received** (`package/received.js receivedView` - the ONE place it
is worked out, read by the preview, the PDF and the workbook) is left out
until the deal has a package. It says, a sentence each, what came, from whom,
when and what was done with it; prints the seller's trailing twelve months as
printed, with the page or cell beside every line (never a reading set aside,
never what Operations held about a facility of ours); and lists every figure a
person kept with where the files say so. One package behind every kept figure
is named once under the table; several get a column. A long package name goes
in a sentence because a table row does not wrap.

## Graphics (Neil, 12/09/2026)

"More visuals that are relevant and clear ... very professional." Every
picture in Underwriting comes from ONE kit, `frontend/src/underwriting/viz/`:

1. A **spec** - plain data that says what the picture is (`viz/specs.js`, one
   pure builder per picture; it returns nothing when there is nothing to
   draw, so a blank deal shows no empty chart).
2. A **layout** - `viz/layout.js layoutChart(spec, width)` works out every
   position and returns a list of boxes, lines, dots and words.
3. Two **painters** of that list: `viz/Chart.jsx` on screen (SVG, the
   theme's colors, a hover line with the figures) and `package/pdfCharts.js`
   in the PDF (vectors, never a picture of a chart). The picture reviewed on
   screen is the picture sent.

The kinds: `segments` (one bar split into its parts - who pays, income by
source, supply in the area), `hbars` (ranked bars from one baseline - where
the money goes, expenses, the budget, the unit mix, a figure across
scenarios, the comparable sales a sq ft with ours among them), `meters` (how full each size is), `bridge` (rent to net operating
income), `columns` (debt coverage against its rule, the equity's cash by
year, cash flow with the NOI line), `lines` (how it fills, spent so far and
the loan, a competitor's rates over time), `ranges` (each size's rate against
the competitors' low, high and average), `gantt` (the phases) and `tornado`
(what moves the answer most). A new picture is a new builder in `specs.js`; a
new KIND goes in `layout.js` only when none of these fits, and both painters
get it for free.

Where they are: Summary (cash flow and NOI), Income (How It Fills, From Rent
to Net Operating Income with a year picker, Income by Source, The Unit Mix at
a Glance), Expenses (Where the Money Goes, Line by Line), Market (Rates
Against the Market, How It Has Moved, Comparable Sales, Storage in the Trade
Area), Build (the
phases, Spent So Far and the Loan Balance, The Budget by Kind of Cost),
Capital (Debt Coverage by Year, Who Pays for It, Where the Money Goes),
Returns (What Goes In and What Comes Back, The Equity's Cash, What Matters
Most), Scenarios (One Figure, Every Scenario), Compare (One Figure, Every
Deal) and the package - a `chart`
block in `package/build.js` beside the table it explains.

The rules the kit keeps (the tests in `viz/viz.test.jsx` hold them):

- **Sentences and tables stay.** A picture goes where it says something
  faster than the table under it; it never replaces the figures and it is
  never a tile or a boxed number (the 11/17 rule).
- **One axis.** Two measures of different size are two pictures.
- **Colors mean one thing.** Ours is always green. The five hues
  (`--uw-s1` .. `--uw-s5` in `uw.css`: green, blue, magenta, violet, teal,
  with their own dark-mode steps) are handed out in that fixed order and
  never cycled; a sixth part folds into the last. The neutral (`--uw-s0`)
  is for what is not ours or comes out - the loans, a deduction, the lower
  side - and only ever touches green in one fill. Red stays a rule that is
  missed; orange stays the Live accent; neither is a series color.
- **The palette is checked, not judged by eye.** Each step was run through
  the color check (lightness band, colorblind separation between neighbors,
  contrast on the light and dark surfaces). Re-run it before changing a
  step, and keep neighbors beside neighbors - the set passes in order, not
  for every pair.
- **Words are never a series color.** A legend names two or more things;
  figures sit at the end of the bar or line they belong to, and only where
  they fit.
- Bars are thin (24 at most) with the data end rounded; fills that touch
  keep a 2px gap; a rule to pass is a dashed line named in the legend.
- **On a phone a name stands over its bar** (a picture narrower than 460):
  beside it either the name is cut short or the bar is a sliver. Axis words
  never sit on each other - the middle one first, then the ones that fit;
  period names step evenly back from the last; figures on the caps are all
  there or none; a figure never sits under the marker line.
- No chart library in Underwriting - `recharts` is no longer imported
  anywhere under `src/underwriting`.

## AI helpers - dormant until Nexus AI is on

Three helpers are built and switched off:

| Helper | Where | What it does |
| --- | --- | --- |
| Draft With AI | Summary > Thesis | Writes a thesis, the risks the figures point at and questions to ask, from the deal's own figures. |
| Read From Pasted Text | Market > Bring In | Reads competitors and rates out of a pasted rates page or a broker's comp table. |
| Fill From an Offering Memorandum | New Deal | Reads the name, place, price, unit mix and what the seller presented out of pasted text. |

While AI is off (`/underwriting/me` says `ai: false`) each shows as one quiet
line - "... is not connected yet. It turns on with Nexus AI." - never a
button, and each route answers 424. They turn on with the ONE switch every
Nexus AI feature shares (`ai_switch.py`, the `NEXUS_AI_ENABLED` server setting
only Neil or Visesh sets). There is no Underwriting switch, key or setting,
and there must never be one.

When on:

- A helper sends only what the person asked it to read: the deal's figures as
  plain lines (`facts.js`), or the text they pasted. Text is fenced as data,
  and what comes back is cleaned and bounded before it is shown.
- Everything is a DRAFT. Nothing is saved or applied by the server; the person
  ticks what to keep and it goes in as an ordinary change they can undo.
- Six requests a minute a person, 60,000 characters of pasted text at most.

Every model call goes through one function, `underwriting_ai._complete`. A
different token-based model would be wired there and nowhere else - and that
is Neil's call, not a code change someone makes on their own.

## Releasing it

- Six tables: `uw_deals`, `uw_scenarios`, `uw_library`, `uw_activity`,
  `uw_packages`, `uw_readings`.
  They were made on dev AND prod on 12/09/2026 with row level security on
  from the start (Supabase migration `underwriting_tables_with_rls`, the
  models' own DDL), ahead of the first deploy; `create_all` finds them there.
  `main.py` still enables RLS on each at every boot. Run `get_advisors` after
  the release as always.
- `uw_deals.market`, `uw_deals.market_rev`, `uw_deals.facility_id` and
  `uw_deals.dates` (and `uw_deals.demo`, 12/10/2026) are in both migration lists in `main.py`; the boot adds
  the column, nothing is run by hand.
- The bundle budget's total (`frontend/scripts/check-bundle-size.mjs`
  `TOTAL_KB`) went from 22,400 to 23,400 KB on 12/09/2026: the module's lazy
  chunks took the total to about 22,390 (the chart kit included). First paint (about 2,240 KB against
  its own 3,000 cap) carries none of the module.
- The `underwriting` grant (Neil, 12/09/2026) is on these production job
  roles: Managing Principal, Principal and Controller at Full; CPA,
  Accounting Manager and Accounting Manager II at Editor - the same split
  those roles have in Investor Relations. Change it in Settings > People &
  Access, never in code. Dev has none of these job roles.

## Tests

- `backend/test_underwriting.py` - access, revs, the Trash, the Library, the
  market save, the Operations bring-in, AI dormant and AI on (the model call
  faked).
- `backend/test_ai_switch.py` - `underwriting_ai` is behind the switch.
- `backend/test_underwriting_packages.py` - packages, readings, the cleaner,
  a draft changes nothing, reading a file's text and a scan's picture.
- `backend/test_nexus_mcp.py` - the Underwriting tools: the grant, a
  read-only connection never files, a Viewer cannot file, an Editor files
  only a draft, no file link ever leaves.
- `backend/test_underwriting_books.py` - twelve months from our books: the
  window, what counts as operating, each gate, a draft filed once, never a
  401.
- `frontend/src/underwriting/intake/intake.test.js` - the rules readers and
  what keeping a reading does.
- `frontend/src/underwriting/engine/engine.test.js` - the engine.
- `frontend/src/underwriting/engine/market.test.js` - the market study and
  its comparable sales.
- `frontend/src/underwriting/dealDates.test.js` - the key dates' words.
- `frontend/src/underwriting/engine/whenToSell.test.js` - a row is the
  model run again; the plan's row is the run on screen; the read.
- `frontend/src/underwriting/viz/viz.test.jsx` - the chart kit: the pictures
  add up to the engine's figures, the color order, the layout rules, a blank
  deal draws nothing, the package carries its charts and the PDF builds.
- `frontend/src/underwriting/underwriting.test.js` - strategies, the Library,
  the package, the PDF and the workbook, Packages Received in each.
- `frontend/src/views/Underwriting.test.jsx` - every screen draws; a deal from
  one of our facilities; the tie and its Undo.
- `backend/test_underwriting_own.py` - Operations' rule decides the
  facilities, never a tenant, cents to dollars, the facility's own clock, a
  filed reading is a draft, the tie is refused for a place the caller cannot
  open.
- `backend/test_underwriting_demos.py` - a demo is its adder's alone (list,
  open, save, search, the MCP), never tied to a place, and Remove Demo Deals
  takes only the caller's demos to the Trash.
- `frontend/src/underwriting/engine/demos.test.js` and `DemoSheet.test.jsx` -
  one demo per kind, each runs and judges, the Downside is worse, and adding
  one saves the deal, study, dates and Downside through the ordinary routes.
- `backend/test_record_kinds.py` - a deal is found and named only with the
  grant; `backend/test_place_view.py` - a property's deals are Underwriting's
  to show and never carry a figure.

## Packages received (Neil, 12/09/2026)

Neil: "We should be able to upload packages received and it should strip the
data and put it into a format that is understandable here. I'd like to use my
tokens on that and build that into the mcp." Then: "Token route is good. Let's
go ahead and build all."

**A package** (`uw_packages`) is what a broker or seller sent - an offering
memorandum, a rent roll, a trailing twelve months, a survey. Its files are kept
in the private `task-files` bucket under `underwriting/<deal id | inbox>/` and
open only through the signed-in viewer. A package sits on a deal (the deal's
**Received** tab) or on no deal yet (Deals > "N packages received are not on a
deal yet", and "+ New" > From a Package Received), where it starts a deal - the
name, place and asking price filled in for the person to check - or moves to
one. Removing a package keeps the row; Undo brings it back.

**A reading** (`uw_readings`) is what was read OUT of a package, in ONE format
whoever read it (`backend/underwriting_reading.py`, mirrored by
`frontend/src/underwriting/engine/reading.js`): `facts` (name, address, city,
state, seller, broker, price, nrsf, unitCount, yearBuilt, acres,
physicalOccPct, economicOccPct, t12Revenue, t12Expenses, brokerNoi,
currentTax), `units`, the seller's `income` and `expenses` lines,
`competitors`, `notes` - and **every figure carries its source**: the file and
page, or the sheet and cell, and the line it was read from. The server keeps
only what it knows (`clean`); anything else is named back to whoever sent it.

Three readers, one format:

| Reader | What it reads | Whose tokens |
| --- | --- | --- |
| `rules` - `intake/sheetReader.js`, `intake/pdfReader.js`, in the browser | Rent rolls (added up by unit type), unit mix tables and operating statements in Excel or CSV; labeled figures and unit mix rows in a PDF with a text layer | None. No AI. Nothing leaves the browser. |
| `assistant` - a person's own Claude through the Nexus MCP | Anything, scans included (a scan is handed over a page at a time as a picture) | That person's own plan. Nexus calls nobody. |
| `nexus_ai` - `POST /underwriting/ai/reading` | The PDF text | Nexus's key - DORMANT until Nexus AI is on, like the other helpers |

The rules that hold it together:

- **A reading is a DRAFT.** Filing one changes no deal, no model and no market
  study (`test_underwriting_packages.py` and `test_nexus_mcp.py` pin it). It
  waits on the Received tab; the tab's number is the drafts waiting.
- **A person goes through it** (`intake/ReadingReview.jsx`, "What Was Read"):
  each figure beside what the deal holds now and where the package says so,
  with a tick. Keeping the ticked ones is ONE undoable change to the model
  (`applyReading`), the deal's own fields through its ordinary save, and
  competitors through `mergeCompetitors` (never doubled up).
- **The seller's numbers are the seller's.** Trailing revenue, expenses, NOI,
  occupancy and the tax bill go where the model already keeps what was
  PRESENTED (`inPlace`, `tax.currentTax`), beside our underwriting. The
  seller's income and expense lines are never put into our expenses - they
  stay on the reading and are shown as "As Presented Beside Ours".
- **What a person typed is never ticked to be replaced**: the deal's name and
  place, and OUR price. The asking price waits for a tick. A unit mix the deal
  already holds is not ticked to go in again.
- A unit mix read goes into the first component made of units and replaces
  only the units that exist today - what a phase builds stays.
- The same reading filed twice on one package is one reading (a digest).
- Viewer reads everything; adding a package, filing and keeping take Editor.

### The assistant route (the Nexus MCP)

`docs/Nexus-MCP.md` has the setup. Six tools, all behind the `underwriting`
grant: `underwriting_deals`, `underwriting_deal`, `underwriting_packages`,
`underwriting_package_file` (a file's text in parts; a scan's page as a JPEG;
never a file link), `underwriting_reading_format`, and
`underwriting_file_reading` - **Underwriting's one tool that writes, and all
it writes is a draft reading** (Editor; onto a package, or a new package on a
deal or on none). Filing is a change like any other the server makes: it is
listed and runs only on a connection that may make changes (the server's
`NEXUS_MCP_WRITE`, the person on `NEXUS_MCP_WRITE_USERS`, and Can Make
Changes ticked when they connected). The Received tab hands over the words to give the assistant
("Read With Your Own Assistant" - Copy These Words).

What an assistant reads leaves Nexus to its provider under that person's own
plan - the same sentence as the rest of the connector. Start with Neil alone
in `NEXUS_MCP_USERS`.

**Sign-in from Claude (OAuth)** is there (12/07/2026,
`routers/nexus_mcp_oauth.py`): add the address as a custom connector in
Claude, sign in to Nexus, Allow. The Underwriting tools ride the same
connection - nothing separate to set up. A token in a header still works for
Claude Code and other header clients.

## One of our own places (12/09/2026)

An expansion, a conversion or a refinance of a property we already run starts
from what Nexus holds instead of a rent roll typed over again.

**A deal may be tied to one of ours**: `uw_deals.property_asset_id` (a
property in Asset Management) and `uw_deals.facility_id` (a facility in
Operations). `routers.underwriting._check_places` is the one check, on create
and on every save of the deal: a property only by someone who could open it in
Asset Management (`place_view.may_open_assets`, `property_links.is_listed`), a
facility only by someone Operations' own rule lets in (`_ops_reach`,
`ops_access.sees`) - refused with the same words whether the place is missing
or not theirs. The tie moves no number.

**Three ways in.**

- Deals > "+ New" > From One of Our Facilities... (only when the caller has a
  facility): pick one and New Deal opens with its name, place and state, kind
  Expansion or Modification, tied to the facility and, when the caller may
  open it, the property that facility is (`place_links`). Creating the deal
  files the facility's units as a draft reading.
- A deal's Received tab > From Operations...: the same reading, on a deal
  that already exists. The deal's own facility is offered first.
- A deal's "..." menu > This Is One of Ours... (`OurPlaceSheet.jsx`): a
  facility from Operations, or a property found by name through the one
  record search (`GET /records/search`, kind `property`) - the property
  section is drawn only when `assets` on `GET /underwriting/ops/own` says the
  caller may open Asset Management. Not One of Ours takes the tie off, with
  Undo. Editors only.

**The reading from Operations** (`backend/underwriting_own.py`,
`routers/underwriting_own.py`, source `operations`): the facility's rows from
the 15-minute Cubby sync, added up by size and type into the ONE reading
format - unit types, counts, what tenants pay and what we ask. NEVER a tenant:
no name, no unit number, no move-in date. Cubby's cents become dollars; a
mailbox is left out, as Operations' own occupancy leaves it out. "As of" is
the day of the last sync on the FACILITY's own clock (`local_day`; a sync at
1:15 AM UTC on the 9th is 12/08/2026 in California). It is a DRAFT like any
reading: it waits on the Received tab, What Was Read heads its column "In
Operations", and nothing reaches the model until a person ticks it. Nothing is
ever written to Operations or Cubby. The package it rides on has no file and
says so ("brought in ... with no file - it is what Operations held"), and its
figures are never printed as the seller's.

| Route | What |
| --- | --- |
| `GET /underwriting/ops/own` | `{facilities, assets}` - the facilities the caller has in Operations (name, units, rented, state, as of); someone outside Operations gets an empty list, never a name |
| `GET /underwriting/ops/own/{id}` | One facility: what New Deal starts with (404 outside the caller's reach) |
| `POST /underwriting/ops/own/{id}/reading` | Its unit mix and rents filed on a deal as a draft (Editor) |

**A deal is a record** (`deal:<id>`, `record_kinds.py` and
`lib/recordKinds.js`): header search finds it, a [[ link points at it,
Mentioned In stands on its Summary - all only for someone with the
`underwriting` grant (never an outside guest; a deal in the Trash is not
there). Its line is the kind and the place, never a figure. Quick Actions >
New > Deal opens New Deal (`uw-deals:new`, Editor). The words for a kind and a
stage are written twice - `DEAL_KINDS` / `DEAL_STATUSES` in
`engine/defaults.js` and `KIND_LABELS` / `STATUS_LABELS` in
`routers/underwriting.py` - and `test_underwriting.py` fails when they differ.

**Both directions.** A tied deal's Summary says "One of ours: <property> in
Asset Management and <facility> in Operations" (`DealPlaces.jsx`, through
`GET /records/resolve`, so a place the reader could not open is simply not
named). The property's page in Asset Management lists the deals about it or
its facility under Underwriting (`place_view.underwriting`, a section of the
ONE place read): name, kind and stage, eight at most, never a figure - by
Underwriting's own gate, so null and not drawn for anyone without the grant.

## Twelve months from our own books (Neil, 12/09/2026)

"Trailing twelve months read is OK also." A deal about one of our own
properties can bring in what its Intacct entity actually earned and spent
over the last twelve WHOLE months (`backend/underwriting_books.py`,
`routers/underwriting_books.py`) - Read Twelve Months From the Books on the
Received tab. It is a reading with source `books`, so it is a DRAFT like any
other: a person goes through it and keeps what they tick.

- **Who may pull it** - all of: the Underwriting grant (Editor to file); the
  deal tied to a property (or a facility that is one) the caller could open
  in Asset Management; that property's Intacct entity (One Place,
  `place_links.entity_code`); the Accounting grant; and the entity inside
  the caller's entity access. Anyone short of one sees no button, and the
  route answers with one reason that names no entity.
- **Once filed it is the deal's**: everyone with Underwriting reads it on
  the Received tab (Neil's call). Its own notes say these are our books and
  not a seller's, and no screen or package words them as the seller's
  (`engine/reading.js readerOf`).
- **What it reads**: `/reports/buckets?by=month` for the entity, through the
  accounting proxy. Income is the revenue accounts. Operating expenses are
  the cost and expense accounts WITHOUT depreciation, amortization, interest
  and income tax and without the "other expense" section - those are named
  in a note with their total. One line an account, each with the entity, the
  dates and the account number as its source. A month with no revenue is
  called out; nothing is annualized or estimated; no NOI fact is filed.
- A browser cannot file a `books` reading by the packages route - only the
  server reads the books. Nothing is written to Intacct.
- The ledger never leaves through the Nexus MCP: there is no books tool, and
  the tools hand a reading over as counts, never its lines. A figure a person
  KEPT into the deal's model is the deal's from then on.

## Key dates, tasks from open questions, when to sell (12/09/2026)

Three things a deal team asks for once the model exists.

**Key Dates** (`underwriting/dealDates.js`, `KeyDates.jsx`, Summary). The
days a deal has to hit - Offers Due, LOI Sent, Contract Signed, Due Diligence
Ends, Deposit Goes Hard, Financing Deadline, Closing, or one of our own
naming - each with a note and a Done tick.

- They are the DEAL's, not a scenario's: `uw_deals.dates` (JSON), saved
  through `PATCH /underwriting/deals/{id}` with the deal's rev, cleaned by
  `routers.underwriting._clean_dates` (known kinds, a real day, 30 at most).
  They are not on the Undo trail and they move no number.
- The words for a kind live in `dealDates.js DATE_KINDS` AND
  `routers/underwriting.py DATE_LABELS` (`test_underwriting.py` keeps them
  equal). `dealDates.js` is the ONE place the sentences are written
  (`dateWords`, `datesRead`); the Summary section, the deal's header line,
  the row on Deals and the Deals sentence all read it.
- A date that passed without its tick reads in red, in words, on the row's
  own line - never a pill. A deal that is closed or passed says nothing.
- Nexus sends NO reminder for a date: no bell, no email, no task by itself.
  It is a record the team reads. (A reminder would be a new bell kind - ask
  Neil.)
- The Nexus MCP's `underwriting_deal` carries them as `keyDates` (what, on,
  done, note) for someone with the grant.

**Make Tasks** (Summary > Open Questions, `QuestionTasks.jsx`). An editor
turns the questions still open into Tasks: the button opens
`tasks/AddSeveralModal.jsx` - the one many-tasks door, the import engine -
with one line a question and the deal's name on each. The project, the
people and the due date are picked there; nothing is created until the
person presses Add. The questions offered are then marked Task Made
(`task: true` on the checklist row, kept by `normalizeModel`) so they are
not offered twice. Known limit: a line the person deleted in Add Several is
still marked. A task ticked done in Tasks does not tick the question.

**When to Sell** (`engine/whenToSell.js`, Returns). The whole model run
again with the sale moved to each year from 1 through a few past the plan
(fifteen rows at most): sale price, levered IRR, equity multiple, profit,
investor IRR and whether the must-have rules pass. Nothing new is worked
out - a row is `runModel` with `general.holdYears` set - and the plan's row
is the run on screen. `whenToSellRead` writes the sentences. When a later
or earlier year earns more a year, Plan on Year N sets the hold (one
undoable change). When the return is simply highest for the shortest hold
and falls from there (a deal bought under its value always reads that way)
it is said as a trade against profit and NO year is offered. The picture
(`viz/specs.js whenToSellSpec`) is a column a year from one baseline, the
plan's year green and every other year the neutral.

## Demo deals and the look (Neil, 12/10/2026)

Proposal with before and after: https://claude.ai/artifact/BMA8uwxN4PZeFeXGHp6UyB
(Neil: everything except the demo deal drawings, which were taken out).

- **+ New > Demo Deal...** (and the empty Deals page) opens Demo Deals: one
  filled-in example of each kind - Acquisition, Ground-Up Development,
  Expansion, Conversion, Refinance or Hold Review - each a working model, a
  market study (competitors with surveys, comparable sales, the trade area),
  key dates counted from the day it is added, a thesis with open questions
  and a Downside scenario. The demos are DATA in `engine/demos.js` over the
  starters; `DemoSheet.jsx addDemo` saves one through the ordinary routes
  (create, market, dates, add scenario) - never a second create path. Every
  name and figure is made up; the five read as a range of answers, not five
  that pass.
- **A demo is its adder's alone** (`uw_deals.demo`): `visible_deals` /
  `_mine_or_real` in `routers/underwriting.py` keep it off everyone else's
  list, search, record chips and Nexus MCP, and `_deal_or_404` (which now
  takes the caller) answers "not found" to anyone else on every route. A demo
  is never tied to one of our places (422 on create and on PATCH; the menu
  does not offer it). Remove Demo Deals under ... (`POST
  /underwriting/demos/trash`) moves the caller's own demos to the Trash, with
  Undo. A demo shows "Demo" after its name on the list, Compare and the
  Trash, and the Deals sentence counts them ("5 open deals, all demos").
- **The Conversion starter** (`starters.js conversion`): a vacant building,
  the conversion phase budget, a lease-up from empty and a take-out loan -
  a new Conversion deal starts from it.
- **The look, still the 11/17 rule:** each kind of deal has a round mark
  (`marks.jsx KindMark`: an icon on a soft wash of the kind's hue,
  `--uw-k-*` in `uw.css`, never the chart series colors); a verdict carries
  its icon (`VerdictIcon`, "Lower the Price" in the caution gold); a row's
  stage is a four-step ladder (`StageLadder`) beside the stage's words; a
  main section's title carries a quiet green icon (`Section icon=`); the
  rail's rule checks sit beside the figure. No tiles, pills, boxes or bars.

## Not built yet

- Rules for a scanned PDF or a photo: those are an assistant's to read.
