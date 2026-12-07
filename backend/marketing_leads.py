"""Marketing > Leads: the leads in Cubby, read-only.

Cubby is the one place a lead lives (Sagar, 12/03/2026: "keep Cubby only for
now") - Nexus adds no lead, stage or note of its own. Leads come from the
15-minute sync's `cubby_leads` (contact details already stripped), the
property name from `google_ads.site_name`, the same names the rest of
Marketing files figures under.

A lead's NAME is a tenant detail: it is shown only where Operations' own rule
says the caller may see tenant details for that facility (`ops_access.reach`),
and only then is the Cubby customer id returned so the row can open the
tenant sheet (which checks again, re-reads Cubby and writes the audit row).
Everyone else sees the lead without a name: its property, source, status and
dates.
"""
from __future__ import annotations

from datetime import date, datetime, timedelta, timezone

from sqlalchemy.orm import Session

import cubby
import google_ads
import models
import ops_access

OPEN = ("NEW", "IN_PROGRESS_HOT", "IN_PROGRESS_COLD", "ON_HOLD", "RESERVATION")
WON = ("CONVERTED",)
LOST = ("UNQUALIFIED", "LOST", "CLOSED", "ARCHIVED")   # Cubby closes a lead that did not rent as UNQUALIFIED
VIEWS = {"open": OPEN, "converted": WON, "lost": LOST}
LABEL = {"NEW": "New", "IN_PROGRESS_HOT": "Hot", "IN_PROGRESS_COLD": "Cold", "ON_HOLD": "On Hold",
         "RESERVATION": "Reserved", "CONVERTED": "Moved In", "UNQUALIFIED": "Unqualified", "LOST": "Lost", "CLOSED": "Closed", "ARCHIVED": "Archived"}
CLOSED_DAYS = 90      # Moved In / Lost list the leads created in the last 90 days
STALE_DAYS = 7        # an open lead this old is "waiting"
MAX_ROWS = 1000


def _label(status: str) -> str:
    return LABEL.get(status, " ".join(w.capitalize() for w in status.split("_")) or "Unknown")


def _source(data: dict) -> str:
    s = " ".join(str((data or {}).get("customSource") or (data or {}).get("source") or "").split())
    if not s:
        return ""
    return " ".join(w.capitalize() for w in s.split("_")) if s.isupper() or "_" in s else s


def _age(created: str, now: datetime) -> int:
    try:
        return max(0, (now - datetime.fromisoformat((created or "").replace("Z", "+00:00"))).days)
    except ValueError:
        return 0


def listing(db: Session, user: dict, facility: str = "", view: str = "open", today: date | None = None,
            group: str = "") -> dict:
    """The leads for one view ("open" | "converted" | "lost"), newest first,
    one property or all, plus the counts for the summary line."""
    view = view if view in VIEWS else "open"
    facility = (facility or "").strip()
    now = datetime.now(timezone.utc)
    if today:   # ages count to the day asked about, not the clock (the test's 12/03 read Dec 7's ages)
        now = datetime(today.year, today.month, today.day, 12, tzinfo=timezone.utc)
    today = today or now.date()
    since = (today - timedelta(days=CLOSED_DAYS)).isoformat()
    reached = ops_access.reach(user, db)

    facs = db.query(models.CubbyFacility).filter(models.CubbyFacility.enabled.is_(True)).all()
    sites = {f.facility_id: google_ads.site_name(f.name) for f in facs}
    if facility:
        sites = {k: v for k, v in sites.items() if v == facility}
    import marketing_reach   # the caller's Marketing location groups, narrowed by a picked group
    places = marketing_reach.narrow(marketing_reach.reach(user, db), db, "", group)
    if places is not None:
        sites = {k: v for k, v in sites.items() if v in places}
    synced = [f.synced_at for f in facs if f.synced_at]
    if not sites:
        return {"view": view, "rows": [], "counts": _blank_counts(), "names": False, "more": 0,
                "syncedAt": max(synced) if synced else "", "cubby": bool(facs)}

    names = {}
    q = db.query(models.CubbyLead).filter(models.CubbyLead.facility_id.in_(list(sites)))
    leads = [ld for ld in q.all() if (ld.status or "").upper() != "DUPLICATE"]
    named_ok = {fid for fid in sites if reached["tenant_details"] and ops_access.sees(reached, fid)}
    wanted = {(ld.facility_id, ld.customer_id) for ld in leads if ld.facility_id in named_ok and ld.customer_id}
    if wanted:
        for c in db.query(models.CubbyCustomer).filter(models.CubbyCustomer.facility_id.in_(list(named_ok))):
            if (c.facility_id, c.customer_id) in wanted:
                names[(c.facility_id, c.customer_id)] = c.name or ""

    counts = _blank_counts()
    rows = []
    for ld in leads:
        st = (ld.status or "").upper()
        day = (ld.created_at or "")[:10]
        age = _age(ld.created_at, now)
        if st in OPEN:
            counts["open"] += 1
            counts[st] = counts.get(st, 0) + 1
            if age >= STALE_DAYS:
                counts["waiting"] += 1
        elif day >= since:
            if st in WON:
                counts["converted"] += 1
            elif st in LOST:
                counts["lost"] += 1
        if st not in VIEWS[view] or (view != "open" and day < since):
            continue
        d = ld.data or {}
        named = ld.facility_id in named_ok
        rows.append({
            "id": ld.id, "property": sites[ld.facility_id], "status": st, "statusLabel": _label(st),
            "source": _source(d), "created": day, "ageDays": age,
            "targetMoveIn": str(d.get("targetMoveInDate") or "")[:10],
            "name": names.get((ld.facility_id, ld.customer_id), "") if named else "",
            "customerId": ld.customer_id if named else "",
            "cubbyUrl": cubby._tenant_url(ld.customer_id) if named else "",
        })
    rows.sort(key=lambda r: (r["created"], r["id"]), reverse=True)
    return {"view": view, "rows": rows[:MAX_ROWS], "more": max(0, len(rows) - MAX_ROWS), "counts": counts,
            "names": bool(named_ok), "syncedAt": max(synced) if synced else "", "cubby": True,
            "closedDays": CLOSED_DAYS, "staleDays": STALE_DAYS}


def _blank_counts() -> dict:
    return {"open": 0, "waiting": 0, "converted": 0, "lost": 0, **{s: 0 for s in OPEN}}
