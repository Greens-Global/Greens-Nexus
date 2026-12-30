"""Accounting > Vendors & Customers > Clean Up (Neil, 12/29/2026: "it's really
important that our vendor list stays accurate and current").

What is worth fixing on a list, worked out from the ledger and the records each
time it is asked - nothing is stored, and nothing here changes a record: a fix
is an ordinary change (accounting_partners.file_change). A duplicate or an
unused record is made Inactive, never deleted, and its ledger lines stay on it.

When a record was last used comes from two ledger reads (the last 12 months,
and the two years before); whether it was EVER used from the ledger's own line
count. Intacct's "modified" date says nothing here: nearly every vendor was
touched in one import in May 2026. A record nobody has used is left out as NEW
when its number is higher than every number the ledger had 12 months ago -
Intacct numbers them in order."""
from __future__ import annotations

import asyncio
import re
from datetime import date

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

import accounting_assumptions as assumptions
from auth import require_module_grant
from database import get_db
from routers import accounting as acct
from routers import accounting_partners as P

router = APIRouter(prefix="/accounting/partners", tags=["Accounting"], dependencies=[Depends(require_module_grant("accounting", "viewer"))])

YEARS = assumptions.PARTNER_UNUSED_YEARS
THIS_YEAR, WITHIN, LONGER, NEVER = "In the Last 12 Months", f"In the Last {YEARS} Years", f"Over {YEARS} Years Ago", "Never"


def _back(day: date, years: int) -> date:
    return day.replace(year=day.year - years, day=28 if (day.month, day.day) == (2, 29) else day.day)


async def _used(kind: str, from_: date, to: date) -> set[str]:
    ask = {"from": from_.isoformat(), "to": to.isoformat(), "by": kind, "location": None, "book": None, "journals": None}
    try:
        data = await acct._acct_get("/api/internal/reports/buckets", ask)
    except HTTPException as e:
        if e.status_code != 424:
            raise
        data = await acct._acct_get("/api/internal/reports/buckets", ask)       # a first, cold read can time out; the next one answers
    return {str(r.get("bucket") or "") for r in data.get("rows") or []} - {""}


def _number(code: str) -> int:
    m = re.fullmatch(r"[A-Za-z]*(\d+)", code or "")
    return int(m.group(1)) if m else 0


def _checks(kind: str) -> dict[str, tuple[str, str]]:
    one, many = P.LABELS[kind], f"{P.LABELS[kind].lower()}s" if kind != "class" else "classes"
    out = {"duplicates": ("Possible Duplicates", f"Active {many} with the same name once Inc, LLC and punctuation are set aside. Keep one; the others become inactive.")}
    if kind in P._KINDS:
        out = {"no_email": ("Used in the Last 12 Months, No Email", f"{one}s on the ledger in the last 12 months with no email address in Intacct."),
               "no_address": ("Used in the Last 12 Months, No Address", f"{one}s on the ledger in the last 12 months with no street address in Intacct."),
               **out,
               "unused": (f"Not Used in {YEARS} Years", f"Active {many} whose last ledger line is more than {YEARS} years old. One with an open balance is not made inactive."),
               "never": ("Never Used", f"Active {many} with no ledger line at all. New ones are left out.")}
    return out


async def found(kind: str, records: list[dict]) -> dict[str, list[dict]]:
    """{check: its records}, over records as the list shows them."""
    live = [r for r in records if not str(r["status"]).strip().lower().startswith("inactive")]
    used: dict[str, str] = {}
    lines: dict[str, int] = {}
    newest = 0
    if kind in P._KINDS:
        today = date.today()
        year = _back(today, 1)
        recent, before, ledger = await asyncio.gather(_used(kind, year, today), _used(kind, _back(today, YEARS), year), P._ledger_dimension(kind))
        for v in ledger:
            if isinstance(v, dict):
                lines[str(v.get("code") or v.get("id") or "")] = int(v.get("lines") or v.get("count") or 0)
        newest = max((_number(c) for c in before), default=0)
        if not recent or not lines:         # an empty answer would call every vendor unused
            raise HTTPException(status_code=424, detail="The ledger did not say which records were used, so nothing can be checked right now. Try again in a minute.")
        used = {r["id"]: THIS_YEAR if r["id"] in recent else WITHIN if r["id"] in before else LONGER if lines.get(r["id"]) else NEVER for r in live}
    rows = [{**r, "used": used.get(r["id"], ""), "lines": lines.get(r["id"], 0)} for r in live]
    names: dict[str, list] = {}
    for r in rows:
        names.setdefault(P.plain_name(r["name"]), []).append(r)
    doubles = []
    order = (THIS_YEAR, WITHIN, LONGER, NEVER, "")
    for key, group in sorted(names.items()):
        if key and len(group) > 1:
            group.sort(key=lambda r: (order.index(r["used"]), -r["lines"], r["id"]))
            doubles += [{**r, "group": key, "keep": i == 0} for i, r in enumerate(group)]     # the one used most is the one to keep
    out = {"duplicates": doubles}
    if kind in P._KINDS:
        now = [r for r in rows if r["used"] == THIS_YEAR]
        out.update({"no_email": [r for r in now if not r["email"]], "no_address": [r for r in now if not r["address"]["line1"]],
                    "unused": [r for r in rows if r["used"] == LONGER],
                    "never": [r for r in rows if r["used"] == NEVER and _number(r["id"]) <= newest]})
    return out


async def read(kind: str, scope: dict, db: Session) -> dict[str, list[dict]]:
    if scope["allowed"] is not None:
        raise HTTPException(status_code=403, detail="Your accounting access is limited to certain entities. Clean Up reads the whole ledger, so it is not available to you.")
    records = [P._record(p) for p in await P._get({"kind": kind}) if isinstance(p, dict)]
    return await found(kind, await asyncio.to_thread(P._overlay, records, db, kind))


@router.get("/cleanup")
async def cleanup(kind: str = "vendor", check: str = "", scope: dict = Depends(acct.entity_scope), db: Session = Depends(get_db)):
    """Every check with its count; `check` = that one's records too."""
    k = P._kind(kind)
    names = _checks(k)
    if check and check not in names:
        raise HTTPException(status_code=400, detail=f"check must be one of {', '.join(names)}")
    rows = await read(k, scope, db)
    keep = ("id", "name", "displayName", "email", "phone", "address", "status", "terms", "used", "lines", "pendingChange", "group", "keep")
    return {"kind": k, "checks": [{"key": c, "title": t, "why": w, "count": len({r["group"] for r in rows[c]}) if c == "duplicates" else len(rows[c])} for c, (t, w) in names.items()],
            **({"rows": [{f: r.get(f) for f in keep if f in r} for r in rows[check]]} if check else {}), "most": assumptions.PARTNER_BULK_MAX}
