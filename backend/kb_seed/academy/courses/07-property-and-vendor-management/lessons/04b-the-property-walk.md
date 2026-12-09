---
title: The Property Walk
summary: The four ways the property tells you it needs work, the monthly walk area by area, the three answers - Good, Watch, Needs Work - and what each one sends where, and the Property Walk form that keeps the record.
teaches: Forms, Tickets, Asset Management
---

Staff walk the site every day and see what is broken today. The manager's walk is a different job: it is looking for what will be broken in three months. A gutter half full of leaves, a hairline crack across the drive aisle, a slope going bare. Each is cheap now and expensive in January. This lesson is how to see them, judge them, and make sure none of them lives only in your head.

## Four Ways the Property Tells You

```figure
{
  "kind": "compare",
  "title": "How Work Finds You",
  "columns": [
    { "name": "The calendar", "note": "Preventive schedules", "facts": ["Fixed Dates files a ticket on its day", "Gutters in October, the gate each quarter", "Nothing to remember"] },
    { "name": "Your eyes", "note": "The Property Walk", "facts": ["Monthly, before the rains, after a storm", "Good, Watch or Needs Work for each area", "A dated record with photos"] },
    { "name": "Other people", "note": "Report a Problem", "facts": ["Staff and tenants scan the site tag", "A ticket with a photo", "Read every one, even a small one"] },
    { "name": "The papers", "note": "Needs Attention", "facts": ["Warranties, inspections, certificates", "Due within 90 days or overdue", "On the property's Overview"] }
  ],
  "caption": "The calendar and the papers come to you by themselves. The walk is the one you have to go and do."
}
```

The first and last are built into Nexus: a preventive schedule files a ticket when it is due (see the lesson The Maintenance Mindset), and a dated record warns on the property's Overview before it lapses. Report a Problem catches what other people see. **The walk is the only one that depends on you**, which is why it gets a schedule of its own: a Fixed Dates schedule on the property called **Property Walk**, once a month, assigned to yourself. The ticket is the reminder, and closing it means the walk was done.

## The Three Answers

Every area on the walk gets one of three answers. They are deliberately few, so two managers walking the same site give the same answers.

| Answer | Means | What you do | Example |
|---|---|---|---|
| **Good** | Nothing to report | Nothing | Grates clear, gutters clear, slope covered |
| **Watch** | Not a problem yet, but it will be | A photo and a note on the walk; look again next walk | A hairline crack in the asphalt; a few rills on one slope |
| **Needs Work** | It needs a person to fix it | A ticket on the property today, with the photo | A grate half full of silt; a bent canopy post |

Two rules keep Watch honest:

- **A Watch that is worse on the next walk is Needs Work.** Compare the photo with last month's.
- **A Watch on three walks in a row** is either Needs Work or a schedule. Something that needs looking at every month belongs on the calendar.

And one answer sits above Needs Work: **call it up**. A slope or wall that is moving, a hole opening over a pipe, damage a claim may cover, or a repair too big for the operating budget goes to the manager above you the same day, with the photos (see the lessons Water, Erosion and Sandbags and Risk, Insurance and Incidents). File the ticket too, so the record exists.

## What to Look At

Walk the same route every time, gate to back fence, so nothing is skipped and a change jumps out. These are the areas on the Property Walk form, in walk order:

| Area | Look for | Needs Work when |
|---|---|---|
| **Drains, inlets and culverts** | Leaves, silt and trash in grates; both ends of each culvert | A grate or culvert is partly blocked |
| **Slopes and erosion** | Bare soil, rills, gullies, mud on paving, fiber rolls still staked | A gully is forming or mud reaches paving |
| **Standing water and low doors** | Ponding a day after rain; a water line or silt at drive-up doors | Water stands a day later or reached a door |
| **Sandbags and storm supplies** | Filled bags where the list puts them; empty bags, sand, sheeting, tarps, cones | Short of what the site keeps |
| **Asphalt and gravel** | Open cracks, potholes, ruts, worn gravel at the gate | A pothole, an open crack before the rains, a rut holding water |
| **Striping, space numbers and signs** | Lane arrows, space numbers, fire lanes, clear heights | Anything faded, missing or wrong |
| **Canopies, bollards and wheel stops** | Bent or leaning posts, damaged beams, loose wheel stops | Any bend, lean or loose stop |
| **Roofs, gutters and downspouts** | Loose panels, full gutters, downspouts disconnected | Any loose panel; a gutter more than half full |
| **Doors, hallways and lighting** | Roll-up doors that stick, wet hallways, lights out | A door that will not latch; any light out |
| **Gate, keypad and fence** | The gate on the first try; gaps and leaning sections | A second try; a gap a person fits through |
| **Cameras** | A clear picture on every camera; nothing in front of one | A camera dark, blurred or blocked |
| **Extinguishers, fire lanes and weeds** | Tags current, lanes open, dry weeds near fences and buildings | A tag past due, a lane blocked, dry weeds against a building |
| **Trip hazards, dumping and pests** | Lifted slabs, loose stops, dumping, droppings | Anything a person can trip on; dumping; signs of rodents |

