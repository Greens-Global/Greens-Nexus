"""The whole place, read for one person (Neil, 12/05/2026, One Place - plan
https://claude.ai/artifact/2ATVB5Ee6F7EA7tSvCbeuz; `place_links.py` says which
facility, work sites, entity and deals a property is).

A property page (and, from Operations, a facility) shows one quiet line per
module: what it is connected to, Operations, who is on site today, the tasks
filed at the place and Marketing. Each section is read by ITS OWN MODULE'S
access rule and is None for a caller that rule would not let in - a section
that is None is not drawn at all, so the page never says "you may not see
this". Nothing here widens what a person could already open:

  operations  the Operations door (Supervisor and up, or the grant) AND the
              facility inside `ops_access.reach`. Counts only - never a
              tenant, never a dollar figure.
  onSite      Manager and up, or a Shift Planner grant; people inside the
              caller's company wall only. Names and a state, never a place
              on a map.
  tasks       the facility's Tasks project, by Tasks' own visibility rule.
  marketing   the Marketing grant. Connected sources only (the Google
              listing and Google Ads rows the syncs wrote) - no sample.
  deals       Investor Relations' own gate (`place_connections._ir_access`).

The books stay where they were: the page's Financing block reads the loans
and the trailing NOI through Accounting's own entity scope.

Every function is plain reads on the caller's session; the routes that call
them are sync `def`s, so they run in the thread pool, never on the loop.
"""
from datetime import datetime, timezone

import models
import place_links
import property_links

MAX_PEOPLE = 12
MAX_TASKS = 3


def _level(user: dict) -> int:
    return int((user or {}).get("level", 0) or 0)


def _grant(db, user: dict, module: str, least: str = "viewer") -> bool:
    from auth import _MODULE_LEVEL_RANK, _module_level
    email = (user or {}).get("email") or ""
    try:
        return bool(email) and _module_level(email, module, db) >= _MODULE_LEVEL_RANK[least]
    except Exception:  # noqa: BLE001 - in doubt, no
        return False


def _company_scope(db, user: dict):
    from auth import company_scope
    return company_scope(user, db)


def _sites(db, prop) -> list:
    """The property's work sites as rows, in the order it keeps them."""
    ids = place_links.sites_for_property(db, prop)
    if not ids:
        return []
    rows = {s.id: s for s in db.query(models.HrWorkSite).filter(models.HrWorkSite.id.in_(ids)).all()}
    return [rows[i] for i in ids if i in rows]


# ── What it is connected to ──────────────────────────────────────────────────

def connected(db, user: dict, prop) -> dict:
    """The page's Connected To line. A deal is named only to someone who may
    open Investor Relations; everything else here is the property's own."""
    from routers import place_connections
    payload = prop.payload or {}
    cid = str(payload.get("companyId") or "").strip()
    company = db.get(models.HrEntity, cid) if cid else None
    fid = place_links.facility_for_property(db, prop)
    fac = db.get(models.CubbyFacility, fid) if fid else None
    code = place_links.entity_code(db, prop)
    see_deals, _edit = place_connections._ir_access(db, user)
    return {
        "company": {"id": company.id, "name": company.name or ""} if company is not None else None,
        "entity": {"code": code, "own": code == str(payload.get(place_links.ENTITY_KEY) or "").strip()} if code else None,
        "facility": ({"id": fac.facility_id, "name": fac.name or fac.facility_id,
                      "confirmed": place_links.facility_source(db, prop) == "confirmed"} if fac is not None else None),
        "workSites": [{"id": s.id, "name": s.name or "Work Site"} for s in _sites(db, prop)],
        "deals": ([{"id": f.id, "name": f.name or "Deal"} for f in place_links.deals_for(db, prop)] if see_deals else None),
    }


# ── Operations ───────────────────────────────────────────────────────────────

def may_open_operations(db, user: dict) -> bool:
    """Operations' own door (routers/ops_portfolio.py)."""
    return _level(user) >= 2 or _grant(db, user, "operations")


