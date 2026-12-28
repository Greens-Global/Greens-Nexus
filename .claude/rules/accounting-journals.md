---
paths:
  - "backend/routers/accounting_reclassify.py"
  - "backend/routers/accounting_entry_edit.py"
  - "backend/routers/accounting_manual_je.py"
  - "backend/routers/accounting_ama.py"
  - "backend/entry_edit.py"
  - "frontend/src/components/accounting/ReclassifyTab.jsx"
  - "frontend/src/components/accounting/entryEditor/**"
  - "frontend/src/components/accounting/Entry*.jsx"
  - "frontend/src/components/accounting/lineEdits.js"
  - "frontend/src/components/accounting/JournalTab.jsx"
  - "frontend/src/components/accounting/ManualJournalEntries.jsx"
  - "frontend/src/components/accounting/Ama*.jsx"
---

# Accounting: reclassify and the journal entry editor

- **Reclassify Transactions (Neil, 12/18/2026; Urmi asked, built 12/22/2026,
  `routers/accounting_reclassify.py`, `components/accounting/ReclassifyTab.jsx`).**
  Accounting > Trackers, beside Ask My Accountant, for Accounting at Full only:
  any account's lines for a period (This Year by default), many ticked at once
  and given a new account, department or location. Neil's calls: any GL
  account, no second approver, the push limit is AMA's setting (200 at most),
  every batch kept (`accounting_reclass_batches`: who, when, each line as it
  was), and a bookkeeper (the AMA Bookkeepers list - Nexus has no Controller
  role) may Undo or Edit & Push Again. There is ONE write path: a batch stages
  AMA's own change records (`AccountingAmaLineReview`) and goes through AMA's
  preview and push, editing the ORIGINAL Intacct entry and reading it back -
  never an amount or a date, never a second push. Undo is a new batch that
  puts each line back as the batch found it, previewed and pushed the same
  way. Never add a reclass write around it.

- **The journal entry editor (Neil, 12/23-24/2026: "change, add lines, change
  amounts, everything, as long as it all remains in balance and works with
  Intacct as intended. Absolute accuracy 100%"; `backend/entry_edit.py` the
  rules, `routers/accounting_entry_edit.py`,
  `components/accounting/entryEditor/`, guide `docs/Journal-Entry-Editor.md`).**
  ONE editor for an Intacct entry: Edit Entry on every screen that opens one,
  Open Journal Entry in Ask My Accountant, and + New for a NEW entry (Manual
  Journal Entries, a journal's own page). It is the ONE place an amount, a
  line or a date changes and an entry is made - never a second write path.
  Who: the people who may push (`ama_review.may_push`), on a computer, inside
  their entity access. No second approver (Neil, 12/24/2026). On for all of
  them; `NEXUS_ENTRY_EDIT_BOOKS=false` is the emergency switch, never a list of
  testers. Money is whole cents and a side; debits equal credits and every
  entity balances; a line is matched by its Intacct number, never its place; a
  reconciled line and the bank's own line never change. Only what the review
  showed is posted, ONCE, then read back line by line; an answer that never
  came is Check In Intacct and is never sent again. A new entry has no number
  until it exists: what its journal held is noted before the post, a lost
  answer is settled by finding the entry, and one Intacct already has, line
  for line, is refused. History is kept for good; Put Back is a new change.
  **Reconciled and closed are said in words** on every entry (Neil,
  12/24/2026: "make very clear"; `EntryStatus.jsx`, `GET
  /accounting/entry-editor/status`): a period is closed by Intacct's own open
  date for the entity or the date in AMA Settings, and what Intacct did not
  answer is Not Known - never "open", never "not reconciled". A new screen
  that shows an entry uses `EntryDetail` and gets all of it. Dev never writes
  to Intacct (`dev_guard.py`) - a live test is production's, on a throwaway
  entry Neil approved.
