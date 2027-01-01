"""KPIs that connect (Neil, 12/21/2026: "we should be able to add in KPIs and
really connect these and track them as best as possible").

ONE list behind three things - a goal's measure, a person's My KPIs, and the
facts beside a review. A KPI is one of:

  Nexus     perf_metrics.METRICS (on-time arrival, tasks, tickets, training
            ...) - each module's own rule; never typed.
  Site      a storage site's own figure, from the daily count the Cubby sync
            keeps (cubby_daily_snapshots) and its leases: units rented, rent
            past due, autopay, move-ins. Counts and percents only - never a
            tenant, a unit or a dollar amount.
  Entered   "manual:<slug>" (models.PerfKpi): a person who leads them enters
            the number once a month with a short reason (perf_scores.rate).

WHO HAS IT
  their role's scorecard (perf_scorecards - weights, versions, bonuses; HR's),
  else a target given to the person, else one given to their job role
  (PerfKpiTarget). The first of the three wins, so a KPI shows once and its
  target is never two numbers.

WHO GIVES IT (Neil, 12/22/2026)
  to a person   whoever leads them - a manager for their own team, a
                principal for anyone - or HR for their company;
  to a role     HR for the company, or a principal. Nobody else.
  A target is never deleted, only ended, so a past month reads as it was.

WHICH SITE
  Never guessed. A site KPI carries the facility somebody confirmed: the one
  the person's work sites are connected to (place_links), or the one picked
  on the form. Nexus only SUGGESTS (`suggest_site`) when the person's
  location names exactly one site.

Nothing here is a score: perf_scores keeps the one calculation bonuses use,
and `attainment` is read from it.
"""
from __future__ import annotations

import json
from datetime import date, datetime, timedelta
from typing import Optional

from fastapi import HTTPException
from sqlalchemy import func, or_

import models
import perf_metrics
import perf_scorecards as sc
import performance as perf

SITE_PREFIX = "site:"
MANUAL_PREFIX = sc.MANUAL_PREFIX
STALE_DAYS = 10             # a site's count older than this is no reading
CLOSE = 0.9                 # within 10% of the target reads "Close"

# key -> (label, unit, good, kind, description) - perf_metrics.METRICS' shape.
SITE = {
    "site:occupancy": ("Units Rented", "%", "high", "now", "Storage units rented, out of every storage unit"),
    "site:past_due":  ("Rent Past Due", "%", "low", "now", "Past due balance against a month's rent"),
    "site:autopay":   ("Tenants on Autopay", "%", "high", "now", "Rented units on autopay"),
    "site:move_ins":  ("Move-Ins", "", "high", "count", "New leases started"),
}
# Where a number comes from, in the words a person reads.
SOURCE = {"on_time": "Shifts. Time off never counts", "no_shows": "Shifts. Time off never counts", "hours": "Time Clock",
          "timesheets": "Time Sheets", "tasks_done": "Tasks", "tasks_on_time": "Tasks", "tasks_overdue": "Tasks",
          "tickets_resolved": "Tickets", "ticket_sla": "Tickets", "training": "Courses and policies"}
# Nexus numbers nobody sets a KPI by: a count of what is late right now.
NOT_A_KPI = {"tasks_overdue"}


def _low(s) -> str:
    return (s or "").strip().lower()


def is_site(key: str) -> bool:
    return (key or "").startswith(SITE_PREFIX)


def is_manual(key: str) -> bool:
    return (key or "").startswith(MANUAL_PREFIX)


def manual_row(db, key: str, company_id: str = ""):
    return _of(db.query(models.PerfKpi).filter(models.PerfKpi.key == key).all(), company_id)


def _of(rows: list, company_id: str = ""):
    """Two companies may each have a KPI under one key: the person's company's
    own first, then the one every company shares."""
    return next((r for r in rows if (r.company_id or "") == (company_id or "")), None) or next(
        (r for r in rows if not r.company_id), None) or (rows[0] if rows else None)


