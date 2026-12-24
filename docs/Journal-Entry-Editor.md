# Journal Entry Editor

Accounting > any journal entry > **Edit Entry** (Neil, 12/23/2026: "We want to
be able to change, add lines, change amounts, everything, as long as it all
remains in balance and works with Intacct as intended. Absolute accuracy
100%"). A bookkeeper opening a journal entry from Ask My Accountant gets the
same editor in the same sheet. Computers only; a phone reads the entry.

## Where things are

| What | Where |
| --- | --- |
| The rules (balance, entities, locks, the update, the read-back, Put Back) - pure | `backend/entry_edit.py` |
| The routes: open, save, review, post, check, history, put back | `backend/routers/accounting_entry_edit.py` |
| What Intacct is sent | `backend/intacct_client.py` (`glbatch_update_xml`, `card_edit_xml`) |
| Drafts and history | `accounting_entry_drafts`, `accounting_entry_versions` |
| The screen | `frontend/src/components/accounting/entryEditor/` |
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

## Switches (Azure app settings, the API)

| Setting | Default | What it does |
| --- | --- | --- |
| `NEXUS_ENTRY_EDIT_BOOKS` | off | On for everyone (`true`), or only for the people named (email addresses, commas between). Posting new and removed lines, amounts, the posting date, emptied fields and a card charge's description. Off = they can be drafted, not posted. |
| `NEXUS_ENTRY_LOCK_MINUTES` | 10 | How long an entry stays one person's after they last touched it. |
| `NEXUS_AMA_INTACCT_PUSH` | as Ask My Accountant | Off = a post writes down what it would send. |

## Before NEXUS_ENTRY_EDIT_BOOKS goes on

These have not been tried in our own Intacct. Neil approved the test on
12/24/2026. It runs in PRODUCTION: the dev API never writes to Intacct
(`backend/dev_guard.py`, Neil, 12/18/2026), and that guard stays as it is.
Once this is released, set the switch to ONE tester's email address (they must
be a bookkeeper in Ask My Accountant), so nobody else can post these changes.
In Intacct, make a throwaway entry in an open period (two accounts nobody
reports on, 1.00 each side, one entity). Check each result in Intacct as well
as in Nexus:

1. Split the debit into 0.60 and 0.40. The credit line keeps its record
   number; Intacct's History shows the reason.
2. Change both sides to 2.00. Then remove a line and rebalance.
3. Empty the department on a line. Intacct shows it empty.
4. Move the posting date one day, inside the open period.
5. Reconcile the credit line, then split the debit. The line stays reconciled.
6. Move one line to another entity. Intacct adds the inter-entity lines and
   Nexus confirms them. Put it back, and no inter-entity line is left behind.
7. A small bank-made entry: split its expense line. The bank match holds.
8. A small Posted card charge: split it in two, then change its description.
9. Put Back each one, then reverse the throwaway entry.

Anything that does not come back exactly is shown as Check In Intacct. Fix
the rule before the switch is set to `true`.

## Not here

- Removing a line from a card charge: Intacct does not offer it.
- Support files stay in Nexus; Intacct is not sent them.
- Several charges of one combined card entry are changed one at a time here;
  Reclassify Transactions codes many at once.
