# Journal Entry Editor

Accounting > any journal entry > **Edit Entry** (Neil, 12/23/2026: "We want to
be able to change, add lines, change amounts, everything, as long as it all
remains in balance and works with Intacct as intended. Absolute accuracy
100%"). A bookkeeper opening a journal entry from Ask My Accountant gets the
same editor in the same sheet. Computers only; a phone reads the entry.

Two more from 12/24/2026 (Neil): **+ New** on Reports > Manual Journal Entries
and on each journal's page under Records > Journals writes a NEW entry in the
same editor, and every entry says in words whether it is **reconciled** and
whether its **period is closed**.

## Where things are

| What | Where |
| --- | --- |
| The rules (balance, entities, locks, the update, the read-back, Put Back) - pure | `backend/entry_edit.py` |
| The routes: open, save, review, post, check, history, put back | `backend/routers/accounting_entry_edit.py` |
| What Intacct is sent | `backend/intacct_client.py` (`glbatch_update_xml`, `card_edit_xml`) |
| Drafts and history | `accounting_entry_drafts`, `accounting_entry_versions` |
| The screen | `frontend/src/components/accounting/entryEditor/` (`NewEntryButton.jsx` is + New) |
| Reconciled and closed, in words | `frontend/src/components/accounting/EntryStatus.jsx`, `GET /accounting/entry-editor/status` |
| Tests | `backend/test_accounting_entry_edit.py`, `entryEditor/*.test.*` |

## What must stay true

- The entry is read from Intacct when it is opened, again at the review and
  again at the post. If it is not exactly the entry that was opened, nothing
  is sent.
- Only what the review showed is posted, once. A post nobody answered is
  read back and stays "Check In Intacct" until Intacct says what it holds.
  It is never sent again by itself.
- Every line already in Intacct goes back with its own record number. Only a
  new line goes without one. Lines are matched by that number, never by place.
- Debits equal credits, and every entity balances by itself.
- A reconciled line and the bank's own line are never changed. Entries from
  bills, receivables and other modules are changed where they came from.
- A card charge is changed on its card transaction and always adds up to the
  bank's charge.
- After it lands, every line, amount, field and record number is compared.
- An amount, a line or a date needs a reason. History is never erased: Put
  Back is a new change, reviewed and posted like any other.
- Suggestions are evidence with counts. "Unusual" needs 5 or more earlier
  entries for the vendor at the location, all on one account (right 99.2% of
  the time on 2,572 charges since 07/01/2026).

## Reconciled and closed

- A period is closed by Intacct's own "Open books from" on the entity
  (`LOCATIONENTITY.STARTOPEN`), or by the date set in AMA Settings. An entry
  is Open only when every entity on it has answered. When Intacct gives no
  day, or does not answer, the screen says it is not known - never "open".
- A line is reconciled when Intacct's CLEARED on it is anything but a plain
  no. The date shown is Intacct's own. The bank's own line is held too.
- It is said in the read view, the Ask My Accountant sheet and the editor, by
  the one component. A closed entry offers See History, not Edit Entry.

## A new entry

- It is a draft (`kind` new) of the person writing it, kept as it is typed
  and listed under + New until it is posted. The same checks, review and
  read-back as a change; the description says what it is for, so no reason is
  asked.
- Journals: `assumptions.ENTRY_JOURNALS`, GJCA first. The ones Intacct's own
  bills, checks, receipts and sales write are not offered.
- Intacct names an entry only once it exists. So what the journal held that
  day is noted before the post, and a lost answer is settled by finding the
  entry that was not there, with exactly these lines. It is never sent again
  by itself, and an entry Intacct already has, line for line, is refused.
- Across entities, the person picks the Source Entity, as on Intacct's own
  screen: who paid, or was paid, for the others. Until they pick, a new entry
  starts from its first line's entity and one that already crosses keeps the
  source it had.
- What Intacct adds, measured on all 1,628 of our journal entries that cross
  entities (12/24/2026): ONE pair for each line outside the source entity -
  the opposite amount where that line is, and the line's own amount in the
  source entity. The credit is "due to", the debit "due from". The editor and
  the review show those lines before the post (`entryModel.js pairsOf`), and
  after it every one is checked (`ama_review.pair_problems`), not only that
  each entity balances. In 50 entries across three entities or more, the
  source was the first line's entity in 24 and the bank's in 23, so it is
  never guessed silently.
- Once made it is an entry like any other, and it is on Manual Journal
  Entries under the person who wrote it (Intacct names the Web Services user).

## Accounting > Tools > Journal Entries

Neil, 12/30/2026. The place to write one, for the people who may post.

| What | How it works |
| --- | --- |
| Reverse On | Sent as Intacct's own reversal date (`REVERSEDATE`). Intacct makes the reversing entry at the post, right after the original; Nexus finds it by journal, day and "Reversed - ..." and checks it is the opposite. Not on an entry that crosses entities. |
| Attachments | One attachments record in the Intacct folder "Nexus", id `NX-<draft>`, made just before the entry and named on it (`SUPDOCID`). Refused = no entry is sent, and the message says how to post without. 25 MB together. |
| Copy | The same lines, dated today, no reference. An entry across entities keeps its Source Entity; Intacct writes its own lines again. |
| Reverse | The opposite lines, dated the day after, "Reversed - ..." and "Reversed-<number>", as Intacct writes them. Refused when it was already reversed, here or in Intacct, and across entities. Intacct does not link the two: its own Reverse button stays on the original. |
| Templates | `accounting_entry_templates`. A repeat follows the posting date it was saved from (the last day stays the last day) and moves the month in the words. `entry_templates.py` looks every 15 minutes and leaves a draft with a bell; the switch is Workflows > Automations > Repeating Journal Entries. |
| Balances | The accrual trial balance at each location on the posting date. A bank or card balance is not split by location. |
| Due to, due from | The account of the newest line Intacct wrote for that company. After the post a different one is said, not held. |

**Not proven in Intacct yet** (Neil said no to test entries, 12/30/2026): the
attachments call and the reversal date have only run against the tests' stand-in.
The first real one of each is checked like any post, and says so when anything is
missing. Reversing across entities stays off.

## The grid

Neil, 12/31/2026.

- Columns: Account, Debit, Credit, Location, Department, Memo, Vendor, Customer,
  Project-Job, Item, Employee, Allocation (`entryModel.js` `COLUMNS`, the one
  list; the reading view, `EntryGrid.jsx`, uses it too).
- Each person drags a heading to move it, its edge to size it, or hides it
  under Columns (`entryColumns.js`, saved with their Accounting choices). A
  hidden column that holds something on the entry shows anyway. Tab, focus and
  a paste with no headings follow the order on screen.
- Source Entity and Comment always stand at the top. The comment is the
  "why" the review asks for, kept in Intacct's history of the entry.
- **Allocation** splits the line in Nexus. The list is Intacct's own active
  transaction allocations (`intacct_client.read_allocations`, read only, kept
  ten minutes). Picking one puts every share on screen as a line of its own,
  to the cent, and each posts as the plain line it is: Intacct is sent no
  allocation, so what was reviewed is what is read back. A share changes only
  the fields the allocation names. Percent, fixed amount, and fixed amounts
  with percents of the rest are known. One that sets a field a line here does
  not have, does not add up to 100%, or is not the line's amount is refused in
  words. A line Intacct itself split still shows its allocation and keeps its
  amounts.
- Not proven yet: the allocations read has only run against the tests'
  stand-in. If Intacct does not answer, the list says so and Split still works.

## Switches (Azure app settings, the API)

| Setting | Default | What it does |
| --- | --- | --- |
| `NEXUS_ENTRY_EDIT_BOOKS` | on | The emergency switch. `false` = new entries, new and removed lines, amounts, the posting date and emptied fields can be drafted, not posted. On for every bookkeeper (Neil, 12/24/2026). |
| `NEXUS_ENTRY_JOURNALS` | the list above | The journals a new entry may go on, commas between, the first the default. |
| `NEXUS_ENTRY_LOCK_MINUTES` | 10 | How long an entry stays one person's after they last touched it. |
| `NEXUS_AMA_INTACCT_PUSH` | as Ask My Accountant | Off = a post writes down what it would send. |

## The live test

Neil approved it on 12/24/2026: a 1.00 throwaway entry, in PRODUCTION right
after the release - the dev API never writes to Intacct (`backend/dev_guard.py`,
Neil, 12/18/2026), and that guard stays as it is. Check each result in Intacct
as well as in Nexus:

1. + New: two accounts nobody reports on, 1.00 each side, one entity, an open
   period. It comes back with Intacct's number and reads the same there.
2. Split the debit into 0.60 and 0.40. The credit line keeps its record
   number; Intacct's History shows the reason.
3. Change both sides to 2.00. Then remove a line and rebalance.
4. Empty the department on a line. Intacct shows it empty.
5. Move the posting date one day, inside the open period.
6. Move one line to another entity. Intacct adds the inter-entity lines and
   Nexus confirms them. Put it back, and no inter-entity line is left behind.
7. Put Back, then reverse the throwaway entry.
8. An entry that is reconciled, and one before the open date: both say so.

Run on 12/24/2026 (transactions 97445 and 97446, both GJCA, dated 12/23/2026).
Steps 1, 2, 3 and 5 came back exactly, and so did an emptied memo. What it taught us:

- Step 4: Intacct refuses an entry whose account needs a department and has
  none. Nothing changed, and the message now names the line.
- Changing both amounts, the date and taking a line off in one post gave both
  changed lines new record numbers. No line there was left alone, so which of
  the three does it is not known. A line that was NOT changed and comes back
  with a new number is still Check In Intacct.
- Step 6: Intacct added its own due-to / due-from lines, and the entry could
  then only be read. Those lines are now read apart, left out of the update,
  and Intacct writes them again. Run live the same day on 97445: both amounts
  changed while it crossed two entities (Intacct rewrote its pair to the new
  amount on the same two accounts), Put Back into one entity (its pair gone,
  nothing left behind), and Put Back across the two again. All three matched
  line for line (step 7).
- An opposite entry does not undo an entry that crosses entities line for
  line: Intacct uses the other pair of due-to / due-from accounts, so each
  entity nets to zero but both pairs stand. Put Back first, then reverse.

- On an entry Intacct made from the bank, a line whose account or location
  changes comes back with a new number; the bank's own line keeps its own (11 of
  11 pushes, 12/23 - 12/24/2026). Ask My Accountant held all 11 as Check In
  Intacct. A changed line that is not reconciled and not on a bank or card
  account may now be renumbered; any other new number is still held.

Anything that does not come back exactly is shown as Check In Intacct. If the
rule is wrong, set `NEXUS_ENTRY_EDIT_BOOKS=false` until it is fixed.

## Not here

- Removing a line from a card charge: Intacct does not offer it.
- Support files on a CHANGE to an entry stay in Nexus; a new entry's go to Intacct.
- Statistical entries, foreign currency, and changing the amounts of a line
  Intacct itself split by an allocation.
- Several charges of one combined card entry are changed one at a time here;
  Reclassify Transactions codes many at once.