def definition(db, key: str, company_id: str = "") -> Optional[tuple]:
    """(label, unit, good, kind, description) of any KPI, or None."""
    key = (key or "").strip()
    if key in perf_metrics.METRICS:
        return perf_metrics.METRICS[key]
    if key in SITE:
        return SITE[key]
    if is_manual(key) and db is not None:
        r = manual_row(db, key, company_id)
        if r is not None:
            return (r.name, "%" if r.unit == "%" else "", r.direction or "high", "now", r.description or "")
    return None


def reaches(key: str, kind: str) -> bool:
    """A goal on a site figure or an entered KPI is REACHED the day it gets
    there (from where it stood when the goal was set); a Nexus rate is
    judged over its whole period, as before."""
    return kind == "now" and (is_site(key) or is_manual(key))


def display(value, unit: str) -> str:
    if value is None:
        return ""
    v = round(float(value), 1)
    v = int(v) if v == int(v) else v
    if unit == "rating":
        return f"{v} / 5"
    return f"{v:,}{'%' if unit == '%' else ''}"


# ── Sites ────────────────────────────────────────────────────────────────────

def facilities(db) -> dict:
    """{facility id: short name} of the storage sites Cubby keeps for us."""
    if "perf_facilities" not in db.info:
        rows = db.query(models.CubbyFacility.facility_id, models.CubbyFacility.name).filter(models.CubbyFacility.enabled.is_(True)).all()
        db.info["perf_facilities"] = {f: short_name(n or f) for f, n in rows}
    return db.info["perf_facilities"]


def short_name(name: str) -> str:
    n = (name or "").strip()
    return n[len("Greens Storage "):] if n.lower().startswith("greens storage ") and len(n) > len("Greens Storage ") else n


def site_list(value: str) -> list:
    return [x for x in dict.fromkeys(p.strip() for p in (value or "").split(",")) if x]


def site_name(db, value: str) -> str:
    names = facilities(db)
    ids = site_list(value)
    if not ids:
        return ""
    if len(ids) > 1 and set(ids) >= set(names):
        return "All Sites"
    got = [names.get(i, i) for i in ids]
    return got[0] if len(got) == 1 else f"{', '.join(got[:-1])} and {got[-1]}"


def clean_site(db, value: str) -> str:
    ids = site_list(value)
    known = facilities(db)
    if any(i not in known for i in ids):
        raise HTTPException(400, "Pick one of our storage sites.")
    return ",".join(ids)


def _work_sites(emp) -> list:
    raw = getattr(emp, "work_site_ids", "") or ""
    try:
        ids = json.loads(raw) if raw else []
    except ValueError:
        ids = []
    ids = [str(x) for x in ids if x] if isinstance(ids, list) else []
    return ids or ([emp.work_site_id] if getattr(emp, "work_site_id", "") else [])


def own_site(db, email: str) -> str:
    """The site(s) a person is confirmed at: their work sites' properties
    that a person connected to a Cubby facility; else the site last picked
    for them on a KPI or a goal. '' = nobody has said."""
    key = ("perf_own_site", _low(email))
    if key in db.info:
        return db.info[key]
    out = ""
    emp = perf.employee(db, email)
    ids = _work_sites(emp) if emp is not None else []
    if ids:
        import place_links
        if "perf_props" not in db.info:
            db.info["perf_props"] = place_links.live_properties(db)
        props = db.info["perf_props"]
        got = []
        for s in ids:
            p = place_links.property_for_site(db, s, props)
            f = place_links.facility_for_property(db, p) if p is not None else ""
            if f and f in facilities(db) and f not in got:
                got.append(f)
        out = ",".join(got)
    if not out:
        T, G = models.PerfKpiTarget, models.PerfGoal
        last = [(t.created_at or "", t.kpi_site) for t in db.query(T).filter(T.email == _low(email), T.kpi_site != "").all()]
        last += [(g.created_at or "", g.kpi_site) for g in db.query(G).filter(G.owner_email == _low(email), G.kpi_site != "").all()]
        out = max(last)[1] if last else ""
    db.info[key] = out
    return out


