---
paths:
  - "backend/routers/leasing.py"
  - "backend/routers/accounting_leasing.py"
  - "backend/routers/accounting_mre*.py"
  - "backend/place_links.py"
  - "backend/lease_place_cases.json"
  - "backend/recurring_*.py"
  - "frontend/src/components/accounting/Leas*.jsx"
  - "frontend/src/components/accounting/leas*.js"
  - "frontend/src/components/accounting/Mre*.jsx"
  - "frontend/src/components/accounting/mre*.js"
  - "frontend/src/components/accounting/MriTab.jsx"
  - "frontend/src/components/accounting/*ecurring*"
---

# Accounting: leases, Income Roll and Expense Roll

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
