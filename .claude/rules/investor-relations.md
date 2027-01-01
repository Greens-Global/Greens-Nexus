---
paths:
  - "frontend/src/investor/**"
  - "frontend/src/views/InvestorRelations.jsx"
  - "backend/investor_books.py"
  - "backend/routers/investor_*.py"
  - "backend/routers/ir_underwriting.py"
  - "frontend/src/components/InvestorChart.jsx"
---

# Investor Relations

- **Investor Relations reads Intacct live** (Neil, 11/11/2026,
  `investor_books.py`, `routers/investor_books.py`, `investor/Books.jsx`): a
  deal IS an Intacct entity (`ir_funds.intacct_entity`, e.g. 67000 Greens
  Austin, LLC) and an investor IS their own partner equity accounts
  (`ir_investors.intacct_accounts`: 300xx "(E&C)", 310xx "(Contribution)",
  320xx "(Distribution)", one family per NAME - the numbers do not line up).
  Capital, cash, book equity and revenue are read through the accounting
  proxy, never keyed or stored; a figure needs the IR read gate AND the
  Accounting grant AND the entity in the caller's entity access. Import
  makes the deal and a linked profile per member and never invents a
  commitment amount. A member's Capital Account is their accounts' balance;
  their MEMBERSHIP % is the operating agreement's, typed on the deal's
  members (kept on `ir_commitments.membership_pct`, a commitment with no
  amount made if needed) - never worked out from the capital. The investor
  portal (`GET /portal/books`) shows an investor their OWN capital account
  and membership, live, on the deals the portal already shows them - no
  Accounting grant, never another member's accounts. Remove Sample Data
  (Dashboard) deletes only what the demo seed made.
- **The dashboard after the code review of 01/01/2027 (Neil: fix them all).**
  Unfunded is worked out one commitment at a time. The live Intacct totals are
  added on the server over the TOP entities only (`totals`, `accounting._tops`), and
  say which deals could not be read. A total loss is -100% in Avg IRR. An issued
  distribution is never called distributed. Active Investors = capital paid in, or
  their own equity accounts in Intacct. The sample data buttons show only to
  someone `require_ir_admin` admits (`canManageSample`).
