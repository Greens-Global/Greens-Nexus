"""Customizable dashboards: saveable drag-and-drop widget layouts (personal +
manager-published department templates) and a single KPI aggregate endpoint the
widgets read from. Kept separate from the legacy /dashboard/summary router."""
import re
import uuid
from collections import Counter
from datetime import datetime, timezone, timedelta
from typing import Optional
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import httpx
from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import func
from pydantic import BaseModel
from sqlalchemy.orm import Session

import cache
import models
import ticket_roles
from database import get_db
from routers import my_work, requisitions
import auth
from auth import get_current_user

router = APIRouter(prefix="/dashboards", tags=["Dashboards"], dependencies=[Depends(get_current_user)])

# Manager Dashboard folded into the one Dashboard (Sep 3) - widgets are gated
# per-widget by minRole instead of a whole second board. 'manager-dashboard'
# stays out of _TARGETS so no new view can be created against it; the startup
# migration (main.py) already relabeled every existing row to 'dashboard'.
_TARGETS = ("dashboard",)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _us(iso: str) -> str:
    """'2026-10-04' -> '10/04/2026' and '2026-10-04T14:30' -> '10/04/2026 2:30 PM'
    for drill-down detail text people read; anything unreadable as-is."""
    s = (iso or "").strip()
    try:
        if len(s) > 10 and s[10] in "T ":
            t = datetime.fromisoformat(s.replace("Z", "+00:00")[:19])
            return f"{t.strftime('%m/%d/%Y')} {t.strftime('%I:%M %p').lstrip('0')}"
        return datetime.strptime(s[:10], "%Y-%m-%d").strftime("%m/%d/%Y")
    except ValueError:
        return s


def _dept_of(email: str, db: Session) -> str:
    row = db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == email).first()
    return (row.department or "") if row else ""


def _view_dict(v: models.DashboardView) -> dict:
    return {
        "id": v.id, "target": v.target, "name": v.name, "scope": v.scope,
        "department": v.department or "", "layout": v.layout or [],
        "isDefault": bool(v.is_default), "createdBy": v.created_by or "",
        "updatedAt": v.updated_at or "",
    }


# ── Views ─────────────────────────────────────────────────────────────────────

class ViewIn(BaseModel):
    target: str = "dashboard"
    name: str = "My view"
    layout: list = []
    scope: Optional[str] = "personal"       # personal | department
    department: Optional[str] = ""           # required when scope=department
    is_default: Optional[bool] = False


