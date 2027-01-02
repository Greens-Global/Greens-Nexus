---
paths:
  - "frontend/src/accounting/**"
  - "frontend/src/components/accounting/**"
  - "frontend/src/views/Accounting*.jsx"
  - "backend/routers/accounting*.py"
  - "backend/accounting_*.py"
  - "backend/intacct_*.py"
---

# Accounting: reports and entity access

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
- **Intercompany is read from the ledger, never typed (Neil, 12/31/2026:
  "bring the correct intercompany data in"; `backend/accounting_intercompany.py`,
  `IntercompanyTab.jsx`, `GET /accounting/dashboard/intercompany?asof=`).** Every
  entity has a receivable "(AR)" and a payable "(AP)" account on the others'
  books: the two are netted, and A's net on B is compared with B's net on A. An
  account belongs to the entity its title names (`entity_of`; a title that does
  not spell the name goes in `SAME_AS`, by number), never a guess: what has no
  second set of books stands under Nothing to Compare With. The screen, the
  dashboard widget and Needs Attention read this one answer; the old hand-typed
  table `fin_intercompany` is not read.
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
- Accounting dashboard (Sep 22): the Accounting view's Overview / Cash /
  Performance / Close / Data tabs are the Nexus face of the finance dashboard
  in Nexus Accounting. Figures come ONLY through `backend/routers/
  accounting_dashboard.py` -> the accounting app's `/api/internal/dashboard`
  (internal key), never the accounting database. The calculation modules in
  `frontend/src/accounting/dashboard/model/` are compiled from the accounting
  repo's `src/lib/finance/dashboard/*.ts` - change them THERE, then re-emit
  with tsc (see the accounting repo's CLAUDE.md), never edit the .js by hand.
  Writes carry the caller's name; each tab shows one section at a time.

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
- **What the code review of 01/01/2027 settled (Neil: "Fix all these issues in
  one PR").** Accounting is checked against PRODUCTION (read only), never
  made-up figures alone (Neil, 01/01/2027). The entity of a LINE is the ledger's:
  the browser sends one, `accounting_ask.line_is_in` checks it for someone limited,
  and a push holds a line that is in another entity (`_read_one`). Cash and
  Profitability never add a parent and its sub-entity (`accounting._tops`). Only
  the LEDGER's balance says a loan is paid off - the typed `balance` of a ledger
  loan reads 0.00 on real ones. One principal account, one loan. Today is
  `company_time.today()` / `pacificToday()`, never `date.today()`. A read that
  failed is said, never shown as zeros or "none". An Excel total is a formula
  only where its rows add up to it; hidden rows are one line, Accounts Not Shown.
  The accounting app's sign-in list follows Launch's own rule.
- **A loan's prepayment penalty and a line of credit (Neil, 12/28/2026,
  `backend/loan_prepayment.py`, `components/accounting/loanPrepay.js`).** The
  penalty is typed under Edit Loan only (never on the form that adds a loan)
  and kept beside the loan, never in a guarantor's Burn-Off box. A step-down is
  the percent of each loan YEAR from the loan date, as the documents say it.
  The dollars if paid off today are worked out for a flat percent and a
  step-down; yield maintenance, defeasance and swap breakage are the lender's
  to quote, never estimated. The Loan Officer (name, phone, email; `loan_officer.py`)
  works for the lender: typed under Edit Loan, never a people picker. "Not recorded" is never shown as no penalty. A
  line of credit has its own row under + New; it carries a credit limit and
  Left to Draw, needs no monthly payment, and stays open at a zero balance once
  its limit is typed.
- **A loan is edited one way, and nothing opens behind it (Neil, 12/30/2026:
  "We have accountants in India and we can't have this lack of clarity").** The
  loan's sheet has the green Edit button at the top right, beside the X
  (`LoanSheet.jsx`); the form it opens says Edit Loan, never Change Loan.
  THAT FORM IS THE ONLY PLACE A TERM CHANGES (Neil, 12/31/2026: "we should not be
  able to edit directly from the loan screen without going in and clicking edit
  after selecting the loan"): the rate, maturity, monthly payment and covenant
  minimum are plain words in the list and on the sheet - never a box in a cell
  or an "Add" link - the row's "..." has no Edit Loan, and the Stress Test tab
  opens the loan, never the form. A date is PICKED from the Nexus calendar, never typed ("so they can't
  mess up the date": 06/05 typed in India is May 6), and shown as MM/DD/YYYY on
  every computer - the journal entry editor's too. The sheet's
  layer (`SHEET_Z`, 440) stays UNDER `.acct-side-panel` (450), so a journal
  entry or the ledger lines opened from it open in front.
- **What the loans review of 12/31/2026 settled (Neil asked for it).**
  - A save shows from its OWN answer: the PUT returns `loan` (`typed_view`, the
    one wording the review uses too) and `ledger` (did it change what only the
    ledger can say?). The ledger is read again only when `ledger` is true, and a
    read that began before a save has the save laid over it (`changes`). A new
    typed field goes in `typed_view`, never straight in the review's row.
  - After a loan is written, `_clear_tables_cache` drops the shared copy too
    (`acct_store.forget`); a loan is added through `_add_loan_sync`, once.
  - A ledger read is for ONE entity, through `_one` - a blank entity is refused,
    never sent on as everyone's ledger.
  - No NOI is said as No NOI and not judged: never 0.00x, never Below Covenant.
    A loan given out and a debit balance are nobody's debt service (`owesDebt`).
    An interest-only loan is sized on its interest (`paysInterestOnly`).
  - DSCR COUNTS INTEREST PLUS THE REGULAR PRINCIPAL (Neil, 12/31/2026: "do all
    together"), by ONE rule, `coverage_service`: a payoff and a credit line's
    principal are left out, a loan with nothing on the ledger counts twelve of
    its typed payment, and one with neither is said not to be counted
    (`dscrNotes`, under the DSCR on the sheet). Interest on an account several
    loans share is counted once: a vendor's loan takes that vendor's lines, the
    rest share what is left. What was PAID (Paid in Period, the payments) is
    unchanged: it is the ledger's.
  - A failed read keeps the figures on screen, with the reason over them. A
    phone reads the loans as rows (`LoanPhoneList.jsx`).
- **An amortization schedule is counted the way the note says (Neil,
  12/30/2026: "we need an actual/360 option ... make sure all possible methods
  are added and audit the accuracy"; `loanMath.js` `buildSchedule`).** Five
  calculation methods (30/360, Actual/360, Actual/365, Actual/Actual, 30E/360;
  a bank's "365/360 U.S. Rule" IS Actual/360, one line with both names, never a
  second one - Neil, 12/31/2026; there, interest left unpaid is carried and
  bears none),
  three payment types (level, fixed principal, interest only), three ways to
  size a level payment (standard 30/360, Pays Off Exactly, From the Note) and
  four frequencies - a new one is a row in those lists plus its line in
  `periodYears`, never a second calculator. What a payment leaves owing is a
  balloon in plain sight, never folded into the last payment. Any change to the
  math is checked to the cent against a calculator written apart from it, and
  against what a lender posted (the fixtures in `loanMath.test.js`).
- **Switching entities waits for nothing (Neil, 12/31/2026: "loan just kind of
  hangs").** The loans are read once for every entity a person may read and the
  Entities filter narrows them in the browser (`withSubEntities`). Another
  period is a new read: skeleton rows (or that period's kept copy), never the
  last period's figures dimmed. In EVERY Accounting multi-select the ticked ones
  stand over the list with Clear All (`OptionList` in `reportControls.jsx`).
  A vendor's lines are a movement read, two at a time and in halves when the
  ledger stops one (`_vendor_lines`), never a trial balance: that adds up the
  vendor's whole past and eight together passed the 8 second limit.
- **A loan reads borrower first (Neil, 12/31/2026: "it should say the borrower
  first ... then the assets that are collateralized and then the lender and the
  loan number"; `LoanSheet.jsx`, `backend/loan_collateral.py`).** The list too:
  Entity with its assets under it, then Lender with the loan number.
  - COLLATERAL is properties, VEHICLES and equipment picked from Asset Management
    (Neil, 12/31/2026: "it could be a vehicle loan with the vehicle as
    collateral - not just a property asset"; `GET /accounting/loans/collateral-choices`).
    Until someone says, the properties the borrower owns are shown as OWNED, with
    Confirm as Collateral - never called collateral by a rule. A loan whose
    account or lender names a vehicle's make is offered that vehicle, never the
    borrower's house; equipment is never offered, only picked. A private asset is counted, never named.
    A save shows from its own answer (`saved` in LoansTab), never after the
    ledger is read again: it looked like nothing had saved (Neil, 12/30/2026).
  - DSCR always stands beside the minimum it is judged against, a typed one or
    "assumed" (`loansView.coverage`, `LoanCoverage.jsx`) - never a figure alone.
  - LAST 12 PAYMENTS whatever period the list is on; the rest, and entries that
    are not a payment, under Payment History, closed.
  - THE LENDER'S SCHEDULE (PDF, Excel, Word, a picture) is dropped anywhere on
    the window or chosen, opens from there, and stands BESIDE the one built in
    Nexus - saving one never replaces the other. It is read by rules
    (`loanDocument.js`: the columns prove themselves, each balance from the one
    before); a file that does not foot is kept unread, never guessed at.
  - A search box under every heading, no search box on the bar; + New ends it.
- **Accounting reads are ready before they are asked for (Visesh, 12/28/2026,
  `backend/acct_store.py`, `components/accounting/reportKeep.js`).** The
  ledger's VERSION is when the accounting app's last Intacct sync finished. A
  report answer is kept until the version changes, in files in the server's
  temporary folder that every worker reads (never the Nexus database), and
  the reads people used are done again after each sync. A new report read goes
  through `accounting._acct_get`; its path joins `acct_store.PATHS` only when
  the ledger alone decides its answer - never a search, an entry, or a table
  people edit. Entity limits are applied BEFORE the read, so they are part of
  the question. A write from Nexus that changes a kept answer calls
  `acct_store.forget`. Refresh always reads live.
  A prepared read that fails two syncs in a row is left alone until somebody asks
  for it again (`GIVE_UP`, 01/02/2027).
  Refresh also reads INTACCT, and waits for it (Neil, 12/29/2026: "not sure why
  it's not refreshing when we click sync"): `SyncButton` reads its table at
  once, keeps turning while the sync runs (about 35 seconds) and reads the
  table again when it is done; `LedgerSyncNote` says syncing, done or failed,
  and since when the figures are. One sync for the whole app
  (`lib/ledgerSync.js`, `POST /accounting/ledger-sync`) - never a second one per
  screen, and never a reload over unsaved typing (Budget). A read with fresh=1
  does not start a sync by itself. A table with nothing from Intacct passes
  `ledger={false}`. The dashboard says "Not synced from Intacct since", on a line of its own, when the
  last sync failed or is over 90 minutes old. The browser keeps a person's
  last reports in memory only, per account and Act As session.
- **What the dashboards' code review of 01/01/2027 settled (Neil: fix them all;
  the same day for Construction and Investor Relations).**
  - Every dashboard write needs Editor, on the server and on the screen; a viewer
    reads, and nothing is seeded or rebuilt on their visit.
  - The budget beside a figure is the SAME entities' budget (`scope` on the budget
    read, from `fin_budgets`, the one Trackers > Budgets keeps). An answer that
    names no scope is never shown under one entity. Entered unsigned, signed by
    ONE rule (`signedBudget`).
  - The dashboard opens on the last closed month; only an OLDER month a person
    picked is kept (`openingRange`).
  - A covenant is judged on the DSCR Financing > Loans works out
    (`useLoanCoverage`, `GET /accounting/loans/review`), never on a typed one
    nobody types. A check that could not run is said in Needs Attention.
  - A day is Pacific here too: `pacificDate()` for the model's `today`, and the day
    a task was ticked. A close is recorded on the day its LAST task was done.
  - A balance sheet explanation belongs to the scope it was written under; a
    suggestion is saved only once somebody takes it. Typed words are kept while
    another tab is open (`keptState.js`, memory only, per person and Act As).
  - Reference Data: a NEW row saves with its Save button; on a saved row one save
    runs at a time and a fresh copy never takes a field being typed.