def operations(db, user: dict, facility_id: str):
    """Today's unit counts for the facility, from the newest daily snapshot
    the Cubby sync wrote. None = not this caller's to see, or no facility."""
    import ops_access
    fid = (facility_id or "").strip()
    if not fid or not may_open_operations(db, user) or not ops_access.sees(ops_access.reach(user, db), fid):
        return None
    fac = db.get(models.CubbyFacility, fid)
    if fac is None:
        return None
    S = models.CubbyDailySnapshot
    snap = db.query(S).filter(S.facility_id == fid).order_by(S.snapshot_date.desc()).first()
    out = {"facilityId": fid, "name": fac.name or fid, "asOf": "", "unitsTotal": 0, "unitsRented": 0,
           "unitsVacant": 0, "unitsUnavailable": 0, "pastDueTenants": 0, "occupancyPct": None}
    if snap is None:
        return out
    total = int(snap.units_total or 0)
    rented = int(snap.units_rented or 0)
    out.update({"asOf": snap.snapshot_date or "", "unitsTotal": total, "unitsRented": rented,
                "unitsVacant": int(snap.units_vacant or 0), "unitsUnavailable": int(snap.units_unavailable or 0),
                "pastDueTenants": int(snap.past_due_tenants or 0),
                "occupancyPct": round(100 * rented / total) if total else None})
    return out


# ── Who is on site today ─────────────────────────────────────────────────────

def may_see_on_site(db, user: dict) -> bool:
    """Manager and up, or a Shift Planner grant - the people who already read
    the planner's live strip. Never an outside guest."""
    if (user or {}).get("external"):
        return False
    return _level(user) >= 3 or _grant(db, user, "shifts")


def _local_today(db, prop) -> str:
    import maintenance_services
    try:
        return maintenance_services.local_today(db, property_links.property_company(db, prop)).isoformat()
    except Exception:  # noqa: BLE001 - a zone that cannot be read falls back to UTC
        return datetime.now(timezone.utc).date().isoformat()


def _punched(db, site_ids: set, day: str) -> dict:
    """{email: "in" | "break"} for the people whose shift in progress began
    at one of the sites. A shift's site is its IN punch's."""
    P = models.TimePunch
    by = {}
    rows = (db.query(P.employee_email, P.kind, P.at, P.work_site_id)
            .filter(P.local_date == day, P.voided == 0).order_by(P.at).all())
    for email, kind, _at, site in rows:
        em = (email or "").strip().lower()
        if not em:
            continue
        if kind == "in":
            by[em] = {"site": site or "", "state": "in"}
        elif em in by:
            by[em]["state"] = {"out": "", "break_start": "break", "break_end": "in"}.get(kind, by[em]["state"])
    return {em: v["state"] for em, v in by.items() if v["state"] and v["site"] in site_ids}


def _scheduled(db, site_ids: set, day: str) -> dict:
    """{email: (start, end)} for today's shared shifts worked at one of the
    sites: the shift's own site, else its team's."""
    S, G = models.ScheduledShift, models.ShiftGroup
    team_site = {g.id: (g.work_site_id or "") for g in db.query(G.id, G.work_site_id).all()}
    out = {}
    for s in db.query(S).filter(S.work_date == day, S.published == 1, S.employee_email != "").all():
        if (s.weather_status or "") == "cancelled":
            continue
        where = (s.jobsite or "").strip()
        site = where[5:] if where.startswith("site-") else ("" if where else team_site.get(s.group_id or "", ""))
        if site in site_ids:
            em = (s.employee_email or "").strip().lower()
            cur = out.get(em)
            if cur is None or (s.start_hhmm or "") < cur[0]:
                out[em] = (s.start_hhmm or "", s.end_hhmm or "")
    return out


def on_site(db, user: dict, prop):
    """Who is here today: clocked in at one of the property's work sites, or
    on today's shared schedule for one. None = not this caller's to see, or
    the property has no work site."""
    if not may_see_on_site(db, user):
        return None
    sites = _sites(db, prop)
    if not sites:
        return None
    ids = {s.id for s in sites}
    day = _local_today(db, prop)
    punched, planned = _punched(db, ids, day), _scheduled(db, ids, day)
    emails = set(punched) | set(planned)
    scope = _company_scope(db, user)
    E = models.NexusEmployee
    people = {}
    if emails:
        from sqlalchemy import func
        for e in db.query(E).filter(func.lower(E.work_email).in_(emails)).all():
            if scope is not None and (e.company or "") not in scope:
                continue
            name = f"{e.first_name or ''} {e.last_name or ''}".strip()
            people[(e.work_email or "").lower()] = name or (e.work_email or "")
    rows = []
    for em, name in people.items():
        state = {"in": "in", "break": "break"}.get(punched.get(em, ""), "scheduled")
        start, end = planned.get(em, ("", ""))
        rows.append({"email": em, "name": name, "state": state, "start": start, "end": end})
    order = {"in": 0, "break": 1, "scheduled": 2}
    rows.sort(key=lambda r: (order[r["state"]], r["start"], r["name"].lower()))
    return {"date": day, "sites": [s.name or "Work Site" for s in sites],
            "here": sum(1 for r in rows if r["state"] != "scheduled"),
            "scheduled": sum(1 for r in rows if r["start"]),
            "people": rows[:MAX_PEOPLE], "more": max(0, len(rows) - MAX_PEOPLE)}