@router.get("/views")
def list_views(target: str = "dashboard", user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The user's own personal views for the target PLUS any department template
    published for their department. The frontend picks a default (the user's
    is_default personal view, else a matching department template)."""
    if target not in _TARGETS:
        raise HTTPException(400, "bad target")
    email = user["email"]
    dept = _dept_of(email, db)
    personal = (db.query(models.DashboardView)
                .filter(models.DashboardView.owner_email == email,
                        models.DashboardView.scope == "personal",
                        models.DashboardView.target == target)
                .order_by(models.DashboardView.created_at).all())
    dept_q = db.query(models.DashboardView).filter(
        models.DashboardView.scope == "department",
        models.DashboardView.target == target)
    # Members see only their department's template (nobody's, when their People
    # record names no department); managers+ see all (to manage). Which one a
    # person LANDS on is useDashboards' rule: their own department's, only.
    if user["level"] < 3:
        dept_q = dept_q.filter(models.DashboardView.department == dept)
    presets = dept_q.order_by(models.DashboardView.created_at).all() if (dept or user["level"] >= 3) else []
    return {
        "views": [_view_dict(v) for v in personal] + [_view_dict(v) for v in presets],
        "department": dept,
        "canPublish": user["level"] >= 3,
    }


@router.post("/views")
def create_view(body: ViewIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    if body.target not in _TARGETS:
        raise HTTPException(400, "bad target")
    scope = body.scope if body.scope in ("personal", "department") else "personal"
    if scope == "department" and user["level"] < 3:
        raise HTTPException(403, "Only managers can publish department views")
    v = models.DashboardView(
        id=str(uuid.uuid4()),
        owner_email="" if scope == "department" else user["email"],
        target=body.target, name=(body.name or "My view")[:80], scope=scope,
        department=(body.department or _dept_of(user["email"], db)) if scope == "department" else "",
        layout=body.layout or [], is_default=bool(body.is_default),
        created_by=user["email"], created_at=_now(), updated_at=_now())
    if v.is_default and scope == "personal":
        _clear_defaults(db, user["email"], body.target)
    db.add(v)
    db.commit()
    return _view_dict(v)


class ViewUpdate(BaseModel):
    name: Optional[str] = None
    layout: Optional[list] = None
    is_default: Optional[bool] = None


@router.put("/views/{view_id}")
def update_view(view_id: str, body: ViewUpdate, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    v = db.query(models.DashboardView).filter(models.DashboardView.id == view_id).first()
    if not v:
        raise HTTPException(404, "View not found")
    _guard_write(v, user)
    if body.name is not None:
        v.name = body.name[:80]
    if body.layout is not None:
        v.layout = body.layout
    if body.is_default is not None and v.scope == "personal":
        if body.is_default:
            _clear_defaults(db, v.owner_email, v.target)
        v.is_default = bool(body.is_default)
    v.updated_at = _now()
    db.commit()
    return _view_dict(v)


@router.put("/views/{view_id}/default")
def set_default(view_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    v = db.query(models.DashboardView).filter(models.DashboardView.id == view_id,
                                              models.DashboardView.owner_email == user["email"]).first()
    if not v:
        raise HTTPException(404, "View not found")
    _clear_defaults(db, user["email"], v.target)
    v.is_default = True
    v.updated_at = _now()
    db.commit()
    return {"ok": True}


@router.delete("/views/{view_id}")
def delete_view(view_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    v = db.query(models.DashboardView).filter(models.DashboardView.id == view_id).first()
    if not v:
        raise HTTPException(404, "View not found")
    _guard_write(v, user)
    db.delete(v)
    db.commit()
    return {"ok": True}


def _guard_write(v: models.DashboardView, user: dict):
    if v.scope == "department":
        # Only the manager who published a department view (or an admin) may
        # edit/delete it - members and other managers cannot.
        if user["level"] < 3:
            raise HTTPException(403, "Only managers can edit department views")
        if v.created_by != user["email"] and user["level"] < 4:
            raise HTTPException(403, "Only the publisher of this view can change it")
    elif v.owner_email != user["email"]:
        raise HTTPException(403, "Not your view")


def _clear_defaults(db: Session, owner_email: str, target: str):
    for row in db.query(models.DashboardView).filter(
            models.DashboardView.owner_email == owner_email,
            models.DashboardView.target == target,
            models.DashboardView.is_default.is_(True)).all():
        row.is_default = False


# ── KPI aggregate ─────────────────────────────────────────────────────────────

@router.get("/kpis")
def kpis(scope: str = "self", tz_offset_min: int = 0, user: dict = Depends(get_current_user),
         db: Session = Depends(get_db)):
    """Every KPI a widget might show, each computed defensively (0 on any error)
    so one broken metric never fails the whole dashboard. scope 'team' unlocks
    manager metrics for level>=2. tz_offset_min is the browser's
    Date.getTimezoneOffset(), for my_open_tasks' "today" (my_work.local_today)."""
    email = user["email"]
    team = scope == "team" and user["level"] >= 2
    today = my_work.local_today(tz_offset_min)

    # A dozen COUNT queries per call; cached per (email, team) for a short TTL so
    # a dashboard full of widgets (and its poll) doesn't recompute every load, and
    # single-flight collapses the concurrent burst into one DB pass. Counts are
    # glanceable, so ~20s staleness is fine (see cache.dashboard_kpis).
    def _compute() -> dict:
        out: dict[str, int] = {}

        def safe(key, fn):
            try:
                out[key] = int(fn())
            except Exception as e:
                # Still 0 - one broken count must not take the whole dashboard
                # down. But it is LOUD now: my_open_tasks read 0 for everyone
                # for as long as it existed because it filtered on a column that
                # does not exist, and a silent zero is a believable answer, so
                # nobody could tell it apart from "you have no tasks".
                print(f"[dashboards] KPI {key} failed, reporting 0: {type(e).__name__}: {e}")
                out[key] = 0

        M = models
        # `completed` (the boolean the module actually toggles), not a status
        # string. Task.status is not_started/in_progress/completed plus each
        # project's own custom board-column ids, so comparing it against
        # "Completed" matched nothing and counted done tasks as open.
        safe("open_tasks", lambda: db.query(M.Task).filter(M.Task.completed == False).count())  # noqa: E712
        # What THIS person can approve (routers/requisitions.waiting_on - the
        # Approvals inbox's own rule), never every company's pending pile: a
        # supervisor saw "6" and found nothing to approve.
        safe("pending_requisitions", lambda: len(requisitions.waiting_on(db, user)))
        safe("pending_inventory", lambda: _inventory_pending(db, user).count())
        safe("open_purchases", lambda: _open_purchases(db, user).count())
        safe("my_checkouts", lambda: db.query(M.ItemCheckout).filter(
            M.ItemCheckout.requested_by_email == email,
            M.ItemCheckout.status.in_(["approved", "allocated", "pending_receipt"])).count())
        safe("my_assignments", lambda: db.query(M.ItemAssignment).filter(
            M.ItemAssignment.assignee_email == email, M.ItemAssignment.status == "active").count())
        # Task.assignee does not exist - the column is assignee_email. The
        # attribute error was caught by safe() and turned into 0, so the hero
        # card on every dashboard read "0 Open tasks / Assigned to you" for
        # everyone, forever, while the same person's My Tasks listed plenty.
        # A KPI that silently degrades to zero is worse than one that errors:
        # zero is a believable answer.
        # Counted in Python because a task can now be assigned to several
        # people and assignee_emails is a JSON list - see the daily-briefing
        # note for why there is no portable SQL containment predicate here. The
        # completed filter keeps the row set to open work only.
        # Oct 23 2026 (Neil): the number is the work that is live now - in
        # progress, overdue, or due in the next 30 days, and a repeating task
        # once its date has come - not every open task (Charmi read about
        # 200, most of them months out or repeating). The tile names the
        # rest under it: my_open_tasks_undated ("+x with no due date") and
        # my_open_tasks_recurring ("+y recurring"). The rule is
        # my_work.task_focus_bucket, the same rows My Work lists.
        def my_tasks():
            c = my_work.task_focus_counts(db, user, (email or "").strip().lower(), today)
            out["my_open_tasks_undated"] = c["undated"]
            out["my_open_tasks_recurring"] = c["recurring"]
            return c["focus"]
        safe("my_open_tasks", my_tasks)
        # No unread_notifications here (11/05/2026): it counted every row ever
        # addressed to the caller, read or not (92 against the bell's 60). The
        # tile reads the bell's own count - frontend lib/notificationCounts.js.
        # Company-wide (not a "my" metric) - feeds the BI board's cross-module view of Support.
        safe("open_tickets", lambda: db.query(M.TaskTicket).filter(
            M.TaskTicket.status.notin_(["resolved", "closed"])).count())
        # My Open Tickets (Oct 26 2026): open tickets assigned to me, with
        # how many are past SLA and - for a desk member - how many wait for
        # them to assign (my_work.ticket_focus_counts).
        def my_tickets():
            c = my_work.ticket_focus_counts(db, user, (email or "").strip().lower())
            out["my_open_tickets_breached"] = c["breached"]
            out["my_open_tickets_unassigned"] = c["unassigned"]
            return c["mine"]
        safe("my_open_tickets", my_tickets)

        def warranties():
            cutoff = (datetime.now(timezone.utc) + timedelta(days=30)).strftime("%Y-%m-%d")
            today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
            return db.query(M.HardwareAsset).filter(
                M.HardwareAsset.warranty_end != "",
                M.HardwareAsset.warranty_end <= cutoff,
                M.HardwareAsset.warranty_end >= today).count()
        safe("warranties_expiring", warranties)

        def clocked_in():
            # The caller's TEAM on the clock right now, by My Team's own rule
            # (Neil, 12/16/2026) - the number is the list the tile opens. It
            # used to count every company's punches stamped with today's UTC
            # date: people already clocked out were counted whenever their
            # shift crossed that date line (20 shown, 14 really in), and it
            # went back to 0 at 4:00 PM Pacific.
            from routers import my_team
            return my_team.on_the_clock(db, user)
        if team:
            safe("clocked_in_now", clocked_in)
            safe("time_off_pending", lambda: _time_off_pending(db, user, email))
        return out

    out = cache.dashboard_kpis.get_or_load((email, team, today), _compute)
    return {"kpis": out, "at": _now()}


def _time_off_pending(db: Session, user: dict, email: str) -> int:
    """Pending time off this person should review (Pranshu, Sep 25): a Global
    Admin (level 5) sees the whole company's; everyone else only their DIRECT
    reports'. It used to count every pending request company-wide for anyone
    with team widgets, so managers saw other teams' leave."""
    import models as M
    q = db.query(M.TimeOffRequest).filter(M.TimeOffRequest.status == "pending",
                                          func.coalesce(M.TimeOffRequest.approval_stage, "") != "hr")
    if int(user.get("level", 0)) < 5:
        import backup_manager          # direct reports + the people they back up (Oct 13)
        reports = sorted(backup_manager.managed_directly(db, email))
        if not reports:
            return 0
        q = q.filter(func.lower(M.TimeOffRequest.employee_email).in_(reports))
    return q.count()


# ── BI insights (Neil, Sep 14) ──────────────────────────────────────────────
# "From every module take all the data which needs to be in watch of the
# management level" - one company-wide payload (never per-viewer - see
# cache.dashboard_insights) of real per-module numbers, not the personal
# /kpis feed. Each module block is `safe`-guarded independently so one wrong
# query (a bad status string, a renamed column) degrades that one card to
# zeros instead of blanking the whole board - same defensive shape as /kpis.
def _construction_pids(db: Session, scope) -> list:
    """The construction projects a company scope admits (11/03/2026): its
    companies' jobs, and the untagged ones ('') only for an unwalled caller -
    auth.company_ok, the wall routers/construction.py reads."""
    return [p.id for p in db.query(models.ConstructionProject.id, models.ConstructionProject.company_id)
            .filter(models.ConstructionProject.deleted_at == "").all()
            if auth.company_ok(p.company_id or "", scope)]


def _today(db: Session) -> str:
    """The team time zone's date (My Team's rule). The UTC date is already
    tomorrow from late afternoon Pacific, which emptied Clocked In and called
    today's work overdue."""
    from routers import my_team
    return my_team._local_today(db, datetime.now(timezone.utc), None)


def _plus(day: str, days: int) -> str:
    return (datetime.strptime(day, "%Y-%m-%d") + timedelta(days=days)).strftime("%Y-%m-%d")


def _person_ok(company: str, scope) -> bool:
    """Does the company wall admit a PERSON of `company` (auth.person_in_scope's
    rule, for a list already read)?"""
    return auth.company_ok(company or "", scope, shared_when_blank=auth.admits_blank(scope))


def _name_of(e) -> str:
    return (e.display_name or f"{e.first_name or ''} {e.last_name or ''}".strip() or e.work_email or "")


def _people(db: Session, scope, active_only: bool = False) -> list:
    """The People rows inside the wall: id, email, company and name."""
    E = models.NexusEmployee
    q = db.query(E.id, E.work_email, E.company, E.display_name, E.first_name, E.last_name)
    if active_only:
        q = q.filter(E.status == "active")
    return [e for e in q.all() if _person_ok(e.company, scope)]


def _attendance(db: Session, scope) -> tuple:
    """(active people inside the wall {email: name}, who of them is on the
    clock right now) - My Team's own rule (`my_team._open_shifts`: the last
    punch that is not voided, inside the 16-hour guard), so the board, its
    drill-down and Clocked In Now never disagree."""
    from routers import my_team
    people = {e.work_email.lower(): _name_of(e) for e in _people(db, scope, active_only=True) if e.work_email}
    return people, (my_team._open_shifts(db, sorted(people), datetime.now(timezone.utc)) if people else {})


def _leave_waiting(db: Session, scope) -> list:
    """[(name, request)] - every pending time off request inside the wall."""
    T = models.TimeOffRequest
    rows = db.query(T).filter(T.status == "pending").order_by(T.start_date.asc()).all()
    names = {e.work_email.lower(): _name_of(e) for e in _people(db, scope) if e.work_email}
    return [(names.get((r.employee_email or "").lower(), r.employee_email), r) for r in rows
            if scope is None or (r.employee_email or "").lower() in names]


def _docs_expiring(db: Session, scope, today: str, until: str) -> list:
    """[(name, document)] - employee documents expiring today..until, inside the wall."""
    D = models.HrDocument
    rows = db.query(D).filter(D.expires_on != "", D.expires_on >= today, D.expires_on <= until).order_by(D.expires_on).all()
    names = {e.id: _name_of(e) for e in _people(db, scope)}
    return [(names.get(r.employee_id, r.employee_id), r) for r in rows if scope is None or r.employee_id in names]


def _kb_docs(db: Session, user: dict) -> list:
    """(status, owner_email) of every page the caller's wall admits."""
    import kb_access
    return kb_access.wall_rows(db.query(models.KbDocument.status, models.KbDocument.owner_email).all(), user, db)


def _envelopes(db: Session, scope, statuses) -> list:
    """Nexus Sign envelopes in `statuses` inside the wall: the company the
    envelope names, else its sender's."""
    R = models.HrSignRequest
    rows = db.query(R.status, R.completed_at, R.created_by, R.entity_id).filter(R.status.in_(statuses)).all()
    if scope is None:
        return rows
    emp = auth.company_of_email_map(db)
    return [r for r in rows if auth.company_ok(r.entity_id or emp.get((r.created_by or "").lower(), ""), scope)]


def _company_purchases(db: Session, scope):
    """Purchases approved and not received yet (approved or ordered), inside
    the wall. It counted the old purchase_requests table until 01/01/2027,
    which nobody files into."""
    R = models.Requisition
    q = db.query(R).filter(R.status.in_(("manager_approved", "ordered")))
    return q if scope is None else q.filter(R.company_id.in_(scope))


def _open_purchases(db: Session, user: dict):
    """The same for one person's tile: below manager, only their own, as the
    requests list shows them."""
    R = models.Requisition
    q = _company_purchases(db, auth.company_scope(user, db))
    if int(user.get("level") or 0) < 3:
        q = q.filter(func.lower(R.employee_email) == (user.get("email") or "").lower())
    return q


def _assets(db: Session, user: dict, scope) -> dict:
    """{id: asset} the caller may open in Asset Management (private ones and
    their property list, property_links' rules), inside the wall."""
    import property_links as PL
    allowed = PL.asset_scope(db, user)
    return {p.id: p for p in db.query(models.PropertyAsset).all()
            if PL.viewable(p, user) and PL.in_scope(p, allowed) and not (p.payload or {}).get("deleted")
            and (scope is None or auth.company_ok(PL.property_company(db, p), scope))}


def _property_dates(db: Session, props: dict, collection: str, field: str, until: str) -> list:
    """[(date, property name, payload)] - warranties or inspections dated up to
    `until` on the assets in `props`."""
    out = []
    for r in db.query(models.PropertyRecord).filter(models.PropertyRecord.collection == collection).all():
        day = str((r.payload or {}).get(field) or "")[:10]
        if day and day <= until and r.property_id in props:
            out.append((day, props[r.property_id].name or "", r.payload or {}))
    return sorted(out, key=lambda x: (x[0], x[1]))


def _holds(user: dict, db: Session, module_id: str) -> bool:
    """auth.require_module_grant's rule as a question: an Administrator, or a
    grant on the module. Insights opens to every supervisor; what belongs to a
    module they were not given does not come with it."""
    return (int(user.get("level") or 0) >= auth._LEVELS["administrator"]
            or auth._module_level(user["email"], module_id, db) >= auth._MODULE_LEVEL_RANK["viewer"])


def _vault_open(user: dict, db: Session) -> bool:
    """Passwords' own gate (routers/credvault.py): the grant, never under Act
    As, never an outside guest."""
    return not user.get("acting_as") and not user.get("external") and _holds(user, db, "credvault")


def _logins(db: Session, scope) -> list:
    """Company logins inside the wall, which follows a login's owner."""
    V = models.VaultCredential
    rows = db.query(V.id, V.name, V.owner_email, V.strength, V.rotated_at, V.rotation_max).filter(V.deleted_at == "").all()
    if scope is None:
        return rows
    emp = auth.company_of_email_map(db)
    return [c for c in rows if auth.company_ok(emp.get((c.owner_email or "").lower(), ""), scope)]


def _days_since_rotation(c) -> int | None:
    """Days since a login was last rotated, when that is past its limit; else None."""
    try:
        rotated = datetime.fromisoformat((c.rotated_at or "").replace("Z", "+00:00"))
    except ValueError:
        return None
    if rotated.tzinfo is None:
        rotated = rotated.replace(tzinfo=timezone.utc)
    days = (datetime.now(timezone.utc) - rotated).days
    return days if days > (c.rotation_max or 90) else None


def _share_requests(db: Session, scope, logins: list) -> list:
    rows = db.query(models.VaultShareRequest).filter(models.VaultShareRequest.status == "pending").all()
    ids = {c.id for c in logins}
    return rows if scope is None else [r for r in rows if r.cred_id in ids]


def _accounting_reach(user: dict, db: Session):
    """The entity codes this caller may read in Accounting (None = all), or
    an empty set when Accounting is not theirs - routers/accounting.entity_scope."""
    from routers.accounting import allowed_entities
    return allowed_entities(user, db) if _holds(user, db, "accounting") else set()


def _safe_insight(modules: list, mod_id: str, label: str, nav: str, fn):
    try:
        block = fn()
    except Exception as e:
        print(f"[dashboards] insight module {mod_id} failed: {type(e).__name__}: {e}")
        block = {"stats": [], "breakdown": []}
    modules.append({"id": mod_id, "label": label, "nav": nav, **block})


@router.get("/insights")
def insights(user: dict = Depends(auth.require_level_or_module(2, "bi", "viewer")), db: Session = Depends(get_db)):
    # Supervisor+ by tier OR a `bi` grant - what App.jsx opens Insights for (11/12/2026)
    M = models
    today = _today(db)
    week_ago, week_ahead = _plus(today, -7), _plus(today, 7)
    month_ahead, ninety_ahead = _plus(today, 30), _plus(today, 90)
    month_start = today[:8] + "01"
    # Multi-company tenant wall (see auth.company_scope): None = unrestricted
    # (walls off, or a Global Admin), else the exact set of HrEntity ids this
    # caller may see. Every block below that reads a company_id-bearing table
    # must apply this the same way its own module's real list endpoint does,
    # or the BI number and that module's own screen disagree (see the Tasks
    # fix, Sep 14 - it queried Task rows with no wall and no subtask/section
    # exclusion, which both inflated its counts past the real ones).
    _cscope = auth.company_scope(user, db)
    _tscope = ticket_roles.company_scope(user, db)   # the Tickets desk's own wall

    def _compute() -> dict:
        modules: list = []

        def tasks_block():
            # Must match the Tasks module's own Reporting tab exactly (see
            # frontend/src/tasks/lib.js topLevel()/taskStats()) or the two
            # screens disagree: a subtask/section is not a task for counting
            # purposes (topLevel excludes parent_task_id set and type
            # 'section'), and the company wall applies here too - the
            # Reporting tab gets it for free because /tasks/delta already
            # walls the rows before they reach the client. Counting raw
            # Task rows without either massively over-counted "Open" (every
            # subtask row added to the total) and over-counted "Overdue"
            # by the same mechanism, plus whatever cross-company rows the
            # wall would have excluded.
            from routers.task_util import wall_tasks
            rows = wall_tasks(db, user, db.query(M.Task).filter(
                M.Task.deleted_at == "", M.Task.type != "section", M.Task.parent_task_id == "").all())
            overdue = sum(1 for t in rows if not t.completed and t.due_on and t.due_on < today)
            upcoming = sum(1 for t in rows if not t.completed and t.due_on and today <= t.due_on <= week_ahead)
            completed_7d = sum(1 for t in rows if t.completed and t.completed_at >= week_ago)
            open_total = sum(1 for t in rows if not t.completed)
            on_track = max(0, open_total - overdue)
            return {
                "stats": [
                    {"key": "overdue", "label": "Overdue", "value": overdue, "tone": "critical"},
                    {"key": "upcoming", "label": "Due This Week", "value": upcoming, "tone": "warning"},
                    {"key": "completed_7d", "label": "Completed (7d)", "value": completed_7d, "tone": "good"},
                    {"key": "open_total", "label": "Open", "value": open_total, "tone": "neutral"},
                ],
                "breakdown": [
                    {"label": "On Track", "value": on_track, "tone": "neutral"},
                    {"label": "Overdue", "value": overdue, "tone": "critical"},
                    {"label": "Completed (7d)", "value": completed_7d, "tone": "good"},
                ],
            }
        _safe_insight(modules, "tasks", "Tasks", "tasks", tasks_block)

        def attendance_block():
            people, on_now = _attendance(db, _cscope)
            on_break = sum(1 for o in on_now.values() if o["onBreak"])
            clocked_in = len(on_now)
            working = clocked_in - on_break
            not_clocked_in = len(people) - clocked_in
            # 7-day trend: distinct employees with an in-punch each day - a
            # real line, not a single snapshot. Small table, cheap to scan.
            day_list = [_plus(today, -i) for i in range(6, -1, -1)]
            week_rows = db.query(M.TimePunch.local_date, M.TimePunch.employee_email).filter(
                M.TimePunch.local_date >= day_list[0], M.TimePunch.kind == "in", M.TimePunch.voided == 0).all()
            by_day: dict[str, set] = {}
            for d, email in week_rows:
                if (email or "").lower() in people:
                    by_day.setdefault(d, set()).add(email.lower())
            trend = [{"label": d[5:], "value": len(by_day.get(d, ()))} for d in day_list]
            return {
                "stats": [
                    {"key": "clocked_in", "label": "Clocked In", "value": clocked_in, "tone": "good"},
                    {"key": "on_break", "label": "On Break", "value": on_break, "tone": "warning"},
                    {"key": "not_clocked_in", "label": "Not Clocked In", "value": not_clocked_in, "tone": "neutral"},
                ],
                "breakdown": [
                    {"label": "Working", "value": working, "tone": "good"},
                    {"label": "On Break", "value": on_break, "tone": "warning"},
                    {"label": "Not Clocked In", "value": not_clocked_in, "tone": "neutral"},
                ],
                "trend": trend,
            }
        _safe_insight(modules, "attendance", "Time & Attendance", "employee-tracking", attendance_block)

        def tickets_block():
            live = db.query(M.TaskTicket)
            if _tscope is not None:
                live = live.filter(M.TaskTicket.company_id.in_(_tscope))
            closed_states = ["resolved", "closed"]
            open_q = live.filter(M.TaskTicket.status.notin_(closed_states))
            open_count = open_q.count()
            closed = live.filter(M.TaskTicket.status == "closed").count()
            resolved = live.filter(M.TaskTicket.status == "resolved").count()
            unassigned = open_q.filter(M.TaskTicket.assignee_email == "").count()
            # Mirrors _sla_breached in routers/tickets.py (ticket_sla.breached):
            # the clock is running and the deadline has passed - to the minute.
            import ticket_sla
            sla_breached = live.filter(ticket_sla.breached_filter(ticket_sla.iso(ticket_sla.utcnow()))).count()
            waiting = live.filter(M.TaskTicket.status.in_(["waiting_user", "waiting_vendor", "on_hold"])).count()
            active_open = max(0, open_count - waiting)
            return {
                "stats": [
                    {"key": "open", "label": "Open", "value": open_count, "tone": "warning"},
                    {"key": "unassigned", "label": "Unassigned", "value": unassigned, "tone": "critical"},
                    {"key": "sla_breached", "label": "SLA Breached", "value": sla_breached, "tone": "critical"},
                    {"key": "resolved", "label": "Resolved", "value": resolved, "tone": "good"},
                    {"key": "closed", "label": "Closed", "value": closed, "tone": "neutral"},
                ],
                "breakdown": [
                    {"label": "Active", "value": active_open, "tone": "warning"},
                    {"label": "Waiting", "value": waiting, "tone": "neutral"},
                    {"label": "Resolved", "value": resolved, "tone": "good"},
                    {"label": "Closed", "value": closed, "tone": "neutral"},
                ],
            }
        _safe_insight(modules, "tickets", "Tickets", "tickets", tickets_block)

        def kb_block():
            by_status = Counter(d.status for d in _kb_docs(db, user))
            draft, in_review, changes = by_status["draft"], by_status["in_review"], by_status["changes_requested"]
            approved, archived = by_status["approved"], by_status["archived"]
            return {
                "stats": [
                    {"key": "pending_review", "label": "Pending Review", "value": in_review, "tone": "warning"},
                    {"key": "changes_requested", "label": "Changes Requested", "value": changes, "tone": "critical"},
                    {"key": "published", "label": "Published", "value": approved, "tone": "good"},
                    {"key": "draft", "label": "In Draft", "value": draft, "tone": "neutral"},
                ],
                "breakdown": [
                    {"label": "Draft", "value": draft, "tone": "neutral"},
                    {"label": "Pending Review", "value": in_review + changes, "tone": "warning"},
                    {"label": "Published", "value": approved, "tone": "good"},
                    {"label": "Archived", "value": archived, "tone": "neutral"},
                ],
            }
        _safe_insight(modules, "knowledge_base", "Knowledge Base", "sop", kb_block)

        def ops_block():
            req_q = db.query(M.Requisition).filter(M.Requisition.status == "pending_manager")
            if _cscope is not None:
                req_q = req_q.filter(M.Requisition.company_id.in_(_cscope))
            return {
                "stats": [
                    {"key": "pending_requisitions", "label": "Requisitions to Approve", "value": req_q.count(), "tone": "warning"},
                    {"key": "open_purchases", "label": "Open Purchases", "value": _company_purchases(db, _cscope).count(), "tone": "neutral"},
                    {"key": "pending_inventory", "label": "Inventory Requests", "value": _inventory_pending(db, user).count(), "tone": "warning"},
                ],
                "breakdown": [],
            }
        _safe_insight(modules, "operations", "Item Management", "inventory", ops_block)

        def documents_block():
            docs = db.query(M.Document.status, M.Document.owner_email).all()
            if _cscope is not None:      # a document is its owner's company's (routers/documents.py)
                emp = auth.company_of_email_map(db)
                docs = [d for d in docs if auth.company_ok(emp.get((d.owner_email or "").lower(), ""), _cscope)]
            by_status = Counter(d.status for d in docs)
            draft, final, archived = by_status["draft"], by_status["final"], by_status["archived"]
            # declined/voided/expired all mean "this envelope needs a human to
            # act" - resend, chase a party, or clean it up - so they're grouped
            # for the management view rather than split three ways.
            sign = _envelopes(db, _cscope, ("pending", "completed", "declined", "voided", "expired"))
            pending_sig = sum(1 for r in sign if r.status == "pending")
            completed_7d = sum(1 for r in sign if r.status == "completed" and (r.completed_at or "") >= week_ago)
            needs_attention = sum(1 for r in sign if r.status in ("declined", "voided", "expired"))
            return {
                "stats": [
                    {"key": "pending_signatures", "label": "Pending Signatures", "value": pending_sig, "tone": "warning"},
                    {"key": "signed_7d", "label": "Signed (7d)", "value": completed_7d, "tone": "good"},
                    {"key": "needs_attention", "label": "Declined / Expired", "value": needs_attention, "tone": "critical"},
                    {"key": "total_documents", "label": "Documents", "value": draft + final + archived, "tone": "neutral"},
                ],
                "breakdown": [
                    {"label": "Draft", "value": draft, "tone": "neutral"},
                    {"label": "Final", "value": final, "tone": "good"},
                    {"label": "Archived", "value": archived, "tone": "neutral"},
                ],
            }
        _safe_insight(modules, "documents", "Documents", "documents", documents_block)

        def forms_block():
            # Forms & Checklists (Neil, 11/02/2026): how many entries came in
            # this week and how many a reviewer marked Needs Follow-Up and
            # nobody has closed - counts and form titles only, never an
            # answer value (an entry's answers are the reviewer's business).
            # The company wall applies as the Tickets block applies it.
            q = db.query(M.DocFormEntry).filter(M.DocFormEntry.deleted_at == "")
            if _cscope is not None:
                q = q.filter(M.DocFormEntry.company.in_(_cscope))
            week = q.filter(M.DocFormEntry.submitted_at >= week_ago)
            entries_7d = week.count()
            follow_up_open = q.filter(M.DocFormEntry.status == "follow_up").count()
            by_template: dict[str, int] = {}
            for title, in week.with_entities(M.DocFormEntry.title).all():
                key = title or "Untitled Form"
                by_template[key] = by_template.get(key, 0) + 1
            top = sorted(by_template.items(), key=lambda kv: (-kv[1], kv[0]))[:6]
            return {
                "stats": [
                    {"key": "entries_7d", "label": "Entries (7d)", "value": entries_7d, "tone": "neutral"},
                    # warning only while there is something to follow up, so a
                    # quiet week never lights Needs Attention
                    {"key": "follow_up_open", "label": "Needs Follow-Up", "value": follow_up_open,
                     "tone": "warning" if follow_up_open > 0 else "neutral"},
                ],
                "breakdown": [{"label": title, "value": n, "tone": "neutral"} for title, n in top],
            }
        _safe_insight(modules, "forms", "Forms", "documents", forms_block)

        def it_block():
            hw = db.query(M.HardwareAsset)
            hw_unassigned = hw.filter(M.HardwareAsset.assigned_to == "Unassigned").count()
            warranties_expiring = hw.filter(
                M.HardwareAsset.warranty_end != "", M.HardwareAsset.warranty_end >= today,
                M.HardwareAsset.warranty_end <= month_ahead).count()
            return {
                "stats": [
                    {"key": "warranties_expiring", "label": "Warranties Expiring (30d)", "value": warranties_expiring, "tone": "warning"},
                    {"key": "hw_unassigned", "label": "Unassigned Hardware", "value": hw_unassigned, "tone": "neutral"},
                ],
                "breakdown": [],
            }
        # A hardware record names no company, so behind a wall it is nobody's
        # (auth.company_ok: an untagged record is the unwalled caller's).
        if _cscope is None:
            _safe_insight(modules, "it", "IT", "it", it_block)

        def construction_block():
            # Company walls (11/03/2026): only the caller's companies' jobs
            # (ConstructionProject.company_id; '' only for an unwalled caller).
            pids = _construction_pids(db, _cscope)
            proj = db.query(M.ConstructionProject).filter(M.ConstructionProject.deleted_at == "",
                                                          M.ConstructionProject.id.in_(pids or [""]))
            active = proj.filter(M.ConstructionProject.status == "active").count()
            on_hold = proj.filter(M.ConstructionProject.status == "on_hold").count()
            logs_pending = db.query(M.ConstructionDailyLog).filter(
                M.ConstructionDailyLog.status.in_(["submitted", "processed"]), M.ConstructionDailyLog.deleted_at == "",
                M.ConstructionDailyLog.project_id.in_(pids or [""])).count()
            overdue_rfis = db.query(M.ConstructionRfi).filter(
                M.ConstructionRfi.status == "open", M.ConstructionRfi.due_on != "", M.ConstructionRfi.due_on < today,
                M.ConstructionRfi.deleted_at == "", M.ConstructionRfi.project_id.in_(pids or [""])).count()
            pending_submittals = db.query(M.ConstructionSubmittal).filter(
                M.ConstructionSubmittal.status.in_(["pending", "submitted"]), M.ConstructionSubmittal.deleted_at == "",
                M.ConstructionSubmittal.project_id.in_(pids or [""])).count()
            # One source (Neil, 11/03/2026): the jobs' task-project milestones
            # past due or due within a week - construction_tasks.risky_milestones.
            import construction_tasks
            at_risk_milestones = len(construction_tasks.risky_milestones(
                db, proj.filter(M.ConstructionProject.status.in_(["active", "on_hold"])).all()))
            return {
                "stats": [
                    {"key": "active_projects", "label": "Active Projects", "value": active, "tone": "good"},
                    {"key": "logs_pending", "label": "Logs Pending Review", "value": logs_pending, "tone": "warning"},
                    {"key": "overdue_rfis", "label": "Overdue RFIs", "value": overdue_rfis, "tone": "critical"},
                    {"key": "pending_submittals", "label": "Pending Submittals", "value": pending_submittals, "tone": "warning"},
                    {"key": "at_risk_milestones", "label": "At-Risk Milestones", "value": at_risk_milestones, "tone": "critical"},
                ],
                "breakdown": [
                    {"label": "Active", "value": active, "tone": "good"},
                    {"label": "On Hold", "value": on_hold, "tone": "warning"},
                ],
            }
        _safe_insight(modules, "construction", "Construction", "ops", construction_block)

        def people_block():
            headcount = len(_people(db, _cscope, active_only=True))
            pipeline = db.query(M.HrCandidate).filter(M.HrCandidate.stage.notin_(["hired", "rejected"]))
            if _cscope is not None:
                pipeline = pipeline.filter(M.HrCandidate.company.in_(_cscope))
            open_candidates = pipeline.count()
            interviews_7d = pipeline.filter(
                M.HrCandidate.interview_at != "", M.HrCandidate.interview_at >= today,
                M.HrCandidate.interview_at <= week_ahead + "T23:59:59").count()
            # Time Off is where leave is requested (Oct 27 2026 - the legacy
            # HR Leave table takes no new requests): every pending request,
            # either approval level.
            leave_pending = len(_leave_waiting(db, _cscope))
            docs_expiring = len(_docs_expiring(db, _cscope, today, month_ahead))
            # Current pipeline distribution by stage (not a cumulative "ever
            # reached" funnel - HrCandidate only tracks a candidate's CURRENT
            # stage, not history - but the current headcount at each stage,
            # in order, is exactly the shape a funnel visual is for).
            stage_order = [("applied", "Applied"), ("screening", "Screening"),
                           ("interview", "Interview"), ("offer", "Offer"), ("hired", "Hired")]
            stage_counts = {s: 0 for s, _ in stage_order}
            stage_q = db.query(M.HrCandidate.stage).filter(M.HrCandidate.stage != "rejected")
            if _cscope is not None:
                stage_q = stage_q.filter(M.HrCandidate.company.in_(_cscope))
            for (stage,) in stage_q.all():
                if stage in stage_counts:
                    stage_counts[stage] += 1
            funnel = [{"label": label, "value": stage_counts[s]} for s, label in stage_order]
            return {
                "stats": [
                    {"key": "headcount", "label": "Active Headcount", "value": headcount, "tone": "neutral"},
                    {"key": "open_candidates", "label": "In Hiring Pipeline", "value": open_candidates, "tone": "warning"},
                    {"key": "interviews_7d", "label": "Interviews This Week", "value": interviews_7d, "tone": "neutral"},
                    {"key": "leave_pending", "label": "Leave to Approve", "value": leave_pending, "tone": "warning"},
                    {"key": "docs_expiring", "label": "Employee Docs Expiring (30d)", "value": docs_expiring, "tone": "critical"},
                ],
                "breakdown": [],
                "funnel": funnel,
            }
        _safe_insight(modules, "people", "People", "hr", people_block)

        return {"modules": modules}

    def asset_block():
        from routers.maintenance import rollup_rows
        pm = rollup_rows(db, user)
        props = _assets(db, user, _cscope)
        # Warranties/inspections live as generic {collection, payload} rows
        # (see routers/property_assets.py) - same date fields and windows
        # scan_reminders() already uses for the bell.
        return {
            "stats": [
                {"key": "total_properties", "label": "Properties", "value": sum(1 for p in props.values() if not p.parent_id), "tone": "neutral"},
                {"key": "warranties_expiring", "label": "Warranties Expiring (90d)", "value": len(_property_dates(db, props, "warranties", "expiration", ninety_ahead)), "tone": "warning"},
                {"key": "inspections_due", "label": "Inspections Due (30d)", "value": len(_property_dates(db, props, "inspections", "nextDue", month_ahead)), "tone": "critical"},
                # Preventive maintenance (11/03/2026): overdue preventive
                # tickets, walled - the roll-up the Tickets desk reads.
                {"key": "pm_overdue", "label": "Preventive Overdue", "value": pm["overdue"], "tone": "critical"},
            ],
            "breakdown": [],
        }

    def vault_block():
        logins = _logins(db, _cscope)
        return {
            "stats": [
                # No "breached" count (Oct 14 2026): nothing ever set that flag.
                {"key": "weak", "label": "Weak Credentials", "value": sum(1 for c in logins if c.strength == "weak"), "tone": "warning"},
                {"key": "rotation_overdue", "label": "Rotation Overdue", "value": sum(1 for c in logins if _days_since_rotation(c) is not None), "tone": "warning"},
                {"key": "pending_shares", "label": "Pending Share Requests", "value": len(_share_requests(db, _cscope, logins)), "tone": "neutral"},
                {"key": "total", "label": "Total Credentials", "value": len(logins), "tone": "neutral"},
            ],
            "breakdown": [],
        }

    def accounting_block():
        # Nexus has no ledger of its own - Accounting proxies read-only
        # reports from the real accounting app (see routers/accounting.py).
        # Calling the same sync helper directly is safe here: this whole
        # endpoint is a sync `def`, so FastAPI already runs it in a
        # worker thread, not on the event loop (see CLAUDE.md's blocking-
        # I/O rule). Degrades to an empty card (via _safe_insight) if the
        # service isn't configured or isn't reachable - never fabricated.
        # A person limited to some entities gets those entities' figures, asked
        # for the way the Reports routes ask (accounting._limit).
        from routers.accounting import _acct_get_sync
        codes = sorted(books) if books is not None else [None]
        cash = sum((_acct_get_sync("/api/internal/reports/cash-position", {"asof": today, "location": c}).get("total") or 0) for c in codes)
        pnl = _acct_get_sync("/api/internal/reports/pnl", {
            "from": month_start, "to": today, "location": codes[0] if len(codes) == 1 else None,
            **({"locations": ",".join(codes)} if len(codes) > 1 else {})})
        totals = pnl.get("totals") or {}
        net_income = totals.get("net_income", 0) or 0
        return {
            "stats": [
                {"key": "cash_on_hand", "label": "Cash on Hand", "value": f"${cash:z,.0f}", "tone": "good"},
                {"key": "net_income_mtd", "label": "Net Income (MTD)", "value": f"${net_income:z,.0f}", "tone": "good" if net_income >= 0 else "critical"},
                {"key": "gross_profit_mtd", "label": "Gross Profit (MTD)", "value": f"${totals.get('gross_profit', 0):z,.0f}", "tone": "neutral"},
            ],
            "breakdown": [],
        }

    def _own(key: tuple, mod_id: str, label: str, nav: str, fn) -> list:
        def load() -> dict:
            one: list = []
            _safe_insight(one, mod_id, label, nav, fn)
            return {"modules": one}
        return cache.dashboard_insights.get_or_load(key, load)["modules"]

    # Keyed on the viewer's company wall (11/03/2026): every walled block
    # (tasks, tickets, requisitions, inventory, forms, construction) reads
    # auth.company_scope, so viewers with the same scope share one entry and a
    # viewer in another company never gets the first loader's numbers.
    # Tickets have a wall of their own (an Administrator passes it).
    # What depends on more than the wall is NEVER in that shared entry
    # (01/01/2027): the assets a person may open are their own, and the
    # Accounting and Passwords blocks are built only for a caller those
    # modules admit, keyed on what each of them may read.
    wall = auth.scope_key(_cscope)
    modules = list(cache.dashboard_insights.get_or_load((wall, auth.scope_key(_tscope), today), _compute)["modules"])
    modules += _own(("assets", wall, user["email"].lower(), user.get("level"), today),
                    "asset_management", "Asset Management", "property-asset", asset_block)
    if _vault_open(user, db):
        modules += _own(("vault", wall), "credential_vault", "Credential Vault", "credvault", vault_block)
    books = _accounting_reach(user, db)
    if books is None or books:
        modules += _own(("accounting", "all" if books is None else ",".join(sorted(books)), today),
                        "accounting", "Accounting", "accounting", accounting_block)
    modules.sort(key=lambda m: _BOARD_ORDER.index(m["id"]))
    # `drill`: whether /insights/drilldown below can answer "of what?" for
    # this count. The board (dashboard/BiInsights.jsx) only offers a
    # breakdown where one exists instead of a 404 after the click.
    return {"modules": [{**m, "stats": [{**s, "drill": s["key"] in DRILLABLE.get(m["id"], ())} for s in m["stats"]]}
                        for m in modules
                        if m["stats"] or m["breakdown"] or m.get("table") or m.get("trend") or m.get("funnel")],
            "at": _now()}


# The cards' order on the board.
_BOARD_ORDER = ("tasks", "attendance", "tickets", "knowledge_base", "operations", "documents", "forms", "it",
                "construction", "asset_management", "people", "credential_vault", "accounting")


# ── BI drill-down (Pranshu, Sep 14) ─────────────────────────────────────────
# "If I click Open, it should show me which employee has how many open
# tasks... implement in each [module] but with different logic - think which
# logic suits which module." A metric on the board is a COUNT; this answers
# "of what" - and "of what" is genuinely different per metric:
#   - "by_person": a workload question (who's carrying this?) - grouped
#     counts, e.g. open tasks/tickets per assignee, KB docs stuck per owner.
#   - "list": a status question (which records, specifically?) - there is no
#     meaningful "who" for a down website or an expiring warranty, so this
#     returns the affected records themselves (name + one relevant detail),
#     not a person tally.
# Listed here deliberately rather than derived generically: each entry knows
# exactly which rows match that metric (mirroring the SAME predicate
# `insights()` above used to compute the count) and which field it groups or
# lists by. Duplicating that predicate per metric is cheaper to keep honest
# than a shared helper both endpoints would have to agree on forever.
# Every (module, metric) the dispatch in insights_drilldown handles - keep
# the two in step: a metric listed here but not handled below 404s on click,
# one handled but not listed is offered nowhere.
DRILLABLE = {
    "tasks": {"overdue", "upcoming", "completed_7d", "open_total"},
    "tickets": {"open", "unassigned", "sla_breached", "resolved", "closed"},
    "attendance": {"clocked_in", "on_break", "not_clocked_in"},
    "knowledge_base": {"pending_review", "changes_requested", "draft"},
    "operations": {"pending_requisitions", "open_purchases", "pending_inventory"},
    "documents": {"pending_signatures", "needs_attention", "signed_7d"},
    "forms": {"entries_7d", "follow_up_open"},
    "it": {"warranties_expiring", "hw_unassigned"},
    "construction": {"logs_pending", "overdue_rfis", "pending_submittals", "at_risk_milestones"},
    "asset_management": {"warranties_expiring", "inspections_due", "pm_overdue"},
    "people": {"open_candidates", "interviews_7d", "leave_pending", "docs_expiring"},
    "credential_vault": {"weak", "rotation_overdue", "pending_shares"},
}


def _inventory_pending(db: Session, user: dict):
    """Checkout requests waiting for approval, inside the caller's company
    wall - the Item Management rule (routers.items.walled_item_rows), so
    the Insights count, its drill-down and the Approvals badge agree."""
    from routers.items import walled_item_rows
    q = db.query(models.ItemCheckout).filter(models.ItemCheckout.status == "pending")
    return walled_item_rows(q, models.ItemCheckout, db, user)


def _by_person(db, emails: list, title: str) -> dict:
    names = {(e.work_email or "").lower(): (e.display_name or e.work_email)
             for e in db.query(models.NexusEmployee.work_email, models.NexusEmployee.display_name).all()}
    counts: dict[str, int] = {}
    for e in emails:
        k = (e or "").strip().lower() or "(none)"
        counts[k] = counts.get(k, 0) + 1
    rows = [{"label": names.get(k, k) if k != "(none)" else "Unassigned", "value": v} for k, v in counts.items()]
    rows.sort(key=lambda r: -r["value"])
    return {"kind": "by_person", "title": title, "rows": rows[:25], "total": sum(r["value"] for r in rows)}


def _list(items: list, title: str) -> dict:
    """items: [(label, detail)] - already sorted by the caller (e.g. soonest
    due date first); truncated here so nobody ships an unbounded payload."""
    rows = [{"label": label, "detail": detail} for label, detail in items[:25]]
    return {"kind": "list", "title": title, "rows": rows, "total": len(items)}


@router.get("/insights/drilldown")
def insights_drilldown(module: str, metric: str, user: dict = Depends(auth.require_level_or_module(2, "bi", "viewer")),
                       db: Session = Depends(get_db)):
    M = models
    today = _today(db)
    week_ago, week_ahead = _plus(today, -7), _plus(today, 7)
    month_ahead, ninety_ahead = _plus(today, 30), _plus(today, 90)
    _cscope = auth.company_scope(user, db)

    if module == "tasks":
        from routers.task_util import wall_tasks, task_assignees
        rows = wall_tasks(db, user, db.query(M.Task).filter(
            M.Task.deleted_at == "", M.Task.type != "section", M.Task.parent_task_id == "").all())
        pred = {
            "overdue": lambda t: not t.completed and t.due_on and t.due_on < today,
            "upcoming": lambda t: not t.completed and t.due_on and today <= t.due_on <= week_ahead,
            "completed_7d": lambda t: t.completed and t.completed_at >= week_ago,
            "open_total": lambda t: not t.completed,
        }.get(metric)
        titles = {"overdue": "Overdue Tasks by Employee", "upcoming": "Tasks Due This Week by Employee",
                  "completed_7d": "Tasks Completed (7d) by Employee", "open_total": "Open Tasks by Employee"}
        if not pred:
            raise HTTPException(404, "No breakdown for this metric")
        emails = [e for t in rows if pred(t) for e in (task_assignees(t) or [""])]
        return _by_person(db, emails, titles[metric])

    if module == "tickets":
        import ticket_sla as _ticket_sla
        q = db.query(M.TaskTicket)
        _tscope = ticket_roles.company_scope(user, db)
        if _tscope is not None:
            q = q.filter(M.TaskTicket.company_id.in_(_tscope))
        closed_states = ("resolved", "closed")
        pred = {
            "open": lambda t: t.status not in closed_states,
            "sla_breached": lambda t: _ticket_sla.breached(t),
            "resolved": lambda t: t.status == "resolved",
            "closed": lambda t: t.status == "closed",
            "unassigned": lambda t: t.status not in closed_states and not t.assignee_email,
        }.get(metric)
        if not pred:
            raise HTTPException(404, "No breakdown for this metric")
        field = "requester_email" if metric == "unassigned" else "assignee_email"
        emails = [getattr(t, field, "") for t in q.all() if pred(t)]
        ticket_titles = {"open": "Open Tickets by Assignee", "sla_breached": "SLA-Breached Tickets by Assignee",
                         "resolved": "Resolved Tickets by Assignee", "closed": "Closed Tickets by Assignee",
                         "unassigned": "Unassigned Tickets by Requester"}
        title = ticket_titles[metric]
        return _by_person(db, emails, title)

    if module == "attendance":
        people, on_now = _attendance(db, _cscope)
        if metric == "clocked_in":
            emails = list(on_now)
        elif metric == "on_break":
            emails = [e for e, o in on_now.items() if o["onBreak"]]
        elif metric == "not_clocked_in":
            emails = [e for e in people if e not in on_now]
        else:
            raise HTTPException(404, "No breakdown for this metric")
        items = sorted(((people[e], "") for e in emails), key=lambda r: r[0])
        return _list(items, f"Who's {metric.replace('_', ' ').title()}")

    if module == "knowledge_base":
        status_map = {"pending_review": "in_review", "changes_requested": "changes_requested", "draft": "draft"}
        if metric not in status_map:
            raise HTTPException(404, "No breakdown for this metric")
        emails = [r.owner_email for r in _kb_docs(db, user) if r.status == status_map[metric]]
        return _by_person(db, emails, f"{metric.replace('_', ' ').title()} by Owner")

    if module == "operations":
        if metric == "pending_requisitions":
            q = db.query(M.Requisition).filter(M.Requisition.status == "pending_manager")
            if _cscope is not None:
                q = q.filter(M.Requisition.company_id.in_(_cscope))
            return _by_person(db, [r.employee_email for r in q.all()], "Requisitions to Approve by Employee")
        if metric == "open_purchases":
            rows = _company_purchases(db, _cscope).all()
            return _by_person(db, [r.employee_email for r in rows], "Open Purchases by Employee")
        if metric == "pending_inventory":
            rows = _inventory_pending(db, user).all()
            return _by_person(db, [r.requested_by_email for r in rows], "Inventory Requests by Employee")
        raise HTTPException(404, "No breakdown for this metric")

    if module == "documents":
        if metric in ("pending_signatures", "needs_attention", "signed_7d"):
            status_sets = {"pending_signatures": ("pending",), "needs_attention": ("declined", "voided", "expired"), "signed_7d": ("completed",)}
            rows = _envelopes(db, _cscope, status_sets[metric])
            if metric == "signed_7d":
                rows = [r for r in rows if (r.completed_at or "") >= week_ago]
            doc_titles = {"pending_signatures": "Pending Signatures by Sender", "needs_attention": "Declined / Expired by Sender", "signed_7d": "Signed (7d) by Sender"}
            return _by_person(db, [r.created_by for r in rows], doc_titles[metric])
        raise HTTPException(404, "No breakdown for this metric")

    if module == "forms":
        # Forms & Checklists (Neil, 11/02/2026) - the same predicates as
        # forms_block above; titles, people, sites and dates, never answers.
        q = db.query(M.DocFormEntry).filter(M.DocFormEntry.deleted_at == "")
        if _cscope is not None:
            q = q.filter(M.DocFormEntry.company.in_(_cscope))
        if metric == "follow_up_open":
            rows = q.filter(M.DocFormEntry.status == "follow_up").order_by(M.DocFormEntry.submitted_at.asc()).all()
            names = {(e.work_email or "").lower(): (e.display_name or f"{e.first_name or ''} {e.last_name or ''}".strip() or e.work_email)
                     for e in db.query(M.NexusEmployee).filter(
                         func.lower(M.NexusEmployee.work_email).in_({(r.submitted_by or "").lower() for r in rows} or {""})).all()}
            sites = {s.id: s.name for s in db.query(M.HrWorkSite).filter(
                M.HrWorkSite.id.in_({r.work_site_id for r in rows if r.work_site_id} or {""})).all()}
            items = [(r.title or "Untitled Form",
                      " · ".join(p for p in (names.get((r.submitted_by or "").lower(), r.submitted_by or ""),
                                             sites.get(r.work_site_id or "", ""), _us((r.submitted_at or "")[:10])) if p))
                     for r in rows]
            return _list(items, "Needs Follow-Up")
        if metric == "entries_7d":
            counts: dict[str, int] = {}
            for title, in q.filter(M.DocFormEntry.submitted_at >= week_ago).with_entities(M.DocFormEntry.title).all():
                key = title or "Untitled Form"
                counts[key] = counts.get(key, 0) + 1
            rows = [{"label": t, "value": n} for t, n in sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))]
            return {"kind": "by_person", "title": "Entries (7d) by Form", "rows": rows[:25], "total": sum(counts.values())}
        raise HTTPException(404, "No breakdown for this metric")

    if module == "it" and _cscope is None:
        if metric == "warranties_expiring":
            rows = db.query(M.HardwareAsset).filter(
                M.HardwareAsset.warranty_end != "", M.HardwareAsset.warranty_end >= today,
                M.HardwareAsset.warranty_end <= month_ahead).order_by(M.HardwareAsset.warranty_end).all()
            items = [(r.name, f"{r.assigned_to or 'Unassigned'} · {_us(r.warranty_end)}") for r in rows]
            return _list(items, "Hardware Warranties Expiring")
        if metric == "hw_unassigned":
            rows = db.query(M.HardwareAsset).filter(M.HardwareAsset.assigned_to == "Unassigned").all()
            items = sorted(((r.name, r.category) for r in rows), key=lambda r: r[0])
            return _list(items, "Unassigned Hardware")
        raise HTTPException(404, "No breakdown for this metric")

    if module == "construction":
        pids = _construction_pids(db, _cscope) or [""]
        if metric == "logs_pending":
            rows = db.query(M.ConstructionDailyLog).filter(M.ConstructionDailyLog.status.in_(["submitted", "processed"]), M.ConstructionDailyLog.deleted_at == "",
                                                           M.ConstructionDailyLog.project_id.in_(pids)).all()
            return _by_person(db, [r.author_email for r in rows], "Logs Pending Review by Author")
        projects = {p.id: p.name for p in db.query(M.ConstructionProject.id, M.ConstructionProject.name).all()}
        if metric == "overdue_rfis":
            rows = db.query(M.ConstructionRfi).filter(M.ConstructionRfi.status == "open", M.ConstructionRfi.due_on != "", M.ConstructionRfi.due_on < today,
                                                      M.ConstructionRfi.deleted_at == "", M.ConstructionRfi.project_id.in_(pids)).order_by(M.ConstructionRfi.due_on).all()
            items = [(r.subject or r.number, f"{projects.get(r.project_id, '')} · due {_us(r.due_on)}") for r in rows]
            return _list(items, "Overdue RFIs")
        if metric == "pending_submittals":
            rows = db.query(M.ConstructionSubmittal).filter(M.ConstructionSubmittal.status.in_(["pending", "submitted"]), M.ConstructionSubmittal.deleted_at == "",
                                                            M.ConstructionSubmittal.project_id.in_(pids)).all()
            items = [(r.title or r.number, projects.get(r.project_id, '')) for r in rows]
            return _list(items, "Pending Submittals")
        if metric == "at_risk_milestones":
            import construction_tasks
            jobs = db.query(M.ConstructionProject).filter(M.ConstructionProject.id.in_(pids or [""]),
                                                          M.ConstructionProject.deleted_at == "",
                                                          M.ConstructionProject.status.in_(["active", "on_hold"])).all()
            words = {"missed": "Missed", "at_risk": "At Risk"}
            items = [(t.title or "Milestone", f"{job.name} · {words[state]} · due {_us(t.due_on)}")
                     for job, t, state in construction_tasks.risky_milestones(db, jobs)]
            return _list(items, "At-Risk Milestones")
        raise HTTPException(404, "No breakdown for this metric")

    if module == "asset_management":
        if metric == "warranties_expiring":
            rows = _property_dates(db, _assets(db, user, _cscope), "warranties", "expiration", ninety_ahead)
            return _list([(pl.get("scope") or "Warranty", f"{name} · {_us(day)}") for day, name, pl in rows], "Warranties Expiring")
        if metric == "inspections_due":
            rows = _property_dates(db, _assets(db, user, _cscope), "inspections", "nextDue", month_ahead)
            return _list([(pl.get("type") or "Inspection", f"{name} · {_us(day)}") for day, name, pl in rows], "Inspections Due")
        if metric == "pm_overdue":
            from routers.maintenance import rollup_rows
            rows = [o for o in rollup_rows(db, user)["properties"] if o["overdue"]]
            items = [(o["propertyName"], f"{o['overdue']} overdue · oldest due {_us(o['oldestOverdue'])}")
                     for o in rows]
            return _list(items, "Preventive Overdue by Property")
        raise HTTPException(404, "No breakdown for this metric")

    if module == "people":
        if metric in ("open_candidates", "interviews_7d"):
            q = db.query(M.HrCandidate).filter(M.HrCandidate.stage.notin_(["hired", "rejected"]))
            if _cscope is not None:
                q = q.filter(M.HrCandidate.company.in_(_cscope))
            rows = q.all()
            if metric == "interviews_7d":
                rows = [r for r in rows if r.interview_at and today <= r.interview_at <= week_ahead + "T23:59:59"]
                rows.sort(key=lambda r: r.interview_at or "")
                items = [((r.first_name + " " + r.last_name).strip() or r.email, _us(r.interview_at)) for r in rows]
            else:
                items = sorted((((r.first_name + " " + r.last_name).strip() or r.email, f"{r.role_title or ''} · {r.stage}") for r in rows), key=lambda r: r[0])
            return _list(items, "Interviews This Week" if metric == "interviews_7d" else "Hiring Pipeline")
        if metric == "leave_pending":
            # Time Off, as the stat above (Oct 27 2026). Kind of leave only,
            # never the note - confidential or not, the note stays private.
            return _list([(name, f"{(r.type or 'time off').replace('_', ' ').title()} · {_us(r.start_date)} to {_us(r.end_date)}"
                           + (" · Awaiting HR Approval" if (r.approval_stage or "") == "hr" else ""))
                          for name, r in _leave_waiting(db, _cscope)], "Leave to Approve")
        if metric == "docs_expiring":
            return _list([(name, f"{r.kind} · expires {_us(r.expires_on)}")
                          for name, r in _docs_expiring(db, _cscope, today, month_ahead)], "Employee Docs Expiring")
        raise HTTPException(404, "No breakdown for this metric")

    if module == "credential_vault":
        if not _vault_open(user, db):
            raise HTTPException(403, "You don't have access to this screen")
        logins = _logins(db, _cscope)
        if metric == "weak":
            return _list([(c.name, c.owner_email) for c in logins if c.strength == "weak"], "Weak Credentials")
        if metric == "rotation_overdue":
            late = [(c, _days_since_rotation(c)) for c in logins]
            return _list(sorted((c.name, f"{c.owner_email} · {days}d since rotation") for c, days in late if days is not None),
                         "Rotation Overdue")
        if metric == "pending_shares":
            return _by_person(db, [r.requested_by_email for r in _share_requests(db, _cscope, logins)], "Pending Share Requests by Requester")
        raise HTTPException(404, "No breakdown for this metric")

    raise HTTPException(404, "No breakdown for this metric")