def suggest_site(db, email: str) -> str:
    """A guess to CONFIRM on the form, never to use by itself: the one site
    whose own words are the person's location ("GS Escondido")."""
    import place_links
    emp = perf.employee(db, email)
    loc = set(place_links.place_words((getattr(emp, "location", "") or "") if emp is not None else "")) - {"gs"}
    if not loc:
        return ""
    hits = [f for f, n in facilities(db).items() if set(place_links.place_words(n)) == loc]
    return hits[0] if len(hits) == 1 else ""


def _snaps(db, fid: str) -> list:
    """[(day, {...counts})] of one site, oldest first - read once a request."""
    key = ("perf_snaps", fid)
    if key not in db.info:
        S = models.CubbyDailySnapshot
        floor = (date.fromisoformat(perf.local_today()) - timedelta(days=400)).isoformat()
        rows = (db.query(S.snapshot_date, S.units_total, S.units_rented, S.past_due_cents, S.rent_roll_cents, S.autopay_count, S.renters_total)
                .filter(S.facility_id == fid, S.snapshot_date >= floor).order_by(S.snapshot_date).all())
        db.info[key] = [(r[0], {"total": r[1] or 0, "rented": r[2] or 0, "due": r[3] or 0, "rent": r[4] or 0,
                                "autopay": r[5] or 0, "renters": r[6] or 0}) for r in rows]
    return db.info[key]


def _at(db, fid: str, on: str) -> Optional[dict]:
    """The site's count on a day: the newest one up to it, not a stale one."""
    best = None
    for day, c in _snaps(db, fid):
        if day > on:
            break
        best = (day, c)
    if best is None or best[0] < (date.fromisoformat(on) - timedelta(days=STALE_DAYS)).isoformat():
        return None
    return best[1]


def site_value(db, key: str, site: str, start: str, end: str) -> Optional[float]:
    """A site figure for the period [start, end]: a point-in-time one as it
    stood on the last day, move-ins added up. Several sites read as one."""
    ids = site_list(site)
    if not ids:
        return None
    if key == "site:move_ins":
        R = models.CubbyRental
        n = (db.query(func.count(R.id)).filter(R.facility_id.in_(ids), R.move_in_date >= start, R.move_in_date <= end).scalar()) or 0
        return float(n) if any(_snaps(db, f) for f in ids) or n else None
    counts = [_at(db, f, end) for f in ids]
    if any(c is None for c in counts):
        return None
    top, under = {"site:occupancy": ("rented", "total"), "site:past_due": ("due", "rent"), "site:autopay": ("autopay", "renters")}[key]
    if any(not c[under] for c in counts):
        return None
    return round(100.0 * sum(c[top] for c in counts) / sum(c[under] for c in counts), 1)


# ── One reading ──────────────────────────────────────────────────────────────

def manual_value(db, email: str, key: str, start: str, end: str) -> Optional[float]:
    """The latest number entered for a month inside the period."""
    R = models.PerfKpiRating
    r = (db.query(R).filter(R.email == _low(email), R.kpi_key == key, R.period >= start[:7], R.period <= end[:7])
         .order_by(R.period.desc()).first())
    return float(r.value) if r is not None else None


def reading(db, email: str, key: str, start: str, end: str, today: str = "", site: str = "") -> Optional[float]:
    """The KPI's value for a person and period; None = it does not apply or
    nobody has it yet. Never a guessed zero."""
    today = today or perf.local_today()
    end = min(end, today)
    if key in perf_metrics.METRICS:
        m = perf_metrics.metric(db, email, key, start, end, today=date.fromisoformat(today))
        return float(m["value"]) if m.get("available") and m.get("value") is not None else None
    if is_site(key):
        return site_value(db, key, site or own_site(db, email), start, end)
    return manual_value(db, email, key, start, end)


# ── Targets ──────────────────────────────────────────────────────────────────

