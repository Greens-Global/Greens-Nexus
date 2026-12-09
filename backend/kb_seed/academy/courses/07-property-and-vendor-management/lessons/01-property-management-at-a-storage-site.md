---
title: Property Management at a Storage Site
summary: Why the building is the product, the four jobs of a property manager, the owner's decisions and the manager's, and where a property lives in Nexus Asset Management.
teaches: Asset Management, Tickets
---

Your first Monday running Temecula. A tenant at the counter says his door is "heavy again," the gate took two tries this morning, and a vendor you have never met is in the lot asking for the code. None of it is a sales problem. All of it is the property, and from today the property is yours to run.

## The Building Is the Product

A storage site sells **space that is dry, secure and reachable**. There is no other product. A roll-up door that will not open, a gate that sticks, a roof that drips, a lot that floods, a dark light over the RV row: each one is the product failing in a tenant's hands. The person who runs the site runs the building.

```figure
{
  "kind": "cycle",
  "title": "The Property Manager's Loop",
  "items": [
    { "label": "Walk and look", "note": "the daily walk, the weather walk" },
    { "label": "Record it", "note": "a ticket, a form, a photo" },
    { "label": "Decide", "note": "fix now, schedule, or plan for" },
    { "label": "Get it done", "note": "staff, or a qualified vendor" },
    { "label": "Check and close", "note": "inspect, photo, close the ticket" },
    { "label": "Learn", "note": "a preventive schedule, a budget line" }
  ],
  "caption": "Every problem goes around this loop. The ones that go around it twice become preventive schedules."
}
```

## The Four Jobs

| Job | What it looks like on a Tuesday |
|---|---|
| **Protect the asset** | A gutter cleaned before the first rain; a bent bollard replaced before the wall takes the next hit |
| **Keep it rentable** | A vacated unit swept, its door checked and locked the same day |
| **Control the cost** | The right fix, by the right vendor, at the right price, at the right time |
| **Keep the record** | A ticket for every problem, a photo for every fix, a warranty and a permit filed where the next manager can find them |

Tenants ask for the second job; nobody asks for the first and fourth until a roof fails. Do all four.

## The Owner's Decisions and the Manager's

Greens owns its sites, so the owner is the company, and its decisions come through the budget and the approvals.

| The owner decides | The manager decides |
|---|---|
| The capital plan: a new roof, a repave, a new gate operator | How to keep today's roof, pavement and gate working until then |
| The annual budget and the spending limits at each level | What to spend inside those limits, and when to ask |
| Which vendors are approved for big work, and the contracts | Which approved vendor to call, and whether the work was done right |
| Insurance, claims and legal matters | The first response, the photos, the report, the call up the line |

When in doubt, ask up. A manager who asks about a large repair is doing the job; one who signs for it without asking is not.

## Where the Property Lives in Nexus

```figure
{
  "kind": "screen",
  "title": "A Property in Asset Management",
  "device": "computer",
  "module": "Asset Management",
  "sub": "Portfolio",
  "tabs": ["Overview", "Maintenance", "Records", "Activity"],
  "tab": "Overview",
  "parts": [
    { "kind": "text", "title": "Greens Storage Temecula", "text": "Property · Company: Greens Global" },
    { "kind": "card", "title": "Needs Attention", "rows": [{ "label": "Gate operator, next service due", "value": "12 days overdue", "tone": "bad" }, { "label": "Fire extinguisher inspection", "value": "due 11/30/2026", "tone": "warn" }, { "label": "Gate vendor COI", "value": "expires 12/14/2026", "tone": "warn" }], "n": 1 }
  ],
  "callouts": [
    { "n": 1, "text": "Every dated record that is overdue or due within 90 days lands here: services, inspections, warranties, vendor certificates, permits." }
  ]
}
```

**Asset Management** holds the property on these tabs:

| Tab | What it holds |
|---|---|
| **Overview** | **Needs Attention** first, then the details, company, Egnyte folder, the map point and what the property is connected to |
| **Maintenance** | The maintenance log, the open and closed tickets on the property, and **Preventive**, where the schedules live |
| **Records** | Seven collections: Plans & Docs, Warranties, Inspections, Utilities, AHJ, Vendors, Permits |
| **Timeline** | A development timeline, by phase; it shows only on a property that has one |
| **Activity** | Every change to the property, in order, with who made it |

Two rules make the rest of this course work:

- **Tickets are the work orders.** There is no second maintenance queue. A problem becomes a ticket (from Help Center, from a site tag's **Report a Problem**, or filed by a preventive schedule), the ticket is worked and resolved, and it becomes the maintenance record: a preventive ticket writes its own as it closes, and any other waits under Maintenance, **Needs Action**, until someone adds it with **Add to Maintenance Record**.
- **Two vendor lists, two jobs.** The property's Records > Vendors is its own list of who services it, with contacts and insurance dates. The vendor Accounting PAYS is the Intacct vendor record under Accounting > Records > Vendors (see the lesson Vendors: Who Does What and How to Qualify Them). Nobody keys money into Nexus; what a vendor was paid is read from the books.

> [!NOTE]
> Nothing in Asset Management is ever deleted by code. A property moved to the Trash keeps its log. Write freely; the record is the point.

## At Greens

On her first week at Temecula, Priya reads the property. Needs Attention shows an overdue gate service and the gate vendor's insurance certificate expiring in five weeks; Maintenance shows two open tickets about the same gate. She does not touch the gate. She calls the approved gate vendor, asks for the renewed certificate, books the overdue service and both gate tickets into one visit, and writes the plan in the ticket. Four jobs, one morning.

## Common Mistakes

- **Treating the building as someone else's problem.** At a storage site it is the product.
- **Fixing the same thing three times** and never making it a preventive schedule.
- **Keeping the record in your head.** The next manager, the insurer and the auditor cannot read it there.
- **Deciding the owner's decisions**: signing for capital work, picking an unapproved vendor, settling a claim.

## Key Points

- A storage site sells dry, secure, reachable space; the building is the product.
- Four jobs: protect the asset, keep it rentable, control the cost, keep the record.
- The owner sets the capital plan, budget, approved vendors and claims; the manager runs the site inside them and asks up.
- Asset Management holds the property (Overview, Maintenance, Records, Activity); tickets are the work orders.
