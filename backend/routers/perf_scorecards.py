"""KPI scorecards API (Oct 30 2026). Rules are perf_scorecards.py; this file is
shapes and the HR check. Settings > Performance > KPI Scorecards, per company:
a scorecard per job role, shared sets to copy from, the KPI library."""
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

import models
import perf_metrics
import perf_scorecards as sc
import perf_scores as ps
import performance as perf
from auth import get_current_user
from database import get_db

router = APIRouter(prefix="/performance", tags=["Performance Scorecards"], dependencies=[Depends(get_current_user)])


def _me(user: dict) -> str:
    perf.require_internal(user)
    return (user.get("email") or "").strip().lower()


def _company(db: Session, company: str) -> str:
    cid = (company or "").strip()
    if not cid:
        raise HTTPException(400, "Pick the company")
    if not db.get(models.HrEntity, cid):
        raise HTTPException(404, "Company not found")
    return cid


def _may_read(db: Session, user: dict, cid: str) -> bool:
    if perf.hr_for(db, user, cid):
        return True
    emp = perf.employee(db, _me(user))
    return bool(emp and (emp.company or "") == cid)


def _require_hr(db: Session, user: dict, cid: str) -> None:
    if not perf.hr_for(db, user, cid):
        raise HTTPException(403, "KPI scorecards are set by HR for the company")


# ── library ──────────────────────────────────────────────────────────────────
class KpiIn(BaseModel):
    company: str = ""
    name: str = ""
    description: str = ""
    unit: str = "rating"
    direction: str = "high"