## The Property Walk Form

```figure
{
  "kind": "screen",
  "device": "phone",
  "module": "Fill a Form",
  "parts": [
    { "kind": "form", "title": "Property Walk", "fields": [
      { "label": "Kind of Walk", "value": "Before the Rains", "kind": "select" },
      { "label": "Drains, Inlets and Culverts", "value": "Needs Work", "kind": "select", "n": 1 },
      { "label": "What You Saw", "value": "Grate at the low end of row C half full of silt", "kind": "textarea", "n": 2 },
      { "label": "Slopes and Erosion", "value": "Watch", "kind": "select" },
      { "label": "Standing Water and Low Doors", "value": "Good", "kind": "select" }
    ], "buttons": [{ "label": "Submit", "primary": true, "n": 3 }] }
  ],
  "callouts": [
    { "n": 1, "text": "Each area is Good, Watch or Needs Work." },
    { "n": 2, "text": "Anything but Good asks for a photo and what you saw." },
    { "n": 3, "text": "It sends with no signal too, once you are back in range." }
  ]
}
```

Open **Fill a Form** on Workday, or from the green bolt in the header, and choose **Property Walk**. The first answer is the kind of walk: **Monthly Walk**, **Before the Rains** or **After a Storm**, so one form keeps every walk. For each area pick Good, Watch or Needs Work; anything but Good asks for a photo and a line on what you saw. At the end, list the tickets you filed and anything for the manager above you.

For each **Needs Work**, file a ticket on the property the ordinary way, by scanning the site tag and choosing **Report a Problem** with the photo, and write its number under **Tickets Filed**. The walk is the dated record of what you saw; the ticket is the work.

> [!NOTE]
> The Property Walk form arrives in Nexus as a draft. If it is not in your Fill a Form list yet, ask your manager: an Administrator reviews it under Documents > Forms, adjusts it for the company and publishes it.

## When to Walk

| Walk | When | What it is for |
|---|---|---|
| **Monthly Walk** | Once a month, on the Property Walk schedule | Every area, the slow changes |
| **Before the Rains** | Early October in California, before the first storm | Drains clear, slopes covered, sandbag stock and list ready |
| **After a Storm** | The day after any storm with heavy rain, wind or damage | What the storm found: water, erosion, roofs, canopies |

Walk in daylight, and walk at least one storm in the rain each season.

## At Greens

A manager takes over a site in September. On her first Monthly Walk she marks Slopes and Erosion **Watch** (a few rills on the bank behind the back row) and Drains **Needs Work** (two grates half full of leaves), files one ticket for the grates, and sets her Before the Rains walk for the first week of October. On that walk the rills are deeper: Watch has become Needs Work, and an erosion control vendor hydroseeds the bank before the first storm. In December she reads her four walk entries side by side and sees the same canopy post marked Watch each month. It goes on the capital list, not the ticket desk.

## Common Mistakes

- **A walk with no record.** If it is not on the form, it did not happen, and the next manager starts from nothing.
- **Watch forever.** A Watch that is worse, or on three walks in a row, is Needs Work or a schedule.
- **A Needs Work with no ticket.** The form records it; only a ticket gets it fixed.
- **Walking a different route each time**, so the same corner is always skipped.
- **Skipping the Before the Rains walk** because the October walk was fine. One is the slow check; the other gets the site ready.

## Key Points

- Work finds you four ways: the calendar (schedules), your eyes (the walk), other people (Report a Problem) and the papers (Needs Attention). Only the walk depends on you, so it gets its own monthly schedule.
- Every area is Good, Watch or Needs Work. Watch gets a photo and a note; Needs Work gets a ticket today. A worse Watch, or three in a row, is Needs Work or a schedule.
- Call it up the same day: a moving slope or wall, a hole over a pipe, a possible claim, a capital repair.
- Walk the same route, gate to back fence: water and ground, paving, canopies, buildings, security, fire and life safety, hazards.
- The Property Walk form keeps every walk (Monthly, Before the Rains, After a Storm); a ticket carries the work.
