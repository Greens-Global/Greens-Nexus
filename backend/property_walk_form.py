"""The Property Walk form (12/09/2026, Storage Academy course 7, lessons
"Water, Erosion and Sandbags" and "The Property Walk") - no new tables.

What a manager looks at on a site, area by area, rides Forms as they are:
ONE form template, seeded ONCE as a DRAFT (`apply_once`, nexus_settings MARK,
run from main.py's startup seeds like construction_safety), with a fixed id.
Nothing is published by code: an Administrator reads it under Documents >
Forms, changes what the company wants changed and presses Publish, as with
any form. Once the mark is written nothing re-creates or overwrites it.

Each area is rated Good / Watch / Needs Work - the three answers the course
teaches (Watch = note it and look again; Needs Work = a ticket today) - and a
photo and a note appear only when the answer is not Good (`showIf`). The
walk's kind (Monthly, Before the Rains, After a Storm) is the first answer, so
one form serves the monthly walk and the storm walks. The entry is the dated
record of the walk; each Needs Work is its own ticket on the property, filed
the ordinary way and listed under Tickets Filed - nothing here files one.
"""
from __future__ import annotations

from datetime import datetime, timezone

from sqlalchemy.orm import Session

import models

MARK = "academy.property_walk_form_seeded_2026_12_09"
FORM_ID = "form-property-walk"
NAME = "Property Walk"
RATINGS = ["Good", "Watch", "Needs Work"]
NOT_GOOD = ["Watch", "Needs Work"]

# (section, token, label, what to look at) - the order of the walk, gate to back fence.
AREAS = (
    ("Water and Ground", "drains", "Drains, Inlets and Culverts",
     "Grates clear of leaves, silt and trash; both ends of every culvert open; no sediment fan at an outlet."),
    ("Water and Ground", "slopes", "Slopes and Erosion",
     "No new rills or gullies, no bare soil, no slumping, no soil washed onto paving; fiber rolls and mulch still in place."),
    ("Water and Ground", "standing_water", "Standing Water and Low Doors",
     "No ponding a day after rain; no water line or silt at the drive-up doors of the low rows; slab edges not undercut."),
    ("Water and Ground", "storm_supplies", "Sandbags and Storm Supplies",
     "Filled bags where the site plan puts them, empty bags and sand on hand, plastic sheeting, tarps and cones."),
    ("Paving and the Lot", "paving", "Asphalt and Gravel",
     "Open cracks, potholes, ruts, worn gravel at the gate and stacking area, gravel washed out of the lot."),
    ("Paving and the Lot", "striping", "Striping, Space Numbers and Signs",
     "Lane arrows, space numbers, fire lanes, clear heights, hours and speed signs readable and right."),
    ("Paving and the Lot", "canopies", "Canopies, Bollards and Wheel Stops",
     "Posts not bent or leaning, beams and panels whole, bollards straight, wheel stops anchored."),
    ("Buildings", "roofs", "Roofs, Gutters and Downspouts",
     "Panels fastened, gutters clear, downspouts connected and draining away from the building."),
    ("Buildings", "doors", "Doors, Hallways and Lighting",
     "Roll-up doors run and latch, hallways dry and clear, every light working."),
    ("Security", "gate", "Gate, Keypad and Fence",
     "The gate opens and closes on the first try, the keypad answers, no gaps or leaning sections in the fence."),
    ("Security", "cameras", "Cameras",
     "Every camera shows a clear picture; nothing grown or parked in front of one."),
    ("Fire and Life Safety", "fire", "Extinguishers, Fire Lanes and Weeds",
     "Extinguisher tags current, fire lanes open, dry weeds cut back from fences and buildings."),
    ("Fire and Life Safety", "hazards", "Trip Hazards, Dumping and Pests",
     "Loose wheel stops, lifted slabs, dumping at the dumpster or fence, signs of rodents."),
)


def fields() -> list[dict]:
    """The form's field list, in walk order."""
    out = [
        {"token": "walk_date", "label": "Date", "type": "date", "required": True, "section": "The Walk"},
        {"token": "property", "label": "Property", "type": "text", "required": True, "section": "The Walk",
         "description": "The site you walked, as Asset Management names it."},
        {"token": "walk_kind", "label": "Kind of Walk", "type": "radio", "required": True, "section": "The Walk",
         "options": ["Monthly Walk", "Before the Rains", "After a Storm"]},
    ]
    for section, token, label, hint in AREAS:
        out += [
            {"token": token, "label": label, "type": "radio", "required": True, "section": section,
             "description": hint, "options": RATINGS},
            {"token": f"{token}_photos", "label": f"{label} - Photos", "type": "photo", "section": section,
             "showIf": {"token": token, "op": "any", "value": NOT_GOOD}},
            {"token": f"{token}_notes", "label": f"{label} - What You Saw", "type": "multiline",
             "section": section, "required": True,
             "showIf": {"token": token, "op": "any", "value": NOT_GOOD}},
        ]
    out += [
        {"token": "tickets_filed", "label": "Tickets Filed", "type": "multiline", "section": "Wrap Up",
         "description": "One ticket for each Needs Work, with its photos. List them here."},
        {"token": "for_manager", "label": "For the Manager Above You", "type": "multiline", "section": "Wrap Up",
         "description": "Anything that needs an engineer, a capital decision or a call to the carrier."},
    ]
    return out


def apply_once(db: Session) -> bool | None:
    """Create the Property Walk form as a DRAFT (left alone if its fixed id is
    already there), then write MARK. True = created, False = already there,
    None = the mark is already written. Commits."""
    from routers.documents import _clean_field_defs
    if db.get(models.NexusSetting, MARK):
        return None
    now = datetime.now(timezone.utc).isoformat()
    made = False
    if db.get(models.DocTemplate, FORM_ID) is None:
        db.add(models.DocTemplate(
            id=FORM_ID, name=NAME, category="inspection", tags=[], content={}, requires_letterhead=False,
            letterhead_id="", merge_overrides={}, field_defs=_clean_field_defs(fields(), form=True),
            department="", doc_type="form", signer_roles=[], status="draft", version=1,
            created_by="", created_at=now, updated_by="", updated_at=now,
            audience="company", work_site_id="", show_on_shifts=0))
        made = True
    db.add(models.NexusSetting(key=MARK, value=now, updated_by="startup", updated_at=now))
    db.commit()
    return made