# ── The tasks filed at the place ─────────────────────────────────────────────

def tasks(db, user: dict, facility_id: str):
    """The open tasks in the facility's Tasks project (Settings > Operations >
    Cubby Tasks maps a facility to its project), by Tasks' own visibility
    rule. None = no project, or one this caller cannot see."""
    import cubby_tasks
    from routers import task_util
    fid = (facility_id or "").strip()
    if not fid or (user or {}).get("external"):
        return None
    try:
        pid = str((cubby_tasks.settings(db).get("projects") or {}).get(fid) or "").strip()
    except Exception:  # noqa: BLE001
        pid = ""
    project = db.get(models.TaskProject, pid) if pid else None
    if project is None:
        return None
    manager = _level(user) >= 3
    visible = None if manager else task_util.visible_project_ids(db, user)
    if not manager and pid not in visible:
        return None
    scope = _company_scope(db, user)
    T = models.Task
    rows = []
    for t in (db.query(T).filter(T.project_id == pid, T.completed.is_(False), T.deleted_at == "",
                                 T.parent_task_id == "").all()):
        if scope is not None and (t.company_id or "") and t.company_id not in scope:
            continue
        if not manager and not task_util.task_is_visible(t, user, visible):
            continue
        rows.append(t)
    today = datetime.now(timezone.utc).date().isoformat()
    rows.sort(key=lambda t: (t.due_on or "9999-12-31", t.created_at or ""))
    return {"projectId": pid, "projectName": project.name or "", "open": len(rows),
            "overdue": sum(1 for t in rows if t.due_on and t.due_on < today),
            "items": [{"id": t.id, "title": t.title or "", "code": t.code or "", "dueOn": t.due_on or "",
                       "overdue": bool(t.due_on and t.due_on < today)} for t in rows[:MAX_TASKS]]}


# ── Marketing ────────────────────────────────────────────────────────────────

def may_open_marketing(db, user: dict) -> bool:
    """Marketing's own gate (require_module_grant: an Administrator, or the grant)."""
    return _level(user) >= 4 or _grant(db, user, "marketing")


def marketing(db, user: dict, prop):
    """The place's Google listing and this month's ads, from what the syncs
    stored under its Marketing site name. None = not this caller's, or the
    property has no facility; `listings` and `ads` are empty / None when
    nothing is connected for the site - never a sample figure."""
    if not may_open_marketing(db, user):
        return None
    site = place_links.marketing_site(db, prop)
    if not site:
        return None
    L, C, D, B = (models.MarketingGbpLocation, models.MarketingAdsCampaign,
                  models.MarketingAdsDaily, models.MarketingAdBudget)
    listings = [{"title": x.title or site, "rating": round(float(x.avg_rating or 0), 1), "reviews": int(x.review_count or 0)}
                for x in db.query(L).filter(L.facility_name == site, L.excluded.isnot(True)).order_by(L.title).all()]
    camps = db.query(C).filter(C.facility_name == site, C.status != "REMOVED").all()
    ads = None
    if camps:
        month = datetime.now(timezone.utc).strftime("%Y-%m")
        spend = 0.0
        for c in camps:
            for (cost,) in db.query(D.cost).filter(D.customer_id == c.customer_id, D.campaign_id == c.campaign_id,
                                                   D.date >= f"{month}-01", D.date <= f"{month}-31").all():
                spend += float(cost or 0)
        budget = db.get(B, site)
        ads = {"campaigns": len(camps), "month": month, "spend": round(spend, 2),
               "budget": round(float(budget.monthly_budget or 0), 2) if budget is not None else 0}
    return {"site": site, "listings": listings, "ads": ads}


# ── One read ─────────────────────────────────────────────────────────────────

def for_property(db, user: dict, prop) -> dict:
    """Everything the property page's place lines need, each section by its
    own module's rule (None = not drawn)."""
    fid = place_links.facility_for_property(db, prop)
    return {
        "connected": connected(db, user, prop),
        "operations": operations(db, user, fid),
        "onSite": on_site(db, user, prop),
        "tasks": tasks(db, user, fid),
        "marketing": marketing(db, user, prop),
    }