def may_set_role(db, user: dict, role) -> bool:
    """A whole role's KPI: HR for the company it belongs to (HR of every
    company for a shared role), or a principal."""
    if user.get("external"):
        return False
    if perf.principal(db, user.get("email")):
        return True
    cid = (role.company_id or "") if role is not None else ""
    return perf.hr_for(db, user, cid) if cid else perf.hr_reach(db, user) is None


def may_set_person(db, user: dict, email: str) -> bool:
    return not user.get("external") and (perf.over(db, user.get("email"), email) or perf.hr_for_person(db, user, email))


def live_targets(db, emails: list) -> dict:
    """{email: [PerfKpiTarget ...]} in force now: the person's own first,
    then their role's."""
    ems = sorted({_low(e) for e in emails if e})
    if not ems:
        return {}
    roles = roles_of(db, ems)
    T = models.PerfKpiTarget
    ids = sorted({r.id for r in roles.values()})
    rows = db.query(T).filter(T.ended_at == "", or_(T.email.in_(ems), T.role_id.in_(ids or ["-"]))).order_by(T.created_at).all()
    rows = [t for t in rows if not t.ended_at]
    out = {e: [t for t in rows if t.email == e] for e in ems}
    for e in ems:
        if e in roles:
            have = {t.kpi_key for t in out[e]}
            out[e] += [t for t in rows if t.role_id and t.role_id == roles[e].id and t.kpi_key not in have]
    return out


def roles_of(db, emails: list) -> dict:
    """{email: their job role} - perf_scorecards.role_of_person's answer for
    several people in one read (the first by name)."""
    M, G = models.NexusGroupMember, models.NexusGroup
    out: dict = {}
    for em, g in (db.query(M.email, G).join(G, M.group_id == G.id)
                  .filter(M.email.in_(emails or ["-"]), G.is_job_role == 1).order_by(G.name).all()):
        out.setdefault(_low(em), g)
    return out


def _library(db, keys: set) -> dict:
    """{key: [PerfKpi ...]} for the entered KPIs among `keys` - _of picks the
    person's."""
    out: dict = {}
    want = [k for k in keys if is_manual(k)]
    for r in db.query(models.PerfKpi).filter(models.PerfKpi.key.in_(want)).all() if want else []:
        out.setdefault(r.key, []).append(r)
    return out


def _companies(db, emails) -> dict:
    """{email: their company} in one read."""
    E = models.NexusEmployee
    rows = db.query(E.work_email, E.company).filter(func.lower(E.work_email).in_(list(emails) or ["-"])).all()
    found = {_low(em): c or "" for em, c in rows}
    return {e: found.get(e, "") for e in emails}


def status_of(good: str, value: Optional[float], target: float) -> str:
    """met / partly (Close) / missed against a plain target."""
    if value is None:
        return "unmeasured"
    if good == "low":
        return "met" if value <= target else "partly" if target > 0 and value <= target * (2 - CLOSE) else "missed"
    return "met" if value >= target else "partly" if value >= target * CLOSE else "missed"


def _prev_month(start: str) -> tuple:
    last = date.fromisoformat(start) - timedelta(days=1)
    return last.replace(day=1).isoformat(), last.isoformat()


def trend_words(value, before, unit: str, month: str) -> str:
    """"Up 2 points from November" - plain, and nothing when there is no
    month before to read."""
    if value is None or before is None:
        return ""
    d = round(value - before, 1)
    if abs(d) < (0.1 if unit == "%" else 0.05):
        return f"Same as {month}"
    n = display(abs(d), "")
    what = (" point" if n == "1" else " points") if unit == "%" else ""
    return f"{'Up' if d > 0 else 'Down'} {n}{what} from {month}"


