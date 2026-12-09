---
title: Entities and the Company Tree
summary: What an Intacct entity is, the kinds Greens keeps in one ledger, how a child code works, when a report is one entity, several or the whole company, and the Entities tab.
teaches: Accounting
---

Temecula's manager drills into rental income and finds lines under two codes: the property's and one with a suffix. Is someone else's income landing on his site? No. Once you can read an entity code, the answer takes one look.

## What an Entity Is

In Intacct an **entity** is a set of books inside the one ledger. Each has its own balance sheet, income statement, bank accounts and vendor balances. At Greens each **property is an entity**, and so are the operating companies and the family and personal holdings. The ledger can also add entities up into one picture of the whole, with the balances between Greens entities taken out.

```figure
{
  "kind": "layout",
  "title": "The Company Tree, as Entities",
  "cols": 12,
  "rows": 3,
  "regions": [
    { "label": "The parent", "note": "adds the others up", "x": 1, "y": 1, "w": 12, "h": 1 },
    { "label": "Operating companies", "x": 1, "y": 2, "w": 4, "h": 1 },
    { "label": "Property entities", "note": "one per site", "x": 5, "y": 2, "w": 4, "h": 1 },
    { "label": "Family and personal", "note": "read by few", "x": 9, "y": 2, "w": 4, "h": 1 },
    { "label": "Sub-entities", "note": "a child code under its parent", "x": 5, "y": 3, "w": 4, "h": 1 }
  ],
  "caption": "The shape only. The real list, and its structure chart, is the Entities tab."
}
```

| Kind | Who reads it |
|---|---|
| **Operating companies** | The accounting team; managers for their own |
| **Property entities** | The property's manager, the accounting team, the lender's package |
| **Sub-entities** | Whoever reads the parent |
| **Family and personal entities** | Owners and the few the Access page names |

Because all of these share one ledger, entity access (see the lesson One Ledger, Two Doors) is what keeps a manager's reports to the property and the family's matters to the family.

## Codes and Child Codes

Every entity has a **code**. A **sub-entity** carries its parent's code with a suffix. Escondido is a real example: Greens Escondido, LLC. is `15000`, its operating books are `15001`, and the property at 25260 N. Centre City Parkway is `15001-1`. Run a report for the parent and its children come along; limit a person to the parent and they read the children too. A line coded `15001-1` belongs to that part of the property, not to another site.

A **Project-Job** code is something else: it is a Construction job's tag on a line (see the lesson Dimensions: Reading One Account Many Ways), not an entity.

## One Entity, Several or the Whole Company

Every report is read for one entity, a list of entities, or everything the person may read added up. The entity picker at the top of the page decides.

| Reading | What you get | Use it for |
|---|---|---|
| One entity | That entity's own statements | A property's month; one lender's package |
| Several | Each one side by side, or summed | Comparing properties |
| All | Everything you may read, with balances between Greens entities removed | The company's month |

A person limited to some entities is offered only those in the picker.

## The Entities Tab

**Accounting > Entities** lists every legal entity you may read: its code, legal name, type, when it was formed, who owns it, its deal in Investor Relations where you may see one, and its live cash, liabilities and book equity. **Show Locations** folds each entity's sub-entities (its child codes) under it, and **Structure** draws the same entities as one legal structure chart. A row opens the entity: its legal record, its books, its owners and what it owns, each posted figure clicking through to its lines.

The legal record and the owners are Nexus's own record beside the ledger, kept by those with the right access. The entity itself, its code and its books are made in Intacct by the accounting team; nothing on this tab creates one. Use it to learn the codes you meet on ledger lines and in the filters.

## At Greens

Back to Temecula. The site's books belong to Greens Rainbow, LLC. (`64000`), and its operating entity is `64001`. The manager opens the Entities tab with Show Locations on: under `64001` sit `64001-1` (47275 Rainbow Canyon Road) and `64001-2` (47385 Rainbow Canyon Road), each parcel kept on its own books so its income and costs can be read on their own. Run for `64001` and every child's lines appear; filtered to one child, only that parcel's. Nothing is doubled, and nobody else's income is on his site.

## Common Mistakes

- **Reading a child code as a different site.** It is part of its parent.
- **Running a property report with every entity picked** and wondering why the figures are too big.
- **Calling a Project-Job code an entity.** It tags a Construction job's lines.
- **Expecting to create or edit an entity in Nexus.** Entities are Intacct's.

## Key Points

- An entity is a set of books in the one ledger; each property is an entity.
- A sub-entity carries its parent's code with a suffix, and a parent brings its children.
- The entity picker decides one, several or all; a limited person sees only their list.
- The Entities tab is the reference for codes and the legal structure; entities themselves are made in Intacct.