# ── My Agenda (Outlook calendar via Graph) ────────────────────────────────────

# Per (email, window) for a couple of minutes so a dashboard remount doesn't
# hit Graph again - an agenda is glanceable, not realtime.
_agenda_cache = cache.TTLCache("dashboard_agenda", ttl=120)

_TZ_OK = re.compile(r"^[A-Za-z0-9_+\-/ ]{1,64}$")
_ISO_OK = re.compile(r"^[0-9T:.+\-Z]{10,40}$")


def agenda_window_to_utc(s: str, tz: str) -> str:
    """A wall-clock ISO string (naive, no offset) interpreted as local time in
    `tz`, converted to a UTC ISO string with a trailing Z. An already-absolute
    string (has an offset or trailing Z) passes through unchanged (just
    re-expressed in UTC) - only a naive string gets the `tz` interpretation
    applied. Falls back to treating `tz` as UTC if it isn't a real IANA zone
    name, and returns the input unchanged if it isn't parseable at all.

    Graph's calendarView startDateTime/endDateTime query params are parsed as
    UTC when the string carries no offset - the Prefer: outlook.timezone
    header on the request only controls how the RETURNED event times are
    formatted, it does not change how the query window itself is interpreted.
    Sending a naive "local midnight" string straight through silently shifted
    the query window by the caller's UTC offset (up to a full day for zones
    like Pacific/India), pulling in - or dropping - events from the wrong day,
    which then rendered under the wrong Today/Tomorrow header in My Agenda
    (Neil, Aug 31: an already-past event still showing as "Tomorrow").
    """
    try:
        zone = ZoneInfo(tz)
    except (ZoneInfoNotFoundError, ValueError):
        zone = timezone.utc
    try:
        dt = datetime.fromisoformat((s or "").replace("Z", "+00:00"))
    except ValueError:
        return s
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=zone)
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


