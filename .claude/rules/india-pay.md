---
paths:
  - "backend/india_*.py"
  - "backend/closeout_*.py"
  - "backend/routers/extra_time.py"
  - "backend/routers/contractor_invoices.py"
  - "backend/timesheet_review.py"
  - "backend/routers/timesheet_reviews.py"
  - "backend/routers/timeclock.py"
  - "frontend/src/components/ContractorInvoices.jsx"
  - "frontend/src/components/ExtraTime*.jsx"
  - "frontend/src/components/IndiaContractorPolicySettings.jsx"
  - "frontend/src/lib/extraTime.js"
---

# India Contractor pay and contractor invoices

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