def for_people(db, emails: list, *, trends: bool = False, today: str = "") -> dict:
    """{email: [KPI rows]} for this month so far. One read per kind of thing,
    not one per person. A row: key, name, from, display, value, target,
    targetText, status, trend, kind (scorecard | person | role), targetId,
    entered (the month it waits for, for a KPI somebody enters)."""
    import perf_scores as ps
    today = today or perf.local_today()
    ems = sorted({_low(e) for e in emails if e})
    if not ems:
        return {}
    start, end = today[:8] + "01", today
    p_start, p_end = _prev_month(start)
    month = date.fromisoformat(p_end).strftime("%b")
    roles = roles_of(db, ems)
    targets = live_targets(db, ems)
    # Scorecards in force, for the roles these people hold.
    S = models.PerfScorecard
    versions: dict = {}
    if roles:
        rows = (db.query(S).filter(S.kind == "role", S.role_id.in_(sorted({r.id for r in roles.values()})))
                .order_by(S.effective_from.desc(), S.version.desc()).all())
        for rid in {r.id for r in roles.values()}:
            versions[rid] = sc.in_force([v for v in rows if v.role_id == rid], date.fromisoformat(start))
    items = {rid: sc.items_of(db, v) for rid, v in versions.items() if v is not None}
    plan: dict = {}
    for em in ems:
        role = roles.get(em)
        got = [{"key": it["kpi"], "target": float(it["target"]), "item": it, "kind": "scorecard", "row": None}
               for it in items.get(role.id if role else "", [])]
        have = {g["key"] for g in got}
        got += [{"key": t.kpi_key, "target": float(t.target or 0), "item": None, "kind": "person" if t.email else "role", "row": t}
                for t in targets.get(em, []) if t.kpi_key not in have]
        plan[em] = got
    lib = _library(db, {g["key"] for v in plan.values() for g in v})
    cos = _companies(db, ems) if lib else {}
    nexus = {g["key"] for v in plan.values() for g in v if g["key"] in perf_metrics.METRICS}
    who = [em for em, v in plan.items() if any(g["key"] in perf_metrics.METRICS for g in v)]
    d_today = date.fromisoformat(today)
    if nexus:
        perf_metrics.prefetch(db, who, nexus, start, end, today=d_today)
        if trends:
            perf_metrics.prefetch(db, who, nexus, p_start, p_end, today=d_today)
    out: dict = {}
    for em, got in plan.items():
        rows = []
        for g in got:
            key = g["key"]
            m = _of(lib.get(key) or [], cos.get(em, ""))
            d = (m.name, m.unit or "", m.direction or "high", "now", m.description or "") if m is not None else definition(db, key)
            if d is None:
                continue
            label, unit, good, kind, _desc = d
            site = (g["row"].kpi_site if g["row"] is not None else "") or (own_site(db, em) if is_site(key) else "")
            value = reading(db, em, key, start, end, today, site)
            before = reading(db, em, key, p_start, p_end, today, site) if trends and kind != "count" and not (
                kind == "now" and key in perf_metrics.METRICS) else None
            if g["item"] is not None and value is not None:
                att, _over = ps.attainment(good, value, g["target"], float(g["item"]["threshold"]), float(g["item"]["cap"]))
                status = "met" if att >= 1 else "partly" if att > 0 else "missed"
            else:
                status = status_of(good, value, g["target"])
            source = (f"{site_name(db, site)}, from Cubby" if site else "No site picked yet") if is_site(key) else (
                "Entered once a month" if is_manual(key) else SOURCE.get(key, "Nexus"))
            rows.append({"key": key, "name": label, "from": source, "unit": unit, "good": good, "value": value,
                         "display": display(value, unit), "target": g["target"],
                         "targetText": display(g["target"], unit) + (" or less" if good == "low" and g["target"] else ""),
                         "status": status, "trend": trend_words(value, before, unit, month), "kind": g["kind"],
                         "targetId": g["row"].id if g["row"] is not None else "", "site": site,
                         "entered": is_manual(key), "month": start[:7]})
        out[em] = rows
    return out


def counts(rows: list) -> dict:
    """What a list says about a person's KPIs: how many have a number, how
    many of those are on target."""
    read = [r for r in rows if r["status"] != "unmeasured"]
    return {"total": len(rows), "measured": len(read), "met": sum(1 for r in read if r["status"] == "met")}


