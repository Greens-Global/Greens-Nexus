---
paths:
  - "backend/routers/vendor_book.py"
  - "backend/vendor_compliance.py"
  - "frontend/src/components/VendorPick.jsx"
  - "frontend/src/components/accounting/VendorWork.jsx"
  - "frontend/src/components/accounting/PartnersTab.jsx"
  - "frontend/src/components/accounting/PartnersCleanup.jsx"
  - "backend/routers/accounting_partners.py"
  - "backend/partner_push.py"
  - "backend/partner_cleanup.py"
  - "backend/nexus_mcp_partners.py"
  - "backend/routers/requisitions.py"
  - "frontend/src/components/PurchaseRequest*.jsx"
  - "frontend/src/construction/VendorCompliance.jsx"
  - "frontend/src/tickets/**"
  - "backend/routers/tickets.py"
  - "frontend/src/asset/**"
---

# One Vendor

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
- **Nexus writes vendors, customers, items, classes and departments to
  Intacct (Neil, 12/29/2026: "edit vendors directly in nexus and push it back
  to intacct"; `backend/partner_push.py`, `routers/accounting_partners.py`).**
  One path: every change, whoever makes it and however many at once, is an
  `accounting_partner_changes` row, and only `partner_push` sends one.
  WHO approves is the journal entry rule, `ama_review.may_push`, inside the
  person's entities ("just like editing intacct entries"); their OWN edit goes
  straight in with no second person, address changes included (Neil), and
  everyone else's waits. A CLAUDE OR ANY ASSISTANT ONLY PROPOSES (Neil:
  "claude can propose"): what it files is always Pending, even for someone who
  may push, and nothing in the MCP approves or sends.
  Sending: Intacct is read first (changed there meanwhile, an open balance on
  a record going inactive, or a contact card another record shares = not sent,
  with the reason); only the fields that differ go, ONCE; then it is read back.
  No answer = read, never sent again (Check In Intacct). A duplicate or unused
  record is made INACTIVE, never deleted; Put Back is a change of its own.
  The accounting app reads vendors and customers from Intacct once a DAY, so
  `accounting_partners._get` lays what Nexus wrote since (`push_log.after`,
  Intacct's own answer) over that copy: read a vendor through it, never `_copy`.
  BANK AND PAYMENT DETAILS ARE NEVER READ, SHOWN OR CHANGED HERE - no field,
  no import, no assistant. A tax ID is kept encrypted until it is sent, shown
  by its last 4, and never through an assistant. An address change on a vendor
  says "Call them first, on a number already on file" - a warning, never a
  block. Unused = no ledger line in 3 years (Neil), read from the ledger, never
  from Intacct's modified date (one import in May 2026 touched nearly all).
  Many asked for in one press = ONE bell and ONE row in Approvals. Employees
  stay in People; entities and GL accounts stay in Intacct.
  `NEXUS_PARTNER_PUSH=true` turns the sending on (production only: dev never
  writes to Intacct); while off, an approved change waits as before.
