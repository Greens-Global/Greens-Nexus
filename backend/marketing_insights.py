"""Marketing > Insights: what marketing brought in, from real sources only.

  - Leads and move-ins come from Cubby (the 15-minute sync's `cubby_leads` and
    `cubby_rentals`), counted the way Operations' reports count them: a lead
    by the day Cubby created it, duplicates left out; a move-in by its move-in
    date. Counts only - never a name, phone or email.
  - Ad spend, clicks and conversions come from the Google Ads mirror
    (`marketing_ads_daily`), filed under the property its campaign is mapped
    to.
  - Calls, direction requests and website clicks come from the Google Business
    Profile mirror (`marketing_gbp_daily`), filed under the property its
    location is mapped to; an excluded location never counts.

A property is the name Marketing files figures under (`google_ads.site_name`
for a Cubby site, the mapped name for a campaign or listing). Website sessions
and organic traffic need GA4 and are not here until it is connected; nothing
is estimated.
"""
from __future__ import annotations

from datetime import date, timedelta

from sqlalchemy.orm import Session

import cubby
import google_ads
import models
from gbp_client import GbpError

FIELDS = ("leads", "moveIns", "spend", "clicks", "conversions", "calls", "directions", "websiteClicks")
NO_SOURCE = "No Source"


def _blank() -> dict:
    return {k: 0 for k in FIELDS}


def _round(t: dict) -> dict:
    return {k: (round(v, 2) if isinstance(v, float) else v) for k, v in t.items()}


def _tidy(source: str) -> str:
    s = " ".join(str(source or "").split())
    if not s:
        return NO_SOURCE
    # Cubby's own sources are enum words (WALK_IN); a custom source is typed.
    return " ".join(w.capitalize() for w in s.split("_")) if s.isupper() or "_" in s else s


def _dates(start: str, end: str) -> tuple[date, date]:
    try:
        d0, d1 = date.fromisoformat(start), date.fromisoformat(end)
    except (TypeError, ValueError):
        raise GbpError("Pick a valid date range.", 422)
    if d1 < d0 or (d1 - d0).days > 731:
        raise GbpError("Pick a range of up to two years.", 422)
    return d0, d1


def report(db: Session, start: str, end: str, facility: str = "", places=None) -> dict:
    """start..end (inclusive), and the period just before it: the month
    before for a calendar month, else the same number of days.

      totals / prevTotals   the eight figures for the range and the one before
      days                  the figures per day over the range
      sources               leads per Cubby lead source over the range
      properties            every property over the range (the filter does
                            not narrow this list - Compare reads it)
      status                which sources have anything to say
    `places` = the caller's Marketing places, narrowed by a picked group
    (marketing_reach; None = every place) - nothing outside it is counted.
    """
    d0, d1 = _dates(start, end)
    p1 = d0 - timedelta(days=1)
    if d0.day == 1 and (d1 + timedelta(days=1)).day == 1 and d0.replace(day=1) == d1.replace(day=1):
        p0 = p1.replace(day=1)   # a calendar month compares with the month before, as the screen says
    else:
        p0 = d0 - timedelta(days=(d1 - d0).days + 1)
    lo, hi = p0.isoformat(), d1.isoformat()
    cur0 = d0.isoformat()
    facility = (facility or "").strip()

    days: dict[str, dict] = {}
    prev, props, sources = _blank(), {}, {}

    def add(prop: str, day: str, key: str, value) -> None:
        if not day or day < lo or day > hi:
            return
        if places is not None and (prop or google_ads.UNASSIGNED) not in places:
            return
        if day >= cur0:
            props.setdefault(prop or google_ads.UNASSIGNED, _blank())[key] += value
        if facility and prop != facility:
            return
        if day >= cur0:
            days.setdefault(day, _blank())[key] += value
        else:
            prev[key] += value

    # Cubby: leads and move-ins.
    facs = db.query(models.CubbyFacility).all()
    sites = {f.facility_id: google_ads.site_name(f.name) for f in facs}
    zones = {f.facility_id: f.time_zone or "" for f in facs}
    synced = [f.synced_at for f in db.query(models.CubbyFacility).filter(models.CubbyFacility.enabled.is_(True)) if f.synced_at]
    enabled = {f.facility_id for f in db.query(models.CubbyFacility.facility_id).filter(models.CubbyFacility.enabled.is_(True))}
    L = models.CubbyLead
    # The lead's two source fields only, never its whole record.
    q = db.query(L.facility_id, L.status, L.created_at, L.data["customSource"].as_string(), L.data["source"].as_string())
    # Read a day either side (Cubby stamps UTC), then keep the leads whose
    # facility-local day is in range.
    widen_lo = (date.fromisoformat(lo) - timedelta(days=1)).isoformat()
    for fid, status, created, custom, source in q.filter(L.created_at >= widen_lo).filter(L.created_at < (d1 + timedelta(days=2)).isoformat()):
        if fid not in enabled or (status or "").upper() == "DUPLICATE":
            continue
        day = cubby.local_day(created, zones.get(fid, ""))
        if not (lo <= day <= hi):
            continue
        add(sites.get(fid, ""), day, "leads", 1)
        if cur0 <= day <= hi and (not facility or sites.get(fid, "") == facility) \
                and (places is None or sites.get(fid, "") in places):
            name = _tidy(custom or source)
            sources[name] = sources.get(name, 0) + 1
    q = db.query(models.CubbyRental.facility_id, models.CubbyRental.move_in_date)
    for fid, moved in q.filter(models.CubbyRental.move_in_date >= lo, models.CubbyRental.move_in_date <= hi):
        if fid in enabled:
            add(sites.get(fid, ""), str(moved or "")[:10], "moveIns", 1)

    # Google Ads.
    camp = {k: (c.facility_name or google_ads.UNASSIGNED) for k, c in google_ads._campaign_meta(db).items()}
    ads_rows = 0
    for r in db.query(models.MarketingAdsDaily).filter(models.MarketingAdsDaily.date >= lo, models.MarketingAdsDaily.date <= hi):
        ads_rows += 1
        prop = camp.get(f"{r.customer_id}|{r.campaign_id}", google_ads.UNASSIGNED)
        add(prop, r.date, "spend", float(r.cost or 0))
        add(prop, r.date, "clicks", int(r.clicks or 0))
        add(prop, r.date, "conversions", float(r.conversions or 0))

    # Google Business Profile.
    import gbp
    import marketing_reach
    locs = {x.id: x for x in db.query(models.MarketingGbpLocation).all()}
    shown = gbp.places(db)
    gbp_rows = 0
    for r in db.query(models.MarketingGbpDaily).filter(models.MarketingGbpDaily.date >= lo, models.MarketingGbpDaily.date <= hi):
        loc = locs.get(r.location_id)
        if loc is None or loc.excluded:
            continue
        gbp_rows += 1
        prop = marketing_reach.place_of_location(loc, shown)
        add(prop, r.date, "calls", int(r.call_clicks or 0))
        add(prop, r.date, "directions", int(r.direction_requests or 0))
        add(prop, r.date, "websiteClicks", int(r.website_clicks or 0))

    totals = _blank()
    out_days, d = [], d0
    while d <= d1:
        row = days.get(d.isoformat(), _blank())
        for k in FIELDS:
            totals[k] += row[k]
        out_days.append({"date": d.isoformat(), **_round(row)})
        d += timedelta(days=1)

    properties = [{"name": n, **_round(t)} for n, t in props.items() if any(t.values())]
    properties.sort(key=lambda p: (-p["leads"], -p["moveIns"], -p["spend"], p["name"]))
    return {
        "start": d0.isoformat(), "end": d1.isoformat(), "prevStart": p0.isoformat(), "prevEnd": p1.isoformat(),
        "totals": _round(totals), "prevTotals": _round(prev), "days": out_days,
        "sources": sorted(({"source": k, "leads": v} for k, v in sources.items()), key=lambda s: (-s["leads"], s["source"])),
        "properties": properties,
        "status": {
            "cubby": bool(enabled), "cubbySyncedAt": max(synced) if synced else "",
            "ads": bool(ads_rows) or bool(camp), "gbp": bool(gbp_rows) or any(not x.excluded for x in locs.values()),
        },
    }