@router.get("/agenda")
def agenda(start: str = "", end: str = "", tz: str = "UTC",
           user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The caller's OWN Outlook agenda for a day window, read with the app's
    Graph credential (same registration the HR provisioning/interview flows
    use). Only for M365 staff: the People directory's identity_type must be
    'internal' - guests and external HR-record-only people have no mailbox in
    the tenant, so for them (and when Graph/consent is unavailable) this
    returns {available: false} and the widget stays quiet instead of erroring."""
    # A calendar is a person's own: under Act As the address is the target's,
    # and the app's credential would open their mailbox (routers/meetings.py
    # refuses the same).
    if user.get("acting_as"):
        return {"available": False, "reason": "acting_as"}
    email = user["email"].lower()
    emp = (db.query(models.NexusEmployee)
           .filter(func.lower(models.NexusEmployee.work_email) == email).first())
    if not emp or (emp.identity_type or "internal") != "internal":
        return {"available": False, "reason": "not_m365"}

    # The client sends its local day window; defaults cover a headless call.
    # These defaults ARE already UTC - tagged with a trailing Z so the
    # wall-clock conversion below (which only applies to naive strings)
    # leaves them alone instead of re-interpreting them as local time.
    if not _ISO_OK.match(start or ""):
        start = datetime.now(timezone.utc).strftime("%Y-%m-%dT00:00:00Z")
    if not _ISO_OK.match(end or ""):
        # Exclusive midnight boundary, not "tomorrow 23:59:59" - see the
        # frontend AgendaPanel's matching comment (Sep 4) on why a non-midnight
        # end let an all-day event straddling it slip into the window.
        end = (datetime.now(timezone.utc) + timedelta(days=2)).strftime("%Y-%m-%dT00:00:00Z")
    if not _TZ_OK.match(tz or ""):
        tz = "UTC"

    # See agenda_window_to_utc's docstring: the naive local window the client
    # sends must be converted to real UTC before it goes to Graph.
    start_utc, end_utc = agenda_window_to_utc(start, tz), agenda_window_to_utc(end, tz)

    def _load() -> dict:
        from routers.hr import _graph_token, _GRAPH
        try:
            token = _graph_token()
        except Exception:
            return {"available": False, "reason": "not_configured"}
        try:
            r = httpx.get(
                f"{_GRAPH}/users/{email}/calendarView",
                params={"startDateTime": start_utc, "endDateTime": end_utc,
                        # 250 (not the old 15) so a full-month window for the
                        # Calendar widget's grid isn't truncated - the day/2-day
                        # window My Agenda uses never gets near either cap.
                        "$orderby": "start/dateTime", "$top": "250",
                        "$select": "subject,start,end,location,isAllDay,isCancelled,onlineMeeting,webLink"},
                headers={"Authorization": f"Bearer {token}",
                         # Times come back already in the user's zone - no
                         # client-side UTC conversion to get wrong.
                         "Prefer": f'outlook.timezone="{tz}"'},
                timeout=15,
            )
        except Exception:
            return {"available": False, "reason": "graph_unreachable"}
        if r.status_code == 403:
            # App consent missing: needs Calendars.Read (application) in Entra.
            return {"available": False, "reason": "no_consent"}
        if not r.is_success:
            # 404 = no mailbox behind this account (unlicensed/shared identity).
            return {"available": False, "reason": "no_mailbox"}
        events = [{
            "subject": ev.get("subject") or "(No subject)",
            "start": (ev.get("start") or {}).get("dateTime", ""),
            "end": (ev.get("end") or {}).get("dateTime", ""),
            "isAllDay": bool(ev.get("isAllDay")),
            "location": ((ev.get("location") or {}).get("displayName") or ""),
            "joinUrl": ((ev.get("onlineMeeting") or {}).get("joinUrl") or ""),
            "webLink": ev.get("webLink") or "",
        } for ev in r.json().get("value", []) if not ev.get("isCancelled")]
        return {"available": True, "events": events}

    out = _agenda_cache.get_or_load((email, start, end, tz), _load)
    return {**out, "at": _now()}


# Company-wide birthday roster for the Calendar widget (Pranshu, Sep 4: "add
# birthday as an event of all the employees... helps us prepare any
# celebration prior"). Deliberately NOT the HR /people endpoint's full
# record - this returns only name + month/day for active employees who have
# a DOB on file, never the birth year or anything else from `personal`, and
# needs no HR grant to read (every employee benefits from knowing when to
# bring a cake, and month/day alone doesn't reveal age). Cached (see cache.py
# dashboard_birthdays - watches NexusEmployee, so an HR edit invalidates it).
@router.get("/birthdays")
def birthdays(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    # Company wall (auth.company_scope): None = every company, else only the
    # caller's own - and the cache is kept per wall, as the contact directory's
    # is, so one company's roster is never served to another.
    scope = auth.company_scope(user, db)
    key = "all" if scope is None else ("co:" + ",".join(sorted(scope)) if scope else "co:none")

    def _load() -> dict:
        q = db.query(models.NexusEmployee).filter(models.NexusEmployee.status == "active")
        if scope is not None:
            if not scope:
                return {"birthdays": []}
            q = q.filter(models.NexusEmployee.company.in_(scope))
        rows = q.all()
        out = []
        for e in rows:
            dob = ((e.personal or {}).get("dob") or "").strip()
            m = re.fullmatch(r"\d{4}-(\d{2})-(\d{2})", dob)
            if not m:
                continue
            name = (e.display_name or f"{e.first_name} {e.last_name}".strip()).strip()
            if not name:
                continue
            out.append({"name": name, "month": int(m.group(1)), "day": int(m.group(2))})
        return {"birthdays": out}

    return {**cache.dashboard_birthdays.get_or_load(key, _load), "at": _now()}


# The caller's OWN company's holiday calendar for the Calendar widget (Sep
# 18, Pranshu: "if i add a holiday for Greens global the employee in greens
# global can see that holiday in their Calendar dashboard"). Admin manages
# the rows per company in Settings -> Company Setup -> a company's Holiday
# Calendar tab (routers/hr.py); this is the read-only, no-HR-grant-needed
# view of them, same privacy stance as /birthdays - every employee benefits
# from knowing which days are holidays, and a date+name pair reveals nothing
# sensitive. Someone with no company set (or not on the roster) just sees no
# holidays, same as an employee with no DOB on file sees no birthdays.
@router.get("/holidays")
def company_holidays(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    emp = db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == user["email"]).first()
    company_id = (emp.company if emp else "") or ""
    if not company_id:
        return {"holidays": []}
    rows = (db.query(models.HrCompanyHoliday).filter(models.HrCompanyHoliday.company_id == company_id)
            .order_by(models.HrCompanyHoliday.date).all())
    # Same country match payroll uses (timeclock._company_holidays_for_employee):
    # a public holiday picked for a specific country only shows to that
    # country's employees - a US employee was seeing India-only holidays
    # (Diwali etc.) on their calendar before this. A manual, no-country
    # holiday still applies company-wide. `type` (Sep 22, Pranshu: "in bracket
    # either its mandatory or optional") lets the widget label each one.
    # No country on the person = their company's (holiday_policies.person_country).
    import holiday_policies
    country = holiday_policies.person_country(emp, holiday_policies.company_countries(db, [company_id]).get(company_id, ""))
    return {"holidays": [{"date": h.date, "name": h.name, "type": h.type or "mandatory"} for h in rows
                         if holiday_policies.applies_to(h, country)]}