# ── What can be picked ───────────────────────────────────────────────────────

def _sees_sites(db, user: dict) -> list:
    """The storage sites the caller may name: Operations' own rule for
    someone who can open Operations, and a principal."""
    import auth
    import ops_access
    me = _low(user.get("email"))
    door = (user.get("level", 0) or 0) >= auth._LEVELS["supervisor"] or perf.principal(db, me) \
        or auth._module_level(me, "operations", db) >= auth._MODULE_LEVEL_RANK["viewer"]
    if not door:
        return []
    reached = ops_access.reach(user, db)
    return [f for f in facilities(db) if perf.principal(db, me) or ops_access.sees(reached, f)]


def options(db, user: dict, people: list, site: str = "") -> dict:
    """The KPI list of the goal form and Add KPI, for the people picked: each
    KPI with where it comes from and - for one person - where they stand
    today; the sites the caller may pick, and each person's own."""
    today = perf.local_today()
    d_today = date.fromisoformat(today)
    q_start, _ = perf_metrics.quarter_period(d_today)
    ems = [e for e in dict.fromkeys(_low(p) for p in people) if e]
    for e in ems:
        if e != _low(user.get("email")) and not may_set_person(db, user, e):
            raise HTTPException(404, "Person not found")
    one = ems[0] if len(ems) == 1 else ""
    mine = {e: own_site(db, e) for e in ems}
    seen = _sees_sites(db, user)
    seen += [f for v in mine.values() for f in site_list(v) if f not in seen]
    sites = [{"email": e, "name": perf.name_of(db, e), "site": mine[e] or next((s for s in [suggest_site(db, e)] if s in seen), ""),
              "confirmed": bool(mine[e])} for e in ems]
    out = []
    if seen:
        site = (clean_site(db, site) if all(f in seen for f in site_list(site)) else "") or (sites[0]["site"] if one else "")
        for k, (label, unit, good, kind, desc) in SITE.items():
            v = site_value(db, k, site, today[:8] + "01", today) if site else None
            out.append({"key": k, "group": "A Storage Site", "label": label, "unit": unit, "good": good, "description": desc,
                        "from": (f"{site_name(db, site)}, from Cubby" if site else "From Cubby"), "now": display(v, unit), "value": v,
                        "nowWord": "this month" if kind == "count" else "today"})
    card = {m["key"]: m for m in perf_metrics.scorecard(db, one, q_start, today, today=d_today)["metrics"]} if one else {}
    for k, (label, unit, good, _kind, desc) in perf_metrics.METRICS.items():
        if k in NOT_A_KPI:
            continue
        m = card.get(k) or {}
        out.append({"key": k, "group": "Work in Nexus", "label": label, "unit": unit, "good": good, "description": desc,
                    "from": SOURCE.get(k, "Nexus"), "now": m.get("display") or "", "value": m.get("value") if m.get("available") else None,
                    "nowWord": "this quarter"})
    for r in manual_for(db, user, ems):
        v = manual_value(db, one, r.key, (d_today - timedelta(days=62)).isoformat(), today) if one else None
        unit = "%" if r.unit == "%" else ""
        out.append({"key": r.key, "group": "Entered Once a Month", "label": r.name, "unit": unit, "good": r.direction or "high",
                    "description": r.description or "", "from": "Entered by whoever leads them", "now": display(v, r.unit or ""), "value": v,
                    "nowWord": "last entered"})
    names = facilities(db)
    choices = [{"id": f, "name": names[f]} for f in seen if f in names]
    if len(choices) > 1 and len(choices) == len(names):
        choices.append({"id": ",".join(c["id"] for c in choices), "name": "All Sites"})
    return {"kpis": out, "sites": choices, "people": sites}


