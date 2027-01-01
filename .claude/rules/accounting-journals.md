---
paths:
  - "backend/routers/accounting_reclassify.py"
  - "backend/routers/accounting_entry_edit.py"
  - "backend/routers/accounting_manual_je.py"
  - "backend/routers/accounting_ama.py"
  - "backend/entry_edit.py"
  - "backend/entry_templates.py"
  - "frontend/src/components/accounting/ReclassifyTab.jsx"
  - "frontend/src/components/accounting/entryEditor/**"
  - "frontend/src/components/accounting/Entry*.jsx"
  - "frontend/src/components/accounting/lineEdits.js"
  - "frontend/src/components/accounting/JournalTab.jsx"
  - "frontend/src/components/accounting/JournalEntries.jsx"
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
  was), and a bookkeeper (the Post To Intacct access - Nexus has no Controller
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

- **Journal Entries, the place to write one (Neil, 12/30/2026: "create a place
  to make a new general journal entry just like Intacct with the default book
  of GJCA selected ... better than Intacct"; `JournalEntries.jsx`,
  `entry_templates.py`, routes in `routers/accounting_entry_edit.py`).**
  Accounting > Tools > Journal Entries, first in Tools, only for the people who
  may post (`mayPost` on `/accounting/access/me`): drafts, templates and what
  was posted from Nexus. Every entry is still written in the ONE editor; Copy,
  Reverse and a template only start its draft. Rules that stand:
  - **Nothing posts by itself.** A repeating template leaves a DRAFT and a bell.
  - **Reverse On** is Intacct's own reversal date. Intacct makes the opposite
    entry at once ("Reversed - ..."), so it is read back at the post; one not
    found or not the opposite is SAID with the entry (`note`), never a hold.
  - **Across entities nothing is reversed from Nexus**, by date or by the
    button: no such reversal has ever been in our books, and Neil said no to
    test entries in production Intacct (12/30/2026). It opens only on proof.
  - **The due-to / due-from accounts are shown before the post**: each side is
    on the OTHER company's own AP / AR account (all 10,804 lines measured, every
    one since 09/09/2024), learned from the newest line, never a typed list.
  - **Support files go in BEFORE the entry**; refused files send no entry and
    say how to post without them (Attach In Intacct Too).

- **The entry's grid (Neil, 12/31/2026; `entryEditor/entryColumns.js`,
  `ColumnsMenu.jsx`, "The grid" in `docs/Journal-Entry-Editor.md`).** His order:
  Account, Debit, Credit, Location, Department, Memo, Vendor, Customer,
  Project-Job, Item, Employee, Allocation - `COLUMNS` in `entryModel.js`, the one
  list, reading and editing. Each person moves, sizes and hides columns for
  themselves; a hidden one that holds something on the entry shows anyway. + and
  x stand on every line, never only on hover. The line under the pointer is lit
  whole and its one cell is white with a ring. Every other line is banded
  (`--acct-band`). It opens at 85% of the window. Source Entity and Comment are
  always at the top. **An allocation is split HERE, never by Intacct**: every
  share is a line on screen before the post, and Intacct is sent no ALLOCATION.

- **Who may post is an access of its own (Neil, 12/30/2026: "The settings
  should really not be in ask my accountant it should be linked to the roles
  and managed through the access there").** The `intacct-post` grant, "Accounting
  - Post To Intacct" in Settings > People & Access > Roles & Access: Editor
  posts, Full is also a bookkeeper (what others propose waits on them, with a
  bell), Viewer opens nothing. `ama_review.pushers` / `bookkeepers` read it and
  nothing else - never a list in a module's settings, a name in code, an
  Accounting level or a tier. Only a Super Administrator gives it
  (`auth.OWNER_ONLY_GRANTS`), and Check All in the editor skips it. The people
  who could post before got it once (`post_access_seed.py`, groups Bookkeepers
  and Post To Intacct). The old `accounting_ama_settings.bookkeepers` column
  stays, unread after that. Acting as a bookkeeper never lends it: the person
  really at the keyboard needs the access too (`ama_review._themselves`).

- **New Journal Entry from the top bar (Neil, 12/30/2026: "make a shortcut on the
  top navigation bar"; `NewEntryShortcut.jsx`, `NewEntryFlow.jsx`).** Three ways,
  one start: + Entry in the bar (white on midnight, like My Open Tasks; Neil, 12/31/2026), in Accounting only; the bolt's first icon
  on every screen; C then J. Only for `useRole().canPostEntries` (`/roles/me`
  `can_post_entries`: the grant, never a tier), only on a computer, and the server
  asks again at every step. An unfinished entry is offered before a new one.
  Always the ONE editor, over the screen the person is on.
