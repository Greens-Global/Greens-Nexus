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
# The tabs (Sagar, 12/10/2026): Open, then a converted lead by its rental's
# own dates - Rented (booked, not in yet, or no rental in Cubby yet), Moved In,
# Moved Out - then Unqualified (every lead closed without renting).
VIEW_KEYS = ("open", "rented", "moved_in", "moved_out", "unqualified")
ALIAS = {"converted": "rented", "lost": "unqualified"}   # the old tab keys
STAGE_LABEL = {"rented": "Rented", "moved_in": "Moved In", "moved_out": "Moved Out"}
LABEL = {"NEW": "New", "IN_PROGRESS_HOT": "Hot", "IN_PROGRESS_COLD": "Cold", "ON_HOLD": "On Hold",
         "RESERVATION": "Reserved", "CONVERTED": "Rented", "UNQUALIFIED": "Unqualified", "LOST": "Lost", "CLOSED": "Closed", "ARCHIVED": "Archived"}
CLOSED_DAYS = 90      # every view but Open lists the leads created in the last 90 days
STALE_DAYS = 7        # an open lead this old is "waiting"
NO_SOURCE = "No Source"   # the Source filter's name for a lead Cubby has no source on
CAME = ("website", "ad", "staff")   # how a lead came in: Cubby's `origin` names the site's form, or "Manager";
                                    # "ad" = a website lead a Google Ads click led to (cubby_marketing_wh)
MAX_ROWS = 1000


def _label(status: str) -> str:
    return LABEL.get(status, " ".join(w.capitalize() for w in status.split("_")) or "Unknown")


def _source(data: dict) -> str:
    s = " ".join(str((data or {}).get("customSource") or (data or {}).get("source") or "").split())
    if not s:
        return ""
    return " ".join(w.capitalize() for w in s.split("_")) if s.isupper() or "_" in s else s


def _came(data: dict) -> str:
    """"website" when Cubby's own site made the lead (checkout, contact form,
    abandoned checkout), "staff" when a person typed it in - a lead whose
    source says Website may still be one staff entered for a caller."""
    origin = str((data or {}).get("origin") or "").strip().lower()
    return "website" if origin and origin != "manager" else "staff"


def _age(created: str, now: datetime) -> int:
    try:
        return max(0, (now - datetime.fromisoformat((created or "").replace("Z", "+00:00"))).days)
    except ValueError:
        return 0