def manual_for(db, user: dict, emails: list) -> list:
    """The entered KPIs offered: the shared library of these people's
    companies, the caller's own, and any these people already have."""
    K, T = models.PerfKpi, models.PerfKpiTarget
    me = _low(user.get("email"))
    cos = {""} | {(e.company or "") for e in (perf.employee(db, x) for x in emails or [me]) if e is not None}
    theirs = {k for (k,) in db.query(T.kpi_key).filter(T.ended_at == "", T.email.in_(emails or ["-"])).all()}
    rows = db.query(K).filter(K.active.is_(True)).order_by(K.name).all()
    return [r for r in rows if r.key in theirs or r.created_by == me or (r.shared is not False and (r.company_id or "") in cos)]


# ── Giving, changing, ending ─────────────────────────────────────────────────

def _number(v, what: str = "target") -> float:
    try:
        n = float(v)
    except (TypeError, ValueError):
        raise HTTPException(400, f"Set the {what}.")
    if n != n or abs(n) > 1e9:
        raise HTTPException(400, f"Set a {what} that is a plain number.")
    return n


def check_target(d: tuple, target: float) -> None:
    if target < 0 or (d[1] == "%" and target > 100):
        raise HTTPException(400, "The target is a percentage from 0 to 100." if d[1] == "%" else "The target cannot be below zero.")


def site_for(db, user: dict, key: str, email: str, picked: dict, everyone: str = "") -> str:
    """The site a KPI reads for this person: the one picked for them, else
    one picked for all, else the one already confirmed. A site KPI is never
    saved with nobody having said which."""
    if not is_site(key):
        return ""
    site = clean_site(db, (picked or {}).get(email) or everyone or "") or own_site(db, email)
    if not site:
        raise HTTPException(400, f"Pick {perf.name_of(db, email)}'s site.")
    may = set(_sees_sites(db, user)) | set(site_list(own_site(db, email)))
    if any(f not in may for f in site_list(site)):
        raise HTTPException(403, "You can only pick a site you can open in Operations.")
    return site


def give(db, user: dict, *, kpi: str, target, people: list | None = None, role_id: str = "", sites: dict | None = None,
         site: str = "") -> list:
    """Give a KPI to people or to a role. The same KPI given again changes
    its target: the old row ends, the new one starts. Returns the rows."""
    import notify_rollup
    me = _low(user.get("email"))
    ems = [e for e in dict.fromkeys(_low(p) for p in people or []) if e]
    role = None
    if role_id:
        role = db.get(models.NexusGroup, role_id)
        if role is None or role.is_job_role != 1:
            raise HTTPException(404, "Role not found")
        if not may_set_role(db, user, role):
            raise HTTPException(403, "A KPI for a whole role is set by HR or a principal.")
    elif not ems:
        raise HTTPException(400, "Pick who has it.")
    for e in ems:
        if perf.is_self(user, e) or not may_set_person(db, user, e):
            raise HTTPException(403, "You can set KPIs for the people on your team.")
    cos = {"": role.company_id or ""} if role is not None else _companies(db, ems)
    defs = {c: definition(db, kpi, c) for c in set(cos.values()) | {""}}
    if kpi in NOT_A_KPI or any(defs[c] is None for c in cos.values()):
        raise HTTPException(400, "Pick one of the KPIs.")
    goal = _number(target)
    for c in cos.values():
        check_target(defs[c], goal)
    T = models.PerfKpiTarget
    today = date.fromisoformat(perf.local_today())
    out = []
    for e in ([None] if role is not None else ems):
        r = role if e is None else roles_of(db, [e]).get(e)
        v = sc.active_for(db, r.id, today) if r is not None else None
        if v is not None and any(it["kpi"] == kpi for it in sc.items_of(db, v)):
            raise HTTPException(409, f"{defs[cos.get(e or '', '')][0]} is already on the {r.name} scorecard, which bonuses read - change its target there "
                                     "(Settings > Performance > KPI Scorecards).")
        where = clean_site(db, site) if role is not None else site_for(db, user, kpi, e, sites or {}, site)
        q = db.query(T).filter(T.ended_at == "", T.kpi_key == kpi)
        for old in (q.filter(T.role_id == role.id) if role is not None else q.filter(T.email == e)).with_for_update().all():
            old.ended_at, old.ended_by = perf.now_iso(), me
        emp = perf.employee(db, e) if e else None
        row = T(id=perf.new_id(), company_id=((emp.company if emp else role.company_id) or ""), email=e or "", role_id=role.id if role else "",
                kpi_key=kpi, target=goal, kpi_site=where, created_by=me, created_at=perf.now_iso(), ended_at="", ended_by="")
        db.add(row)
        out.append(row)
    M = models.NexusGroupMember
    tell = ems if role is None else [_low(m.email) for m in db.query(M).filter(M.group_id == role.id).all()]
    for e in tell:
        if e != me and perf.on_staff(perf.employee(db, e)):
            d = defs[cos.get(e if role is None else "", "")]
            text = display(goal, d[1]) + (" or less" if d[2] == "low" and goal else "")
            notify_rollup.upsert_rollup(
                db, recipient=e, key=f"perf-kpi-new:{perf.local_today()}", title="New KPI for You",
                line=f"{perf.name_of(db, me)} set a KPI with you: {d[0]}, target {text}.",
                action={"view": "myhr", "sub": "performance"}, company=(perf.employee(db, e).company or ""))
    return out


