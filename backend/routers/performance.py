"""Performance API: goals and 1:1s (Neil, Oct 27 2026). The rules - who sees
and changes what, when meetings fall, the reminders - are performance.py;
this file is shapes and permissions applied through those rules.

Everyone signed in (employees, not externals) reaches it: their own goals and
1:1s, their team's when they manage people, the company's when they are HR.
Every handler checks the row it touches; a goal or 1:1 the caller may not see
answers 404, so existence does not leak."""
from datetime import date, datetime, timedelta, timezone
from typing import Optional

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import or_
from sqlalchemy.orm import Session

import auth
import models
import perf_kpis
import perf_metrics
import performance as perf
import scoped_settings
from auth import get_current_user
from database import get_db

router = APIRouter(prefix="/performance", tags=["Performance"], dependencies=[Depends(get_current_user)])


def _now_utc() -> str:
    return perf.utc_str(datetime.now(timezone.utc))


def _me(user: dict) -> str:
    perf.require_internal(user)
    return (user.get("email") or "").strip().lower()


# ── Context ──────────────────────────────────────────────────────────────────

@router.get("/me")
def my_context(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Who the caller is here: their reports, whether they are HR (and for
    which companies), and the settings their company runs on."""
    me = _me(user)
    emp = perf.employee(db, me)
    reports = perf.direct_reports(db, me)
    team = perf.below(db, me)
    reach = perf.hr_reach(db, user)
    mgr = (emp.manager_email or "").strip().lower() if emp else ""
    return {
        "email": me, "name": perf.name_of(db, me),
        "company": (emp.company if emp else "") or "", "department": (emp.department if emp else "") or "",
        "manager": {"email": mgr, "name": perf.name_of(db, mgr)} if mgr else None,
        "reports": [perf.person_out(db, e) for e in reports],
        "team": [perf.person_out(db, e) for e in team],
        "hasTeam": bool(reports),
        "seesEveryone": perf.principal(db, me),
        "canSetRoleKpis": perf.principal(db, me) or reach is not False,
        "isHr": reach is not False,
        "hrCompanies": perf.companies_out(db, reach) if reach is not False else [],
        "settings": perf.settings_for(db, me),
        "statuses": [{"key": k, "label": perf.STATUS_LABELS[k]} for k in perf.STATUSES],
        "metrics": perf_metrics.catalog(),
        "maxGoals": perf.MAX_OPEN_GOALS,
        "cadences": [{"key": k, "label": perf.CADENCE_LABELS[k]} for k in perf.CADENCES],
    }


# ── Goals ────────────────────────────────────────────────────────────────────

class GoalIn(BaseModel):
    title: str
    description: Optional[str] = ""
    level: Optional[str] = "personal"
    owner_email: Optional[str] = ""
    owner_emails: Optional[list] = None   # the same goal for several direct reports - one row each
    company_id: Optional[str] = ""
    department: Optional[str] = ""
    measure: Optional[str] = "percent"
    metric_key: Optional[str] = ""        # the KPI that measures it (perf_kpis.definition); '' = by hand
    kpi_site: Optional[str] = ""          # a site KPI: the Cubby facility ids (comma list) for everyone it is for
    kpi_sites: Optional[dict] = None      # or one per person: {email: facility ids}
    start_value: Optional[float] = 0
    target_value: Optional[float] = None
    unit: Optional[str] = ""
    start_on: Optional[str] = ""
    due_on: Optional[str] = ""
    parent_id: Optional[str] = ""
    status: Optional[str] = ""            # ignored - status is computed


class GoalPatch(BaseModel):
    kpi_site: Optional[str] = None
    title: Optional[str] = None
    description: Optional[str] = None
    owner_email: Optional[str] = None
    metric_key: Optional[str] = None
    measure: Optional[str] = None
    start_value: Optional[float] = None
    target_value: Optional[float] = None
    unit: Optional[str] = None
    start_on: Optional[str] = None
    due_on: Optional[str] = None
    parent_id: Optional[str] = None
    status: Optional[str] = None


class CheckinIn(BaseModel):
    value: Optional[float] = None
    status: Optional[str] = ""
    note: Optional[str] = ""


def _day(s: Optional[str]) -> str:
    v = (s or "").strip()[:10]
    if not v:
        return ""
    try:
        date.fromisoformat(v)
    except ValueError:
        raise HTTPException(400, "Pick a valid date.")
    return v


def _metric_key(db: Session, key: Optional[str]) -> str:
    k = (key or "").strip()
    if k and perf_kpis.definition(db, k) is None:
        raise HTTPException(400, "Pick one of the KPIs, or update it by hand.")
    return k


def _baseline(db: Session, owner: str, metric: str, site: str, target: float, today: str) -> float:
    """Where a site figure or an entered KPI stands the day the goal is set -
    progress runs from here. A target it already meets is no goal."""
    d = perf_kpis.definition(db, metric)
    perf_kpis.check_target(d, target)
    if not perf_kpis.reaches(metric, d[3]):
        return 0.0
    now = perf_kpis.reading(db, owner, metric, (date.fromisoformat(today) - timedelta(days=62)).isoformat(), today, today, site)
    if now is None:
        return 0.0
    if (now <= target) if d[2] == "low" else (now >= target):
        raise HTTPException(400, f"{d[0]} is already at {perf_kpis.display(now, d[1])} for {perf.name_of(db, owner)} - pick a target to reach.")
    return now


GOAL_OLDEST_START_DAYS = 3 * 366


def _check_period(start: str, end: str, today: str) -> None:
    from datetime import date as _d
    if end and start and end < start:
        raise HTTPException(400, "The due date is before the goal starts.")
    if start and start < (_d.fromisoformat(today) - timedelta(days=GOAL_OLDEST_START_DAYS)).isoformat():
        raise HTTPException(400, "A goal starts within the last three years.")


def _lock_owners(db: Session, owners: list) -> None:
    """The 5-goal cap, serialized per owner: lock each owner's People row (in
    one order, so two requests never wait on each other) before counting -
    a second create or restore at the same time counts the first."""
    from sqlalchemy import func as _f
    for em in sorted({(o or "").strip().lower() for o in owners if o}):
        (db.query(models.NexusEmployee.id).filter(_f.lower(models.NexusEmployee.work_email) == em)
         .with_for_update().first())


def _default_end(start: str) -> str:
    from datetime import date as _d
    d = _d.fromisoformat(start)
    m = d.month - 1 + perf.DEFAULT_PERIOD_MONTHS
    y, m = d.year + m // 12, m % 12 + 1
    import calendar as _c
    return d.replace(year=y, month=m, day=min(d.day, _c.monthrange(y, m)[1])).isoformat()


def _measure_values(measure: str, start, target) -> tuple:
    if measure not in perf.MEASURES:
        raise HTTPException(400, "Pick Percent, Number or Done / Not Done.")
    if measure == "percent":
        return 0.0, 100.0
    if measure == "done":
        return 0.0, 1.0
    if target is None:
        raise HTTPException(400, "Set the target number.")
    return float(start or 0), float(target)


def _goal_or_404(db: Session, user: dict, gid: str) -> models.PerfGoal:
    g = db.get(models.PerfGoal, gid)
    if g is None or not perf.can_see_goal(db, user, g):
        raise HTTPException(404, "Goal not found")
    return g


def _list_out(db: Session, user: dict, rows: list) -> list:
    names: dict = {}
    parents = {p.id: p for p in db.query(models.PerfGoal)
               .filter(models.PerfGoal.id.in_([g.parent_id for g in rows if g.parent_id] or [""])).all()}
    order = {"company": 0, "department": 1, "personal": 2}
    rows = sorted(rows, key=lambda g: (order.get(g.level, 3), g.due_on or "9999", g.title.lower()))
    today = perf.local_today()
    _prefetch(db, rows, today)
    return [perf.goal_out(db, user, g, names=names, parents=parents, today=today) for g in rows]


def _prefetch(db: Session, rows: list, today: str) -> None:
    """Warm the scorecard memory for every Nexus-measured goal on a list -
    one batched pass per period and source, not one per goal."""
    from datetime import date as _d
    groups: dict = {}
    for g in rows:
        if perf._metric_def(g) is None:
            continue
        start, end = perf.goal_period(g)
        k = (start, end or today)
        groups.setdefault(k, (set(), set()))
        groups[k][0].add(g.owner_email)
        groups[k][1].add(g.metric_key)
    for (start, end), (owners, keys) in groups.items():
        perf_metrics.prefetch(db, owners, keys, start, end, today=_d.fromisoformat(today))


@router.get("/goals")
def list_goals(scope: str = "mine", person: str = "", company: str = "", archived: bool = False,
               user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """scope: mine (my goals, and the company and department goals they line
    up with), team (the people under me), company (HR), person (one person's,
    when I may see them)."""
    me = _me(user)
    emp = perf.employee(db, me)
    q = db.query(models.PerfGoal)
    if not archived:
        q = q.filter(models.PerfGoal.archived_at == "")
    if scope == "mine":
        conds = [models.PerfGoal.owner_email == me]
        if emp and emp.company:
            conds.append((models.PerfGoal.level == "company") & (models.PerfGoal.company_id == emp.company))
            if emp.department:
                conds.append((models.PerfGoal.level == "department") & (models.PerfGoal.company_id == emp.company)
                             & (models.PerfGoal.department == emp.department))
        rows = q.filter(or_(*conds)).all()
    elif scope == "team":
        team = {(e.work_email or "").lower() for e in perf.below(db, me)}
        rows = q.filter(models.PerfGoal.owner_email.in_(sorted(team) or [""]),
                        models.PerfGoal.level != "company").all() if team else []
        return _list_out(db, user, rows)   # everyone below me is in my chain by construction
    elif scope == "company":
        reach = perf.hr_reach(db, user)
        if reach is False:
            raise HTTPException(403, "Company goals across people are for HR.")
        cid = (company or "").strip()
        if cid:
            if not perf.hr_for(db, user, cid):
                raise HTTPException(404, "Company not found")
            q = q.filter(models.PerfGoal.company_id == cid)
        elif reach is not None:
            q = q.filter(models.PerfGoal.company_id.in_(sorted(reach) or [""]))
        return _list_out(db, user, q.all())
    elif scope == "person":
        who = (person or "").strip().lower()
        if not who:
            raise HTTPException(400, "Pick a person.")
        if who != me and not (perf.over(db, me, who) or perf.hr_for_person(db, user, who)):
            raise HTTPException(404, "Person not found")
        rows = q.filter(models.PerfGoal.owner_email == who, models.PerfGoal.level == "personal").all()
    else:
        raise HTTPException(400, "Unknown scope")
    return _list_out(db, user, [g for g in rows if perf.can_see_goal(db, user, g, me_emp=emp)])


@router.get("/goals/{gid}")
def get_goal(gid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _me(user)
    g = _goal_or_404(db, user, gid)
    out = perf.goal_out(db, user, g)
    names: dict = {}
    hist = (db.query(models.PerfGoalCheckin).filter(models.PerfGoalCheckin.goal_id == g.id)
            .order_by(models.PerfGoalCheckin.at.desc()).all())
    for c in hist:
        if c.by_email not in names:
            names[c.by_email] = perf.name_of(db, c.by_email)
    me = (user.get("email") or "").strip().lower()
    out["checkins"] = [{"id": c.id, "mine": out["canEdit"] and (c.by_email or "") == me, "newest": i == 0, "editedAt": c.edited_at or "", "at": c.at, "by": c.by_email, "byName": names[c.by_email],
                        "value": c.value, "status": c.status, "statusLabel": perf.STATUS_LABELS.get(c.status, c.status),
                        "note": c.note or ""} for i, c in enumerate(hist)]
    kids = (db.query(models.PerfGoal).filter(models.PerfGoal.parent_id == g.id, models.PerfGoal.archived_at == "").all())
    today = perf.local_today()

    def kid(k):
        st = perf.computed_status(k, today, perf.refresh_metric(db, k, today))
        return {"id": k.id, "title": k.title, "ownerName": perf.name_of(db, k.owner_email),
                "progress": perf.progress(k), "status": st, "statusLabel": perf.STATUS_LABELS.get(st, st)}
    out["children"] = [kid(k) for k in kids if perf.can_see_goal(db, user, k)]
    return out


def _new_goal(db: Session, user: dict, me: str, body: GoalIn, level: str, owner_email: str) -> models.PerfGoal:
    import notify_rollup
    owner, cid, dept = perf.check_create(db, user, level, owner_email, body.company_id, body.department)
    metric = _metric_key(db, body.metric_key)
    site = ""
    if metric and level != "personal":
        raise HTTPException(400, "Only a personal goal is measured by a Nexus number.")
    if level == "personal":
        _lock_owners(db, [owner])
    if metric:
        if body.target_value is None:
            raise HTTPException(400, "Set the target.")
        measure, target = "number", float(body.target_value)
        site = perf_kpis.site_for(db, user, metric, owner, {k.strip().lower(): v for k, v in (body.kpi_sites or {}).items()}, body.kpi_site or "")
        start = _baseline(db, owner, metric, site, target, perf.local_today())
    else:
        measure = (body.measure or "percent").strip()
        start, target = _measure_values(measure, body.start_value, body.target_value)
    if level == "personal" and perf.open_goal_count(db, owner) >= perf.MAX_OPEN_GOALS:
        raise HTTPException(400, f"{'You have' if owner == me else perf.name_of(db, owner) + ' has'} "
                                 f"{perf.MAX_OPEN_GOALS} open goals - finish or archive one first.")
    today = perf.local_today()
    p_start = _day(body.start_on) or today
    p_end = _day(body.due_on) or _default_end(p_start)
    _check_period(p_start, p_end, today)
    gid = perf.new_id()
    now = perf.now_iso()
    proposed = perf.needs_approval(db, me, owner, level)
    g = models.PerfGoal(id=gid, level=level, company_id=cid, department=dept, owner_email=owner,
                        title=(body.title or "").strip()[:300], description=(body.description or "").strip()[:4000],
                        measure=measure, metric_key=metric, kpi_site=site, asked_by=me if (owner != me and level == "personal") else "",
                        accepted_at="", talk_at="", talk_note="", reached_at="", reached_note="", celebrated_at="", start_value=start, target_value=target, current_value=start,
                        unit=("" if metric else (body.unit or "").strip()[:40]), status="on_track",
                        start_on=p_start, due_on=p_end, period_start=p_start, period_end=p_end,
                        parent_id=perf.check_parent(db, user, gid, body.parent_id), created_by=me,
                        approved_at="" if proposed else now, approved_by="" if proposed else me,
                        created_at=now, updated_at=now, last_checkin_at="", checkin_nudged_at="", archived_at="")
    db.add(g)
    if owner != me:
        notify_rollup.upsert_rollup(
            db, recipient=owner, key=f"{perf.GOAL_NEW}{today}", title="New Goal for You",
            line=f"{perf.name_of(db, me)} set a goal with you: {g.title}. Say I'm In, or talk it over.",
            action={"view": "myhr", "sub": "performance"}, company=cid)
        # Their direct manager hears when somebody above sets it (12/21/2026).
        emp = perf.employee(db, owner)
        mgr = (emp.manager_email or "").strip().lower() if emp is not None else ""
        if level == "personal" and mgr and mgr not in (me, owner):
            notify_rollup.upsert_rollup(
                db, recipient=mgr, key=f"perf-goal-set-above:{today}", title="Goals Set on Your Team",
                line=f"{perf.name_of(db, me)} set a goal for {perf.name_of(db, owner)}: {g.title}.",
                action={"view": "myhr", "sub": "performance:team"}, company=cid)
    elif proposed:
        mgr = (perf.employee(db, owner).manager_email or "").strip().lower()
        notify_rollup.upsert_rollup(
            db, recipient=mgr, key=f"{perf.GOALS_PROPOSED}{today}", title="Goals to Approve",
            line=f"{perf.name_of(db, owner)} proposed a goal: {g.title}.",
            action={"view": "myhr", "sub": "performance:team"}, company=cid, open_only=True)
    return g


@router.post("/goals", status_code=201)
def create_goal(body: GoalIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """One goal - or, with owner_emails, the same goal for several direct
    reports at once (one row each; every owner is checked the same way)."""
    me = _me(user)
    if not (body.title or "").strip():
        raise HTTPException(400, "Give the goal a title.")
    level = (body.level or "personal").strip()
    owners = [str(e).strip().lower() for e in (body.owner_emails or []) if str(e).strip()]
    if owners:
        if level != "personal":
            raise HTTPException(400, "Only a personal goal is set for several people at once.")
        _lock_owners(db, owners)
        rows = [_new_goal(db, user, me, body, level, o) for o in dict.fromkeys(owners)]
        db.commit()
        today = perf.local_today()
        return {"created": [perf.goal_out(db, user, g, today=today) for g in rows]}
    g = _new_goal(db, user, me, body, level, body.owner_email)
    db.commit()
    return perf.goal_out(db, user, g)


@router.post("/goals/{gid}/approve")
def approve_goal(gid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The manager (anyone above them, or HR) agrees to a goal the person
    proposed for themselves."""
    me = _me(user)
    g = _goal_or_404(db, user, gid)
    if not perf.can_approve_goal(db, user, g):
        raise HTTPException(403, "Only their manager or HR approves this goal.")
    g.approved_at, g.approved_by, g.updated_at = perf.now_iso(), me, perf.now_iso()
    perf.settle_goal_bells(db, g.owner_email)
    import notify_rollup
    notify_rollup.upsert_rollup(
        db, recipient=g.owner_email, key=f"perf-goal-approved:{perf.local_today()}", title="Goal Approved",
        line=f"{perf.name_of(db, me)} approved your goal: {g.title}.",
        action={"view": "myhr", "sub": f"performance:goal:{g.id}"}, company=g.company_id or "")
    db.commit()
    return perf.goal_out(db, user, g)