def listing(db: Session, user: dict, facility: str = "", view: str = "open", today: date | None = None,
            group: str = "", source: str = "", came: str = "") -> dict:
    """The leads for one view (`VIEW_KEYS`), newest first,
    one property or all, plus the counts for the summary line.

    `source` keeps only the leads that came that way (the row's own source
    words, `NO_SOURCE` for none) and `came` only those made by the website
    or entered by staff (`_came`); the counts follow both, and `sources` /
    `cameCounts` say how many of the view's leads each choice holds.

    Cubby converts a lead when the rental is BOOKED, which can be days before
    the tenant moves in - so a converted lead is Rented, Moved In or Moved Out
    by its rental's own dates (`moveIn`, `moveOut`), and Rented while Cubby
    has no rental for it yet."""
    view = ALIAS.get(view, view)
    view = view if view in VIEW_KEYS else "open"
    facility = (facility or "").strip()
    now = datetime.now(timezone.utc)
    if today:  # a pinned day ages leads from that day, not the real clock
        now = datetime.combine(today, now.timetz())
    today = now.date()
    since = (today - timedelta(days=CLOSED_DAYS)).isoformat()
    reached = ops_access.reach(user, db)

    facs = db.query(models.CubbyFacility).filter(models.CubbyFacility.enabled.is_(True)).all()
    sites = {f.facility_id: google_ads.site_name(f.name) for f in facs}
    zones = {f.facility_id: f.time_zone or "" for f in facs}
    if facility:
        sites = {k: v for k, v in sites.items() if v == facility}
    import marketing_reach   # the caller's Marketing location groups, narrowed by a picked group
    places = marketing_reach.narrow(marketing_reach.reach(user, db), db, "", group)
    if places is not None:
        sites = {k: v for k, v in sites.items() if v in places}
    synced = [f.synced_at for f in facs if f.synced_at]
    if not sites:
        return {"view": view, "rows": [], "counts": _blank_counts(), "names": False, "more": 0,
                "syncedAt": max(synced) if synced else "", "cubby": bool(facs), "source": source or "", "sources": [],
                "came": "", "cameCounts": {k: 0 for k in CAME}}

    names = {}
    q = db.query(models.CubbyLead).filter(models.CubbyLead.facility_id.in_(list(sites)))
    leads = [ld for ld in q.all() if (ld.status or "").upper() != "DUPLICATE"]
    source = " ".join((source or "").split())

    # A converted lead's rental: the tenant's tenancy at that facility that
    # started on or after the lead was made (the earliest), read in ONE
    # statement. Its dates say which stage the lead is in.
    tenancies: dict[tuple, list] = {}
    won = {(ld.facility_id, ld.customer_id) for ld in leads if (ld.status or "").upper() in WON and ld.customer_id}
    if won:
        R = models.CubbyRental
        for fid, cid, mi, mo in (db.query(R.facility_id, R.customer_id, R.move_in_date, R.move_out_date)
                                 .filter(R.facility_id.in_({f for f, _ in won}), R.customer_id.in_({c for _, c in won}))):
            if (fid, cid) in won and mi:
                tenancies.setdefault((fid, cid), []).append((mi[:10], (mo or "")[:10]))

    today_s = today.isoformat()
    info = {}   # lead id -> (view key, day created, move-in, move-out)
    for ld in leads:
        st = (ld.status or "").upper()
        day = cubby.local_day(ld.created_at, zones.get(ld.facility_id, ""))
        mi = mo = ""
        if st in OPEN:
            key = "open"
        elif st in WON:
            mi, mo = min((t for t in tenancies.get((ld.facility_id, ld.customer_id), []) if t[0] >= day), default=("", ""))
            key = "moved_out" if mo and mo <= today_s else "moved_in" if mi and mi <= today_s else "rented"
        elif st in LOST:
            key = "unqualified"
        else:
            continue
        info[ld.id] = (key, day, mi, mo)

    def counted(ld) -> bool:   # a closed lead counts only when it was made in the last CLOSED_DAYS
        key, day, _, _ = info[ld.id]
        return key == "open" or day >= since

    came = came if came in CAME else ""
    import cubby_marketing_wh
    ad_ids = cubby_marketing_wh.ad_lead_ids(db)
    src = {ld.id: _source(ld.data) or NO_SOURCE for ld in leads}
    how = {ld.id: _came(ld.data) for ld in leads}
    from_ad = {ld.id for ld in leads if ld.lead_id and str(ld.lead_id) in ad_ids}

    def came_as(ld, k: str) -> bool:
        return ld.id in from_ad if k == "ad" else how[ld.id] == k
    by_source: dict[str, int] = {}
    came_counts = {k: 0 for k in CAME}
    for ld in leads:
        if ld.id in info and info[ld.id][0] == view and counted(ld):
            if not came or came_as(ld, came):
                by_source[src[ld.id]] = by_source.get(src[ld.id], 0) + 1
            if not source or src[ld.id].lower() == source.lower():
                came_counts[how[ld.id]] += 1
                came_counts["ad"] += ld.id in from_ad
    if source:
        leads = [ld for ld in leads if src[ld.id].lower() == source.lower()]
    if came:
        leads = [ld for ld in leads if came_as(ld, came)]
    sources = [{"name": k, "count": v} for k, v in sorted(by_source.items(), key=lambda kv: (-kv[1], kv[0]))]
    named_ok = {fid for fid in sites if reached["tenant_details"] and ops_access.sees(reached, fid)}
    wanted = {(ld.facility_id, ld.customer_id) for ld in leads if ld.facility_id in named_ok and ld.customer_id}
    if wanted:
        for c in db.query(models.CubbyCustomer).filter(models.CubbyCustomer.facility_id.in_(list(named_ok))):
            if (c.facility_id, c.customer_id) in wanted:
                names[(c.facility_id, c.customer_id)] = c.name or ""

    counts = _blank_counts()
    rows = []
    for ld in leads:
        if ld.id not in info or not counted(ld):
            continue
        key, day, mi, mo = info[ld.id]
        st = (ld.status or "").upper()
        age = _age(ld.created_at, now)
        counts[key] += 1
        if key == "open":
            counts[st] = counts.get(st, 0) + 1
            if age >= STALE_DAYS:
                counts["waiting"] += 1
        if key != view:
            continue
        d = ld.data or {}
        named = ld.facility_id in named_ok
        rows.append({
            "id": ld.id, "property": sites[ld.facility_id], "status": st,
            "statusLabel": STAGE_LABEL[key] if st in WON else _label(st),
            "source": _source(d), "came": how[ld.id], "fromAd": ld.id in from_ad, "created": day, "ageDays": age,
            "targetMoveIn": str(d.get("targetMoveInDate") or "")[:10],
            "moveIn": mi, "moveOut": mo,
            "name": names.get((ld.facility_id, ld.customer_id), "") if named else "",
            "customerId": ld.customer_id if named else "",
            "cubbyUrl": cubby._tenant_url(ld.customer_id) if named else "",
        })
    rows.sort(key=lambda r: (r["created"], r["id"]), reverse=True)
    return {"view": view, "rows": rows[:MAX_ROWS], "more": max(0, len(rows) - MAX_ROWS), "counts": counts,
            "names": bool(named_ok), "syncedAt": max(synced) if synced else "", "cubby": True,
            "closedDays": CLOSED_DAYS, "staleDays": STALE_DAYS, "source": source, "sources": sources,
            "came": came, "cameCounts": came_counts, "adsKnown": bool(ad_ids), "today": today_s}