def end(db, user: dict, row) -> None:
    if row is None or row.ended_at:
        raise HTTPException(404, "KPI not found")
    if row.email and perf.is_self(user, row.email):
        raise HTTPException(403, "Nobody ends their own KPI - whoever leads you, or HR, does.")
    ok = may_set_person(db, user, row.email) if row.email else may_set_role(db, user, db.get(models.NexusGroup, row.role_id))
    if not ok:
        raise HTTPException(404, "KPI not found")
    row.ended_at, row.ended_by = perf.now_iso(), _low(user.get("email"))


def missing_entries(db, emails: list, period: str) -> list:
    """Entered KPIs given to these people (or their role) with no number for
    the month - perf_bonus's month-end reminder adds them to its own."""
    out = []
    got = live_targets(db, emails)
    keys = {t.kpi_key for v in got.values() for t in v if is_manual(t.kpi_key)}
    if not keys:
        return out
    lib, cos = _library(db, keys), _companies(db, got)
    R = models.PerfKpiRating
    have = {(r.email, r.kpi_key) for r in db.query(R).filter(R.period == period, R.kpi_key.in_(sorted(keys))).all()}
    for em, rows in got.items():
        for t in rows:
            if is_manual(t.kpi_key) and (em, t.kpi_key) not in have and perf.local_day(t.created_at)[:7] <= period and t.kpi_key in lib:
                out.append({"email": em, "name": perf.name_of(db, em), "kpi": t.kpi_key, "kpiName": _of(lib[t.kpi_key], cos.get(em, "")).name, "month": period})
    return out


def best_months(db, email: str) -> list:
    """My Wins: a site figure whose last whole month closed better than every
    earlier one we have (two at least) - [(name, month end, display)]."""
    today = perf.local_today()
    _s, last = _prev_month(today[:8] + "01")
    out = []
    for t in live_targets(db, [email]).get(_low(email), []):
        if not is_site(t.kpi_key) or SITE[t.kpi_key][3] != "now":
            continue
        site = t.kpi_site or own_site(db, email)
        label, unit, good, _k, _d = SITE[t.kpi_key]
        now = site_value(db, t.kpi_key, site, last, last)
        earlier, d = [], last
        for _ in range(12):
            d = (date.fromisoformat(d).replace(day=1) - timedelta(days=1)).isoformat()
            v = site_value(db, t.kpi_key, site, d, d)
            if v is None:
                break
            earlier.append(v)
        if now is None or len(earlier) < 2:
            continue
        if (now < min(earlier)) if good == "low" else (now > max(earlier)):
            out.append((label, last, display(now, unit), site_name(db, site)))
    return out
