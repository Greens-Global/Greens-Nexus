---
paths:
  - "backend/routers/vendor_book.py"
  - "backend/vendor_compliance.py"
  - "frontend/src/components/VendorPick.jsx"
  - "frontend/src/components/accounting/VendorWork.jsx"
  - "frontend/src/components/accounting/PartnersTab.jsx"
  - "backend/routers/accounting_partners.py"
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