def _blank_counts() -> dict:
    return {"open": 0, "waiting": 0, **{k: 0 for k in VIEW_KEYS if k != "open"}, **{s: 0 for s in OPEN}}


def facts(db: Session, user: dict, facility: str = "", group: str = "", start: str = "", end: str = "") -> dict:
    """What Cubby's warehouse adds to Marketing (cubby_marketing_wh) for one
    property, a location group or all, over [start, end]: calls and review
    texts per place, and the leads and rentals a Google Ads click led to
    (leads made in the range)."""
    import cubby_marketing_wh
    import marketing_reach
    places = marketing_reach.narrow(marketing_reach.reach(user, db), db, (facility or "").strip(), group)
    out = cubby_marketing_wh.summary(db, places, start, end)
    facs = db.query(models.CubbyFacility).filter(models.CubbyFacility.enabled.is_(True)).all()
    sites = {f.facility_id: google_ads.site_name(f.name) for f in facs}
    zones = {f.facility_id: f.time_zone or "" for f in facs}
    if places is not None:
        sites = {k: v for k, v in sites.items() if v in places}
    ids = cubby_marketing_wh.ad_lead_ids(db)
    leads = rentals = 0
    if ids and sites:
        for ld in db.query(models.CubbyLead).filter(models.CubbyLead.facility_id.in_(list(sites))):
            st = (ld.status or "").upper()
            if st == "DUPLICATE" or not ld.lead_id or str(ld.lead_id) not in ids:
                continue
            if start <= cubby.local_day(ld.created_at, zones.get(ld.facility_id, "")) <= end:
                leads += 1
                rentals += st in WON
    out["adLeads"], out["adRentals"], out["adsKnown"] = leads, rentals, bool(ids)
    return out
