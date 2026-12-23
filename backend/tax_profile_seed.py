"""What each company files, set ONCE from its filed 2025 return (Neil,
12/22/2026, Accounting > Tax Returns). Read off the returns themselves - the
form, the accounting method box, the state - so the list is right the day it
opens; a company whose return says less (no method, no return on file) keeps
that part blank and the screen asks for it. Change one on the screen, never
here: the mark means this runs a single time, and it never touches a row a
person already saved."""
from __future__ import annotations

from datetime import datetime, timezone

from sqlalchemy.orm import Session

import models

MARK = "accounting.tax_profiles_2026_12_22"

# entity: (form, book, activity, state, year_end)
FILED = {
    "12000": ("form_1120s", "accrual", "", "CA", ""),
    "14000": ("form_1120s", "", "", "CA", ""),
    "57000": ("form_1120s", "accrual", "", "CA", ""),
    "56000": ("form_1120", "", "", "CA", "06-30"),
    "15000": ("form_1065", "cash", "rental", "CA", ""),
    "17000": ("form_1065", "cash", "rental", "", ""),
    "61000": ("form_1065", "cash", "rental", "CA", ""),
    "62000": ("form_1065", "cash", "rental", "CA", ""),
    "63000": ("form_1065", "cash", "rental", "CA", ""),
    "64000": ("form_1065", "", "rental", "CA", ""),
    "65000": ("form_1065", "cash", "rental", "CA", ""),
    "66000": ("form_1065", "cash", "rental", "TX", ""),
    "67000": ("form_1065", "cash", "rental", "TX", ""),
    "68000": ("form_1065", "cash", "rental", "TX", ""),
    "70000": ("form_1065", "cash", "rental", "CA", ""),
    "76000": ("form_1065", "cash", "rental", "", ""),
    "78000": ("form_1065", "cash", "rental", "CA", ""),
    "79000": ("form_1065", "cash", "rental", "CA", ""),
    "18000": ("ca_568", "cash", "", "CA", ""),
    "69000": ("ca_568", "accrual", "", "CA", ""),
}
PEOPLE = ("10000", "11000", "30000", "33000", "34000", "35000", "51000", "55000", "58000", "59000")
NO_US_RETURN = ("19000", "20000", "72000", "73000", "74000", "99999")


def apply_once(db: Session) -> dict | None:
    if db.get(models.NexusSetting, MARK):
        return None
    now = datetime.now(timezone.utc).isoformat()
    have = {e for (e,) in db.query(models.AccountingTaxProfile.entity).all()}
    rows = {**FILED, **{c: ("person", "", "", "", "") for c in PEOPLE}, **{c: ("none", "", "", "", "") for c in NO_US_RETURN}}
    made = 0
    for entity, (form, book, activity, state, year_end) in rows.items():
        if entity in have:
            continue
        db.add(models.AccountingTaxProfile(entity=entity, form=form, book=book, activity=activity, state=state, year_end=year_end, set_by="From the 2025 return" if entity in FILED else "startup", set_at=now))
        made += 1
    db.add(models.NexusSetting(key=MARK, value=now, updated_by="startup", updated_at=now))
    db.commit()
    return {"made": made}


# Neil, 12/23/2026: the methods he confirmed ("MCD is cash, Greens Rainbow is
# cash, Rajesh J Kadakia MD Inc cash", "Greens Real Estate Group and Greens
# Consulting is on cash basis") and the companies found not set up, from their
# filed 2025 returns. Only what is still blank is filled: a form or a book a
# person picked on the screen in the meantime stays.
MARK_CONFIRMED = "accounting.tax_profiles_2026_12_23"
CONFIRMED = {
    "13000": ("form_1120s", "cash", "", "CA", ""),
    "14000": ("form_1120s", "cash", "", "CA", ""),
    "16000": ("ca_568", "cash", "", "CA", ""),
    "31000": ("form_1120s", "cash", "", "CA", ""),
    "32000": ("form_1120s", "cash", "", "CA", ""),
    "56000": ("form_1120", "cash", "", "CA", "06-30"),
    "64000": ("form_1065", "cash", "rental", "CA", ""),
    "71000": ("form_1065", "cash", "rental", "CA", ""),
    "75000": ("form_1065", "cash", "rental", "TX", ""),
    "77000": ("form_1065", "cash", "rental", "CA", ""),
    "80000": ("form_1065", "cash", "rental", "CA", ""),
}

# Holding companies with no rent of their own: their filed 2025 returns have the costs on Form 1065 page 1.
ON_PAGE_1 = ("70000", "76000", "78000")


def apply_confirmed_once(db: Session) -> dict | None:
    if db.get(models.NexusSetting, MARK_CONFIRMED):
        return None
    now = datetime.now(timezone.utc).isoformat()
    filled = 0
    for entity, (form, book, activity, state, year_end) in CONFIRMED.items():
        row = db.get(models.AccountingTaxProfile, entity)
        if row is None:
            db.add(models.AccountingTaxProfile(entity=entity, form=form, book=book, activity=activity, state=state, year_end=year_end, set_by="Confirmed by Neil", set_at=now))
            filled += 1
        elif row.form == form and not row.book:
            row.book, row.set_by, row.set_at = book, "Confirmed by Neil", now
            filled += 1
    for entity in ON_PAGE_1:
        row = db.get(models.AccountingTaxProfile, entity)
        if row is not None and row.form == "form_1065" and row.activity == "rental" and row.set_by == "From the 2025 return":
            row.activity, row.set_at = "business", now
            filled += 1
    db.add(models.NexusSetting(key=MARK_CONFIRMED, value=now, updated_by="startup", updated_at=now))
    db.commit()
    return {"filled": filled}