@router.get("/kpis")
def list_kpis(company: str = "", user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _me(user)
    cid = _company(db, company)
    if not _may_read(db, user, cid):
        raise HTTPException(404, "Company not found")
    return {"kpis": sc.library(db, cid, include_inactive=True), "manualMax": sc.MANUAL_MAX, "canEdit": bool(perf.hr_for(db, user, cid))}


@router.post("/kpis", status_code=201)
def create_kpi(body: KpiIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _me(user)
    cid = (body.company or "").strip()
    if cid:
        _company(db, cid)
        _require_hr(db, user, cid)
    elif perf.hr_reach(db, user) is not None:
        raise HTTPException(403, "A KPI for every company is added by HR with access to every company")
    row = sc.create_manual_kpi(db, user, cid, body.name, body.description, body.unit, body.direction)
    db.commit()
    return {"id": row.id, "key": row.key, "name": row.name}


class KpiPatch(BaseModel):
    name: Optional[str] = None
    description: Optional[str] = None
    active: Optional[bool] = None


@router.patch("/kpis/{kid}")
def update_kpi(kid: str, body: KpiPatch, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _me(user)
    row = db.get(models.PerfKpi, kid)
    if not row:
        raise HTTPException(404, "KPI not found")
    if row.company_id:
        _require_hr(db, user, row.company_id)
    elif perf.hr_reach(db, user) is not None:
        raise HTTPException(403, "A KPI for every company is changed by HR with access to every company")
    if body.name is not None and body.name.strip():
        row.name = body.name.strip()
    if body.description is not None:
        row.description = body.description.strip()
    if body.active is not None:
        row.active = bool(body.active)
    db.commit()
    return {"ok": True}


# ── scorecards ───────────────────────────────────────────────────────────────
@router.get("/scorecards")
def list_scorecards(company: str = "", user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Every job role of the company with its version in force and the one
    starting next month, the shared sets, and the library."""
    _me(user)
    cid = _company(db, company)
    if not _may_read(db, user, cid):
        raise HTTPException(404, "Company not found")
    lib = sc.library_map(db, cid)
    today = perf_metrics.local_today()
    every = perf.hr_reach(db, user) is None
    found, shared = sc.job_roles(db, cid), sc.shared_sets(db, cid)
    by_role = sc.versions_by(db, [r["id"] for r in found])
    picked = {r["id"]: (sc.in_force(by_role[r["id"]], today), sc.upcoming(by_role[r["id"]], today)) for r in found}
    items = sc.items_by(db, shared + [v for pair in picked.values() for v in pair if v])
    roles = []
    for r in found:
        cur, up = picked[r["id"]]
        roles.append({**r, "canEdit": bool(r["companyId"]) or every,
                      "current": sc.version_out(db, cur, lib, items[cur.id]) if cur else None,
                      "upcoming": sc.version_out(db, up, lib, items[up.id]) if up else None,
                      "versions": len(by_role[r["id"]]),
                      "suggestion": sc.suggestion_for(r["department"], r["name"])})
    return {"company": cid, "roles": roles, "shared": [sc.version_out(db, s, lib, items[s.id]) for s in shared],
            "kpis": sc.library(db, cid), "manualMax": sc.MANUAL_MAX, "nextMonth": sc.next_month_start(today),
            "canEdit": bool(perf.hr_for(db, user, cid)), "canEditEveryCompany": every}


@router.get("/scorecards/current")
def my_scorecard(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The scorecard in force for the caller's own role (Workday)."""
    me = _me(user)
    role = sc.role_of_person(db, me)
    if not role:
        return {"scorecard": None, "role": None}
    cur = sc.active_for(db, role.id)
    return {"scorecard": sc.version_out(db, cur) if cur else None, "role": {"id": role.id, "name": role.name}}


class ScorecardIn(BaseModel):
    company: str = ""
    roleId: str = ""
    items: list = []
    notes: str = ""
    copiedFrom: str = ""


@router.put("/scorecards")
def save_scorecard(body: ScorecardIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _me(user)
    cid = _company(db, body.company)
    _require_hr(db, user, cid)
    row = sc.save(db, user, cid, body.roleId, body.items, body.notes, body.copiedFrom)
    db.commit()
    return sc.version_out(db, row)


@router.get("/scorecards/copy-source/{source_id}")
def copy_source(source_id: str, company: str = "", user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The rows to copy from a shared set or another role (the form fills its draft with them)."""
    _me(user)
    cid = _company(db, company)
    if not _may_read(db, user, cid):
        raise HTTPException(404, "Company not found")
    rows, label = sc.copy_source(db, cid, source_id)
    return {"items": rows, "copiedFrom": label}


class SharedIn(BaseModel):
    company: str = ""              # "" = a set every company may copy (HR for every company)
    id: str = ""
    name: str = ""
    items: list = []
    notes: str = ""


@router.put("/scorecards/shared")
def save_shared(body: SharedIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _me(user)
    cid = (body.company or "").strip()
    if cid:
        _company(db, cid)
        _require_hr(db, user, cid)
    elif perf.hr_reach(db, user) is not None:
        raise HTTPException(403, "A set for every company is kept by HR with access to every company")
    if body.id:
        existing = db.get(models.PerfScorecard, body.id)
        if existing and existing.kind == sc.SHARED and (existing.company_id or "") != cid:
            raise HTTPException(404, "Shared set not found")
    row = sc.save_shared(db, user, cid, body.id, body.name, body.items, body.notes)
    db.commit()
    return sc.version_out(db, row)


@router.post("/scorecards/{sid}/retire")
def retire_scorecard(sid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """A role's: stop scoring it this month (a future version is dropped). A shared set: delete it."""
    _me(user)
    row = db.get(models.PerfScorecard, sid)
    if not row:
        raise HTTPException(404, "Scorecard not found")
    if row.company_id:
        _require_hr(db, user, row.company_id)
    elif perf.hr_reach(db, user) is not None:
        raise HTTPException(403, "A set for every company is kept by HR with access to every company")
    if row.role_id:
        sc.require_shared_role(db, user, db.get(models.NexusGroup, row.role_id))
    sc.retire(db, row)
    db.commit()
    return {"ok": True}


@router.get("/scorecards/{sid}/history")
def scorecard_history(sid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _me(user)
    row = db.get(models.PerfScorecard, sid)
    role = db.get(models.NexusGroup, row.role_id) if row and row.kind == "role" else None
    shared = role is not None and not role.company_id      # a role every company shares: list_scorecards shows it to all of them
    if not row or row.kind != "role" or not (shared or _may_read(db, user, row.company_id)):
        raise HTTPException(404, "Scorecard not found")
    lib = sc.library_map(db, row.company_id)
    rows = sc.versions(db, row.role_id)
    items = sc.items_by(db, rows)
    return [sc.version_out(db, v, lib, items[v.id]) for v in rows]


# ── the monthly score (perf_scores.py) ───────────────────────────────────────
@router.get("/score")
def my_score(person: str = "", month: str = "", user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """A person's score for a month (default: the caller, this month). The
    person, their manager chain and HR read it; anyone else gets 404."""
    me = _me(user)
    who = (person or me).strip().lower()
    if who != me and not perf.can_see_person(db, user, who):
        raise HTTPException(404, "Person not found")
    out = ps.score(db, who, month)
    import perf_bonus
    # A bonus is pay: a principal reads the score of someone outside their
    # line, never what it pays (Neil, 12/21/2026).
    pays = who == me or perf.is_above(db, me, who) or perf.hr_for_person(db, user, who)
    out["bonusPlan"] = None if not pays else perf_bonus.plan_summary(db, (out.get("role") or {}).get("id", ""), out.get("score"), out.get("overTarget") or 0, who, out.get("end") or "")
    return out


@router.get("/score/team")
def team_scores(month: str = "", user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The caller's direct reports' scores for the month (My Team)."""
    me = _me(user)
    return ps.team_scores(db, me, month)


class RatingIn(BaseModel):
    person: str = ""
    kpi: str = ""
    month: str = ""
    value: float = 0
    reason: str = ""


@router.put("/score/rating")
def rate_kpi(body: RatingIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _me(user)
    ps.rate(db, user, body.person, body.kpi, body.month, body.value, body.reason)
    db.commit()
    return ps.score(db, body.person, body.month)