@router.patch("/goals/{gid}")
def update_goal(gid: str, body: GoalPatch, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _me(user)
    g = _goal_or_404(db, user, gid)
    if not perf.can_edit_goal(db, user, g):
        raise HTTPException(403, "You can't change this goal.")
    data = body.model_dump(exclude_unset=True)
    before = (g.title, g.target_value, g.due_on, g.start_on, g.metric_key, g.measure)
    was_kpi = (g.metric_key, g.kpi_site, g.target_value)
    if "title" in data:
        t = (data["title"] or "").strip()
        if not t:
            raise HTTPException(400, "Give the goal a title.")
        g.title = t[:300]
    if "description" in data:
        g.description = (data["description"] or "").strip()[:4000]
    if "owner_email" in data and (data["owner_email"] or "").strip().lower() != (g.owner_email or ""):
        if g.level == "personal":
            raise HTTPException(400, "A personal goal stays with its person - set a new one for someone else.")
        owner, cid, dept = perf.check_create(db, user, g.level, data["owner_email"], g.company_id, g.department)
        g.owner_email = owner
    if "metric_key" in data:
        if data["metric_key"] and g.level != "personal":
            raise HTTPException(400, "Only a personal goal is measured by a Nexus number.")
        g.metric_key = _metric_key(db, data["metric_key"])
        if not g.metric_key:
            g.kpi_site = ""
        if g.metric_key:
            g.measure, g.start_value, g.unit = "number", 0.0, ""
            if data.get("target_value") is not None:
                g.target_value = float(data["target_value"])
        data.pop("measure", None)
    if g.metric_key:
        if data.get("target_value") is not None:
            g.target_value = float(data["target_value"])
    elif "measure" in data or "target_value" in data or "start_value" in data:
        measure = data.get("measure") or g.measure
        start, target = _measure_values(measure, data.get("start_value", g.start_value),
                                        data.get("target_value", g.target_value if measure == g.measure else None))
        if measure != g.measure:
            g.current_value = start
        g.measure, g.start_value, g.target_value = measure, start, target
    if g.metric_key and ("kpi_site" in data or not was_kpi[0] or was_kpi[0] != g.metric_key):
        g.kpi_site = perf_kpis.site_for(db, user, g.metric_key, g.owner_email, {}, data.get("kpi_site") or (g.kpi_site if was_kpi[0] == g.metric_key else ""))
    if g.metric_key and was_kpi != (g.metric_key, g.kpi_site, g.target_value):
        fresh = was_kpi[:2] != (g.metric_key, g.kpi_site)
        base = _baseline(db, g.owner_email, g.metric_key, g.kpi_site or "", float(g.target_value or 0), perf.local_today())
        if fresh:
            g.start_value = base          # a new target keeps where it started; a new KPI starts now
        g.reached_at = g.celebrated_at = ""
    if "unit" in data:
        g.unit = (data["unit"] or "").strip()[:40]
    if "start_on" in data:
        g.start_on = g.period_start = _day(data["start_on"]) or g.period_start
    if "due_on" in data:
        g.due_on = g.period_end = _day(data["due_on"]) or g.period_end
    if "start_on" in data or "due_on" in data:
        _check_period(g.period_start or g.start_on, g.period_end or g.due_on, perf.local_today())
    if "parent_id" in data:
        g.parent_id = perf.check_parent(db, user, g.id, data["parent_id"])
    # The status is computed - one sent is ignored.
    g.status = perf.computed_status(g)
    g.updated_at = perf.now_iso()
    # The person changing what was agreed sends it back for approval.
    me = (user.get("email") or "").strip().lower()
    changed = before != (g.title, g.target_value, g.due_on, g.start_on, g.metric_key, g.measure)
    if changed and me != (g.owner_email or "") and g.level == "personal":
        was_by, g.talk_at, g.talk_note = g.asked_by, "", ""
        if was_by:
            perf.settle_answer_bells(db, g)                     # nothing left to talk over
        g.asked_by, g.accepted_at = me, ""                      # new terms, a new yes
        import notify_rollup
        notify_rollup.upsert_rollup(
            db, recipient=g.owner_email, key=f"{perf.GOAL_NEW}{perf.local_today()}", title="New Goal for You",
            line=f"{perf.name_of(db, me)} changed a goal with you: {g.title}. Say I'm In, or talk it over.",
            action={"view": "myhr", "sub": "performance"}, company=g.company_id or "")
    if g.approved_at and me == (g.owner_email or "") and changed \
            and perf.needs_approval(db, me, g.owner_email, g.level):
        g.approved_at, g.approved_by = "", ""
        import notify_rollup
        mgr = (perf.employee(db, g.owner_email).manager_email or "").strip().lower()
        notify_rollup.upsert_rollup(
            db, recipient=mgr, key=f"{perf.GOALS_PROPOSED}{perf.local_today()}", title="Goals to Approve",
            line=f"{perf.name_of(db, g.owner_email)} changed a goal: {g.title}.",
            action={"view": "myhr", "sub": "performance:team"}, company=g.company_id or "", open_only=True)
    db.commit()
    return perf.goal_out(db, user, g)


class TalkIn(BaseModel):
    note: Optional[str] = ""


def _own_asked_goal(db: Session, user: dict, gid: str) -> models.PerfGoal:
    g = _goal_or_404(db, user, gid)
    if (g.owner_email or "") != _me(user):
        raise HTTPException(403, "Only the person it is for answers a goal.")
    if not perf.asked(g):
        raise HTTPException(409, "This goal is not waiting on you.")
    return g


@router.post("/goals/{gid}/accept")
def accept_goal(gid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """I'm In: the person agrees to a goal somebody set with them - on the
    record, with the day."""
    import notify_rollup
    me = _me(user)
    g = _own_asked_goal(db, user, gid)
    g.accepted_at = g.updated_at = perf.now_iso()
    g.talk_at = ""
    perf.settle_answer_bells(db, g)
    notify_rollup.upsert_rollup(
        db, recipient=g.asked_by, key=f"perf-goal-in:{perf.local_today()}", title="They're In",
        line=f"{perf.name_of(db, me)} said I'm In: {g.title}.",
        action={"view": "myhr", "sub": f"performance:goal:{g.id}"}, company=g.company_id or "")
    db.commit()
    return perf.goal_out(db, user, g)


@router.post("/goals/{gid}/talk")
def talk_goal(gid: str, body: TalkIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Talk It Over: whoever set it hears why, and it goes on the agenda of
    the next 1:1 between them when there is one. The goal stays as it is
    until they agree or it is changed."""
    import notify_rollup
    me = _me(user)
    g = _own_asked_goal(db, user, gid)
    note = " ".join((body.note or "").split())[:500]
    g.talk_at = g.updated_at = perf.now_iso()
    g.talk_note = note
    perf.settle_answer_bells(db, g)
    S, M = models.PerfOneOnOne, models.PerfMeeting
    s = db.query(S).filter(S.report_email == me, S.manager_email == g.asked_by, S.status == "active").first()
    m = (db.query(M).filter(M.series_id == s.id, M.status == "scheduled", M.at > _now_utc()).order_by(M.at).first()) if s is not None else None
    if m is not None and perf.pair_current(db, s):
        top = db.query(models.PerfAgendaItem).filter(models.PerfAgendaItem.meeting_id == m.id).count()
        db.add(models.PerfAgendaItem(id=perf.new_id(), meeting_id=m.id, text=f"My goal: {g.title}" + (f" - {note}" if note else ""),
                                     by_email=me, done=False, position=float(top + 1), created_at=perf.now_iso()))
    notify_rollup.upsert_rollup(
        db, recipient=g.asked_by, key=f"{perf.GOAL_TALK}{g.id}", title="Let's Talk About a Goal", replace=True,
        line=f"{perf.name_of(db, me)} would like to talk over the goal \"{g.title}\"." + (f" \"{note}\"" if note else "")
             + (f" It is on the agenda for {perf.local_label(m.at, s.time_zone)}." if m is not None else ""),
        action={"view": "myhr", "sub": f"performance:goal:{g.id}"}, company=g.company_id or "")
    db.commit()
    return {**perf.goal_out(db, user, g), "onAgenda": m is not None}


@router.post("/goals/{gid}/celebrated")
def celebrated(gid: str, body: TalkIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The "You did it" card was seen; a word on what made the difference is
    kept with the win."""
    g = _goal_or_404(db, user, gid)
    if (g.owner_email or "") != _me(user) or not g.reached_at:
        raise HTTPException(404, "Goal not found")
    g.celebrated_at = perf.now_iso()
    note = " ".join((body.note or "").split())[:300]
    if note:
        g.reached_note = note
    db.commit()
    return {"ok": True}


@router.post("/goals/{gid}/checkins", status_code=201)
def check_in(gid: str, body: CheckinIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    me = _me(user)
    g = _goal_or_404(db, user, gid)
    if not perf.can_edit_goal(db, user, g):
        raise HTTPException(403, "You can't check in on this goal.")
    if body.value is None and not (body.note or "").strip():
        raise HTTPException(400, "Add the new number or a note.")
    perf.apply_checkin(db, g, me, body.value, (body.status or "").strip(), body.note or "")
    db.commit()
    return get_goal(gid, user, db)


@router.patch("/goals/{gid}/checkins/{cid}")
def edit_check_in(gid: str, cid: str, body: CheckinIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Correct a progress update you wrote (performance.edit_checkin)."""
    me = _me(user)
    g = _goal_or_404(db, user, gid)
    if not perf.can_edit_goal(db, user, g):
        raise HTTPException(403, "You can't change this goal.")
    c = db.get(models.PerfGoalCheckin, cid)
    if c is None or c.goal_id != g.id:
        raise HTTPException(404, "Update not found")
    perf.edit_checkin(db, g, c, me, body.value, body.note)
    db.commit()
    return get_goal(gid, user, db)


@router.post("/goals/{gid}/archive")
def archive_goal(gid: str, restore: bool = False, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Goals are never deleted - archived (and restored) instead."""
    me = _me(user)
    g = _goal_or_404(db, user, gid)
    if restore:
        if g.level == "personal":
            _lock_owners(db, [g.owner_email])
        g.archived_at, g.archived_by = "", ""
        if not perf.can_edit_goal(db, user, g):
            raise HTTPException(403, "You can't change this goal.")
        if g.level == "personal" and perf.is_open(g) and perf.open_goal_count(db, g.owner_email, exclude_id=g.id) >= perf.MAX_OPEN_GOALS:
            raise HTTPException(400, f"{perf.MAX_OPEN_GOALS} open goals already - finish or archive one first.")
    else:
        if not perf.can_edit_goal(db, user, g):
            raise HTTPException(403, "You can't change this goal.")
        g.archived_at, g.archived_by = perf.now_iso(), me
        perf.settle_goal_bells(db, g.owner_email)
        g.talk_at = ""
        perf.settle_answer_bells(db, g)
    g.updated_at = perf.now_iso()
    db.commit()
    return perf.goal_out(db, user, g)


# ── My team ──────────────────────────────────────────────────────────────────

HIGHLIGHTS = 3
SCORECARD_MAX_DAYS = 396      # a custom My Numbers range: 13 months at most
SCORECARD_OLDEST_DAYS = 3 * 366


def _highlights(db: Session, emails: list) -> dict:
    """{email: the first few of their numbers that apply to them} this
    quarter - the whole team in one batched pass."""
    from datetime import date as _d
    today = _d.fromisoformat(perf.local_today())
    start, end = perf_metrics.quarter_period(today)
    cards = perf_metrics.scorecards(db, emails, start, end, today=today)
    return {em: [{k: m[k] for k in ("key", "label", "display", "good")} for m in card["metrics"] if m["available"]][:HIGHLIGHTS]
            for em, card in cards.items()}


def _people_rows(db: Session, me: str, people: list, *, numbers: bool) -> list:
    """People as My Team lists them: their goals by status, the review they
    are in, the goals waiting on an Approve, our next 1:1 - and, on the short
    direct list, a few of their Nexus numbers."""
    emails = sorted({(e.work_email or "").lower() for e in people})
    goals = (db.query(models.PerfGoal).filter(models.PerfGoal.owner_email.in_(emails or [""]),
                                              models.PerfGoal.archived_at == "",
                                              models.PerfGoal.level == "personal").all()) if emails else []
    by: dict = {}
    for g in goals:
        by.setdefault(g.owner_email, []).append(g)
    series = (db.query(models.PerfOneOnOne).filter(models.PerfOneOnOne.manager_email == me,
                                                   models.PerfOneOnOne.status == "active").all())
    nxt: dict = {}
    now = _now_utc()
    for s in series:
        m = (db.query(models.PerfMeeting).filter(models.PerfMeeting.series_id == s.id,
                                                 models.PerfMeeting.status == "scheduled",
                                                 models.PerfMeeting.at >= now)
             .order_by(models.PerfMeeting.at).first())
        if m and (s.report_email not in nxt or not nxt[s.report_email]["at"] or m.at < nxt[s.report_email]["at"]):
            nxt[s.report_email] = {"seriesId": s.id, "at": m.at, "label": perf.local_label(m.at, s.time_zone)}
        elif s.report_email not in nxt:
            nxt[s.report_email] = {"seriesId": s.id, "at": "", "label": ""}
    import perf_reviews as pr
    open_reviews: dict = {}
    for r in (db.query(models.PerfReview).filter(models.PerfReview.employee_email.in_(emails or [""]),
                                                 models.PerfReview.stage != "removed").all() if emails else []):
        c = db.get(models.PerfReviewCycle, r.cycle_id)
        if c is None or c.status != "active":
            continue
        open_reviews[r.employee_email] = {"id": r.id, "stage": r.stage, "stageLabel": pr.STAGE_LABELS.get(r.stage, r.stage),
                                          "cycleName": c.name, "yours": (r.manager_email or "") == me}
    today = perf.local_today()
    shown = _highlights(db, emails) if numbers else {}
    _prefetch(db, goals, today)
    out = []
    for e in people:
        em = (e.work_email or "").lower()
        gs = [g for g in by.get(em, []) if perf.is_open(g, today) or perf.computed_status(g, today) == "done"]
        st = {}
        for g in gs:
            k = perf.computed_status(g, today, perf.refresh_metric(db, g, today))
            st[k] = st.get(k, 0) + 1
        out.append({**perf.person_out(db, e), "direct": (e.manager_email or "").strip().lower() == me,
                    "numbers": shown.get(em, []),
                    "goals": {"total": len(gs), "onTrack": st.get("on_track", 0), "atRisk": st.get("at_risk", 0),
                              "behind": st.get("behind", 0), "done": st.get("done", 0),
                              "proposed": sum(1 for g in gs if not g.approved_at),
                              "progress": round(sum(perf.progress(g) for g in gs) / len(gs)) if gs else 0},
                    "review": open_reviews.get(em),
                    "nextOneOnOne": nxt.get(em)})
    out.sort(key=lambda r: r["name"].lower())
    return out


@router.get("/team")
def my_team(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """My direct reports (Neil, Oct 29 2026: the manager's own team)."""
    me = _me(user)
    return _people_rows(db, me, perf.direct_reports(db, me), numbers=True)


def _reach(db: Session, me: str) -> list:
    """Whose performance is mine to open in My Team: everyone below me, all
    the way down - and, for a principal, everyone on staff."""
    out = {(e.work_email or "").strip().lower(): e for e in perf.below(db, me)}
    if perf.principal(db, me):
        for e in perf.company_staff(db):
            out.setdefault((e.work_email or "").strip().lower(), e)
    out.pop(me, None)
    return list(out.values())


@router.get("/people")
def my_people(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """My Team (Neil, 12/21/2026: "not just your direct reports, although
    that should be directly at the top"): everyone the caller leads, each
    with who they report to - the screen arranges them. Numbers and KPIs come
    after it (/people/numbers), so the list is never waiting on them."""
    me = _me(user)
    with perf.people_in_hand(db):
        rows = _people_rows(db, me, _reach(db, me), numbers=False)
        cos = {i: n for i, n in db.query(models.HrEntity.id, models.HrEntity.name).all()}
        for r in rows:
            r["managerName"] = perf.name_of(db, r["manager"]) if r["manager"] else ""
            r["companyName"] = cos.get(r["company"], "") or ""
        return rows


@router.get("/people/numbers")
def people_numbers(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """{email: {numbers, kpis}} for the same people, one batched pass."""
    me = _me(user)
    with perf.people_in_hand(db):
        ems = sorted({(e.work_email or "").strip().lower() for e in _reach(db, me)})
        shown, kpis = _highlights(db, ems) if ems else {}, perf_kpis.for_people(db, ems)
        return {em: {"numbers": shown.get(em, []), "kpis": perf_kpis.counts(kpis.get(em, []))} for em in ems}


# ── The teammate's page ──────────────────────────────────────────────────────

@router.get("/home")
def my_home(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """What a person's own page opens with (perf_wins.py)."""
    _me(user)
    import perf_wins
    out = perf_wins.home(db, user)
    db.commit()
    return out


class WinIn(BaseModel):
    text: str = ""


@router.post("/wins", status_code=201)
def add_win(body: WinIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _me(user)
    import perf_wins
    w = perf_wins.add(db, user, body.text)
    db.commit()
    return {"id": f"own:{w.id}"}


@router.patch("/wins/{wid}")
def reword_win(wid: str, body: WinIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _me(user)
    import perf_wins
    perf_wins.reword(db, user, wid, body.text)
    db.commit()
    return {"ok": True}


@router.delete("/wins/{wid}")
def remove_win(wid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Only one the person wrote themselves - the rest is a record elsewhere."""
    _me(user)
    import perf_wins
    perf_wins.remove(db, user, wid)
    db.commit()
    return {"ok": True}


# ── KPIs (perf_kpis.py) ──────────────────────────────────────────────────────

@router.get("/kpi-options")
def kpi_options(people: str = "", site: str = "", user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """What a goal or a KPI can be measured by, for the people picked."""
    _me(user)
    return perf_kpis.options(db, user, [p for p in (people or "").split(",") if p.strip()][:200], site)


@router.get("/kpi-roles")
def kpi_roles(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The job roles the caller may give a KPI to (HR and principals only)."""
    _me(user)
    M, G = models.NexusGroupMember, models.NexusGroup
    held: dict = {}
    for (gid,) in db.query(M.group_id).all():
        held[gid] = held.get(gid, 0) + 1
    rows = db.query(G).filter(G.is_job_role == 1).order_by(G.name).all()
    return [{"id": g.id, "name": g.name, "people": held.get(g.id, 0)} for g in rows if held.get(g.id) and perf_kpis.may_set_role(db, user, g)]


@router.get("/person-kpis")
def person_kpis(person: str = "", user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """One person's KPIs this month, and whether the caller may change them."""
    me = _me(user)
    who = (person or me).strip().lower()
    if not perf.can_see_person(db, user, who):
        raise HTTPException(404, "Person not found")
    rows = perf_kpis.for_people(db, [who], trends=True)[who]
    may = who != me and perf_kpis.may_set_person(db, user, who)
    for r in rows:
        r["canEnd"] = may and r["kind"] == "person"
        r["canEnter"] = may and r["entered"]
    return {"kpis": rows, "counts": perf_kpis.counts(rows), "canAdd": may}


class KpiGiveIn(BaseModel):
    kpi: Optional[str] = ""              # an existing KPI's key
    name: Optional[str] = ""             # or a new one somebody enters once a month
    description: Optional[str] = ""
    unit: Optional[str] = "%"
    direction: Optional[str] = "high"
    target: Optional[float] = None
    people: Optional[list] = None
    role_id: Optional[str] = ""
    site: Optional[str] = ""
    sites: Optional[dict] = None


@router.post("/kpi-targets", status_code=201)
def give_kpi(body: KpiGiveIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Add KPI (Neil, 12/22/2026): to people the caller leads, or - HR and
    principals only - to a whole job role."""
    me = _me(user)
    if body.target is None:
        raise HTTPException(400, "Set the target.")
    people = [str(p).strip().lower() for p in (body.people or []) if str(p).strip()]
    key = (body.kpi or "").strip()
    if not key:
        import perf_scorecards as sc
        if not (body.name or "").strip():
            raise HTTPException(400, "Name the KPI.")
        # Checked before it is made: nobody leaves a KPI behind that they
        # could not give to anyone.
        if body.role_id:
            role = db.get(models.NexusGroup, body.role_id)
            if role is None or not perf_kpis.may_set_role(db, user, role):
                raise HTTPException(403, "A KPI for a whole role is set by HR or a principal.")
            cid = role.company_id or ""
        else:
            if not people or any(p == me or not perf_kpis.may_set_person(db, user, p) for p in people):
                raise HTTPException(403, "You can set KPIs for the people on your team.")
            cos = {(perf.employee(db, p).company or "") for p in people}
            cid = cos.pop() if len(cos) == 1 else ""
        unit = body.unit if body.unit in ("%", "count") else "%"
        key = sc.create_manual_kpi(db, user, cid, (body.name or "")[:120], (body.description or "")[:500], unit, body.direction or "high",
                                   shared=False).key
        db.flush()
    rows = perf_kpis.give(db, user, kpi=key, target=body.target, people=people, role_id=body.role_id or "",
                          sites={str(k).strip().lower(): str(v) for k, v in (body.sites or {}).items()}, site=body.site or "")
    db.commit()
    return {"kpi": key, "given": len(rows)}


@router.delete("/kpi-targets/{tid}")
def end_kpi(tid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The KPI stops for this person (or role) - ended, never deleted."""
    _me(user)
    perf_kpis.end(db, user, db.get(models.PerfKpiTarget, tid))
    db.commit()
    return {"ok": True}


# ── My Numbers ───────────────────────────────────────────────────────────────

@router.get("/scorecard")
def scorecard(email: str = "", period: str = "quarter", start: str = "", end: str = "",
              user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """A person's Nexus numbers (perf_metrics.scorecard) for This Month, This
    Quarter, This Year, All Time (from their start date, three years at
    most), This Review (their latest review's period) or a given range.
    The person, their reporting chain and HR only - anyone else 404."""
    me = _me(user)
    who = (email or me).strip().lower()
    if not perf.can_see_person(db, user, who):
        raise HTTPException(404, "Person not found")
    from datetime import date as _d
    today = _d.fromisoformat(perf.local_today())
    if start or end:
        s, e = _day(start), _day(end)
        if not (s and e) or e < s:
            raise HTTPException(400, "Pick a start and an end.")
        # Bounded work: 13 months at most, and nothing older than three years
        # (every week of the span is a Workforce Scorecard pass).
        if (_d.fromisoformat(e) - _d.fromisoformat(s)).days > SCORECARD_MAX_DAYS:
            raise HTTPException(400, "Pick 13 months or less.")
        if s < (today - timedelta(days=SCORECARD_OLDEST_DAYS)).isoformat():
            raise HTTPException(400, "Pick a start within the last three years.")
    elif period == "month":
        s, e = perf_metrics.month_period(today)
    elif period == "year":
        s, e = perf_metrics.year_period(today)
    elif period == "all":
        emp = perf.employee(db, who)
        s, e = perf_metrics.all_time_period(today, emp.start_date if emp else "", SCORECARD_OLDEST_DAYS)
    elif period == "review":
        import perf_reviews as pr
        s, e = pr.review_period_for(db, who) or perf_metrics.quarter_period(today)
    else:
        s, e = perf_metrics.quarter_period(today)
    card = perf_metrics.scorecard(db, who, s, e, today=today)
    return {**card, "email": who, "name": perf.name_of(db, who), "periodKind": "custom" if (start or end) else period}


# ── 1:1s ─────────────────────────────────────────────────────────────────────

class OneOnOneIn(BaseModel):
    report_email: str
    start_local: str                      # YYYY-MM-DDTHH:MM on `time_zone`'s clock
    time_zone: Optional[str] = perf.DEFAULT_TZ
    cadence: Optional[str] = "once"
    duration_min: Optional[int] = 30
    title: Optional[str] = ""


class MeetingPatch(BaseModel):
    shared_notes: Optional[str] = None
    private_notes: Optional[str] = None
    status: Optional[str] = None
    notes_at: Optional[str] = None        # the shared notes' notesAt the editor started from


class AgendaIn(BaseModel):
    text: str


class AgendaPatch(BaseModel):
    text: Optional[str] = None
    done: Optional[bool] = None


class ActionIn(BaseModel):
    text: str
    owner_email: Optional[str] = ""
    due_on: Optional[str] = ""
    make_task: Optional[bool] = True


class ActionPatch(BaseModel):
    done: Optional[bool] = None
    text: Optional[str] = None
    owner_email: Optional[str] = None
    due_on: Optional[str] = None


def _may_edit_action(s: models.PerfOneOnOne, a: models.PerfActionItem, me: str) -> bool:
    """Who rewords, hands over, re-dates or takes off an action item: whoever
    added it, whoever it is for, or the manager."""
    return me in (a.by_email, a.owner_email, s.manager_email)


def _series_or_404(db: Session, user: dict, sid: str) -> tuple:
    s = db.get(models.PerfOneOnOne, sid)
    side = perf.require_side(s, user)
    return s, side


def _meeting_or_404(db: Session, user: dict, mid: str) -> tuple:
    m = db.get(models.PerfMeeting, mid)
    if m is None:
        raise HTTPException(404, "1:1 not found")
    s, side = _series_or_404(db, user, m.series_id)
    return m, s, side


def _task_done(db: Session, a: models.PerfActionItem) -> bool:
    if a.task_id:
        t = db.get(models.Task, a.task_id)
        if t is not None:
            return bool(t.completed)
    return bool(a.done)


def _meeting_out(db: Session, user: dict, s: models.PerfOneOnOne, m: models.PerfMeeting, side: str, names: dict, *, full: bool) -> dict:
    out = {"id": m.id, "at": m.at, "label": perf.local_label(m.at, s.time_zone), "status": m.status,
           "doneAt": m.done_at or "", "movedFrom": m.moved_from or ""}
    if not full:
        return out
    agenda = (db.query(models.PerfAgendaItem).filter(models.PerfAgendaItem.meeting_id == m.id)
              .order_by(models.PerfAgendaItem.position, models.PerfAgendaItem.created_at).all())
    actions = (db.query(models.PerfActionItem).filter(models.PerfActionItem.meeting_id == m.id)
               .order_by(models.PerfActionItem.created_at).all())
    for e in [a.by_email for a in agenda] + [a.owner_email for a in actions]:
        if e and e not in names:
            names[e] = perf.name_of(db, e)
    tasks = {t.id: t for t in db.query(models.Task).filter(models.Task.id.in_([a.task_id for a in actions if a.task_id] or [""])).all()}
    out.update({
        "sharedNotes": m.shared_notes or "", "notesBy": m.notes_by or "", "notesAt": m.notes_at or "",
        "agenda": [{"id": a.id, "text": a.text or "", "by": a.by_email, "byName": names.get(a.by_email, a.by_email),
                    "done": bool(a.done), "mine": a.by_email == (s.manager_email if side == "manager" else s.report_email)}
                   for a in agenda],
        "actions": [{"id": a.id, "text": a.text or "",
                     "canEdit": _may_edit_action(s, a, s.manager_email if side == "manager" else s.report_email),
                     "owner": a.owner_email, "ownerName": names.get(a.owner_email, a.owner_email),
                     "dueOn": a.due_on or "", "taskId": a.task_id or "",
                     "taskCode": (tasks[a.task_id].code if a.task_id in tasks else ""),
                     "done": bool(tasks[a.task_id].completed) if a.task_id in tasks else bool(a.done)}
                    for a in actions],
    })
    # The manager's private notes go to the manager only - never in the
    # report's response at all, not even as an empty key, nor to someone
    # acting as the manager (Neil, 12/31/2026).
    if side == "manager" and not user.get("acting_as"):
        out["privateNotes"] = m.private_notes or ""
    return out


def _series_out(db: Session, user: dict, s: models.PerfOneOnOne, side: str, *, meetings: bool = False) -> dict:
    names = {s.manager_email: perf.name_of(db, s.manager_email), s.report_email: perf.name_of(db, s.report_email)}
    rows = (db.query(models.PerfMeeting).filter(models.PerfMeeting.series_id == s.id)
            .order_by(models.PerfMeeting.at.desc()).all())
    now = _now_utc()
    upcoming = [m for m in rows if m.status == "scheduled" and m.at >= now]
    nxt = min(upcoming, key=lambda m: m.at) if upcoming else None
    past = [m for m in rows if not (m.status == "scheduled" and m.at >= now)]
    out = {"id": s.id, "title": s.title or "", "cadence": s.cadence, "cadenceLabel": perf.CADENCE_LABELS.get(s.cadence, s.cadence),
           "managerEmail": s.manager_email, "managerName": names[s.manager_email],
           "reportEmail": s.report_email, "reportName": names[s.report_email], "side": side,
           "withEmail": s.report_email if side == "manager" else s.manager_email,
           "withName": names[s.report_email] if side == "manager" else names[s.manager_email],
           "joinUrl": s.join_url or "", "teamsMeeting": bool(s.event_id), "graphError": s.graph_error or "",
           "status": s.status, "timeZone": s.time_zone, "durationMin": s.duration_min or 30,
           "current": s.status == "active" and perf.pair_current(db, s),
           "next": _meeting_out(db, user, s, nxt, side, names, full=False) if nxt else None,
           "last": _meeting_out(db, user, s, past[0], side, names, full=False) if past else None}
    if meetings:
        out["meetings"] = [_meeting_out(db, user, s, m, side, names, full=True) for m in rows]
    return out


@router.get("/one-on-ones")
def list_one_on_ones(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    me = _me(user)
    rows = (db.query(models.PerfOneOnOne)
            .filter(or_(models.PerfOneOnOne.manager_email == me, models.PerfOneOnOne.report_email == me)).all())
    changed = False
    for s in rows:
        if perf.ensure_upcoming(db, s):
            changed = True
    if changed:
        db.commit()
    out = [_series_out(db, user, s, perf.series_side(s, me)) for s in rows]
    out.sort(key=lambda r: (r["status"] != "active", (r["next"] or {}).get("at") or "9999"))
    return out


@router.post("/one-on-ones", status_code=201)
def create_one_on_one(body: OneOnOneIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Whoever leads someone (their manager, anyone above, a principal) sets
    up a 1:1 with them. The Teams meeting (a
    series when it repeats) goes on the manager's calendar through Microsoft
    Graph; if Graph refuses (no consent yet, no secret), the 1:1 is still
    made in Nexus and says why there is no Teams link."""
    me = _me(user)
    report = (body.report_email or "").strip().lower()
    emp = perf.employee(db, report)
    if emp is None or report == me or not perf.over(db, me, report):
        raise HTTPException(403, "1:1s are set up with someone on your team.")
    cadence = (body.cadence or "once").strip()
    if cadence not in perf.CADENCES:
        raise HTTPException(400, "Pick how often it repeats.")
    tz = (body.time_zone or perf.DEFAULT_TZ).strip()
    perf.zone(tz)
    local = perf.parse_local(body.start_local)
    if cadence == "monthly" and local.day > 28:
        raise HTTPException(400, "Start a monthly 1:1 on the 1st to the 28th - every month has those days.")
    first = perf.to_utc(local, tz)
    duration = max(15, min(240, int(body.duration_min or 30)))
    now = perf.now_iso()
    s = models.PerfOneOnOne(id=perf.new_id(), company_id=emp.company or "", manager_email=me, report_email=report,
                            title=((body.title or "").strip() or f"1:1 - {perf.name_of(db, me)} / {perf.name_of(db, report)}")[:200],
                            cadence=cadence, first_local=local.strftime("%Y-%m-%dT%H:%M"), time_zone=tz,
                            duration_min=duration, status="active", created_by=me, created_at=now, updated_at=now,
                            event_id="", join_url="", graph_error="", ended_at="", ended_by="")
    db.add(s)
    db.add(models.PerfMeeting(id=perf.new_id(), series_id=s.id, at=perf.utc_str(first), status="scheduled",
                              created_at=now, agenda_nudged_at=""))
    import notify_rollup as _nr
    _nr.resolve_rollup(db, recipient=me, key=f"{perf.ONE_ON_ONE_ASK}{report}", title="1:1 Set Up",
                       line=f"Your 1:1 with {perf.name_of(db, report)} is set up.")
    s.graph_error = _teams_invite(db, s)
    import notify_rollup
    notify_rollup.upsert_rollup(
        db, recipient=report, key=f"perf-1on1:{s.id}", title="1:1 Scheduled",
        line=(f"{perf.name_of(db, me)} set up a 1:1 with you - {perf.CADENCE_LABELS[cadence].lower()}, "
              f"first on {perf.local_label(perf.utc_str(first), tz)}. Add what you want to talk about to the agenda."),
        action={"view": "myhr", "sub": f"performance:1on1:{s.id}"}, company=s.company_id or "", replace=True)
    db.commit()
    return _series_out(db, user, s, "manager", meetings=True)


def _teams_invite(db: Session, s: models.PerfOneOnOne) -> str:
    """Put the 1:1 on both calendars as its row says (a series when it
    repeats). '' = done, else why there is no Teams meeting. Graph is blocking
    HTTP; every caller is a sync endpoint, so FastAPI already runs it in a
    worker thread, never on the event loop."""
    from routers.hr_interviews import _graph_create_meeting
    try:
        meeting = _graph_create_meeting(
            s.manager_email, s.title,
            f"1:1 between {perf.name_of(db, s.manager_email)} and {perf.name_of(db, s.report_email)}. "
            "The shared agenda and notes are in Nexus: Workday > Performance.",
            s.report_email, perf.name_of(db, s.report_email), perf.parse_local(s.first_local).strftime("%Y-%m-%dT%H:%M:00"),
            s.duration_min or 30, time_zone=s.time_zone, recurrence=perf.graph_recurrence(s))
        s.event_id, s.join_url = meeting.get("eventId", ""), meeting.get("joinUrl", "")
        return ""
    except HTTPException as e:
        return str(e.detail)[:400]
    except Exception as e:   # noqa: BLE001 - Graph down must never lose the 1:1
        return f"Teams did not answer ({type(e).__name__})"


class AskIn(BaseModel):
    note: Optional[str] = ""


@router.post("/one-on-ones/ask")
def ask_one_on_one(body: AskIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Ask for a 1:1: the person's manager hears, and sets it up."""
    import notify_rollup
    me = _me(user)
    emp = perf.employee(db, me)
    mgr = (emp.manager_email or "").strip().lower() if emp is not None else ""
    if not mgr or mgr == me:
        raise HTTPException(400, "Nobody is set as your manager in People.")
    note = " ".join((body.note or "").split())[:300]
    notify_rollup.upsert_rollup(
        db, recipient=mgr, key=f"{perf.ONE_ON_ONE_ASK}{me}", title="1:1 Requested", replace=True,
        line=f"{perf.name_of(db, me)} asked for a 1:1 with you." + (f" \"{note}\"" if note else ""),
        action={"view": "myhr", "sub": "performance:1on1:new"}, company=(emp.company or ""))
    db.commit()
    return {"ok": True, "manager": perf.name_of(db, mgr)}


@router.get("/one-on-ones/{sid}")
def get_one_on_one(sid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _me(user)
    s, side = _series_or_404(db, user, sid)
    if perf.ensure_upcoming(db, s):
        db.commit()
    return _series_out(db, user, s, side, meetings=True)


def _graph_end_series(s: models.PerfOneOnOne, last_day: Optional[date] = None) -> str:
    """Take the 1:1 off both calendars from today on (after `last_day`, when a
    changed 1:1 gives up its old days): a recurring series gets
    an end date (its past meetings stay on the calendars, as they happened);
    a one-off still to come is withdrawn. '' = ok, else why not."""
    if not s.event_id:
        return ""
    from routers.hr_interviews import _graph_cancel_meeting
    rec = perf.graph_recurrence(s)
    if rec is None:
        first = perf.occurrence(s, 0)
        if first and first <= datetime.now(timezone.utc):
            return ""                      # already happened - nothing to withdraw
        return _graph_cancel_meeting(s.manager_email, s.event_id)
    import httpx
    from routers.hr import _GRAPH, _graph_token
    end = last_day or datetime.now(timezone.utc).astimezone(perf.zone(s.time_zone)).date()
    start = date.fromisoformat(rec["range"]["startDate"])
    if end < start:
        return _graph_cancel_meeting(s.manager_email, s.event_id)
    rec["range"] = {"type": "endDate", "startDate": start.isoformat(), "endDate": end.isoformat()}
    try:
        r = httpx.patch(f"{_GRAPH}/users/{s.manager_email}/events/{s.event_id}",
                        headers={"Authorization": f"Bearer {_graph_token()}", "Content-Type": "application/json"},
                        json={"recurrence": rec}, timeout=20)
        return "" if r.status_code in (200, 404) else f"Teams series not ended ({r.status_code})"
    except Exception as e:   # noqa: BLE001 - the 1:1 ends in Nexus either way
        return f"Teams series not ended ({type(e).__name__})"


@router.post("/one-on-ones/{sid}/end")
def end_one_on_one(sid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The manager ends the series: the Teams series is withdrawn, meetings
    still to come are canceled, every past one stays as history."""
    me = _me(user)
    s, side = _series_or_404(db, user, sid)
    if side != "manager":
        raise HTTPException(403, "Only the manager can end a 1:1.")
    if s.status != "active":
        return _series_out(db, user, s, side, meetings=True)
    err = _graph_end_series(s)
    now = perf.now_iso()
    s.status, s.ended_at, s.ended_by, s.updated_at = "ended", now, me, now
    if err:
        s.graph_error = err[:400]
    cut = _now_utc()
    for m in db.query(models.PerfMeeting).filter(models.PerfMeeting.series_id == s.id,
                                                 models.PerfMeeting.status == "scheduled",
                                                 models.PerfMeeting.at >= cut).all():
        m.status = "canceled"
    import notify_rollup
    notify_rollup.upsert_rollup(
        db, recipient=s.report_email, key=f"perf-1on1:{s.id}", title="1:1 Ended",
        line=f"{perf.name_of(db, me)} ended the 1:1 \"{s.title}\". Its past notes stay in Workday > Performance.",
        action={"view": "myhr", "sub": f"performance:1on1:{s.id}"}, company=s.company_id or "", replace=True)
    db.commit()
    return _series_out(db, user, s, side, meetings=True)


def _graph_occurrence(s: models.PerfOneOnOne, m: models.PerfMeeting) -> tuple:
    """(event id, error) of ONE meeting of a 1:1 on the manager's calendar: a
    one-off is the event itself; a meeting of a series is its occurrence,
    found by its start. ('', '') = not on the calendar."""
    if not s.event_id:
        return "", ""
    if s.cadence == "once":
        return s.event_id, ""
    at = perf.parse_utc(m.at)
    if at is None:
        return "", ""
    import httpx
    from datetime import timedelta
    from routers.hr import _GRAPH, _graph_token
    try:
        r = httpx.get(f"{_GRAPH}/users/{s.manager_email}/events/{s.event_id}/instances",
                      params={"startDateTime": perf.utc_str(at - timedelta(minutes=1)),
                              "endDateTime": perf.utc_str(at + timedelta(minutes=int(s.duration_min or 30) + 1)),
                              "$select": "id,start"},
                      headers={"Authorization": f"Bearer {_graph_token()}"}, timeout=20)
        if r.status_code != 200:
            return "", str(r.status_code)
        items = (r.json() or {}).get("value") or []
    except Exception as e:   # noqa: BLE001 - the caller says what it means for the 1:1
        return "", type(e).__name__
    return (items[0].get("id", "") if items else ""), ""


def _graph_cancel_occurrence(s: models.PerfOneOnOne, m: models.PerfMeeting) -> str:
    """Take ONE meeting of a 1:1 off both calendars (Cancel This One) - it is
    canceled in Nexus either way. '' = ok, else why not."""
    event, err = _graph_occurrence(s, m)
    if err:
        return f"Teams meeting not canceled ({err})"
    if not event:
        return ""
    from routers.hr_interviews import _graph_cancel_meeting
    return _graph_cancel_meeting(s.manager_email, event)


def _graph_change(organizer: str, event: str, fields: dict) -> str:
    """Change an event; Outlook tells the attendee. '' = ok, else why not."""
    import httpx
    from routers.hr import _GRAPH, _graph_token
    try:
        r = httpx.patch(f"{_GRAPH}/users/{organizer}/events/{event}",
                        headers={"Authorization": f"Bearer {_graph_token()}", "Content-Type": "application/json"},
                        json=fields, timeout=20)
        return "" if r.status_code == 200 else str(r.status_code)
    except Exception as e:   # noqa: BLE001
        return type(e).__name__


def _graph_when(local: datetime, minutes: int, tz: str) -> dict:
    at = local.replace(tzinfo=None)
    return {"start": {"dateTime": at.strftime("%Y-%m-%dT%H:%M:00"), "timeZone": tz},
            "end": {"dateTime": (at + timedelta(minutes=minutes)).strftime("%Y-%m-%dT%H:%M:00"), "timeZone": tz}}


class RescheduleIn(BaseModel):
    meeting_id: str
    start_local: str                      # YYYY-MM-DDTHH:MM on `time_zone`'s clock
    time_zone: Optional[str] = perf.DEFAULT_TZ
    scope: Optional[str] = "one"          # one | all (this one and every one after)
    cadence: Optional[str] = None         # the rest: with `all`, or a one-off
    duration_min: Optional[int] = None
    title: Optional[str] = None


@router.post("/one-on-ones/{sid}/reschedule")
def reschedule_one_on_one(sid: str, body: RescheduleIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Change the day or time (Neil, 12/22/2026: a 1:1 had to be ended and set
    up again). One meeting, or it and every one after. The meeting keeps its
    agenda, notes and action items. The calendars move first: when Microsoft
    refuses, nothing changes in Nexus either, so the two never disagree.

    "Every one after" ends the old Teams series the day before and makes a new
    one, so the meetings that already happened stay on both calendars."""
    import notify_rollup
    me = _me(user)
    s, side = _series_or_404(db, user, sid)
    if side != "manager":
        raise HTTPException(403, "Only the manager can move a 1:1 - it is on their calendar.")
    perf.require_live(db, s)
    # Two changes at once: the second reads what the first left.
    db.query(models.PerfOneOnOne.id).filter(models.PerfOneOnOne.id == s.id).with_for_update().first()
    m = db.get(models.PerfMeeting, body.meeting_id)
    if m is None or m.series_id != s.id:
        raise HTTPException(404, "Meeting not found")
    now = datetime.now(timezone.utc)
    if m.status != "scheduled" or (perf.parse_utc(m.at) or now) <= now:
        raise HTTPException(409, "Only a meeting still to come can be moved.")
    tz = (body.time_zone or perf.DEFAULT_TZ).strip()
    local = perf.parse_local(body.start_local)
    new = perf.to_utc(local, tz)
    if new <= now:
        raise HTTPException(400, "Pick a time that is still to come.")
    others = db.query(models.PerfMeeting).filter(models.PerfMeeting.series_id == s.id, models.PerfMeeting.id != m.id).all()
    old_label, refused = perf.local_label(m.at, s.time_zone), "Microsoft did not move the Teams meeting ({}), so nothing was changed. Try again in a moment."

    if s.cadence != "once" and (body.scope or "one") == "one":
        slot = perf.meeting_slot(m)
        after = perf.next_occurrence_after(s, slot)
        if after is not None and new >= after:
            raise HTTPException(400, f"That is past the next one ({perf.local_label(perf.utc_str(after), s.time_zone)}). "
                                     "Cancel this one, or change every one after it too.")
        before = max((perf.parse_utc(o.at) for o in others if o.status != "canceled" and perf.meeting_slot(o) < slot), default=None)
        if before is not None and new <= before:
            raise HTTPException(400, "That is before the last one you had.")
        if perf.utc_str(new) == m.at:
            return _series_out(db, user, s, side, meetings=True)
        event, err = _graph_occurrence(s, m)
        if not err and event:
            err = _graph_change(s.manager_email, event, _graph_when(new, s.duration_min or 30, "UTC"))
        if err:
            raise HTTPException(502, refused.format(err))
        m.moved_from = "" if new == slot else perf.utc_str(slot)
        m.at = perf.utc_str(new)
        what = f"moved your 1:1 from {old_label} to {perf.local_label(m.at, tz)}"
    else:
        cadence = (body.cadence or s.cadence).strip()
        if cadence not in perf.CADENCES:
            raise HTTPException(400, "Pick how often it repeats.")
        if cadence == "monthly" and local.day > 28:
            raise HTTPException(400, "Start a monthly 1:1 on the 1st to the 28th - every month has those days.")
        duration = max(15, min(240, int(body.duration_min or s.duration_min or 30)))
        title = ((body.title or "").strip() or s.title or "")[:200]
        slot, first = perf.meeting_slot(m), local.strftime("%Y-%m-%dT%H:%M")
        same_days = cadence == s.cadence and tz == s.time_zone and new == slot and not m.moved_from
        if same_days and duration == (s.duration_min or 30) and title == (s.title or ""):
            return _series_out(db, user, s, side, meetings=True)
        if s.event_id and (same_days or (cadence == "once" and s.cadence == "once")):
            # The same event: its words, its length, or a one-off's new time.
            starts = perf.parse_local(s.first_local) if same_days else local
            err = _graph_change(s.manager_email, s.event_id, {"subject": title, **_graph_when(starts, duration, tz)})
            if err:
                raise HTTPException(502, refused.format(err))
            s.graph_error = ""
        else:
            old = models.PerfOneOnOne(manager_email=s.manager_email, report_email=s.report_email, event_id=s.event_id, cadence=s.cadence,
                                      first_local=s.first_local, time_zone=s.time_zone, duration_min=s.duration_min)
            last = min(now.astimezone(perf.zone(s.time_zone)).date(),
                       min(slot, perf.parse_utc(m.at)).astimezone(perf.zone(s.time_zone)).date() - timedelta(days=1))
            s.first_local, s.time_zone, s.cadence, s.duration_min, s.title = first, tz, cadence, duration, title
            err = _teams_invite(db, s)
            if err and old.event_id:
                db.rollback()
                raise HTTPException(502, refused.format(err))
            # The new one is on both calendars; an old one that would not go is said on the 1:1.
            left = "" if err else _graph_end_series(old, last)
            s.graph_error = (err or (left and f"The old Teams meeting is still on your calendar - delete it in Outlook ({left})."))[:400]
        s.time_zone, s.cadence, s.duration_min, s.title = tz, cadence, duration, title
        if not same_days:
            s.first_local, m.at, m.moved_from = first, perf.utc_str(new), ""
        what = (f"changed your 1:1 - {perf.CADENCE_LABELS[cadence].lower()}, {duration} minutes, "
                f"{'next' if cadence != 'once' else 'now'} on {perf.local_label(m.at, tz)}")
    m.agenda_nudged_at = ""                # tomorrow's reminder is about the new day
    s.updated_at = perf.now_iso()
    notify_rollup.upsert_rollup(
        db, recipient=s.report_email, key=f"perf-1on1:{s.id}", title="1:1 Changed", replace=True,
        line=f"{perf.name_of(db, me)} {what}. The agenda and notes came along.",
        action={"view": "myhr", "sub": f"performance:1on1:{s.id}"}, company=s.company_id or "")
    db.commit()
    return _series_out(db, user, s, side, meetings=True)


@router.patch("/meetings/{mid}")
def update_meeting(mid: str, body: MeetingPatch, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    me = _me(user)
    m, s, side = _meeting_or_404(db, user, mid)
    perf.require_live(db, s)
    data = body.model_dump(exclude_unset=True)
    if ("shared_notes" in data and data.get("notes_at") is not None
            and (m.notes_at or "") != (data["notes_at"] or "") and (m.shared_notes or "") != (data["shared_notes"] or "")):
        # Both typing at once: never overwrite the other person's save.
        raise HTTPException(409, f"{perf.name_of(db, m.notes_by)} changed the shared notes while you were typing - "
                                 "copy your text, reopen the 1:1 and add it again.")
    if "private_notes" in data:
        if side != "manager":
            raise HTTPException(403, "Private notes are the manager's.")
        if user.get("acting_as"):
            raise HTTPException(403, "Private notes are not open through Act As.")
        m.private_notes = (data["private_notes"] or "")[:20000]
    if "shared_notes" in data:
        m.shared_notes = (data["shared_notes"] or "")[:20000]
        m.notes_by, m.notes_at = me, perf.now_iso()
    if data.get("status"):
        st = data["status"]
        if st not in ("scheduled", "done", "canceled"):
            raise HTTPException(400, "Unknown status")
        if (st == "canceled" or m.status == "canceled") and side != "manager":
            raise HTTPException(403, "Only the manager can cancel a meeting or bring one back.")
        if st == "canceled" and m.status != "canceled":
            err = _graph_cancel_occurrence(s, m)
            if err:
                s.graph_error = err[:400]
        m.status = st
        m.done_at = perf.now_iso() if st == "done" else ""
        db.flush()
        perf.ensure_upcoming(db, s)
    s.updated_at = perf.now_iso()
    db.commit()
    return _series_out(db, user, s, side, meetings=True)


@router.post("/meetings/{mid}/agenda", status_code=201)
def add_agenda(mid: str, body: AgendaIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    me = _me(user)
    m, s, side = _meeting_or_404(db, user, mid)
    perf.require_live(db, s)
    text = (body.text or "").strip()
    if not text:
        raise HTTPException(400, "Type the talking point.")
    if m.status == "canceled":
        raise HTTPException(409, "This meeting was canceled.")
    n = db.query(models.PerfAgendaItem).filter(models.PerfAgendaItem.meeting_id == m.id).count()
    db.add(models.PerfAgendaItem(id=perf.new_id(), meeting_id=m.id, text=text[:2000], by_email=me, done=False,
                                 position=float(n + 1), created_at=perf.now_iso()))
    db.commit()
    return _series_out(db, user, s, side, meetings=True)


@router.patch("/agenda/{aid}")
def update_agenda(aid: str, body: AgendaPatch, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    me = _me(user)
    a = db.get(models.PerfAgendaItem, aid)
    if a is None:
        raise HTTPException(404, "Not found")
    m, s, side = _meeting_or_404(db, user, a.meeting_id)
    perf.require_live(db, s)
    if body.done is not None:
        a.done = bool(body.done)
    if body.text is not None:
        if a.by_email != me:
            raise HTTPException(403, "Only whoever added a talking point can reword it.")
        t = body.text.strip()
        if not t:
            raise HTTPException(400, "Type the talking point.")
        a.text = t[:2000]
    db.commit()
    return _series_out(db, user, s, side, meetings=True)


@router.delete("/agenda/{aid}")
def remove_agenda(aid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    me = _me(user)
    a = db.get(models.PerfAgendaItem, aid)
    if a is None:
        raise HTTPException(404, "Not found")
    m, s, side = _meeting_or_404(db, user, a.meeting_id)
    perf.require_live(db, s)
    if a.by_email != me:
        raise HTTPException(403, "Only whoever added a talking point can take it off.")
    if m.status != "scheduled":
        raise HTTPException(409, "The meeting is over - its agenda is kept as it was.")
    db.delete(a)
    db.commit()
    return _series_out(db, user, s, side, meetings=True)


@router.post("/meetings/{mid}/actions", status_code=201)
def add_action(mid: str, body: ActionIn, background_tasks: BackgroundTasks,
               user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """An action item. With make_task (the default) it becomes a Task made by
    the task module's own create (tasks._create_task - same rules, same
    notices), private to the two of them: Restricted, the owner assigned and
    the other person a collaborator."""
    me = _me(user)
    m, s, side = _meeting_or_404(db, user, mid)
    perf.require_live(db, s)
    text = (body.text or "").strip()
    if not text:
        raise HTTPException(400, "Type the action item.")
    owner = (body.owner_email or me).strip().lower()
    if owner not in (s.manager_email, s.report_email):
        raise HTTPException(400, "An action item belongs to one of the two of you.")
    due = _day(body.due_on)
    a = models.PerfActionItem(id=perf.new_id(), meeting_id=m.id, series_id=s.id, text=text[:2000], owner_email=owner,
                              due_on=due, task_id="", done=False, by_email=me, created_at=perf.now_iso())
    db.add(a)
    if not body.make_task:
        db.commit()
        return _series_out(db, user, s, side, meetings=True)
    from routers import tasks as tasks_router
    other = s.report_email if owner == s.manager_email else s.manager_email
    payload = tasks_router.TaskCreate(
        title=text[:300],
        description=(f"Action item from the 1:1 between {perf.name_of(db, s.manager_email)} and "
                     f"{perf.name_of(db, s.report_email)} on {perf.local_label(m.at, s.time_zone)}."),
        assignee_emails=[owner], follower_emails=[other], due_on=due, access_level="restricted",
        priority="medium", tags=["1:1"])

    def link(t):
        a.task_id = t.id

    tasks_router._create_task(payload, background_tasks, user, db, before_commit=link)
    return _series_out(db, user, s, side, meetings=True)


@router.patch("/actions/{aid}")
def update_action(aid: str, body: ActionPatch, background_tasks: BackgroundTasks,
                  user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Tick, reword, hand over or re-date an action item (Neil, 12/22/2026:
    "a way to edit all actions"). One that is a Task changes through the task
    module's own update, so the task's rules apply and the two never disagree."""
    me = _me(user)
    a = db.get(models.PerfActionItem, aid)
    if a is None:
        raise HTTPException(404, "Not found")
    m, s, side = _meeting_or_404(db, user, a.meeting_id)
    perf.require_live(db, s)
    data = body.model_dump(exclude_unset=True)
    new, task = {}, {}
    if data.get("text") is not None:
        text = data["text"].strip()[:2000]
        if not text:
            raise HTTPException(400, "Type the action item.")
        if text != (a.text or ""):
            new["text"], task["title"] = text, text[:300]
    if data.get("owner_email") is not None:
        owner = data["owner_email"].strip().lower()
        if owner not in (s.manager_email, s.report_email):
            raise HTTPException(400, "An action item belongs to one of the two of you.")
        if owner != a.owner_email:
            new["owner_email"] = owner
            task["assignee_emails"] = [owner]
            task["follower_emails"] = [s.report_email if owner == s.manager_email else s.manager_email]
    if "due_on" in data:
        due = _day(data["due_on"])
        if due != (a.due_on or ""):
            new["due_on"], task["due_on"] = due, due or None
    if new and not _may_edit_action(s, a, me):
        raise HTTPException(403, "Only whoever added it, whoever it is for, or the manager can change an action item.")
    if data.get("done") is not None:
        new["done"] = bool(data["done"])
        task["status"] = "completed" if new["done"] else "not_started"
    if not new:
        return _series_out(db, user, s, side, meetings=True)
    t = db.get(models.Task, a.task_id) if a.task_id else None
    if t is not None and not t.deleted_at:
        from routers import tasks as tasks_router
        tasks_router.update_task(t.id, tasks_router.TaskUpdate(**task), background_tasks, user, db)
    a = db.get(models.PerfActionItem, aid)
    for k, v in new.items():
        setattr(a, k, v)
    db.commit()
    return _series_out(db, user, s, side, meetings=True)


@router.delete("/actions/{aid}")
def remove_action(aid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Take an action item off the 1:1. Its Task, when it has one, stays in
    Tasks - it is deleted there, by the task's own rules."""
    me = _me(user)
    a = db.get(models.PerfActionItem, aid)
    if a is None:
        raise HTTPException(404, "Not found")
    m, s, side = _meeting_or_404(db, user, a.meeting_id)
    perf.require_live(db, s)
    if not _may_edit_action(s, a, me):
        raise HTTPException(403, "Only whoever added it, whoever it is for, or the manager can take an action item off.")
    db.delete(a)
    db.commit()
    return _series_out(db, user, s, side, meetings=True)


# ── Settings (Settings > Performance) ────────────────────────────────────────

class SettingsIn(BaseModel):
    company: Optional[str] = ""
    settings: Optional[dict] = None
    reset: Optional[bool] = False
    resetKeys: Optional[list] = None      # with `reset`: only these go back to the default


# Where kudos post: a Super Administrator's, saved and reset together.
_TEAMS_KEYS = ("kudosTeams", "kudosTeamsChatId")


def _own_keys(db: Session, company: str) -> list:
    """The settings a company keeps of its own: three groups share the row."""
    return sorted(scoped_settings.saved(db, perf.SETTINGS_KEY, company, perf.DEFAULTS)) if company else []


def _reset_keys(body, may_teams: bool) -> set:
    """Which settings "Use the Default" drops. A screen from before resetKeys
    means the ones it sent (none sent: all of them) - and its Teams keys only
    for a Super Administrator, or a group's reset would move where kudos post."""
    if body.resetKeys is None:
        keys = {k for k in (body.settings or {}) if k in perf.DEFAULTS} or set(perf.DEFAULTS)
        keys = keys if may_teams else keys - set(_TEAMS_KEYS)
    else:
        keys = {k for k in body.resetKeys if isinstance(k, str) and k in perf.DEFAULTS}
    if keys & set(_TEAMS_KEYS):
        if not may_teams:
            raise HTTPException(403, TEAMS_REFUSED)
        keys |= set(_TEAMS_KEYS)
    return keys


def _drop_unchanged_teams(db: Session, company: str, sent: dict) -> dict:
    """`sent` without a Teams place that is the one in force: a screen from
    before 01/01/2027 sends its whole copy back, and only a CHANGE is a change."""
    now = {"kudosTeams": perf.kudos_teams_target(db, company),
           "kudosTeamsChatId": perf.settings_for_company(db, company)["kudosTeamsChatId"]}
    same = {"kudosTeams": lambda v: perf.clean_teams_target(v) == now["kudosTeams"],
            "kudosTeamsChatId": lambda v: str(v or "").strip()[:200] == now["kudosTeamsChatId"]}
    return {k: v for k, v in sent.items() if k not in same or not same[k](v)}


TEAMS_REFUSED = "Only a Super Administrator sets where kudos post in Teams."


def _settings_payload(db: Session, user: dict, company: str) -> dict:
    reach = perf.hr_reach(db, user)
    cfg = perf.settings_for_company(db, company)
    cfg["kudosTeams"] = perf.kudos_teams_target(db, company)   # the effective place, the old chat id included
    return {"settings": cfg, "company": company, "override": scoped_settings.has_override(db, perf.SETTINGS_KEY, company),
            "overrideKeys": _own_keys(db, company),      # so each group says "its own" about its own settings
            "canEdit": reach is None or (bool(company) and reach is not False and company in reach),
            "canEditDefault": reach is None, "companies": perf.companies_out(db, reach) if reach is not False else []}


@router.get("/settings")
def get_settings(company: str = "", user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _me(user)
    if perf.hr_reach(db, user) is False:
        raise HTTPException(403, "Performance settings are HR's.")
    cid = (company or "").strip()
    if cid and not perf.hr_for(db, user, cid):
        raise HTTPException(404, "Company not found")
    return _settings_payload(db, user, cid)


@router.put("/settings")
def save_settings(body: SettingsIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The default for every company needs HR across every company; a company's
    own, HR for that company."""
    me = _me(user)
    reach = perf.hr_reach(db, user)
    cid = (body.company or "").strip()
    if reach is False or (not cid and reach is not None) or (cid and not perf.hr_for(db, user, cid)):
        raise HTTPException(403, "Only HR for every company can change the default." if not cid
                            else "Only HR for this company can change its settings.")
    may_teams = bool(auth.is_global_admin(user, db))
    key = scoped_settings.key_for(perf.SETTINGS_KEY, cid)
    if body.reset and cid:
        keys = _reset_keys(body, may_teams)
        scoped_settings.lock_row(db, key)
        stored = scoped_settings.saved(db, perf.SETTINGS_KEY, cid, perf.DEFAULTS)
        if set(stored) - keys:
            scoped_settings.merge_save(db, key, lambda now: {k: v for k, v in now.items()
                                                             if k in perf.DEFAULTS and k not in keys}, me)
        else:
            scoped_settings.reset(db, perf.SETTINGS_KEY, cid)
    else:
        scoped_settings.lock_row(db, key)
        body.settings = _drop_unchanged_teams(db, cid, body.settings or {})
        if not may_teams and any(k in body.settings for k in _TEAMS_KEYS):
            raise HTTPException(403, TEAMS_REFUSED)
        if "kudosTeams" in body.settings:
            # The picker replaces the chat id typed before it, at this layer.
            body.settings = {**body.settings, "kudosTeamsChatId": ""}
        # Merged into what is stored now, under the row lock; a company keeps
        # only what DIFFERS from the default for every company (11/02/2026),
        # so a later change to the default still reaches it.
        inherited = perf.settings_for_company(db, "") if cid else None
        sent = {k: v for k, v in perf.clean_settings({**perf.settings_for_company(db, cid), **(body.settings or {})}).items()
                if k in (body.settings or {})}

        def build(stored: dict) -> dict:
            own = {k: v for k, v in stored.items() if k in perf.DEFAULTS}
            own.update(sent)
            if inherited is None:
                return perf.clean_settings(own)
            return scoped_settings.sparse(own, inherited)
        if inherited is not None and not build(scoped_settings.saved(db, perf.SETTINGS_KEY, cid, perf.DEFAULTS)):
            scoped_settings.reset(db, perf.SETTINGS_KEY, cid)
        else:
            scoped_settings.merge_save(db, key, build, me)
    db.commit()
    return _settings_payload(db, user, cid)