# ── The Marketing Analyst and the alerts bell ─────────────────────────────────

STALE_NEW_DAYS = 3      # a lead still New this long has waited for its first contact
PROPERTY_DAYS = 90      # the conversion gap between properties needs a long enough window


def summary(db: Session, today: date | None = None, now=None, places=None) -> dict:
    """Cubby's lead figures for the Analyst's lead rules and the bell, account
    wide: this month so far against the same days of last month, leads and
    move-ins per property over the last 90 days, and the leads still New
    after STALE_NEW_DAYS. `connected` is False until Cubby has a facility."""
    from datetime import datetime, timezone
    from zoneinfo import ZoneInfo
    today = today or datetime.now(ZoneInfo("America/Los_Angeles")).date()
    enabled = {f.facility_id for f in db.query(models.CubbyFacility.facility_id).filter(models.CubbyFacility.enabled.is_(True))}
    if not enabled:
        return {"connected": False}
    m0 = today.replace(day=1)
    p1 = m0 - timedelta(days=1)
    p0 = p1.replace(day=1)
    p_end = min(p0 + timedelta(days=(today - m0).days), p1)   # the same days of last month
    cur = report(db, m0.isoformat(), today.isoformat(), places=places)["totals"]
    prev = report(db, p0.isoformat(), p_end.isoformat(), places=places)["totals"]
    props = report(db, (today - timedelta(days=PROPERTY_DAYS - 1)).isoformat(), today.isoformat(), places=places)["properties"]
    if places is not None:
        names = {f.facility_id: google_ads.site_name(f.name) for f in db.query(models.CubbyFacility).all()}
        enabled = {fid for fid in enabled if names.get(fid, "") in places}

    now = now or datetime.now(timezone.utc)
    ages = []
    for fid, created in (db.query(models.CubbyLead.facility_id, models.CubbyLead.created_at)
                         .filter(models.CubbyLead.status == "NEW")):
        if fid not in enabled:
            continue
        try:
            age = (now - datetime.fromisoformat(str(created or "").replace("Z", "+00:00"))).days
        except ValueError:
            continue
        if age >= STALE_NEW_DAYS:
            ages.append(age)
    return {
        "connected": True, "today": today.isoformat(), "from": m0.isoformat(), "prevFrom": p0.isoformat(), "prevTo": p_end.isoformat(),
        "leads": {"current": cur["leads"], "previous": prev["leads"]},
        "moveIns": {"current": cur["moveIns"], "previous": prev["moveIns"]},
        "spend": {"current": cur["spend"], "previous": prev["spend"]},
        "propertyDays": PROPERTY_DAYS,
        "propertyRows": [{"name": p["name"], "leads": p["leads"], "moveIns": p["moveIns"]}
                         for p in props if p["name"] != google_ads.UNASSIGNED and p["leads"]],
        "staleNew": {"count": len(ages), "oldestDays": max(ages) if ages else 0, "days": STALE_NEW_DAYS},
    }
