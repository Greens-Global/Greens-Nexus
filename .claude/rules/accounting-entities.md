---
paths:
  - "backend/legal_entities.py"
  - "backend/routers/accounting_entities.py"
  - "frontend/src/components/accounting/entities/**"
  - "frontend/src/components/accounting/ManagementFeesTab.jsx"
  - "backend/routers/pfs*.py"
  - "backend/pfs_*.py"
  - "frontend/src/components/accounting/pfs*"
  - "frontend/src/components/accounting/Pfs*"
---

# Accounting: people as entities and personal financial statements

- **People are entities too (Neil, 12/17/2026: "Entities in accounting can
  also sometimes be people or a husband/wife").** An entity in Accounting >
  Entities may be an Individual or a Married Couple (`legal_entities.PERSON_TYPES`,
  `entityWords.js`): it names its people (each with their own entity's code
  when they keep books of their own - the two pages point at each other),
  lives in a state, holds no company-only fact (`COMPANY_ONLY`, refused by
  `_check_person`), is never Dissolved or Sold and is owned by nobody - what
  it owns is recorded on each entity it owns. No Social Security number,
  ever - an employer EIN only. Names that read as people are only OFFERED
  (Review Them); nothing is marked by itself. Who may read a person's books
  is unchanged (the entity access rule above) until Neil decides otherwise.
  An entity's number is a quiet line under its name, never the lead (Entities
  and Management Fees).
- Personal financial statements (`routers/pfs.py`, Sep 2026) are the most
  sensitive records in Nexus: owners and the explicit `pfs` grant only
  (`bypass_level="owner"` - an administrator's role does NOT open them). Never
  store a full Social Security number, never log a figure, keep the audit rows.
  A file reads only entities its editor reads in Accounting, or that it already
  reads (`pfs._check_entities`, 01/01/2027: the picker answered any PFS viewer
  with anybody's balances); the picker names the opened file. A statement whose
  income statement could not be read says so and is not produced.
  **One ledger account is counted once (Neil, 12/17/2026: a home's loan was
  entered on the property AND as a liability line - "build around it so these
  things can't happen again").** A property's loan IS a liability: it is in
  total liabilities from the property and listed, read-only, at the top of the
  Liabilities tab. ONE rule, `pfs.ledger_claims`: an account (entity + GL
  code) adds to its side once - the property's value and loan first, then the
  other lines in order; a line whose accounts are all counted elsewhere leaves
  its group (`countedElsewhere`, "Counted once, as the loan on ..."). Every save
  asks the same rule (`counted_elsewhere` -> a 409; Add From the Ledger skips
  and says so; the picker greys the account out, `pfsCountedOnce.js`). A loan
  kept by hand that carries a property's name is only SAID (a second loan on
  one house is real). Never a second "is this counted twice" test.
