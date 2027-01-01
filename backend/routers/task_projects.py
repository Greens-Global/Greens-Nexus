"""Task Module - organisation router: projects, portfolios, teams, and the
team member-request workflow. Single router with absolute paths (one include
in main.py). Email-keyed; serialisers emit the export's runtime shape.

"Team" (TaskTeam) is scoped to ONE project (IT Team/QA Team/... WITHIN a
project) - not to be confused with a project's `hr_department_id`, which
points at the real People-module department (HrDepartment) that owns the
project. Same dual-field shape TaskTicket already uses for this distinction.
"""
import re
import time
from datetime import date, timedelta

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import case, func
from sqlalchemy.orm import Session, object_session
from pydantic import BaseModel
from typing import Optional
import models
import task_formula
from database import get_db
from auth import get_current_user, require_manager, require_any_module_grant, module_owner_acts_as
import auth
from routers.task_util import (now_iso, gen_id, task_notify, is_manager, visible_project_ids,
                               team_project_ids, log_activity,
                               task_assignees, set_task_assignees, team_is_approved,
                               require_project_access, wall_rows, wall_teams, wall_tasks,
                               assert_row_wall, assert_team_wall, assert_task_wall,
                               config_admits, config_company_for_new, assert_config_editable,
                               teams_editable, tenant_company_for_new, person_problem,
                               require_task_creator, email_list, project_role_for,
                               split_people, note_dropped_people, new_id, guest_reach, PROJECT_ROLE_RANK)
import task_project_follow as project_follow
from routers.hr import _ensure_departments
from routers.task_config import coerce_custom_field_values, template_open_to
from task_color_rules import clean_rules as clean_color_rules, rules_rev
import task_history
import task_card_preview

router = APIRouter(tags=["Tasks"],
                   dependencies=[Depends(get_current_user), Depends(require_any_module_grant("tasks", "tickets")),
                                 Depends(module_owner_acts_as("tasks", 3))])


def _nz(v):
    return v if v not in ("", None) else None


def _resolve_hr_department(db: Session, email: str):
    """Auto-populate a project's department from its creator's own People-module
    record, rather than a manual picker - name-matches NexusEmployee.department
    against that person's company's HrDepartment list (_ensure_departments
    already seeds/backfills that list from employee data). No match (employee
    not found, no department set, etc.) -> ("", ""); a project without a
    department stays valid."""
    emp = db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == email).first()
    if not emp or not emp.company or not emp.department:
        return "", ""
    entity = db.query(models.HrEntity).filter(models.HrEntity.id == emp.company).first()
    if not entity:
        return "", ""
    _ensure_departments(db, entity)
    dept = (db.query(models.HrDepartment)
            .filter(models.HrDepartment.company_id == emp.company,
                    models.HrDepartment.name == emp.department).first())
    return (dept.id, dept.name) if dept else ("", "")


# A project's look (Oct 15 2026): a #rrggbb color and an icon key. Anything
# else is stored as "" - the default blue and folder - so a bad value can
# never reach a screen. The icon is checked for SHAPE, not against the list
# of icons: the list lives in the frontend (tasks/projectLook.js), which draws
# an unknown key as the folder, so the two cannot drift into an error.
_HEX_COLOR = re.compile(r"^#[0-9a-f]{6}$")
_ICON_KEY = re.compile(r"^[a-z0-9][a-z0-9-]{0,39}$")


def clean_project_color(v) -> str:
    v = str(v or "").strip().lower()
    return v if _HEX_COLOR.match(v) else ""


def clean_project_icon(v) -> str:
    v = str(v or "").strip().lower()
    return v if _ICON_KEY.match(v) else ""


# Project health (Neil, 11/08/2026). The column's older values (the computed
# in_progress / completed the list derives, legacy seeds) stay readable; only
# a NEW status must be one of these.
PROJECT_STATUSES = ("not_started", "on_track", "at_risk", "off_track", "finished",
                    "in_progress", "completed")


def project_to_dict(p: models.TaskProject) -> dict:
    import cubby_tasks
    color_rules = _color_rules_of(p)
    return {
        "id": p.id, "name": p.name, "description": p.description or "", "color": _nz(p.color),
        "icon": _nz(getattr(p, "icon", "")),
        "billedTo": _nz(getattr(p, "billed_to", "")),
        "ownerId": _nz(p.owner_email), "memberIds": p.member_emails or [], "memberRoles": p.member_roles or {},
        "portfolioId": _nz(p.portfolio_id),
        "hrDepartmentId": _nz(p.hr_department_id), "hrDepartmentName": _nz(p.hr_department_name),
        "accessLevel": p.access_level or "org",
        "status": p.status or "not_started", "startOn": _nz(p.start_on), "dueOn": _nz(p.due_on),
        # Project health (Neil, 11/08/2026): the chip shows only once
        # statusSetAt is set - a never-set project shows nothing.
        "statusNote": getattr(p, "status_note", "") or "",
        "statusSetBy": _nz(getattr(p, "status_set_by", "")),
        "statusSetAt": _nz(getattr(p, "status_set_at", "")),
        "archived": bool(p.archived), "activityIds": p.activity_ids or [],
        "customFieldValues": p.custom_field_values or {},
        "timeTracking": p.time_tracking or "",
        "createdAt": p.created_at or "", "modifiedAt": p.modified_at or "",
        # Oct 2026 - see models.TaskProject.
        "defaultView": p.default_view if isinstance(p.default_view, dict) else None,
        "sharedCharts": p.shared_charts if isinstance(p.shared_charts, list) else [],
        # Conditional row colors (Oct 22 2026) - see task_color_rules.py. The
        # rev is what the editor sends back so a save over someone else's
        # newer list is refused instead of silently replacing it.
        "colorRules": color_rules,
        "colorRulesRev": rules_rev(color_rules),
        # Who follows the project (Oct 22 2026) - see task_project_follow.py.
        "followerIds": project_follow.followers(p),
        # Who hands out the Cubby tasks here (12/15/2026, lib.js taskRoleFor).
        "cubbyManagerIds": cubby_tasks.store_managers_of(object_session(p), p.id),
    }


def _on_live_portfolios(db: Session, rows: list) -> list:
    """Project payloads whose portfolio is in the Recycle Bin say none
    (01/01/2027). The row keeps the link, so a restore brings them back; while
    the portfolio is binned nothing lists it, and a project still naming it
    stood under neither the portfolio nor No Portfolio."""
    named = {r["portfolioId"] for r in rows if r.get("portfolioId")}
    live = ({i for (i,) in db.query(models.TaskPortfolio.id).filter(models.TaskPortfolio.id.in_(named)).all()}
            if named else set())
    return [r if not r.get("portfolioId") or r["portfolioId"] in live else {**r, "portfolioId": None} for r in rows]


def _color_rules_of(p: models.TaskProject) -> list:
    rules = getattr(p, "color_rules", None)
    return [r for r in rules if isinstance(r, dict)] if isinstance(rules, list) else []


def portfolio_to_dict(p: models.TaskPortfolio, project_ids: Optional[list] = None) -> dict:
    return {
        "id": p.id, "name": p.name, "description": p.description or "", "color": _nz(p.color),
        "ownerId": _nz(p.owner_email), "createdBy": _nz(p.created_by), "parentId": p.parent_id or "",
        "projectIds": (p.project_ids or []) if project_ids is None else project_ids,
        "archived": bool(p.archived), "createdAt": p.created_at or "", "modifiedAt": p.modified_at or "",
    }


def project_portfolio_map(db: Session) -> dict:
    """{project_id: portfolio_id} for every live project, in one query."""
    return {pid: (pf or "") for pid, pf in
            db.query(models.TaskProject.id, models.TaskProject.portfolio_id).all()}


def _portfolio_parents(db: Session) -> dict:
    """{portfolio_id: parent_id} for every portfolio, in one query."""
    return {pid: (parent or "") for pid, parent in
            db.query(models.TaskPortfolio.id, models.TaskPortfolio.parent_id).all()}


def _would_cycle(parents: dict, child_id: str, new_parent_id: str) -> bool:
    """Would parenting `child_id` under `new_parent_id` close a loop?

    A portfolio that is its own ancestor hangs every walk of the tree - the
    rollup, the list's indent, the delete's re-parent - in an infinite loop, and
    nothing else in the module would ever notice the row was bad. So the check
    is here, on the one write that can create one, rather than defended for at
    each reader. Walks up from the proposed parent: if we meet the child, the
    link closes a circle. The step counter is a floor under an ALREADY-cyclic
    table (one written by an older backend, or by hand) - without it this guard
    would itself hang on the data it exists to prevent.
    """
    if not new_parent_id:
        return False
    if new_parent_id == child_id:
        return True
    seen, at = set(), new_parent_id
    while at and at not in seen and len(seen) <= len(parents):
        seen.add(at)
        at = parents.get(at, "")
        if at == child_id:
            return True
    return False


def portfolio_descendants(parents: dict, root_id: str) -> list:
    """Every portfolio under `root_id`, at any depth, excluding the root."""
    kids = {}
    for pid, parent in parents.items():
        kids.setdefault(parent, []).append(pid)
    out, stack = [], list(kids.get(root_id, []))
    while stack:
        pid = stack.pop()
        if pid in out or pid == root_id:
            continue        # a cyclic row cannot make this loop forever
        out.append(pid)
        stack.extend(kids.get(pid, []))
    return out


def portfolio_project_ids(pf: models.TaskPortfolio, owner_of: dict) -> list:
    """The portfolio's members, read from BOTH sides of the link.

    Membership is stored twice - `TaskPortfolio.project_ids` (ordered, what the
    Portfolios screen renders) and `TaskProject.portfolio_id` (what the Projects
    list badges). Writes keep the two together (_sync_portfolio_membership), but
    only writes that went through this build: a row linked by an older backend,
    by the Asana sync or by hand leaves a project pointing at the portfolio that
    the portfolio's own list never learned about - and the Portfolios screen
    then showed one project where the Projects screen showed three
    (Sagar, Aug 27).

    So the read reconciles rather than trusting one copy:
      - the stored order first, since it is curated and drag-ordered, minus any
        id whose project is gone or has since been moved to another portfolio;
      - a project whose portfolio_id is blank stays listed - portfolios built
        before that column was written have members that point nowhere, and
        dropping them would delete membership on a read;
      - then every project pointing here that the list is missing.
    """
    listed = [pid for pid in (pf.project_ids or [])
              if pid in owner_of and owner_of[pid] in ("", pf.id)]
    seen = set(listed)
    return listed + sorted(pid for pid, owner in owner_of.items()
                           if owner == pf.id and pid not in seen)


def team_to_dict(d: models.TaskTeam) -> dict:
    ids = team_project_ids(d)
    # projectId stays in the payload as the FIRST project so anything still
    # reading the singular field keeps working; projectIds is the real answer.
    return {"id": d.id, "projectId": _nz(ids[0] if ids else ""), "projectIds": ids,
            "name": d.name, "color": d.color or "", "icon": d.icon or "",
            "memberIds": d.member_emails or [], "accessRole": d.access_role or "editor",
            "createdAt": d.created_at or "", "createdById": _nz(d.created_by),
            "approvalStatus": d.approval_status or "approved",
            "requestedAt": _nz(d.requested_at), "decidedById": _nz(d.decided_by)}


def member_request_to_dict(m: models.TaskMemberRequest) -> dict:
    return {"id": m.id, "teamId": m.department_id, "userId": _nz(m.user_email),
            "kind": m.kind or "add", "requestedById": _nz(m.requested_by), "status": m.status or "pending",
            "createdAt": m.created_at or "", "decidedAt": _nz(m.decided_at), "decidedById": _nz(m.decided_by)}


# ── Projects ─────────────────────────────────────────────────────────────────
class ProjectBody(BaseModel):
    id: Optional[str] = None
    # Optional so a partial PATCH (e.g. the Share panel updating only
    # member_roles/access_level) doesn't have to resend the name - same reason
    # TeamBody/PortfolioBody make theirs optional too. Required in practice on
    # create, checked explicitly in create_project below.
    name: Optional[str] = None
    description: Optional[str] = ""
    color: Optional[str] = ""
    # An icon key (see clean_project_icon). Optional, and left out of a PATCH
    # that does not mention it, so a form from before icons cannot clear one.
    icon: Optional[str] = None
    owner_email: Optional[str] = ""
    member_emails: Optional[list] = None
    member_roles: Optional[dict] = None
    portfolio_id: Optional[str] = ""
    access_level: Optional[str] = None
    status: Optional[str] = "not_started"
    # Project health (Neil, 11/08/2026): the one-line "why" beside a status
    # set from the Projects list - see models.TaskProject.status_note.
    status_note: Optional[str] = None
    start_on: Optional[str] = ""
    due_on: Optional[str] = ""
    archived: Optional[bool] = None
    custom_field_values: Optional[dict] = None
    # Who the project's time is billed to - see models.TaskProject.billed_to.
    billed_to: Optional[str] = None
    # "" (automatic) | "on" | "off" - see models.TaskProject.time_tracking.
    time_tracking: Optional[str] = None
    # A project's People-module department. Auto-resolved from the creator at
    # creation time, but editable afterwards - the creator's own department is a
    # guess, and a project raised by IT for Accounting belongs to Accounting.
    # The NAME is a display snapshot; update_project re-derives it from the id
    # so the two can never disagree.
    hr_department_id: Optional[str] = None
    hr_department_name: Optional[str] = None
    # Oct 2026. default_view: {view, group} or None to clear. shared_charts:
    # the project's whole shared list (replaced, like the client's own charts).
    default_view: Optional[dict] = None
    shared_charts: Optional[list] = None


VIEW_KINDS = ("list", "board", "calendar", "timeline", "dashboard", "workload", "files")
GROUP_KINDS = ("status", "priority", "assignee", "project", "none", "due", "label")
# A Board's columns (Oct 22 2026) - frontend/src/tasks/boardLayout.js; the
# one list lives in task_prefs.
from routers.task_prefs import BOARD_COLUMNS   # noqa: E402
MAX_SHARED_CHARTS = 24
MAX_CHART_BYTES = 4 * 1024


def clean_default_view(v) -> Optional[dict]:
    """{view, group} with only known values kept; None when nothing usable."""
    if not isinstance(v, dict):
        return None
    out = {}
    view = str(v.get("view") or "").strip()
    if view in VIEW_KINDS:
        out["view"] = view
    group = str(v.get("group") or "").strip()
    # Grouping by a custom field travels as that field's id - any short string.
    if group and (group in GROUP_KINDS or len(group) <= 64):
        out["group"] = group
    # A default Board also has its swimlanes and columns (Oct 22 2026);
    # `group` stays the List's grouping. A lane is a built-in or a custom
    # field's key - any short string, like `group`.
    if out.get("view") == "board":
        lanes = str(v.get("lanes") or "").strip()
        if lanes and len(lanes) <= 64:
            out["lanes"] = lanes
        columns = str(v.get("columns") or "").strip()
        if columns in BOARD_COLUMNS:
            out["columns"] = columns
    return out or None


# The vocabulary views/charts.jsx draws (STYLE_OPTIONS / DIMENSIONS / METRICS).
CHART_STYLES = ("bar", "lollipop", "line", "donut", "number")
CHART_DIMENSIONS = ("status", "priority", "assignee", "project", "team")
CHART_METRICS = ("count", "sum_estimate", "sum_actual")
CHART_FILTERS = ("statuses", "priorities", "assigneeIds")


def clean_shared_chart(c) -> dict:
    """One chart in exactly the shape the Dashboard renders, nothing else. A
    shared chart is drawn on every member's Dashboard, so a stray key or a
    wrong type here would crash the screen for the whole project."""
    import json as _json
    if not isinstance(c, dict) or not str(c.get("id") or "").strip():
        raise HTTPException(422, "Each shared chart needs an id")
    style = c.get("style") or "bar"
    dimension = c.get("dimension") or "status"
    metric = c.get("metric") or "count"
    if style not in CHART_STYLES or dimension not in CHART_DIMENSIONS or metric not in CHART_METRICS:
        raise HTTPException(422, "That chart is not one the Dashboard can draw")
    raw = c.get("filters") if isinstance(c.get("filters"), dict) else {}
    filters = {}
    for k in CHART_FILTERS:
        vals = raw.get(k) or []
        if not isinstance(vals, list) or len(vals) > 200 or any(not isinstance(v, str) for v in vals):
            raise HTTPException(422, "A chart filter must be a list of ids")
        filters[k] = vals
    out = {"id": str(c["id"]).strip()[:64], "title": str(c.get("title") or "")[:120], "style": style,
           "dimension": dimension, "metric": metric, "filters": filters,
           "dataLabels": bool(c.get("dataLabels", True))}
    if len(_json.dumps(out).encode("utf-8")) > MAX_CHART_BYTES:
        raise HTTPException(422, "A shared chart is too large")
    return out


def clean_shared_charts(charts) -> list:
    if not isinstance(charts, list):
        raise HTTPException(422, "shared_charts must be a list")
    if len(charts) > MAX_SHARED_CHARTS:
        raise HTTPException(422, f"At most {MAX_SHARED_CHARTS} shared charts per project")
    out, seen = [], set()
    for c in charts:
        clean = clean_shared_chart(c)
        if clean["id"] in seen:
            continue
        seen.add(clean["id"])
        out.append(clean)
    return out


@router.put("/task-projects/{project_id}/shared-charts/{chart_id}")
def put_shared_chart(project_id: str, chart_id: str, body: dict,
                     user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Share one chart onto the project, or save a shared one: an upsert by id
    under a row lock, so two editors sharing at the same moment both land.
    (PATCHing the whole list from the client was a read-modify-write that
    dropped whichever landed first.) Editor work, like the tasks."""
    p = db.query(models.TaskProject).filter(models.TaskProject.id == project_id).with_for_update().first()
    if not p:
        raise HTTPException(404, "Project not found")
    require_project_access(db, user, p, "editor")
    chart = clean_shared_chart({**(body or {}), "id": chart_id})
    charts = [c for c in (p.shared_charts or []) if isinstance(c, dict)]
    idx = next((i for i, c in enumerate(charts) if c.get("id") == chart["id"]), None)
    if idx is None:
        if len(charts) >= MAX_SHARED_CHARTS:
            raise HTTPException(422, f"At most {MAX_SHARED_CHARTS} shared charts per project")
        charts.append(chart)
    else:
        charts[idx] = chart
    p.shared_charts = charts   # reassigned, not mutated - JSON column
    p.modified_at = now_iso()
    db.commit()
    db.refresh(p)
    return project_to_dict(p)


@router.delete("/task-projects/{project_id}/shared-charts/{chart_id}")
def delete_shared_chart(project_id: str, chart_id: str,
                        user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    p = db.query(models.TaskProject).filter(models.TaskProject.id == project_id).with_for_update().first()
    if not p:
        raise HTTPException(404, "Project not found")
    require_project_access(db, user, p, "editor")
    p.shared_charts = [c for c in (p.shared_charts or []) if not (isinstance(c, dict) and c.get("id") == chart_id)]
    p.modified_at = now_iso()
    db.commit()
    db.refresh(p)
    return project_to_dict(p)


class ColorRulesBody(BaseModel):
    rules: list
    # colorRulesRev from the project the editor read. Left out = no check (a
    # script or test); the editor always sends it.
    rev: Optional[str] = None


@router.put("/task-projects/{project_id}/color-rules")
def put_color_rules(project_id: str, body: ColorRulesBody,
                    user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Replace a project's conditional row colors (Neil, Oct 22 2026).

    The whole ordered list in one write - order is meaning here (the first
    enabled match wins), so add / edit / reorder / delete all send the list.
    Under the project row lock, and refused with 409 (carrying the current
    project) when the list changed since the editor read it, so two editors
    can never silently drop each other's rules. Editor work, like the shared
    charts: the company wall first (require_project_access), then the role -
    a viewer or commenter sees the colors but cannot change them."""
    p = db.query(models.TaskProject).filter(models.TaskProject.id == project_id).with_for_update().first()
    if not p:
        raise HTTPException(404, "Project not found")
    require_project_access(db, user, p, "editor")
    current = _color_rules_of(p)
    if body.rev is not None and body.rev != rules_rev(current):
        latest = project_to_dict(p)
        db.rollback()
        raise HTTPException(409, {"message": "Someone else changed these color rules. The latest version is shown now.",
                                  "project": latest})
    p.color_rules = clean_color_rules(db, user, p, body.rules)   # reassigned - JSON column
    p.modified_at = now_iso()
    db.commit()
    db.refresh(p)
    return project_to_dict(p)


@router.get("/task-projects/meta/departments")
def list_project_departments(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Departments a project can be filed under, flattened across companies.

    The People module's own listing is per-company AND behind require_hr_read,
    which an ordinary task user does not hold - so filing a project under a
    department would have needed HR access. This exposes names only (no people,
    no leads, no contact details), which is all the project picker renders.
    """
    entities = {e.id: e.name for e in db.query(models.HrEntity).all()}
    # Another company's department names are its own (company wall, Oct 21 2026).
    scope = auth.company_scope(user, db)
    rows = [d for d in db.query(models.HrDepartment).all() if auth.company_ok(d.company_id or "", scope)]
    out = [{
        "id": d.id,
        "name": d.name,
        "companyId": d.company_id or "",
        "companyName": entities.get(d.company_id or "", ""),
    } for d in rows]
    out.sort(key=lambda r: (r["companyName"].lower(), r["name"].lower()))
    return out


@router.get("/task-projects")
def list_projects(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    # The company wall first (Oct 21 2026): a manager's see-everything stops
    # at their companies. No-op while the walls are off / for a Global Admin.
    rows = wall_rows(db, user, db.query(models.TaskProject).all())
    if not is_manager(user):
        # User dict, not email: externals only see projects they explicitly belong to (Aug 17).
        visible = visible_project_ids(db, user)
        rows = [p for p in rows if p.id in visible]
    return _on_live_portfolios(db, [project_to_dict(p) for p in rows])


@router.post("/task-projects", status_code=201)
def create_project(body: ProjectBody, user: dict = Depends(require_task_creator), db: Session = Depends(get_db)):
    if not (body.name or "").strip():
        raise HTTPException(422, "Project name is required")
    now = now_iso()
    hr_dept_id, hr_dept_name = _resolve_hr_department(db, user["email"])
    _require_portfolio_wall(db, user, body.portfolio_id)
    p = models.TaskProject(
        id=new_id(db, models.TaskProject, body.id), name=body.name, description=body.description or "",
        # Company wall: stamped only while the walls are on - the owner's
        # company, else the creator's (task_util.tenant_company_for_new). With
        # them off it stays '' and derives from the owner, as before.
        company_id=tenant_company_for_new(db, user, body.owner_email or ""),
        color=clean_project_color(body.color), icon=clean_project_icon(body.icon),
        owner_email=(body.owner_email or user["email"]).lower(),
        member_emails=body.member_emails or [], portfolio_id=body.portfolio_id or "",
        hr_department_id=hr_dept_id, hr_department_name=hr_dept_name,
        # New projects default to 'restricted' (visible only to the owner,
        # its teams' members, and task assignees) - a stricter default than
        # the DB column's own 'org' backfill for pre-existing rows.
        access_level=body.access_level or "restricted",
        status=body.status or "not_started",
        start_on=body.start_on or "", due_on=body.due_on or "",
        # Honors the form's Archived checkbox. This was hardcoded False, so
        # ticking it on the Create modal silently did nothing and the project
        # came back unarchived - the box round-tripped through the request body
        # and was thrown away here. bool() because the field is Optional and
        # omitting it must still mean "not archived".
        archived=bool(body.archived),
        activity_ids=[], created_at=now, modified_at=now, created_by=user["email"],
        custom_field_values=coerce_custom_field_values(db, body.custom_field_values or {}),
        time_tracking=body.time_tracking if body.time_tracking in ("on", "off") else "",
        billed_to=str(body.billed_to or "").strip()[:120],
        # The Create modal offers the same Default View control as Edit.
        default_view=clean_default_view(body.default_view) if body.default_view is not None else None,
    )
    db.add(p)
    db.flush()   # the helper queries portfolios; the row must exist first
    # Same rule create and update both go through - see _sync_portfolio_membership.
    if p.portfolio_id:
        _sync_portfolio_membership(db, p.id, p.portfolio_id)
    db.commit()
    db.refresh(p)
    return project_to_dict(p)


def _may_run_portfolio(user: dict, pf: models.TaskPortfolio) -> bool:
    """A portfolio's name, description, owner, place in the tree, archive and
    bin are its OWNER'S and a Manager's (Neil, 12/16/2026 - until then anyone
    in Tasks could rename or bin anyone's portfolio). The owner is the person
    named on it, or whoever made it when nobody is named. Which projects are
    filed in it is not part of this: that stays as it was."""
    if is_manager(user):
        return True
    me = (user.get("email") or "").strip().lower()
    owner = (pf.owner_email or "").strip().lower() or (pf.created_by or "").strip().lower()
    return bool(me) and me == owner


_PORTFOLIO_OWNER_ONLY = "Only this portfolio's owner or a Manager can change or delete it."


def _portfolio_field_differs(pf: models.TaskPortfolio, key: str, value) -> bool:
    """Does a PATCH really change this field? The edit form sends every field
    back, so only a value that differs is a change someone has to be allowed."""
    current = getattr(pf, key, None)
    if key == "archived":
        return bool(current) != bool(value)
    a, b = str(current or "").strip(), str(value or "").strip()
    if key == "owner_email":
        a, b = a.lower(), b.lower()
    return a != b


def _require_portfolio_wall(db: Session, user: dict, portfolio_id) -> None:
    """A project can only be filed in a portfolio on the caller's side of the
    company wall - 404 for one over it, as if it did not exist."""
    pid = (portfolio_id or "").strip()
    if not pid:
        return
    pf = db.query(models.TaskPortfolio).filter(models.TaskPortfolio.id == pid).first()
    if pf is not None:
        assert_row_wall(db, user, pf)
        if user.get("external") and not _guest_portfolio(user, pf, portfolio_project_ids(
                pf, project_portfolio_map(db)), visible_project_ids(db, user)):
            raise HTTPException(404, "Portfolio not found")


def _guest_portfolio(user: dict, pf: models.TaskPortfolio, project_ids: list, visible: set) -> bool:
    """An outside guest sees a portfolio that is theirs or that holds a
    project they are on - never the whole company's list (12/22/2026)."""
    return ((pf.owner_email or "").lower() == (user.get("email") or "").lower()
            or any(i in visible for i in project_ids))


def guest_portfolios(db: Session, user: dict, rows: list, visible: set) -> list:
    """The ones of `rows` an outside guest sees - _guest_portfolio for many."""
    owner_of = project_portfolio_map(db) if rows else {}
    return [p for p in rows if _guest_portfolio(user, p, portfolio_project_ids(p, owner_of), visible)]


def _require_projects_wall(db: Session, user: dict, project_ids) -> None:
    """Every project named must be on the caller's side of the company wall
    (managers included - they skip the role checks). Unknown ids are left to
    the caller's own handling. An outside guest names only projects they are on."""
    ids = [(i or "").strip() for i in (project_ids or []) if (i or "").strip()]
    if not ids:
        return
    if user.get("external") and set(ids) - visible_project_ids(db, user):
        raise HTTPException(404, "Project not found")
    scope = auth.company_scope(user, db)   # once for the batch
    if scope is None:
        return
    for proj in db.query(models.TaskProject).filter(models.TaskProject.id.in_(ids)).all():
        assert_row_wall(db, user, proj, scope=scope)


def _keep_hidden_projects(db: Session, user: dict, prev_ids, sent_ids) -> list:
    """A portfolio's project list as the caller saves it, with every project
    they cannot see (another company's, behind the wall) kept where it was.

    list_portfolios leaves those ids out, so the Edit form - which always
    sends projectIds back - would otherwise drop them on a mere rename and
    clear those projects' portfolio_id. The caller's own ids take the order
    they sent; each hidden id keeps its original slot. Unchanged with the
    walls off, except for an outside guest, who is shown only their own."""
    sent = [i for i in dict.fromkeys(sent_ids or []) if i]
    scope = auth.company_scope(user, db)
    prev = [i for i in (prev_ids or []) if i]
    guest = bool(user.get("external"))
    if (scope is None and not guest) or not prev:
        return sent
    rows = db.query(models.TaskProject).filter(models.TaskProject.id.in_(prev)).all()
    seen = {r.id for r in wall_rows(db, user, rows, scope=scope)}
    if guest:
        seen &= visible_project_ids(db, user)
    hidden = {r.id for r in rows if r.id not in seen}
    if not hidden:
        return sent
    mine = iter([i for i in sent if i not in hidden])
    out = []
    for pid in prev:
        if pid in hidden:
            out.append(pid)
        else:
            nxt = next(mine, None)
            if nxt is not None:
                out.append(nxt)
    out += list(mine)
    return list(dict.fromkeys(out))


def _sync_portfolio_membership(db: Session, project_id: str, portfolio_id: str) -> None:
    """Put `project_id` in exactly one portfolio's ordered list - the one it now
    points at, or none.

    Portfolio membership is stored twice: `TaskProject.portfolio_id` (what the
    Projects list reads for its badge) and `TaskPortfolio.project_ids` (ordered,
    and what the Portfolios screen actually renders). Editing a PORTFOLIO
    already updated both sides; editing a PROJECT set only its own column, so
    picking a portfolio from the project form appeared to save and then showed
    nothing on the Portfolios screen (Sagar, Aug 27). One helper for both
    directions rather than a second copy of the rule that can drift again.

    Order is preserved: a project already in the right list keeps its position
    instead of being moved to the end by a save that never touched membership.
    """
    portfolio_id = (portfolio_id or "").strip()
    for pf in db.query(models.TaskPortfolio).all():
        ids = list(pf.project_ids or [])
        if pf.id == portfolio_id:
            if project_id not in ids:
                pf.project_ids = ids + [project_id]
        elif project_id in ids:
            pf.project_ids = [i for i in ids if i != project_id]


def _make_tasks_private(db: Session, p: models.TaskProject, actor: str) -> int:
    """Making a project private makes its tasks private too (Neil,
    12/22/2026): every task in it that is open to everyone, its subtasks and
    the ones in the Recycle Bin included (a restore must not bring back an
    open one). Who is on the project or on a task keeps it by the ordinary
    rules. A task already private is left as it is. Opening the project again
    changes no task - sight then comes from the project.

    A subtask is marked private BECAUSE of the task above it, as when a
    person makes that task private (routers.tasks._cascade_level), so opening
    that one task to everyone again brings its subtasks back with it.
    Returns how many live tasks changed. Read by columns and written in two
    updates: a project can hold hundreds of tasks."""
    from routers.tasks import _lock_task_rows   # lazy, like this file's other routers.tasks imports
    T = models.Task
    q = (db.query(T.id, T.parent_task_id, T.access_level, T.deleted_at, T.project_id)
         .execution_options(include_deleted=True))
    rows = {r.id: r for r in q.filter(T.project_id == p.id).all()}
    frontier = list(rows)
    while frontier:
        kids = []
        for i in range(0, len(frontier), 500):
            kids += q.filter(T.parent_task_id.in_(frontier[i:i + 500])).all()
        # One that names another project is that project's, not this one's.
        fresh = {k.id: k for k in kids if k.id not in rows and not (k.project_id or "")}
        rows.update(fresh)
        frontier = list(fresh)
    opened = [r for r in rows.values() if (r.access_level or "org") == "org"]
    if not opened:
        return 0
    _lock_task_rows(db, [r.id for r in opened])
    live = func.coalesce(T.deleted_at, "") == ""
    for under in (False, True):
        ids = [r.id for r in opened if ((r.parent_task_id or "") in rows) == under]
        for i in range(0, len(ids), 500):
            (db.query(T).filter(T.id.in_(ids[i:i + 500]))
             .update({T.access_level: "restricted", T.narrowed_by: T.parent_task_id if under else "",
                      T.modified_at: case((live, now_iso()), else_=T.modified_at)},
                     synchronize_session=False))
    n = sum(1 for r in opened if not r.deleted_at)
    if n:
        aid = log_activity(db, type="tasks_access", entity_kind="project", actor_email=actor, entity_id=p.id,
                           entity_code=p.name, entity_title=p.name,
                           detail=f"made this project private, and {n} task{'s' if n != 1 else ''} in it")
        p.activity_ids = list(p.activity_ids or []) + [aid]
    return n


@router.patch("/task-projects/{project_id}")
def update_project(project_id: str, body: ProjectBody, user: dict = Depends(get_current_user),
                   db: Session = Depends(get_db)):
    p = db.query(models.TaskProject).filter(models.TaskProject.id == project_id).first()
    if not p:
        raise HTTPException(404, "Project not found")
    # Renaming, archiving, changing access, or managing who's on the Share
    # panel are all project-settings actions - Asana's "Project admin" tier,
    # not "Editor" (which only covers the tasks inside it). Curating the
    # project's shared dashboard charts is editor work, like the tasks.
    data = body.model_dump(exclude_unset=True, exclude={"id"})
    # Reporting the project's health (status + its note, Neil 11/08/2026) is
    # editor work like the shared charts; everything else stays the owner's.
    editor_only = set(data) <= {"shared_charts"} or set(data) <= {"status", "status_note"}
    require_project_access(db, user, p, "editor" if editor_only else "owner")
    if {"member_roles", "member_emails", "custom_field_values"} & set(data):
        p = _lock_project(db, project_id)   # lists and maps somebody else may be saving too
    if "portfolio_id" in data:
        _require_portfolio_wall(db, user, data["portfolio_id"])
    if "status" in data and (data["status"] or "not_started") != (p.status or "not_started"):
        # A REAL change only, both sides read as the screen reads them ('' /
        # None = not_started, so the Edit form saving a legacy row stamps
        # nothing): a new status is one of the known words, and who said so
        # and when is the chip's title.
        if data["status"] not in PROJECT_STATUSES:
            raise HTTPException(422, f"Unknown project status {data['status']!r}.")
        p.status_set_by, p.status_set_at = (user["email"] or "").lower(), now_iso()
    if "status_note" in data:
        data["status_note"] = str(data["status_note"] or "").strip()[:300]
    was_open = (p.access_level or "org") == "org"
    for k, v in data.items():
        if k == "default_view":
            v = clean_default_view(v)
        if k == "shared_charts":
            v = clean_shared_charts(v)
        if k == "owner_email" and v is not None:
            v = (v or "").lower()
        if k == "member_roles" and v:
            v = {em.lower(): role for em, role in v.items()}
        if k == "member_roles" and "member_emails" not in data:
            # An older tab adding or changing one person sends every role it
            # holds. Somebody added since is not in it: they keep theirs
            # (a bare member reads as an editor). Taking someone off sends
            # member_emails too.
            v = {**{(em or "").lower(): role for em, role in (p.member_roles or {}).items()}, **(v or {})}
        if k == "custom_field_values":
            # Merged, like a task's: a field is cleared by sending it empty.
            from routers.tasks import _merge_custom_field_values   # lazy, like this file's other routers.tasks imports
            v = _merge_custom_field_values(db, p.custom_field_values, v or {})
        if k == "time_tracking":
            v = v if v in ("on", "off") else ""
        if k == "billed_to":
            v = str(v or "").strip()[:120]
        if k == "color":
            v = clean_project_color(v)
        if k == "icon":
            v = clean_project_icon(v)
        setattr(p, k, v)
    # A role grant is also an access grant - keep member_emails (the flat
    # "has access at all" list every other visibility check relies on) a
    # superset of member_roles' keys rather than two lists that can drift.
    if "member_roles" in data:
        p.member_emails = sorted(set(p.member_emails or []) | set((p.member_roles or {}).keys()))
    # hr_department_name is a snapshot of the picked department, never a free
    # text field - re-derived here so a client that sends only the id (or sends
    # a stale name alongside it) cannot leave the two disagreeing.
    if "hr_department_id" in data:
        dept = (db.query(models.HrDepartment)
                  .filter(models.HrDepartment.id == (p.hr_department_id or ""))
                  .first()) if p.hr_department_id else None
        p.hr_department_name = dept.name if dept else ""
        if p.hr_department_id and not dept:
            p.hr_department_id = ""
    # Picking (or clearing) a portfolio here has to move the project in that
    # portfolio's own ordered list too - see _sync_portfolio_membership.
    if "portfolio_id" in data:
        _sync_portfolio_membership(db, p.id, p.portfolio_id or "")
    went_private = (_make_tasks_private(db, p, user["email"])
                    if was_open and (p.access_level or "org") != "org" else 0)
    p.modified_at = now_iso()
    db.commit()
    db.refresh(p)
    return {**_on_live_portfolios(db, [project_to_dict(p)])[0],
            **({"tasksMadePrivate": went_private} if went_private else {})}


@router.delete("/task-projects/{project_id}")
def delete_project(project_id: str, user: dict = Depends(get_current_user),
                   db: Session = Depends(get_db)):
    """Move a project, and its tasks with it, to the Recycle Bin."""
    p = db.query(models.TaskProject).filter(models.TaskProject.id == project_id).first()
    if not p:
        raise HTTPException(404, "Project not found")
    require_project_access(db, user, p, "owner")
    # A construction job's schedule is not binned from here (12/29/2026): the
    # job lost its milestones and punch list, and the next punch item built a
    # second project beside the one in the bin.
    import construction_tasks
    construction_tasks.guard_project_delete(db, p)
    p = _lock_project(db, project_id)   # a task being made in it lands first, or is refused (_create_task)

    # Soft delete (Sept 2026). The project, and its tasks with it - the hard
    # delete took them, and a project restored empty is not a restore.
    #
    # `deleted_with` marks the tasks that went down WITH the project, which is
    # the whole trick: restore puts back exactly that set and leaves alone the
    # tasks somebody had already binned individually beforehand (those keep
    # their own blank deleted_with and stay in the Recycle Bin as themselves).
    # It also lets the bin list a project as ONE row instead of the project
    # plus its 200 tasks.
    now = now_iso()
    binned = 0
    in_project = (db.query(models.Task).execution_options(include_deleted=True)
                  .filter(models.Task.project_id == project_id,
                          (models.Task.deleted_at == "") | (models.Task.deleted_at.is_(None))).all())
    # Their subtasks too, however deep (Oct 21 2026): a subtask's own
    # project_id is blank - it reaches the project through its parent - so the
    # filter above never found one, and they stayed live under binned parents.
    from routers.tasks import _linked_outside, _live_descendants, _lock_task_rows, _release_links   # lazy, like this file's other routers.tasks imports
    going = in_project + _live_descendants(db, [x.id for x in in_project])
    gone = {x.id for x in going}
    naming = _linked_outside(db, gone) if gone else []
    _lock_task_rows(db, naming)
    _release_links(db, naming, gone)   # as a task's own delete does
    for t in going:
        t.deleted_at = now
        t.deleted_by = user["email"]
        t.deleted_with = project_id
        t.modified_at = now
        binned += 1

    # Team and portfolio membership is left INTACT, unlike the hard delete which
    # had to sever it before the row vanished. Cutting those links now would
    # make restore a lie: you would get the project back with no teams and no
    # portfolio. A binned project reads as absent everywhere (the
    # _hide_soft_deleted hook), so a team still listing it, or a portfolio still
    # counting it, resolves to nothing until it comes back.
    p.deleted_at = now
    p.deleted_by = user["email"]
    p.modified_at = now
    db.commit()
    return {"tasks": binned, "mappings": 0}


# ── Follow a project (Neil, Oct 22 2026) ─────────────────────────────────────
# Anyone who can see a project may follow or unfollow it themselves; its
# owners and editors may also add or remove other people (who must be current
# directory people who can see it). What a follower hears, and the send-time
# checks, live in task_project_follow.py. Every write locks the project row
# and re-reads it, so two people following at once both land.
class FollowerBody(BaseModel):
    email: str


def _lock_project(db: Session, project_id: str) -> models.TaskProject:
    p = (db.query(models.TaskProject).filter(models.TaskProject.id == project_id)
         .with_for_update().populate_existing().first())
    if not p:
        raise HTTPException(404, "Project not found")
    return p


def _log_followers(db: Session, p: models.TaskProject, actor: str, kind: str, detail: str) -> None:
    aid = log_activity(db, type=kind, entity_kind="project", actor_email=actor, entity_id=p.id,
                       entity_code=p.name, entity_title=p.name, detail=detail)
    p.activity_ids = list(p.activity_ids or []) + [aid]


# ── Who is on a project, one person at a time (Share panel, 01/01/2027) ──────
# The panel used to send every role it held, so a screen opened earlier dropped
# the role somebody had just been given (which then read as Editor) and put
# back a person taken off since.
class MemberRoleBody(BaseModel):
    role: str


@router.put("/task-projects/{project_id}/members/{email}")
def set_project_member(project_id: str, email: str, body: MemberRoleBody, user: dict = Depends(get_current_user),
                       db: Session = Depends(get_db)):
    """Put one person on the project, or change the role they have on it."""
    p = _lock_project(db, project_id)
    require_project_access(db, user, p, "owner")
    who = (email or "").strip().lower()
    if "@" not in who:
        raise HTTPException(422, "Pick a person to add.")
    if body.role not in PROJECT_ROLE_RANK:
        raise HTTPException(422, "Pick a role.")
    p.member_roles = {**{(k or "").lower(): r for k, r in (p.member_roles or {}).items()}, who: body.role}
    if who not in email_list(p.member_emails):
        p.member_emails = list(p.member_emails or []) + [who]
    p.modified_at = now_iso()
    db.commit()
    db.refresh(p)
    return project_to_dict(p)


@router.delete("/task-projects/{project_id}/members/{email}")
def remove_project_member(project_id: str, email: str, user: dict = Depends(get_current_user),
                          db: Session = Depends(get_db)):
    """Take one person off the project: their role and their place on it."""
    p = _lock_project(db, project_id)
    require_project_access(db, user, p, "owner")
    who = (email or "").strip().lower()
    p.member_roles = {k: r for k, r in (p.member_roles or {}).items() if (k or "").lower() != who}
    p.member_emails = [e for e in (p.member_emails or []) if not (isinstance(e, str) and e.lower() == who)]
    p.modified_at = now_iso()
    db.commit()
    db.refresh(p)
    return project_to_dict(p)


def _add_follower(p: models.TaskProject, who: str) -> bool:
    current = project_follow.followers(p)
    if who in current:
        return False
    if len(current) >= project_follow.MAX_FOLLOWERS:
        raise HTTPException(422, f"A project can have at most {project_follow.MAX_FOLLOWERS} followers.")
    p.follower_emails = current + [who]   # reassigned, not mutated - JSON column
    return True


@router.post("/task-projects/{project_id}/follow")
def follow_project(project_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Follow a project you can see. Following twice is a no-op."""
    p = _lock_project(db, project_id)
    if not project_follow.can_see_project(db, user, p):
        raise HTTPException(404, "Project not found")
    if p.archived:
        raise HTTPException(422, "This project is archived. Restore it to follow it.")
    _add_follower(p, (user.get("email") or "").lower())
    db.commit()
    db.refresh(p)
    return project_to_dict(p)


@router.delete("/task-projects/{project_id}/follow")
def unfollow_project(project_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Stop following. Always allowed for someone who follows it - even after
    losing sight of the project, so nobody is stuck on a list they cannot
    reach (they hear nothing meanwhile: task_project_follow checks sight)."""
    p = _lock_project(db, project_id)
    me = (user.get("email") or "").lower()
    current = project_follow.followers(p)
    if me not in current:
        if not project_follow.can_see_project(db, user, p):
            raise HTTPException(404, "Project not found")
        return project_to_dict(p)
    p.follower_emails = [e for e in current if e != me]
    db.commit()
    db.refresh(p)
    return project_to_dict(p) if project_follow.can_see_project(db, user, p) else {"id": p.id, "followerIds": []}


@router.post("/task-projects/{project_id}/followers")
def add_project_follower(project_id: str, body: FollowerBody, user: dict = Depends(get_current_user),
                         db: Session = Depends(get_db)):
    """An owner or editor adds someone else as a follower. They must be a
    current Nexus directory person (on the project's side of the company
    wall) who can already see the project - following grants no access."""
    p = _lock_project(db, project_id)
    require_project_access(db, user, p, "editor")
    who = (body.email or "").strip().lower()
    if not who:
        raise HTTPException(422, "Pick a person to add.")
    if p.archived:
        raise HTTPException(422, "This project is archived. Restore it to add followers.")
    problem = person_problem(db, p, who, user)
    if not problem:
        # person_problem refuses only the offboarded; a follower must also
        # be someone who can still be told anything (not inactive, not an
        # external whose access is deactivated or expired).
        emp = (db.query(models.NexusEmployee)
               .filter(func.lower(models.NexusEmployee.work_email) == who).first())
        problem = project_follow.person_lapsed(emp)
    if problem:
        raise HTTPException(422, f"{who} {problem} and can't follow projects.")
    if not project_follow.can_see_project(db, project_follow.person_user(db, who), p):
        raise HTTPException(422, f"{who} cannot see this project. Share it with them first.")
    me = (user.get("email") or "").lower()
    if _add_follower(p, who) and who != me:
        _log_followers(db, p, me, "follower_added", f"added {who} as a follower")
        task_notify(db, kind="project_follow_added", for_email=who,
                    title="You Are Following a Project",
                    body=f"{p.name} - you will hear about new tasks, completions and comments in it.")
    db.commit()
    db.refresh(p)
    return project_to_dict(p)


@router.delete("/task-projects/{project_id}/followers/{email}")
def remove_project_follower(project_id: str, email: str, user: dict = Depends(get_current_user),
                            db: Session = Depends(get_db)):
    """An owner or editor takes someone off the followers. Taking yourself off
    is DELETE /follow, which needs no role."""
    p = _lock_project(db, project_id)
    require_project_access(db, user, p, "editor")
    who = (email or "").strip().lower()
    current = project_follow.followers(p)
    if who in current:
        p.follower_emails = [e for e in current if e != who]
        me = (user.get("email") or "").lower()
        if who != me:
            _log_followers(db, p, me, "follower_removed", f"removed {who} as a follower")
        db.commit()
        db.refresh(p)
    return project_to_dict(p)


@router.post("/task-projects/backfill-teams", dependencies=[Depends(require_manager)])
def backfill_task_teams(apply: bool = False, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Give tasks the team their project already implies.

    A task's `team_id` is really an override of its project's team, but nothing
    ever set it - so every task created before teams were assigned shows "-" in
    the Team column even though the project has exactly one team. This fills
    those in.

    Only touches tasks that have NO team, and only in projects with EXACTLY ONE
    team: with several there is no right answer and guessing would be worse than
    the blank. An explicit team already on a task is never overwritten.

    Dry run by default, like dedupe_tasks and sweep_orphans."""
    single = {}
    for team in db.query(models.TaskTeam).all():
        if not team_is_approved(team):
            continue   # somebody's own grouping, not the project's team
        for pid in team_project_ids(team):
            single.setdefault(pid, []).append(team.id)
    solo = {pid: ids[0] for pid, ids in single.items() if len(ids) == 1}
    if not solo:
        return {"filled": 0, "projects": 0, "applied": apply}

    rows = (db.query(models.Task)
            .filter(models.Task.project_id.in_(list(solo.keys())))
            .all())
    # Company wall (Oct 21 2026): a manager fills in their own companies' tasks only.
    todo = [t for t in wall_tasks(db, user, rows) if not (t.team_id or "")]
    if apply:
        now = now_iso()
        for t in todo:
            t.team_id = solo[t.project_id]
            t.modified_at = now
        db.commit()
    return {"filled": len(todo), "projects": len({t.project_id for t in todo}), "applied": apply}


# Where a departing person's work goes when the offboarding form leaves the
# handover picker blank. Their supervisor first; this address is the backstop
# (Sagar, Sept 2 2026). Skipping the picker used to mean the handover simply
# did not run, which left the tasks assigned to an account that no longer
# signs in - work nobody could see, on a person nobody could reach.
HANDOVER_FALLBACK_EMAIL = "neil@greensglobal.com"
# The backstop is a setting (12/05/2026: Settings > Hiring & Onboarding >
# Offboarding Handover, routers/hr_handover.py); the address above is only its
# default, so an organization that never opens the setting behaves as before.
HANDOVER_FALLBACK_KEY = "offboarding.handover_fallback"


def handover_fallback(db: Session) -> str:
    """The backstop for a leaver's work: the person picked in Settings, else the default."""
    try:
        import scoped_settings
        saved = str(scoped_settings.saved(db, HANDOVER_FALLBACK_KEY).get("email") or "").strip().lower()
    except Exception:   # noqa: BLE001 - a setting that cannot be read never strands the work
        saved = ""
    return saved or HANDOVER_FALLBACK_EMAIL


def _handover_candidate(db: Session, candidate: str, leaving: str) -> str:
    """`candidate` if they can actually receive the work, else "".

    An address with no employee row (a shared mailbox, say) is allowed - only a
    row that says offboarded disqualifies one, so a chain of leavers can't hand
    work to another dead account."""
    candidate = (candidate or "").strip().lower()
    if not candidate or candidate == leaving:
        return ""
    row = _person_row(db, candidate)
    if row is not None and (row.status or "") == "offboarded":
        return ""
    return candidate


def _person_row(db: Session, email: str):
    """The People row for an address: the one still working here first - a
    rehire can have an old Left row beside it, and someone is gone only when
    every row says so (auth.apply_external_policy's rule)."""
    rows = (db.query(models.NexusEmployee)
              .filter(func.lower(models.NexusEmployee.work_email) == email).all())
    return next((r for r in rows if (r.status or "") != "offboarded"), rows[0] if rows else None)


def resolve_handover_target(db: Session, email: str, requested: str = "") -> str:
    """Who inherits `email`'s work: whoever the offboarding form named, else
    their supervisor (manager_email), else the backstop picked in Settings
    (handover_fallback), else the default address - so a backstop who has
    since left never strands the work."""
    leaving = (email or "").strip().lower()
    if not leaving:
        return ""
    who = _person_row(db, leaving)
    supervisor = (getattr(who, "manager_email", "") or "") if who is not None else ""
    for candidate in (requested, supervisor, handover_fallback(db), HANDOVER_FALLBACK_EMAIL):
        ok = _handover_candidate(db, candidate, leaving)
        if ok:
            return ok
    return ""


def _business_today() -> date:
    """Today on the company's clock (hr_checklists._today - Pacific), never the server's UTC day."""
    import hr_checklists
    return hr_checklists._today()


def handover_person(db: Session, email: str, to_email: str, include_completed: bool = False,
                    actor: str = "") -> dict:
    """Hand a departing person's task work to someone else. Called by HR
    offboarding - Tasks stays the single source of truth for these transitions,
    the same split routers.items.force_return_person uses for equipment.
    Operates in the CALLER's session (the caller commits); no per-task
    notifications, as this is a bulk admin action.

      • Every task assigned to them  -> reassigned to `to_email`.
      • Their project-less tasks     -> moved into a new
                                        "<name>'s previously assigned Tasks"
                                        project owned by `to_email`.
      • Everything else they held    -> ADDED to that project as an extra
                                        project (models.Task.project_ids),
                                        keeping the project it already had.
      • Projects they OWNED          -> owner transferred to `to_email`.
      • One task for `to_email`      -> "go through this and clear it", so the
                                        handover lands on someone's list
                                        instead of only in a project nobody was
                                        told about (Sagar, Sept 2 2026).

    Completed tasks are skipped unless `include_completed`.

    Tasks that already sit in a project KEEP that project - they are LINKED
    into the handover project as an extra one, not re-homed (Sagar, Sept 2
    2026: "make sure any change on a task from the new project reflects on the
    live board"). It is the same task row in both places, so an edit made from
    either view is the same edit; the handover project is one complete list of
    what the person held, and not one task comes off the board its team is
    still running. Re-homing them would also strand their section and their
    per-project custom field values, and would push the move out to Asana,
    which extra projects never do.

    Only genuinely homeless tasks (My Tasks items, project_id="") are MOVED -
    they have nowhere else to be.

    Subtasks are reassigned and linked, never moved: a subtask carries
    project_id="" and reaches its project through its parent, so re-homing one
    on its own would detach it from that parent's project. The link is what
    makes a subtask whose parent belongs to someone else still show up in the
    handover list.

    Returns {"reassigned": n, "moved": n, "linked": n, "projectsTransferred": n,
             "projectId": <new project id or "">, "taskId": <clear-up task or "">,
             "toEmail": <who received it>}."""
    out = {"reassigned": 0, "moved": 0, "linked": 0, "projectsTransferred": 0,
           "projectId": "", "taskId": "", "toEmail": ""}
    email = (email or "").strip().lower()
    to_email = (to_email or "").strip().lower()
    if not email or not to_email or email == to_email:
        return out
    out["toEmail"] = to_email
    now = now_iso()

    # Python-side because assignee_emails is a JSON list (see the daily-briefing
    # note). A shared task keeps its other assignees - only the departing person
    # is swapped out, so handing over does not quietly unassign their colleagues.
    tasks = [t for t in db.query(models.Task).all() if email in task_assignees(t)]
    if not include_completed:
        tasks = [t for t in tasks if not t.completed]
    # Field history (Oct 22 2026): each task records its new assignee and
    # project under whoever ran the offboarding.
    hist_before = {t.id: task_history.snapshot(t) for t in tasks}

    # Homeless top-level tasks are the only ones that need a new home. A subtask
    # (parent_task_id set) is never homeless - its parent holds its project.
    homeless = [t for t in tasks if not (t.project_id or "") and not (t.parent_task_id or "")]
    owned = db.query(models.TaskProject).filter(models.TaskProject.owner_email == email).all()

    # The project is created whenever there is ANYTHING to hand over, not only
    # when there are homeless tasks: it is also where the clear-up task below
    # lives, and someone inheriting a departed colleague's projects still needs
    # that prompt. Nothing to hand over -> no project, no task, no noise.
    if tasks or owned:
        who = (db.query(models.NexusEmployee)
               .filter(models.NexusEmployee.work_email == email).first())
        label = " ".join(x for x in [(getattr(who, "first_name", "") or ""),
                                     (getattr(who, "last_name", "") or "")] if x).strip() or email
        project = models.TaskProject(
            id=gen_id(), name=f"{label}'s previously assigned Tasks",
            description=f"Tasks handed over from {label} on offboarding.",
            owner_email=to_email, member_emails=[to_email], member_roles={to_email: "owner"},
            access_level="restricted", status="not_started",
            # The leaver's company while the walls are on; '' (derived) with
            # them off, like every other new project.
            company_id=((getattr(who, "company", "") or "") if who is not None else "")
            if auth._company_walls_on(db) else "",
            created_at=now, modified_at=now, created_by=actor or to_email,
        )
        db.add(project)
        db.flush()   # sessions are autoflush=False - the id must be visible below
        out["projectId"] = project.id
        homeless_ids = {t.id for t in homeless}
        for t in homeless:
            t.project_id = project.id
            out["moved"] += 1
        # Everything else is LINKED, not moved: it keeps the project it lives in
        # and gains this one as an extra, so the handover project lists all of
        # the person's work while every task stays on its own board. A JSON
        # column needs a NEW list assigned - mutating the existing one in place
        # is not seen as a change by SQLAlchemy.
        for t in tasks:
            if t.id in homeless_ids:
                continue
            extra = [pid for pid in (t.project_ids or []) if pid and pid != project.id]
            t.project_ids = extra + [project.id]
            t.modified_at = now
            out["linked"] += 1

        # The prompt to actually deal with it. Local import: routers.tasks owns
        # the code sequence and does not import this module, so there is no
        # cycle either way round.
        from routers.tasks import _next_code
        review = models.Task(
            id=gen_id(), code=_next_code(db),
            company_id=(getattr(who, "company", "") or "") if who is not None else "",
            title=f"Clear {label}'s handed-over tasks",
            description=(f"{label} has been offboarded and their open work is now yours. "
                         f"Go through this project: close what is already done, re-assign what "
                         f"belongs to someone else, and drop what no longer matters."),
            type="task", status="not_started", priority="high",
            position=time.time(),
            assignee_email="", assignee_emails=[],
            owner_email=to_email, follower_emails=[], liked_by_emails=[],
            # Private like the project it sits in: it names who left.
            access_level="restricted", project_id=project.id, project_ids=[],
            section_id="", team_id="", parent_task_id="", subtask_ids=[],
            blocked_by_ids=[], blocking_ids=[], dependency_types={}, tags=[],
            custom_field_values={},
            # A week from today where the company works - the server's own
            # day is UTC, tomorrow from 4 PM Pacific (People review, 12/29/2026).
            start_on="", due_on=(_business_today() + timedelta(days=7)).isoformat(),
            approval_status="none", completed=False, completed_at="",
            comment_ids=[], attachment_ids=[], activity_ids=[],
            created_at=now, modified_at=now, created_by=actor or to_email,
        )
        set_task_assignees(review, [to_email])
        db.add(review)
        db.flush()
        out["taskId"] = review.id

    for t in tasks:
        set_task_assignees(t, [to_email if a == email else a for a in task_assignees(t)])
        t.modified_at = now
        out["reassigned"] += 1

    # A project whose owner has left has nobody who can edit its Share panel -
    # move it with the rest of the handover rather than leaving it orphaned.
    for p in owned:
        p.owner_email = to_email
        p.member_emails = sorted(set(p.member_emails or []) | {to_email})
        p.member_roles = {**(p.member_roles or {}), to_email: "owner"}
        p.modified_at = now
        out["projectsTransferred"] += 1

    for t in tasks:
        # Quiet: one assignee line per task across a whole handover would flood
        # the Updates card and the briefing; the task's own history keeps it.
        task_history.record(db, t, hist_before[t.id], actor or "system", quiet=True)
    return out


# ── Portfolios ───────────────────────────────────────────────────────────────
class PortfolioBody(BaseModel):
    id: Optional[str] = None
    name: Optional[str] = None   # optional so PATCH can send partial bodies; required on create (guarded below)
    description: Optional[str] = ""
    color: Optional[str] = ""
    owner_email: Optional[str] = ""
    parent_id: Optional[str] = None    # "" clears it back to top level
    project_ids: Optional[list] = None
    archived: Optional[bool] = None


@router.get("/task-portfolios")
def list_portfolios(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    owner_of = project_portfolio_map(db)
    if user.get("external"):
        # A guest: only what holds a project they are on, and only those projects.
        visible = visible_project_ids(db, user)
        rows = [(p, portfolio_project_ids(p, owner_of))
                for p in wall_rows(db, user, db.query(models.TaskPortfolio).all())]
        return [portfolio_to_dict(p, [i for i in ids if i in visible])
                for p, ids in rows if _guest_portfolio(user, p, ids, visible)]
    # Company wall (Oct 21 2026): another company's portfolios, and another
    # company's projects inside one of yours, are left out.
    if auth.company_scope(user, db) is None:
        return [portfolio_to_dict(p, portfolio_project_ids(p, owner_of))
                for p in db.query(models.TaskPortfolio).all()]
    admitted = {p.id for p in wall_rows(db, user, db.query(models.TaskProject).all())}
    return [portfolio_to_dict(p, [i for i in portfolio_project_ids(p, owner_of) if i in admitted])
            for p in wall_rows(db, user, db.query(models.TaskPortfolio).all())]


@router.post("/task-portfolios", status_code=201)
def create_portfolio(body: PortfolioBody, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    if not (body.name or "").strip():
        raise HTTPException(422, "Portfolio name is required")
    now = now_iso()
    parent_id = (body.parent_id or "").strip()
    if parent_id and not db.query(models.TaskPortfolio).filter(models.TaskPortfolio.id == parent_id).first():
        raise HTTPException(404, "Parent portfolio not found")
    _require_portfolio_wall(db, user, parent_id)
    _require_projects_wall(db, user, body.project_ids)
    p = models.TaskPortfolio(
        id=new_id(db, models.TaskPortfolio, body.id), name=body.name, description=body.description or "",
        company_id=tenant_company_for_new(db, user, body.owner_email or ""),   # walls on only, like a project
        color=body.color or "", owner_email=(body.owner_email or user["email"]).lower(),
        parent_id=parent_id,
        project_ids=body.project_ids or [], archived=bool(body.archived),   # same drop as create_project had
        created_at=now, modified_at=now, created_by=user["email"],
    )
    db.add(p)
    # Creating a portfolio WITH projects picked has to tag those projects too -
    # update_portfolio already did this and create did not, so a portfolio built
    # in one go showed its members here while the Projects list badged none of
    # them.
    db.flush()
    for pid in p.project_ids or []:
        proj = db.query(models.TaskProject).filter(models.TaskProject.id == pid).first()
        if proj:
            proj.portfolio_id = p.id
    db.commit()
    db.refresh(p)
    return portfolio_to_dict(p, portfolio_project_ids(p, project_portfolio_map(db)))


@router.patch("/task-portfolios/{portfolio_id}")
def update_portfolio(portfolio_id: str, body: PortfolioBody, user: dict = Depends(get_current_user),
                     db: Session = Depends(get_db)):
    p = db.query(models.TaskPortfolio).filter(models.TaskPortfolio.id == portfolio_id).first()
    if not p:
        raise HTTPException(404, "Portfolio not found")
    _require_portfolio_wall(db, user, portfolio_id)   # company wall (Oct 21 2026)
    data = body.model_dump(exclude_unset=True, exclude={"id"})
    if (any(k != "project_ids" and _portfolio_field_differs(p, k, v) for k, v in data.items())
            and not _may_run_portfolio(user, p)):
        raise HTTPException(403, _PORTFOLIO_OWNER_ONLY)
    _require_portfolio_wall(db, user, data.get("parent_id"))
    # What list_portfolios showed, so a project linked only from its own side
    # can be taken out too (12/22/2026 - it used to come straight back).
    prev_ids = portfolio_project_ids(p, project_portfolio_map(db)) if "project_ids" in data else []
    if "project_ids" in data:
        _require_projects_wall(db, user, set(data["project_ids"] or []) - set(prev_ids) - set(p.project_ids or []))
        # Another company's projects stay in it, in place (see _keep_hidden_projects).
        data["project_ids"] = _keep_hidden_projects(db, user, prev_ids, data["project_ids"])
    if "parent_id" in data:
        parent_id = (data["parent_id"] or "").strip()
        if parent_id:
            if not db.query(models.TaskPortfolio).filter(models.TaskPortfolio.id == parent_id).first():
                raise HTTPException(404, "Parent portfolio not found")
            if _would_cycle(_portfolio_parents(db), portfolio_id, parent_id):
                # Naming the rule, not just refusing: from the Portfolios screen
                # the two portfolios can be far apart in the tree and the loop is
                # not obvious from where you are standing.
                raise HTTPException(400, "A portfolio cannot be moved inside itself or one of its own sub-portfolios.")
        data["parent_id"] = parent_id
    prev_project_ids = set(p.project_ids or []) | set(prev_ids)
    for k, v in data.items():
        if k == "owner_email" and v is not None:
            v = (v or "").lower()
        setattr(p, k, v)
    p.modified_at = now_iso()
    # A project's own portfolio_id is the source of truth ProjectsView reads for
    # its portfolio badge, but this endpoint only used to touch the portfolio's
    # side of the relationship - adding a project here never tagged the project
    # itself. Diff old vs new project_ids and update both directions.
    if "project_ids" in data:
        new_project_ids = set(p.project_ids or [])
        for pid in new_project_ids - prev_project_ids:
            proj = db.query(models.TaskProject).filter(models.TaskProject.id == pid).first()
            if proj:
                proj.portfolio_id = portfolio_id
        for pid in prev_project_ids - new_project_ids:
            proj = (db.query(models.TaskProject)
                    .filter(models.TaskProject.id == pid, models.TaskProject.portfolio_id == portfolio_id).first())
            if proj:
                proj.portfolio_id = ""
    db.commit()
    db.refresh(p)
    return portfolio_to_dict(p, portfolio_project_ids(p, project_portfolio_map(db)))


class MoveProjectsBody(BaseModel):
    project_ids: list[str]
    portfolio_id: str = ""      # "" = out of every portfolio


@router.post("/task-portfolios/move-projects")
def move_projects_between_portfolios(body: MoveProjectsBody, user: dict = Depends(get_current_user),
                                     db: Session = Depends(get_db)):
    """Move a batch of projects into one portfolio, or out of all of them.

    A project belongs to at most ONE portfolio, so a move is a remove and an add
    that must not be separable: membership is stored on both sides
    (TaskProject.portfolio_id AND TaskPortfolio.project_ids - see
    portfolio_project_ids for why, and what a half-written link looks like on
    screen). Done from the client this would be two PATCHes per project against
    two different portfolios, and an interrupted run leaves projects listed in a
    portfolio they no longer belong to. One endpoint, one transaction, both
    sides.

    Appends to the destination's order rather than sorting it: the list is
    drag-ordered by hand, and arriving projects belong at the end where someone
    can see what just landed.
    """
    ids = [i for i in dict.fromkeys(body.project_ids or []) if i]
    if not ids:
        raise HTTPException(422, "No projects selected.")
    dest = None
    if body.portfolio_id:
        dest = db.query(models.TaskPortfolio).filter(models.TaskPortfolio.id == body.portfolio_id).first()
        if not dest:
            raise HTTPException(404, "Portfolio not found")
        _require_portfolio_wall(db, user, dest.id)   # company wall (Oct 21 2026)
    found = {p.id: p for p in db.query(models.TaskProject).filter(models.TaskProject.id.in_(ids)).all()}
    if not found:
        raise HTTPException(404, "None of those projects exist.")
    # All-or-nothing across the wall, like the bulk task edit.
    _require_projects_wall(db, user, list(found))
    # Walk the CALLER's order, not the query's. `IN` comes back in whatever order
    # the database feels like, and these ids land at the end of a hand-curated
    # list - so the arrivals would sit in an order nobody chose.
    projects = [found[i] for i in ids if i in found]

    now = now_iso()
    moved, touched = [], set()
    for proj in projects:
        prev = proj.portfolio_id or ""
        if prev == (body.portfolio_id or ""):
            continue        # already where it is being sent
        if prev:
            touched.add(prev)
        proj.portfolio_id = body.portfolio_id or ""
        proj.modified_at = now
        moved.append(proj.id)

    # Drop the moved ids from every portfolio that listed them, then append to
    # the destination. Rebuilt from the stored list rather than recomputed from
    # portfolio_id, so a hand-curated order survives the move.
    if moved:
        moved_set = set(moved)
        for pf in db.query(models.TaskPortfolio).filter(models.TaskPortfolio.id.in_(touched)).all():
            pf.project_ids = [pid for pid in (pf.project_ids or []) if pid not in moved_set]
            pf.modified_at = now
        if dest is not None:
            existing = [pid for pid in (dest.project_ids or []) if pid not in moved_set]
            dest.project_ids = existing + moved
            dest.modified_at = now
    db.commit()

    return {"moved": len(moved), "portfolios": list_portfolios(user=user, db=db)}


@router.delete("/task-portfolios/{portfolio_id}", status_code=204)
def delete_portfolio(portfolio_id: str, user: dict = Depends(get_current_user),
                     db: Session = Depends(get_db)):
    p = db.query(models.TaskPortfolio).filter(models.TaskPortfolio.id == portfolio_id).first()
    if not p:
        raise HTTPException(404, "Portfolio not found")
    assert_row_wall(db, user, p)   # company wall (Oct 21 2026)
    if not _may_run_portfolio(user, p):
        raise HTTPException(403, _PORTFOLIO_OWNER_ONLY)
    # Soft delete (Sept 2026): the row stays, hidden from every read by
    # database.py's _hide_soft_deleted hook, and the Recycle Bin can put it back.
    #
    # Membership is deliberately NOT severed any more. The old hard delete
    # cleared each project's portfolio_id and re-parented sub-portfolios,
    # because the row was about to vanish and a dangling pointer renders
    # nowhere. With the row still there, cutting those links would make restore
    # a lie - you would get an empty portfolio back. Its projects and children
    # simply read as unassigned while it is binned, since every lookup of a
    # binned portfolio now comes back empty, and snap back on restore.
    p.deleted_at = now_iso()
    p.deleted_by = user["email"]
    p.modified_at = now_iso()
    db.commit()


# ── Bookmarks (a person's own pinned projects) ───────────────────────────────
# Self-service, like task_prefs.py: every read and write is scoped to the
# caller's own email and nothing here widens what anyone can see - a bookmark
# records what somebody is watching, not what they may open. So no admin gate,
# and no way to read or write anyone else's.
class BookmarkBody(BaseModel):
    project_id: str


@router.get("/task-bookmarks")
def list_bookmarks(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """This person's bookmarks, in their chosen order.

    Rows whose project is gone (deleted, or access lost) are skipped rather than
    returned as dangling ids - the dashboard would otherwise render a bookmark
    that cannot be opened, and there is nothing the reader could do about it.
    """
    rows = (db.query(models.TaskProjectBookmark)
            .filter(models.TaskProjectBookmark.owner_email == user["email"].lower())
            .order_by(models.TaskProjectBookmark.position).all())
    # Behind a company wall, a bookmark on a project over it reads as gone.
    if not rows:
        live = set()
    elif auth.company_scope(user, db) is None:
        live = {p.id for p in db.query(models.TaskProject.id).all()}   # ids only, as before
    else:
        live = {p.id for p in wall_rows(db, user, db.query(models.TaskProject).all())}
    return [{"id": r.id, "projectId": r.project_id, "position": r.position or 0}
            for r in rows if r.project_id in live]


@router.post("/task-bookmarks", status_code=201)
def add_bookmark(body: BookmarkBody, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    email = user["email"].lower()
    proj = db.query(models.TaskProject).filter(models.TaskProject.id == body.project_id).first()
    if not proj:
        raise HTTPException(404, "Project not found")
    assert_row_wall(db, user, proj)
    existing = (db.query(models.TaskProjectBookmark)
                .filter(models.TaskProjectBookmark.owner_email == email,
                        models.TaskProjectBookmark.project_id == body.project_id).first())
    if existing:
        # Idempotent: the star is a toggle and a double-click must not leave two
        # rows behind for one project.
        return {"id": existing.id, "projectId": existing.project_id, "position": existing.position or 0}
    last = (db.query(models.TaskProjectBookmark)
            .filter(models.TaskProjectBookmark.owner_email == email)
            .order_by(models.TaskProjectBookmark.position.desc()).first())
    row = models.TaskProjectBookmark(
        id=gen_id(), owner_email=email, project_id=body.project_id,
        position=((last.position or 0) + 1) if last else 0, created_at=now_iso(),
    )
    db.add(row)
    db.commit()
    return {"id": row.id, "projectId": row.project_id, "position": row.position}


@router.delete("/task-bookmarks/{project_id}", status_code=204)
def remove_bookmark(project_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    # Keyed by PROJECT, not by bookmark id: the caller is a star on a project
    # header that knows the project and nothing else.
    (db.query(models.TaskProjectBookmark)
     .filter(models.TaskProjectBookmark.owner_email == user["email"].lower(),
             models.TaskProjectBookmark.project_id == project_id).delete())
    db.commit()


# ── Teams (may belong to many projects - see the TaskTeam model docstring) ──
class TeamBody(BaseModel):
    id: Optional[str] = None
    # Set by the Teams screen's "+"; ignored (forced true) for a non-manager.
    personal: Optional[bool] = False
    # project_ids is the real field; project_id is still accepted from older
    # clients and folded into the list rather than overwriting it.
    project_ids: Optional[list] = None
    project_id: Optional[str] = None
    # Optional so a partial PATCH (e.g. assigning just projects from a
    # project's Teams checklist) doesn't have to resend the name - required
    # in practice on create, checked explicitly below.
    name: Optional[str] = None
    color: Optional[str] = ""
    icon: Optional[str] = ""
    member_emails: Optional[list] = None
    access_role: Optional[str] = None   # Share panel: owner|editor|commenter|viewer this team's roster gets on its projects
    # PATCH only: the lists the screen started from (see _merge_team_lists).
    base_project_ids: Optional[list] = None
    base_member_emails: Optional[list] = None


def _merge_team_lists(d: models.TaskTeam, data: dict) -> None:
    """Put the caller's change to a team's projects or members on top of what
    the team has NOW. A screen sends the whole list, read when it opened, so a
    project or person somebody else added since would be taken off. With the
    list it started from, only what the caller added or took off is applied;
    without one (an older tab) the list sent is the list."""
    def key(v):
        return str(v or "").strip().lower()
    for field, now in (("project_ids", team_project_ids(d)), ("member_emails", d.member_emails or [])):
        base = data.pop(f"base_{field}", None)
        if base is None or field not in data:
            continue
        base, sent = {key(x) for x in base}, [x for x in (data[field] or []) if key(x)]
        keep = {key(x) for x in sent}
        have = {key(x) for x in now}
        data[field] = ([x for x in now if key(x) in keep or key(x) not in base]
                       + [x for x in sent if key(x) not in base and key(x) not in have])


def _lock_team(db: Session, team_id: str) -> models.TaskTeam:
    d = (db.query(models.TaskTeam).filter(models.TaskTeam.id == team_id)
         .with_for_update().populate_existing().first())
    if not d:
        raise HTTPException(404, "Team not found")
    return d


def _set_team_projects(d: models.TaskTeam, ids) -> None:
    """Assign a team's projects, de-duplicated and order-preserving, and keep the
    legacy single column in step as a mirror of the first entry."""
    seen, clean = set(), []
    for pid in ids or []:
        pid = (pid or "").strip()
        if pid and pid not in seen:
            seen.add(pid)
            clean.append(pid)
    d.project_ids = clean
    d.project_id = clean[0] if clean else ""


@router.get("/task-teams")
def list_teams(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Approved teams for everyone; an unapproved one only for the person who
    made it - and for managers, who have to be able to see what they are being
    asked to approve. That is the whole of "visible to that person only":
    enforced here rather than filtered in the browser, since the unfiltered
    list is every team in the workspace."""
    rows = _team_rows(db, user)
    if user.get("external"):
        return _guest_teams(db, user, rows)
    return [team_to_dict(d) for d in rows]


def _team_rows(db: Session, user: dict, **wall) -> list:
    me = (user.get("email") or "").lower()
    is_mgr = (user.get("level") or 0) >= 3
    return [d for d in wall_teams(db, user, db.query(models.TaskTeam).all(), **wall)   # company wall first
            if team_is_approved(d) or is_mgr or (d.created_by or "").lower() == me]


def listed_teams(db: Session, user: dict, **wall) -> list:
    """The teams list_teams shows `user`, as rows. The Tasks search and the
    person page read it too: a team kept off the list is named nowhere."""
    rows = _team_rows(db, user, **wall)
    if not user.get("external"):
        return rows
    shown = {d["id"] for d in _guest_teams(db, user, rows)}
    return [d for d in rows if d.id in shown]


def _guest_teams(db: Session, user: dict, rows: list) -> list:
    """An outside guest's teams (01/01/2027): the ones they are on or made,
    and the ones on a project they see. A team only NAMED on a task they see
    comes as its name alone, no people and no other projects."""
    me = (user.get("email") or "").lower()
    visible, named, _projects = guest_reach(db, user)
    out = []
    for d in rows:
        theirs = [pid for pid in team_project_ids(d) if pid in visible]
        if theirs or me in email_list(d.member_emails) or (d.created_by or "").lower() == me:
            out.append({**team_to_dict(d), "projectId": _nz(theirs[0] if theirs else ""), "projectIds": theirs})
        elif d.id in named:
            out.append({**team_to_dict(d), "projectId": None, "projectIds": [], "memberIds": []})
    return out


@router.post("/task-teams", status_code=201)
def create_team(body: TeamBody, user: dict = Depends(get_current_user),
                db: Session = Depends(get_db)):
    """`personal=true` (the Teams screen's "+") makes a team only its creator
    can see, which grants individual project access rather than team access
    until a manager approves it.

    A non-manager gets `personal` whatever they send: the alternative is that
    anyone can mint a workspace-wide team, put themselves and a project in it,
    and read that project - approval would gate nothing.

    A personal team hands its members an individual grant on each of its
    projects (_sync_personal_team_grants), so a non-manager may only list
    projects they OWN - the same rule _require_team_edit applies to a PATCH.
    Without it the create path was the way around that check: make a team,
    name somebody else's restricted project, become an editor on it
    (Sep 30 review, item 1).
    """
    if not (body.name or "").strip():
        raise HTTPException(422, "Team name is required")
    personal = bool(body.personal) or (user.get("level") or 0) < 3
    # Every project named must be on the caller's side of the company wall -
    # managers too, who skip the owner check below (Oct 21 2026).
    _require_projects_wall(db, user, body.project_ids if body.project_ids is not None else [body.project_id])
    if not is_manager(user):
        asked = body.project_ids if body.project_ids is not None else [body.project_id]
        for pid in {(p or "").strip() for p in (asked or []) if (p or "").strip()}:
            proj = db.query(models.TaskProject).filter(models.TaskProject.id == pid).first()
            if not proj:
                raise HTTPException(404, "Project not found")
            require_project_access(db, user, proj, "owner")
    d = models.TaskTeam(id=new_id(db, models.TaskTeam, body.id), name=body.name, color=body.color or "",
                        icon=body.icon or "", member_emails=body.member_emails or [],
                        created_at=now_iso(), created_by=user["email"],
                        approval_status="personal" if personal else "approved",
                        granted_emails={}, company_id=tenant_company_for_new(db, user))
    _set_team_projects(d, body.project_ids if body.project_ids is not None
                       else ([body.project_id] if body.project_id else []))
    db.add(d)
    db.flush()
    _sync_personal_team_grants(db, d, user)
    db.commit()
    db.refresh(d)
    return team_to_dict(d)


def _require_team_edit(db: Session, user: dict, d: models.TaskTeam, data: dict) -> None:
    """Who may PATCH a team (Sep 30 review: the endpoint had no check at all).

    - A manager may change any team - the same cutoff list_teams and
      create_team use to tell a workspace team from a personal one.
    - The creator may change their own team while it is unapproved (personal
      or pending) - the same person request_team_approval accepts.
    - Anybody else may only move the team on or off projects they OWN: that is
      the project Share panel and the project form attaching a workspace team
      to their project. They may not touch its name, members or icon, and may
      not change its access_role, which applies on every project the team
      serves (resending the current role is not a change).

    Whatever the route, a non-manager can only ADD a project they own: a team
    hands its members access to its projects, so listing somebody else's
    restricted project would be a way in.
    """
    if "project_ids" in data or "project_id" in data:
        # The company wall on every project the team is put on - managers
        # included, who return just below (Oct 21 2026).
        _require_projects_wall(db, user, data["project_ids"] if "project_ids" in data else [data["project_id"]])
    if is_manager(user):
        return
    me = (user.get("email") or "").lower()
    is_creator = bool(me) and (d.created_by or "").lower() == me and not team_is_approved(d)
    if not is_creator:
        allowed = {"project_ids", "project_id"}
        if data.get("access_role") in (None, d.access_role or "editor"):
            allowed.add("access_role")
        if set(data) - allowed:
            raise HTTPException(403, "Only a manager or the team's creator can change this team.")
    if "project_ids" not in data and "project_id" not in data:
        return
    new_ids = data["project_ids"] if "project_ids" in data else [data["project_id"]]
    new_ids = {(p or "").strip() for p in (new_ids or []) if (p or "").strip()}
    old_ids = set(team_project_ids(d))
    # The creator of an unapproved team may drop a project from it (that only
    # withdraws grants); everybody else answers for each project they move.
    changed = (new_ids - old_ids) if is_creator else (new_ids ^ old_ids)
    for pid in changed:
        proj = db.query(models.TaskProject).filter(models.TaskProject.id == pid).first()
        if not proj:
            raise HTTPException(404, "Project not found")
        require_project_access(db, user, proj, "owner")


@router.patch("/task-teams/{team_id}")
def update_team(team_id: str, body: TeamBody, user: dict = Depends(get_current_user),
                db: Session = Depends(get_db)):
    d = _lock_team(db, team_id)
    assert_team_wall(db, user, d)   # company wall (Oct 21 2026)
    data = body.model_dump(exclude_unset=True, exclude={"id"})
    _merge_team_lists(d, data)
    _require_team_edit(db, user, d, data)
    before = _team_pairs(d)
    # Projects go through _set_team_projects so the legacy mirror can never
    # drift from the list; a lone project_id from an old client is treated as
    # "this team's projects are exactly [that one]", which is what it meant.
    if "project_ids" in data:
        _set_team_projects(d, data.pop("project_ids"))
        data.pop("project_id", None)
    elif "project_id" in data:
        _set_team_projects(d, [data.pop("project_id")])
    # approval_status is decided by the approval endpoints, never by a plain
    # PATCH - otherwise a client could approve its own team.
    data.pop("approval_status", None)
    for k, v in data.items():
        setattr(d, k, v)
    # Members or projects may have moved; an unapproved team's individual grants
    # have to follow, or removing somebody from the team leaves their access.
    _sync_personal_team_grants(db, d, user, before)
    db.commit()
    db.refresh(d)
    return team_to_dict(d)


@router.delete("/task-teams/{team_id}", status_code=204)
def delete_team(team_id: str, user: dict = Depends(get_current_user),
                db: Session = Depends(get_db)):
    """Bin a team. Its tasks KEEP their team_id (the old hard delete cleared it,
    because the team row was going away) - a lookup of a binned team comes back
    empty so the Team cell reads blank meanwhile, and restoring the team puts
    every one of those tasks back in it without having to remember which."""
    t = (db.query(models.TaskTeam).execution_options(include_deleted=True)
         .filter(models.TaskTeam.id == team_id).with_for_update().populate_existing().first())
    if not t:
        raise HTTPException(404, "Team not found")
    assert_team_wall(db, user, t)   # company wall (Oct 21 2026)
    # Same people who may edit it: a manager any team, the creator their own
    # unapproved one. Binning an approved team takes access from everybody it
    # serves, so it is not something any signed-in person may do.
    me = (user.get("email") or "").lower()
    if not is_manager(user) and not (me and (t.created_by or "").lower() == me and not team_is_approved(t)):
        raise HTTPException(403, "Only a manager or the team's creator can delete this team.")
    # An unapproved team's grants are its own doing, so they go when it does -
    # otherwise binning a personal team silently leaves everybody it added on
    # the project.
    _withdraw_personal_team_grants(db, t)
    t.deleted_at = now_iso()
    t.deleted_by = user["email"]
    db.commit()


# ── Member requests ──────────────────────────────────────────────────────────
class MemberRequestBody(BaseModel):
    id: Optional[str] = None
    team_id: str
    user_email: str
    kind: Optional[str] = "add"


class DecideBody(BaseModel):
    status: str  # approved | rejected


@router.get("/task-member-requests")
def list_member_requests(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    rows = db.query(models.TaskMemberRequest).all()
    if auth.company_scope(user, db) is not None:
        # Company wall (Oct 21 2026): a request is on its team's side. One
        # whose team is gone cannot be placed, so it is left out.
        teams = {t.id for t in wall_teams(db, user, db.query(models.TaskTeam).all())}
        rows = [m for m in rows if m.department_id in teams]
    if user.get("external"):   # a guest: what they asked for, and what was asked for them
        me = (user.get("email") or "").lower()
        rows = [m for m in rows if me in ((m.requested_by or "").lower(), (m.user_email or "").lower())]
    return [member_request_to_dict(m) for m in rows]


@router.post("/task-member-requests", status_code=201)
def raise_member_request(body: MemberRequestBody, user: dict = Depends(get_current_user),
                         db: Session = Depends(get_db)):
    req_team = db.query(models.TaskTeam).filter(models.TaskTeam.id == body.team_id).first()
    assert_team_wall(db, user, req_team)   # company wall (Oct 21 2026)
    m = models.TaskMemberRequest(
        id=new_id(db, models.TaskMemberRequest, body.id), department_id=body.team_id,
        user_email=(body.user_email or "").lower(), kind=body.kind or "add",
        requested_by=user["email"], status="pending", created_at=now_iso(),
        decided_at="", decided_by="",
    )
    db.add(m)
    team = db.query(models.TaskTeam).filter(models.TaskTeam.id == body.team_id).first()
    team_name = team.name if team else "a team"
    task_notify(db, kind="member_request", for_email="admins",
                title="Team Member Request",
                body=f"{user['email']} requested to {m.kind} {m.user_email} for {team_name}",
                department_id=body.team_id, request_id=m.id,
                nexus_action={"view": "tasks", "sub": "teams", "label": "Review request"})
    db.commit()
    db.refresh(m)
    return member_request_to_dict(m)


@router.post("/task-member-requests/{request_id}/decide")
def decide_member_request(request_id: str, body: DecideBody, user: dict = Depends(get_current_user),
                          db: Session = Depends(get_db)):
    if user["level"] < 4:  # administrator+
        raise HTTPException(403, "Only administrators can decide member requests")
    m = db.query(models.TaskMemberRequest).filter(models.TaskMemberRequest.id == request_id).first()
    if not m:
        raise HTTPException(404, "Request not found")
    assert_team_wall(db, user, db.query(models.TaskTeam).filter(models.TaskTeam.id == m.department_id).first())
    if m.status != "pending":
        raise HTTPException(400, "Request already decided")
    m.status = "approved" if body.status == "approved" else "rejected"
    m.decided_at = now_iso()
    m.decided_by = user["email"]
    if m.status == "approved":
        team = (db.query(models.TaskTeam).filter(models.TaskTeam.id == m.department_id)
                .with_for_update().populate_existing().first())
        if team:
            before = _team_pairs(team)
            members = [e for e in (team.member_emails or [])]
            if m.kind == "add" and m.user_email not in members:
                members.append(m.user_email)
            elif m.kind == "remove":
                members = [e for e in members if e != m.user_email]
            team.member_emails = members
            _sync_personal_team_grants(db, team, user, before)
    task_notify(db, kind=("request_approved" if m.status == "approved" else "request_rejected"),
                for_email=m.requested_by, title=f"Member Request {m.status.title()}",
                body=f"Your request to {m.kind} {m.user_email} was {m.status}.",
                department_id=m.department_id, request_id=m.id,
                nexus_action={"view": "tasks", "sub": "teams", "label": "View team"})
    db.commit()
    db.refresh(m)
    return member_request_to_dict(m)


# ── Project templates & project copying ──────────────────────────────────────
# Asana's "New project" dialog, three ways in: Blank, Use a template, Copy an
# existing project. One engine underneath - _snapshot_project captures,
# _build_from_payload builds - so a fix to either half reaches all of them. A
# second row-copying routine alongside this would drift the way the Asana import
# used to drift from the pull (see the asana_sync contract note in CLAUDE.md).
#
# A TEMPLATE IS A BLUEPRINT: structure only.
#   Carried:  name/description/color as DEFAULTS, sections, tasks (title,
#             description, type, priority, tags, estimate, milestone, subtask
#             nesting, dependencies), dates as day OFFSETS, task custom-field
#             values, and the DEFINITIONS of the custom fields and custom
#             statuses the project uses.
#   Dropped:  every person and every access decision - owner, members and their
#             roles, teams, task assignees and followers, portfolio, People
#             department, and the visibility setting. Those are asked for when
#             the template is USED, because they belong to the new project and
#             not to the one that happened to be captured.
#
# A COPY (Duplicate / "from an existing project") is the opposite: it is meant
# to be the same project again, so it carries the people and the settings too.
# Same payload shape, `blueprint: false`, and the caller picks which parts to
# keep.
# (date/timedelta now come from the top of the file - the handover above needs
# them too, and two imports of the same names is what ruff's F811 flags.)
from routers.task_config import (normalize_field_options,   # noqa: E402
                                 _dump_applies_to, _parse_applies_to)

PAYLOAD_VERSION = 2
BUILTIN_STATUSES = {"not_started", "in_progress", "completed", "recurring"}
# Color rules may also name "missed" (task_color_rules.BUILTIN_STATUSES) -
# a copy keeps such a condition as it is.
RULE_STATUSES = BUILTIN_STATUSES | {"missed"}


def project_template_to_dict(t: models.TaskProjectTemplate) -> dict:
    payload = t.payload if isinstance(t.payload, dict) else {}
    tasks = payload.get("tasks") or []
    return {
        "id": t.id, "name": t.name, "description": t.description or "",
        "color": _nz(t.color), "category": t.category or "",
        "sourceProjectId": _nz(t.source_project_id), "sourceProjectName": t.source_project_name or "",
        "accessLevel": t.access_level or "org", "ownerId": _nz(t.owner_email),
        "archived": bool(t.archived), "useCount": t.use_count or 0,
        "lastUsedAt": _nz(t.last_used_at),
        "createdAt": t.created_at or "", "modifiedAt": t.modified_at or "",
        "createdBy": _nz(t.created_by),
        # Rollups, so the Templates grid can describe a template without every
        # card having to walk the payload itself.
        "taskCount": len(tasks),
        "sectionCount": len(payload.get("sections") or []),
        "fieldCount": len(payload.get("customFields") or []),
        "statusCount": len(payload.get("customStatuses") or []),
        # Payload format this row was captured in. A template saved before
        # custom fields/statuses were part of the snapshot reads as outdated, so
        # the Templates screen can offer to re-capture it instead of quietly
        # building projects that are missing their columns.
        "payloadVersion": int(payload.get("version") or 1),
        "outdated": int(payload.get("version") or 1) < PAYLOAD_VERSION,
        "hasDates": any(x.get("dueOffset") is not None or x.get("startOffset") is not None for x in tasks),
        # Defaults the "use" form pre-fills with - the template's suggestion,
        # never a setting it imposes.
        "defaults": {
            "name": (payload.get("project") or {}).get("name") or t.name,
            "description": (payload.get("project") or {}).get("description") or "",
            "color": (payload.get("project") or {}).get("color") or t.color or "",
        },
        "payload": payload,
    }


def _iso_day(value: str):
    """Parse a stored yyyy-mm-dd, or None for blank/garbage. Task dates are
    validated on write (_check_iso_date in tasks.py), but a snapshot may capture
    rows written before that existed."""
    try:
        return date.fromisoformat((value or "")[:10])
    except (ValueError, TypeError):
        return None


def _project_task_tree(db: Session, project_id: str) -> list:
    """Every task belonging to a project, parents before their children.

    Top-level rows are found by project_id; subtasks are reached through their
    parent's subtask_ids, because a subtask carries project_id="" and belongs to
    its project only through that parent - the same rule handover_person above
    relies on. `seen` guards cycles and repeats, so a malformed subtask_ids list
    cannot spin here.

    Reads the project's own rows and then, a level at a time, the tasks their
    subtask lists name (12/16/2026) - it used to read every task row to
    snapshot one project. Same rows, same order."""
    own = (models.Task.project_id == project_id) if project_id else (
        (models.Task.project_id == "") | models.Task.project_id.is_(None))
    roots = [t for t in db.query(models.Task).filter(own).all() if not (t.parent_task_id or "")]
    by_id = {t.id: t for t in roots}
    level = roots
    while level:
        want = sorted({sid for t in level for sid in (t.subtask_ids or []) if sid and sid not in by_id})
        level = []
        for i in range(0, len(want), 500):
            level += db.query(models.Task).filter(models.Task.id.in_(want[i:i + 500])).all()
        by_id.update({t.id: t for t in level})
    roots.sort(key=lambda t: ((t.position if t.position is not None else 0.0), t.created_at or ""))
    out, seen = [], set()

    def walk(t):
        if t.id in seen:
            return
        seen.add(t.id)
        out.append(t)
        for sid in (t.subtask_ids or []):
            child = by_id.get(sid)
            if child is not None:
                walk(child)

    for r in roots:
        walk(r)
    return out


def _scoped_to(row, project_id: str) -> bool:
    """Whether a custom field / custom status is scoped to this project
    specifically. An EMPTY project_ids means "every project" for both models -
    global, and so not something a template needs to re-create."""
    return project_id in [p for p in (getattr(row, "project_ids", None) or []) if p]


def _snapshot_project(db: Session, p: models.TaskProject, *, blueprint: bool,
                      include_tasks: bool = True, include_subtasks: bool = True,
                      include_completed: bool = False, include_assignees: bool = True,
                      include_members: bool = True, include_dates: bool = True) -> dict:
    """Capture a project as a payload. Pure read - writes nothing.

    `blueprint=True` is the template capture: people and access decisions are
    left out entirely (see the module note above), so include_assignees /
    include_members are ignored in that mode rather than silently half-honored.
    """
    if blueprint:
        include_assignees = False
        include_members = False

    sections = (db.query(models.TaskSection)
                .filter(models.TaskSection.project_id == p.id).all())
    sections.sort(key=lambda s: (s.position or 0, s.name or ""))
    section_key = {s.id: i for i, s in enumerate(sections)}

    rows = _project_task_tree(db, p.id) if include_tasks else []
    if not include_subtasks:
        rows = [t for t in rows if not (t.parent_task_id or "")]
    if not include_completed:
        rows = [t for t in rows if not t.completed]
    keep = {t.id for t in rows}
    task_key = {t.id: i for i, t in enumerate(rows)}

    # ── Custom fields and statuses ───────────────────────────────────────────
    # Captured so the new project arrives with the columns and board columns the
    # blueprint was designed around, instead of a "Phase" value with no Phase
    # column to render it in. Two sources, unioned:
    #   • everything SCOPED to this project (its own columns), and
    #   • anything a captured row actually holds a value for, even if that
    #     definition is global - the value has to have somewhere to land.
    all_fields = db.query(models.TaskCustomField).all()
    used_field_ids = {fid for t in rows
                      for fid in (t.custom_field_values or {}) if fid}
    used_field_ids |= {fid for fid in (p.custom_field_values or {}) if fid}
    # ...and any field a color rule tests, so the copy's rules have it to test.
    used_field_ids |= _color_rule_field_ids(p)
    field_rows = [f for f in all_fields if _scoped_to(f, p.id) or f.id in used_field_ids]
    field_rows.sort(key=lambda f: (f.name or "").lower())
    field_key = {f.id: i for i, f in enumerate(field_rows)}

    all_statuses = db.query(models.TaskCustomStatus).all()
    used_status_ids = {(t.status or "") for t in rows} - BUILTIN_STATUSES
    used_status_ids |= _color_rule_status_ids(p) - BUILTIN_STATUSES
    status_rows = [s for s in all_statuses if _scoped_to(s, p.id) or s.id in used_status_ids]
    status_rows.sort(key=lambda s: (s.position or 0, (s.label or "").lower()))
    status_key = {s.id: i for i, s in enumerate(status_rows)}

    def field_values(raw):
        """Re-key {fieldId: value} onto the payload's own field keys. A value
        whose definition was not captured is dropped - it could only be
        re-attached by guessing."""
        if not isinstance(raw, dict):
            return {}
        return {str(field_key[fid]): v for fid, v in raw.items()
                if fid in field_key and v not in ("", None)}

    # Anchor day for the date offsets: the project's own start, else the
    # earliest date anywhere in the snapshot. Without one, dates are dropped -
    # an offset needs something to be an offset FROM.
    anchor = _iso_day(p.start_on) if include_dates else None
    if include_dates and anchor is None:
        days = [d for t in rows for d in (_iso_day(t.start_on), _iso_day(t.due_on)) if d]
        anchor = min(days) if days else None

    def offset(value):
        d = _iso_day(value) if (include_dates and anchor) else None
        return (d - anchor).days if d else None

    # Checklist lines ride along as titles (never ticked, never assigned - a
    # blueprint has no people in it).
    checklist_by_task: dict[str, list] = {}
    if keep:
        for item in (db.query(models.TaskChecklistItem)
                     .filter(models.TaskChecklistItem.task_id.in_(list(keep)))
                     .order_by(models.TaskChecklistItem.position, models.TaskChecklistItem.created_at).all()):
            checklist_by_task.setdefault(item.task_id, []).append(item.title or "")

    snap_tasks = []
    for t in rows:
        parent = t.parent_task_id or ""
        status = t.status or "not_started"
        snap_tasks.append({
            "checklist": [x for x in checklist_by_task.get(t.id, []) if x],
            "key": task_key[t.id],
            # A kept subtask whose parent was filtered out is promoted to
            # top-level rather than dropped - losing the work would be worse
            # than losing its nesting.
            "parentKey": task_key.get(parent) if parent in keep else None,
            "sectionKey": section_key.get(t.section_id or ""),
            "title": t.title, "description": t.description or "",
            "type": t.type or "task",
            # A built-in status rides as itself; a custom one rides as a key
            # into customStatuses, because its real id may not exist yet in the
            # workspace this template is later used in.
            "status": status if status in BUILTIN_STATUSES else "",
            "statusKey": status_key.get(status),
            "completedAt": "" if blueprint else (t.completed_at or ""),
            "priority": t.priority or "medium",
            "tags": list(t.tags or []),
            "assigneeEmail": (t.assignee_email or "") if include_assignees else "",
            "assigneeEmails": (task_assignees(t) if include_assignees else []),
            "followerEmails": list(t.follower_emails or []) if include_assignees else [],
            "estimateHours": t.estimate_hours,
            "isMilestone": bool(t.is_milestone),
            # Show On Card - never a picked image, whose file is not copied.
            "cardPreview": task_card_preview.copyable(getattr(t, "card_preview", "")),
            # Blueprint tasks inherit the new project's visibility rather than
            # carrying the old project's.
            "accessLevel": "" if blueprint else (t.access_level or "org"),
            "customFieldValues": field_values(t.custom_field_values),
            "startOffset": offset(t.start_on),
            "dueOffset": offset(t.due_on),
            # Only dependencies BETWEEN snapshot tasks survive - a blocker
            # outside the project is a link the copy has no counterpart for.
            "blockedByKeys": [task_key[b] for b in (t.blocked_by_ids or []) if b in keep],
            "dependencyTypes": {str(task_key[b]): v for b, v in (t.dependency_types or {}).items() if b in keep},
        })

    project_block = {
        "name": p.name, "description": p.description or "", "color": p.color or "",
        "icon": getattr(p, "icon", "") or "",
        "startOffset": (_iso_day(p.start_on) - anchor).days if (anchor and _iso_day(p.start_on)) else None,
        "dueOffset": (lambda d: (d - anchor).days if (d and anchor) else None)(_iso_day(p.due_on)),
        "customFieldValues": field_values(p.custom_field_values),
    }
    if not blueprint:
        # A copy is the same project again, so it keeps who is on it and where
        # it is filed. A blueprint deliberately holds none of this.
        project_block.update({
            "accessLevel": p.access_level or "org",
            "portfolioId": p.portfolio_id or "",
            "hrDepartmentId": p.hr_department_id or "",
            "hrDepartmentName": p.hr_department_name or "",
            "ownerEmail": p.owner_email or "",
            "billedTo": getattr(p, "billed_to", "") or "",
            "timeTracking": p.time_tracking or "",
            "defaultView": p.default_view if isinstance(p.default_view, dict) else None,
            "memberEmails": list(p.member_emails or []) if include_members else [],
            "memberRoles": dict(p.member_roles or {}) if include_members else {},
            "teamIds": [d.id for d in db.query(models.TaskTeam).all() if p.id in team_project_ids(d)],
        })

    return {
        "version": PAYLOAD_VERSION,
        "blueprint": bool(blueprint),
        "anchor": anchor.isoformat() if anchor else "",
        "project": project_block,
        "customFields": [{
            "key": field_key[f.id], "id": f.id, "name": f.name, "description": f.description or "",
            "type": f.type or "text",
            "options": normalize_field_options(f.options if isinstance(f.options, list) else []),
            "required": bool(f.required), "readOnly": bool(f.read_only),
            "appliesTo": _parse_applies_to(f.applies_to),
            # Whether the SOURCE scoped it to that project. A global definition
            # is left global on rebuild rather than being narrowed to the new
            # project, which would take it off every board that has it today.
            "scoped": _scoped_to(f, p.id),
            # Formula columns (Oct 22 2026): the expression travels by field
            # NAME, so it reads the same against the rebuilt project's fields.
            **({"formula": getattr(f, "formula", "") or "",
                "formulaFormat": getattr(f, "formula_format", None) or {}}
               if (f.type or "") == "formula" else {}),
        } for f in field_rows],
        "customStatuses": [{
            "key": status_key[s.id], "id": s.id, "label": s.label, "color": s.color or "",
            "position": s.position or 0, "scoped": _scoped_to(s, p.id),
        } for s in status_rows],
        "sections": [{"key": section_key[s.id], "name": s.name, "position": s.position or 0,
                      # A Custom-grouping section stays one (the grouping only offers those).
                      "custom": bool(getattr(s, "custom", False))} for s in sections],
        "tasks": snap_tasks,
        # Conditional row colors (Oct 22 2026), re-keyed like everything else.
        "colorRules": _snapshot_color_rules(p, field_key, status_key, section_key, blueprint=blueprint),
    }


# ── Color rules through a copy or a template (Oct 22 2026) ──────────────────
# A rule's references are re-keyed onto the payload's own keys - "cf:#3" for
# the fourth captured field, "#2" for a section, "status:#1" for a custom
# status - and resolved back to real ids when the payload is built. Anything a
# rule points at that the copy will not have is dropped from it: a field or
# status that was not captured, a section that is gone, a person who is not in
# the directory (and every person in a TEMPLATE, which carries no people). A
# rule left with no conditions is dropped whole; nothing that cannot be
# resolved is ever guessed at.
_SEC_KEY = "#"
_STATUS_KEY = "status:#"


def _rules_of(p) -> list:
    rules = getattr(p, "color_rules", None)
    return [r for r in rules if isinstance(r, dict)] if isinstance(rules, list) else []


def _color_rule_field_ids(p) -> set:
    return {str(c.get("field"))[3:] for r in _rules_of(p) for c in (r.get("conditions") or [])
            if isinstance(c, dict) and str(c.get("field") or "").startswith("cf:")}


def _color_rule_status_ids(p) -> set:
    out = set()
    for r in _rules_of(p):
        for c in (r.get("conditions") or []):
            if isinstance(c, dict) and c.get("field") == "status":
                v = c.get("value")
                out |= {x for x in (v if isinstance(v, list) else [v]) if isinstance(x, str)}
    return out


def _snapshot_color_rules(p, field_key: dict, status_key: dict, section_key: dict, *, blueprint: bool) -> list:
    from task_color_rules import OP_KIND
    out = []
    for r in _rules_of(p):
        conds = []
        for c in (r.get("conditions") or []):
            if not isinstance(c, dict):
                continue
            field, op, value = str(c.get("field") or ""), str(c.get("op") or ""), c.get("value")
            c2 = dict(c)
            if field.startswith("cf:"):
                key = field_key.get(field[3:])
                if key is None:
                    continue
                c2["field"] = f"cf:#{key}"
            elif field == "status" and op != "is_empty":
                vals = value if isinstance(value, list) else [value]
                mapped = [v if v in RULE_STATUSES else (f"{_STATUS_KEY}{status_key[v]}" if v in status_key else None)
                          for v in vals]
                mapped = [v for v in mapped if v is not None]
                if not mapped:
                    continue
                c2["value"] = mapped if isinstance(value, list) else mapped[0]
            elif field == "section" and op != "is_empty":
                if value not in section_key:
                    continue
                c2["value"] = f"{_SEC_KEY}{section_key[value]}"
            if OP_KIND.get(op) == "person" and blueprint:
                continue
            conds.append(c2)
        if conds:
            out.append({**r, "conditions": conds})
    return out


def _rebuild_color_rules(db: Session, user: dict, p, rules, field_ids: dict, status_ids: dict,
                         section_ids: dict) -> list:
    """The payload's rules on the NEW project `p`, each one validated the way
    the editor's save is; one that still fails is left off, never the build."""
    from task_color_rules import OP_KIND, MAX_RULES, clean_rules
    from routers.task_config import normalize_field_options
    fields = {f.id: f for f in db.query(models.TaskCustomField).all()}
    out = []
    for r in (rules if isinstance(rules, list) else [])[:MAX_RULES]:
        if not isinstance(r, dict):
            continue
        conds = []
        for c in (r.get("conditions") or []):
            if not isinstance(c, dict):
                continue
            field, op, value = str(c.get("field") or ""), str(c.get("op") or ""), c.get("value")
            c2 = dict(c)
            if field.startswith("cf:#"):
                fid = field_ids.get(field[4:])
                f = fields.get(fid) if fid else None
                if f is None:
                    continue
                c2["field"] = f"cf:{fid}"
                if (f.type or "text").lower() in ("select", "multiselect") and op not in ("is_empty", "is_not_empty"):
                    have = {o["id"] for o in normalize_field_options(f.options or [])}
                    vals = value if isinstance(value, list) else [value]
                    if any(v not in have for v in vals):
                        continue
            elif field.startswith("cf:"):
                continue   # a raw id never travels in a payload
            elif field == "status" and op != "is_empty":
                vals = value if isinstance(value, list) else [value]
                mapped = [v if v in RULE_STATUSES else status_ids.get(str(v)[len(_STATUS_KEY):])
                          if str(v).startswith(_STATUS_KEY) else None for v in vals]
                mapped = [v for v in mapped if v]
                if not mapped:
                    continue
                c2["value"] = mapped if isinstance(value, list) else mapped[0]
            elif field == "section" and op != "is_empty":
                raw = str(value or "")
                try:
                    sid = section_ids.get(int(raw[len(_SEC_KEY):])) if raw.startswith(_SEC_KEY) else None
                except ValueError:
                    sid = None
                if not sid:
                    continue
                c2["value"] = sid
            if OP_KIND.get(op) == "person":
                who = str(value or "").strip().lower()
                if not who or db.query(models.NexusEmployee).filter(
                        func.lower(models.NexusEmployee.work_email) == who).first() is None:
                    continue
            conds.append(c2)
        if not conds:
            continue
        candidate = {**r, "conditions": conds}
        try:
            out += clean_rules(db, user, p, [candidate], existing=[])
        except HTTPException:
            continue
    return out


def _widen_scope(row, project_id: str) -> None:
    """Make an existing definition visible on `project_id` as well.

    An EMPTY project_ids means "every project" for both TaskCustomField and
    TaskCustomStatus, which is already broader than what is being asked for -
    turning it into a one-project list here would take an existing column off
    every board that shows it today."""
    scope = [x for x in (getattr(row, "project_ids", None) or []) if x]
    if scope and project_id not in scope:
        row.project_ids = scope + [project_id]


def _adopt_legacy_definitions(db: Session, payload: dict, project_id: str) -> None:
    """Scope the custom fields and statuses a VERSION 1 payload refers to.

    v1 templates predate customFields/customStatuses in the payload and stored
    task values keyed by the real field id. Nothing declared those definitions,
    so a project built from such a template arrived with the values present but
    no column to render them in - the fields were simply invisible on the new
    board (reported Aug 2026: "Category and SAIT are missing").

    Rather than make people re-capture every template they already saved, the
    ids a v1 payload mentions are looked up and widened to cover the new
    project. A field that has since been deleted is skipped; its values are
    dropped by coerce_custom_field_values anyway."""
    field_ids, status_ids = set(), set()
    for spec in (payload.get("tasks") or []):
        field_ids |= {k for k in (spec.get("customFieldValues") or {}) if k}
        st = spec.get("status") or ""
        if st and st not in BUILTIN_STATUSES:
            status_ids.add(st)
    field_ids |= {k for k in ((payload.get("project") or {}).get("customFieldValues") or {}) if k}

    for f in db.query(models.TaskCustomField).filter(models.TaskCustomField.id.in_(field_ids or [""])).all():
        _widen_scope(f, project_id)
    for st in db.query(models.TaskCustomStatus).filter(models.TaskCustomStatus.id.in_(status_ids or [""])).all():
        _widen_scope(st, project_id)


def _resolve_custom_fields(db: Session, payload: dict, project_id: str, user: dict | None = None) -> dict:
    """Make sure every custom field the payload names exists, and is visible on
    the new project. Returns {payloadKey: realFieldId}.

    The source's OWN field first, by its id, while it is still there with the
    same type: two projects can each have a "Phase" with options of its own
    (01/01/2027 - a copy took the other project's, and every value was lost).
    Else matched by NAME + TYPE against what the workspace already has, so
    using a template twice reuses one "Phase" column rather than minting
    "Phase", "Phase", "Phase" - but only one that has every option the payload
    brings; a "Phase" without them is another field. (Asana-derived fields key on asana_gid instead - see
    TaskCustomField - so a field that belongs to the sync is matched on that and
    never merged with a same-named Nexus-only one.)

    A definition the source had SCOPED to its project is scoped to the new
    project as well; a global one is left global - narrowing it here would take
    an existing column off every other board that shows it."""
    out = {}
    # Behind a company wall only definitions the caller's companies can use
    # are matched, and a new one is stamped like a hand-made field (Oct 21 2026).
    scope = auth.company_scope(user, db) if user is not None else None
    existing = [f for f in db.query(models.TaskCustomField).order_by(models.TaskCustomField.id).all()
                if config_admits(getattr(f, "company_id", "") or "", scope)]
    def new_company():   # only asked when a definition is actually minted
        return config_company_for_new(db, user, [project_id]) if user is not None else ""
    by_id = {f.id: f for f in existing}
    by_name = {}
    for f in existing:
        by_name.setdefault(((f.name or "").strip().lower(), (f.type or "text").lower()), []).append(f)

    def labels(options):
        return {o["label"].strip().lower() for o in normalize_field_options(options or [])}

    for spec in (payload.get("customFields") or []):
        name = (spec.get("name") or "").strip()
        if not name:
            continue
        kind = (spec.get("type") or "text").lower()
        f = by_id.get(str(spec.get("id") or ""))
        if f is None or (f.type or "text").lower() != kind:
            f = next((x for x in by_name.get((name.lower(), kind), [])
                      if labels(spec.get("options")) <= labels(x.options)), None)
        if f is None:
            f = models.TaskCustomField(
                id=gen_id(), name=name, description=spec.get("description") or "",
                type=kind, options=normalize_field_options(spec.get("options") or []),
                # A brand-new definition starts scoped to the project that
                # needed it, never workspace-wide: an unscoped field becomes a
                # column on every board in Nexus (see TaskCustomField.project_ids).
                project_ids=[project_id],
                required=bool(spec.get("required")), read_only=bool(spec.get("readOnly")),
                applies_to=_dump_applies_to(spec.get("appliesTo") or ["task"]),
                asana_gid="", company_id=new_company(),
                # A formula comes across as written; one that no longer
                # parses (an older payload) shows #Error on the list
                # rather than failing the whole rebuild.
                formula=str(spec.get("formula") or "")[:task_formula.MAX_LENGTH] if kind == "formula" else "",
                formula_format=task_formula.normalize_format(spec.get("formulaFormat")) if kind == "formula" else {},
            )
            db.add(f)
            db.flush()   # autoflush=False - the id must be visible to the tasks below
            by_name.setdefault((name.lower(), kind), []).append(f)
        elif spec.get("scoped"):
            _widen_scope(f, project_id)
        out[str(spec.get("key"))] = f.id
    return out


def _resolve_custom_statuses(db: Session, payload: dict, project_id: str, user: dict | None = None) -> dict:
    """Custom statuses the same way: the source's own by id, else by LABEL.

    The label where the id is gone, on purpose: TaskCustomStatus treats it as
    identity (one "Waiting" fronting several Asana option gids - see its
    docstring), so a template must not mint a second "Waiting" beside the one
    the workspace already runs on."""
    out = {}
    scope = auth.company_scope(user, db) if user is not None else None   # see _resolve_custom_fields
    existing = [s for s in db.query(models.TaskCustomStatus).order_by(models.TaskCustomStatus.id).all()
                if config_admits(getattr(s, "company_id", "") or "", scope)]
    by_id = {s.id: s for s in existing}
    def new_company():   # only asked when a definition is actually minted
        return config_company_for_new(db, user, [project_id]) if user is not None else ""
    by_label = {}
    for s in existing:
        by_label.setdefault((s.label or "").strip().lower(), s)

    for spec in (payload.get("customStatuses") or []):
        lbl = (spec.get("label") or "").strip()
        if not lbl:
            continue
        s = by_id.get(str(spec.get("id") or "")) or by_label.get(lbl.lower())
        if s is None:
            s = models.TaskCustomStatus(
                id=gen_id(), label=lbl, color=spec.get("color") or "",
                position=int(spec.get("position") or 0),
                project_ids=[project_id], asana_option_gid="", asana_option_gids=[],
                company_id=new_company(),
            )
            db.add(s)
            db.flush()
            by_label[lbl.lower()] = s
        elif spec.get("scoped"):
            _widen_scope(s, project_id)
        out[str(spec.get("key"))] = s.id
    return out


class ProjectSettings(BaseModel):
    """What the NEW project should be - asked for at build time rather than
    inherited from a template, because a blueprint deliberately carries none of
    it. Every field is optional so a copy can simply omit them and keep the
    original's; `use_project_template` requires a name.

    Mirrors ProjectBody's vocabulary field for field, so the create-a-project
    form is the same form here."""
    name: Optional[str] = None
    description: Optional[str] = None
    color: Optional[str] = None
    icon: Optional[str] = None
    owner_email: Optional[str] = None
    member_emails: Optional[list] = None
    member_roles: Optional[dict] = None
    team_ids: Optional[list] = None
    portfolio_id: Optional[str] = None
    hr_department_id: Optional[str] = None
    access_level: Optional[str] = None
    start_on: Optional[str] = None       # the anchor every saved offset re-hangs from
    due_on: Optional[str] = None
    archived: Optional[bool] = None
    custom_field_values: Optional[dict] = None
    billed_to: Optional[str] = None
    time_tracking: Optional[str] = None
    default_view: Optional[dict] = None


def _leave_off_the_gone(db: Session, row: models.Task, user: dict, known: dict) -> None:
    """A copied task keeps the people who can still be put on one - the rule
    every other way of making a task follows (split_people), and the task's
    history says who was left off. `known` keeps each person's answer across
    the copy, whose tasks all share one company: one read a person, not one a
    task."""
    people = task_assignees(row) + email_list(row.follower_emails)
    ask = [e for e in dict.fromkeys(people) if e not in known]
    if ask:
        _, dropped = split_people(db, row, ask, user, user["email"])
        known.update(dict.fromkeys(ask))
        known.update({d["email"]: d for d in dropped})
    off = [known[e] for e in dict.fromkeys(people) if known[e]]
    if off:
        set_task_assignees(row, [e for e in task_assignees(row) if not known[e]])
        row.follower_emails = [e for e in email_list(row.follower_emails) if not known[e]]
        note_dropped_people(db, row, off, user["email"])


def _build_from_payload(db: Session, payload: dict, user: dict, *,
                        settings: ProjectSettings, include_tasks: bool = True,
                        include_assignees: bool = True, include_members: bool = True,
                        include_teams: bool = True, reset_status: bool = True,
                        force_blueprint: bool = False) -> models.TaskProject:
    """Create a real project + custom fields/statuses + sections + tasks.

    The CALLER commits. Nothing here notifies or pushes to Asana: one call can
    mint a hundred rows, and a hundred "you were assigned a task" mails - or a
    hundred Asana creates against a project that isn't even mapped - is not what
    "use a template" means. The result is a fresh, unsynced project; the normal
    per-task flows take over from its first edit onward.

    `settings` always wins over the payload. For a blueprint the payload holds
    no people or access fields at all, so this is the only source; for a copy it
    is how the caller overrides one thing (a new name) while keeping the rest.
    """
    payload = payload if isinstance(payload, dict) else {}
    src = payload.get("project") or {}
    # `force_blueprint` is what a TEMPLATE build passes, rather than trusting the
    # payload's own flag: a version-1 template row has no `blueprint` key at all
    # and would otherwise be read as a copy, resurrecting the captured project's
    # owner, members and teams onto a brand-new project.
    blueprint = force_blueprint or bool(payload.get("blueprint"))
    legacy = int(payload.get("version") or 1) < PAYLOAD_VERSION
    if blueprint:
        # Belt and braces: a blueprint has nothing to inherit, so a stale client
        # sending include_assignees on one cannot resurrect people from it.
        include_assignees = False
        include_members = False
    now = now_iso()

    given = settings.model_dump(exclude_unset=True)

    def pick(key, payload_key=None, default=""):
        v = given.get(key)
        if v is not None:
            return v
        return src.get(payload_key or key, default) if not blueprint else default

    anchor = _iso_day(settings.start_on or "") or _iso_day(payload.get("anchor") or "") or date.today()

    def shift(offset):
        return (anchor + timedelta(days=int(offset))).isoformat() if offset is not None else ""

    owner = str(pick("owner_email", "ownerEmail") or user["email"] or "").strip().lower()
    members = [e for e in (pick("member_emails", "memberEmails", []) or []) if e] if include_members or given.get("member_emails") else []
    roles = dict(pick("member_roles", "memberRoles", {}) or {}) if include_members or given.get("member_roles") else {}
    if owner:
        members = sorted(set(members) | {owner})
        roles = {**roles, owner: "owner"}
    # Whoever makes a copy is on it, or it would vanish from their own list
    # the moment the original's owner owned it (12/22/2026).
    me = (user["email"] or "").lower()
    if not blueprint and me not in {str(e).lower() for e in members}:
        members = sorted(set(members) | {me})

    # The department NAME is a display snapshot of the picked id, never free
    # text - re-derived here the same way update_project does it.
    hr_dept_id = str(pick("hr_department_id", "hrDepartmentId") or "")
    dept = (db.query(models.HrDepartment).filter(models.HrDepartment.id == hr_dept_id).first()
            if hr_dept_id else None)

    name = str(pick("name") or src.get("name") or "").strip() or "Untitled project"
    p = models.TaskProject(
        id=gen_id(), name=name,
        description=str(pick("description") or ""),
        color=clean_project_color(pick("color")), icon=clean_project_icon(pick("icon")),
        owner_email=owner, member_emails=members, member_roles=roles,
        portfolio_id=str(pick("portfolio_id", "portfolioId") or ""),
        hr_department_id=(dept.id if dept else ""),
        hr_department_name=(dept.name if dept else ""),
        # Same stricter default create_project applies to a hand-made project.
        access_level=str(pick("access_level", "accessLevel") or "") or "restricted",
        status="not_started",
        start_on=(settings.start_on if settings.start_on is not None else shift(src.get("startOffset"))),
        due_on=(settings.due_on if settings.due_on is not None else shift(src.get("dueOffset"))),
        archived=bool(given.get("archived")),
        billed_to=str(pick("billed_to", "billedTo") or "").strip()[:120],
        time_tracking=(lambda v: v if v in ("on", "off") else "")(pick("time_tracking", "timeTracking")),
        default_view=clean_default_view(pick("default_view", "defaultView", None)),
        activity_ids=[], created_at=now, modified_at=now, created_by=user["email"],
        custom_field_values={},   # re-keyed below, once the field ids are known
        company_id=tenant_company_for_new(db, user, owner),   # walls on only, like create_project
    )
    db.add(p)
    db.flush()   # autoflush=False - p.id must be visible to the rows built below

    if p.portfolio_id:
        pf = db.query(models.TaskPortfolio).filter(models.TaskPortfolio.id == p.portfolio_id).first()
        if pf is not None and not wall_rows(db, user, [pf]):
            pf = None   # over the company wall: treated like a portfolio that is gone
        if pf:
            pf.project_ids = list(pf.project_ids or []) + [p.id]
        else:
            p.portfolio_id = ""   # the template outlived the portfolio it named

    # Teams: whatever the caller picked, plus the copy's own if it is keeping them.
    team_ids = list(given.get("team_ids") or [])
    if include_teams and not blueprint:
        team_ids += [t for t in (src.get("teamIds") or []) if t not in team_ids]
    named = (db.query(models.TaskTeam).filter(models.TaskTeam.id.in_(team_ids)).all()) if team_ids else []
    # Attaching a team changes it, so it takes the team's OWN company (one check
    # for the lot; another company's team is not attached).
    ok_ids = {t.id for t in teams_editable(db, user, named)}
    by_id = {t.id: t for t in named}
    for tid in team_ids:
        team = by_id.get(tid)
        if team is not None and team.id not in ok_ids:
            continue
        if team and p.id not in team_project_ids(team):
            _set_team_projects(team, team_project_ids(team) + [p.id])

    field_ids = _resolve_custom_fields(db, payload, p.id, user)
    status_ids = _resolve_custom_statuses(db, payload, p.id, user)
    if legacy:
        _adopt_legacy_definitions(db, payload, p.id)

    defs = {f.id: f for f in db.query(models.TaskCustomField).all()}   # once, not once a task
    # A field matched by name has option ids of its own: a captured value goes
    # by what the option is called.
    renamed_options = {str(spec.get("key")): {o["id"]: o["label"] for o in normalize_field_options(spec.get("options") or [])}
                       for spec in (payload.get("customFields") or [])
                       if field_ids.get(str(spec.get("key"))) != spec.get("id")}

    def by_label(key, v):
        names = renamed_options.get(key)
        if not names:
            return v
        return [names.get(x, x) for x in v] if isinstance(v, list) else names.get(v, v)

    def real_values(keyed):
        """Payload field keys -> real field ids, then through the normal
        coercion so a template can never write a value the field's own type
        would reject.

        A v1 payload keyed its values by the real field id already (there were
        no payload keys yet), so those pass straight through - re-keying them
        would map nothing and silently blank every value."""
        raw = keyed or {}
        mapped = raw if legacy else {field_ids[k]: by_label(k, v) for k, v in raw.items() if k in field_ids}
        return coerce_custom_field_values(db, mapped, defs)

    # Project-level values: the caller's own take precedence (they were entered
    # against real field ids on the create form); otherwise the blueprint's.
    p.custom_field_values = (coerce_custom_field_values(db, given.get("custom_field_values") or {})
                             if given.get("custom_field_values")
                             else real_values(src.get("customFieldValues")))

    section_ids = {}
    for s in (payload.get("sections") or []):
        row = models.TaskSection(id=gen_id(), project_id=p.id, name=s.get("name") or "Untitled",
                                 position=int(s.get("position") or 0), created_at=now,
                                 custom=bool(s.get("custom")))
        db.add(row)
        section_ids[s.get("key")] = row.id
    # Conditional row colors (Oct 22 2026) - see _rebuild_color_rules.
    p.color_rules = _rebuild_color_rules(db, user, p, payload.get("colorRules"), field_ids, status_ids, section_ids)

    made = []
    if include_tasks:
        task_ids = {}
        gone: dict = {}   # who may not be put on the copy's tasks: they left since
        for i, spec in enumerate(payload.get("tasks") or []):
            tid = gen_id()
            task_ids[spec.get("key")] = tid
            saved_status = spec.get("status") or status_ids.get(str(spec.get("statusKey")), "")
            status = "not_started" if reset_status else (saved_status or "not_started")
            done = status == "completed"   # one fact in two columns, as in routers.tasks
            row = models.Task(
                id=tid, code="", company_id=p.company_id or "",   # coded in one block, below
                title=spec.get("title") or "Untitled task",
                description=spec.get("description") or "",
                type=spec.get("type") or "task",
                status=status,
                priority=spec.get("priority") or "medium",
                # Payload order IS the intended order - the snapshot walked the
                # source's manual positions. Left as whole numbers so a later
                # drag between two of these still has room in between.
                position=float(i),
                # Set below via set_task_assignees, which writes both columns.
                assignee_email="",
                owner_email=owner,
                follower_emails=(list(spec.get("followerEmails") or []) if include_assignees else []),
                liked_by_emails=[],
                access_level=spec.get("accessLevel") or p.access_level or "org",
                # A subtask reaches its project through its parent and must keep
                # project_id blank - the same rule _project_task_tree reads by.
                project_id=("" if spec.get("parentKey") is not None else p.id),
                project_ids=[],
                section_id=section_ids.get(spec.get("sectionKey"), ""),
                team_id="",
                parent_task_id="", subtask_ids=[],
                blocked_by_ids=[], blocking_ids=[], dependency_types={},
                tags=list(spec.get("tags") or []),
                custom_field_values=real_values(spec.get("customFieldValues")),
                start_on=shift(spec.get("startOffset")), due_on=shift(spec.get("dueOffset")),
                estimate_hours=spec.get("estimateHours"), actual_hours=None, recurrence=None,
                is_milestone=bool(spec.get("isMilestone")),
                approval_status="none", completed=done,
                completed_at=((spec.get("completedAt") or now) if done else ""),
                comment_ids=[], attachment_ids=[], activity_ids=[],
                created_at=now, modified_at=now, created_by=user["email"],
                card_preview=task_card_preview.copyable(spec.get("cardPreview")),
            )
            if include_assignees:
                # assigneeEmails is the real field; assigneeEmail is the v2-era
                # single that older payloads carry, folded in so a template
                # captured before multi-assignee still assigns its one person.
                set_task_assignees(row, spec.get("assigneeEmails")
                                   or [spec.get("assigneeEmail") or ""])
                _leave_off_the_gone(db, row, user, gone)
            db.add(row)
            made.append((spec, row))

        # Checklist lines, as captured.
        for spec, row in made:
            titles = [str(x).strip() for x in (spec.get("checklist") or []) if str(x or "").strip()]
            for i, title in enumerate(titles, start=1):
                db.add(models.TaskChecklistItem(id=gen_id(), task_id=row.id, title=title[:500], done=False,
                                                assignee_email="", position=float(i),
                                                created_at=now, created_by=user["email"]))
            if titles:
                row.checklist_total, row.checklist_done = len(titles), 0

        # Second pass: parent/subtask links and dependencies, now that every
        # payload key has a real id behind it.
        by_id = {r.id: r for _, r in made}
        for spec, row in made:
            pk = spec.get("parentKey")
            parent = by_id.get(task_ids.get(pk)) if pk is not None else None
            if parent is not None:
                row.parent_task_id = parent.id
                parent.subtask_ids = list(parent.subtask_ids or []) + [row.id]
            blockers = [task_ids[k] for k in (spec.get("blockedByKeys") or []) if k in task_ids]
            if blockers:
                row.blocked_by_ids = blockers
                types = {}
                for k, v in (spec.get("dependencyTypes") or {}).items():
                    try:
                        key = int(k)
                    except (TypeError, ValueError):
                        continue
                    if key in task_ids:
                        types[task_ids[key]] = v
                row.dependency_types = types
                for b in blockers:
                    blocker = by_id.get(b)
                    if blocker is not None:
                        blocker.blocking_ids = list(blocker.blocking_ids or []) + [row.id]

        # The codes, last of all and in one block (01/01/2027): every New Task
        # in the company waits on the counter's row from here to the commit, and
        # one at a time a 100-task copy held it for 300 statements. Nothing has
        # been flushed since the rows were added (autoflush is off).
        import code_sequence
        codes = dict(zip([r.id for _, r in made], code_sequence.next_task_codes(db, len(made))))
        for _, row in made:
            row.code = codes[row.id]
        for a in db.new:
            if isinstance(a, models.TaskActivity) and a.entity_id in codes:
                a.entity_code = codes[a.entity_id]   # who was left off, said before there was a code

    log_activity(db, type="created", entity_kind="project", actor_email=user["email"],
                 entity_id=p.id, entity_code=p.name, entity_title=p.name,
                 detail=f"created this project from a {'template' if blueprint else 'copy'} ({len(made)} tasks)")
    return p


# ── Request bodies ───────────────────────────────────────────────────────────
class ProjectTemplateBody(BaseModel):
    """Save-as-template. `project_id` blank = an empty template (a shell filled
    in from the Templates screen); set = capture that project's structure."""
    id: Optional[str] = None
    project_id: Optional[str] = ""
    name: Optional[str] = None
    description: Optional[str] = ""
    color: Optional[str] = ""
    category: Optional[str] = ""
    access_level: Optional[str] = None      # who can SEE the template (org|restricted)
    include_tasks: Optional[bool] = True
    include_subtasks: Optional[bool] = True
    include_completed: Optional[bool] = False
    include_dates: Optional[bool] = True


class ProjectTemplatePatch(BaseModel):
    """Editing a saved template's own card - never its payload. Re-capturing is
    "Save as Template" again, which is honest about being a new snapshot."""
    name: Optional[str] = None
    description: Optional[str] = None
    color: Optional[str] = None
    category: Optional[str] = None
    access_level: Optional[str] = None
    archived: Optional[bool] = None


class UseTemplateBody(ProjectSettings):
    """The create-a-project form, plus the two things only a template build has
    a say in. Inherits every project setting from ProjectSettings because that
    is the point: a blueprint asks for all of them."""
    include_tasks: Optional[bool] = True
    reset_status: Optional[bool] = True


class DuplicateProjectBody(ProjectSettings):
    """A copy keeps the original's settings unless a field here overrides one."""
    include_tasks: Optional[bool] = True
    include_subtasks: Optional[bool] = True
    include_completed: Optional[bool] = False
    include_assignees: Optional[bool] = True
    include_members: Optional[bool] = True
    include_teams: Optional[bool] = True
    include_dates: Optional[bool] = True
    reset_status: Optional[bool] = True


_BUILD_ONLY = {"include_tasks", "include_subtasks", "include_completed", "include_assignees",
               "include_members", "include_teams", "include_dates", "reset_status"}


def _settings_from(body: ProjectSettings) -> ProjectSettings:
    """The project-settings half of a use/duplicate body, with the build flags
    stripped. exclude_unset is preserved so "not sent" stays distinguishable
    from "sent empty" - the difference between keeping a copy's portfolio and
    deliberately clearing it."""
    data = {k: v for k, v in body.model_dump(exclude_unset=True).items() if k not in _BUILD_ONLY}
    return ProjectSettings(**data)


# ── Template endpoints ───────────────────────────────────────────────────────
def _template_visible(t: models.TaskProjectTemplate, user: dict) -> bool:
    if is_manager(user):
        return True
    # "Everyone" is everyone inside: an outside guest sees only their own.
    if (t.access_level or "org") != "restricted" and not user.get("external"):
        return True
    return (t.owner_email or "").lower() == (user.get("email") or "").lower()


def _get_template(db: Session, template_id: str) -> models.TaskProjectTemplate:
    t = (db.query(models.TaskProjectTemplate)
         .filter(models.TaskProjectTemplate.id == template_id).first())
    if not t:
        raise HTTPException(404, "Template not found")
    return t


def _require_template_owner(t: models.TaskProjectTemplate, user: dict) -> None:
    if is_manager(user):
        return
    if (t.owner_email or "").lower() != (user.get("email") or "").lower():
        raise HTTPException(403, "Only the template's owner can change or delete it.")


@router.get("/task-project-templates")
def list_project_templates(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    # Company wall (Oct 21 2026): a template is its owner's company's.
    rows = [t for t in wall_rows(db, user, db.query(models.TaskProjectTemplate).all())
            if _template_visible(t, user)]
    rows.sort(key=lambda t: (bool(t.archived), (t.name or "").lower()))
    return [project_template_to_dict(t) for t in rows]


@router.post("/task-project-templates", status_code=201)
def create_project_template(body: ProjectTemplateBody, user: dict = Depends(get_current_user),
                            db: Session = Depends(get_db)):
    """Save a project's STRUCTURE as a template (or create an empty one)."""
    source = None
    if body.project_id:
        source = (db.query(models.TaskProject)
                  .filter(models.TaskProject.id == body.project_id).first())
        if not source:
            raise HTTPException(404, "Project not found")
        # Capturing a project reads everything inside it, so it takes the same
        # tier as editing that project's contents.
        require_project_access(db, user, source, "editor")

    name = (body.name or (source.name if source else "")).strip()
    if not name:
        raise HTTPException(422, "Template name is required")

    payload = (_snapshot_project(db, source, blueprint=True,
                                 include_tasks=bool(body.include_tasks),
                                 include_subtasks=bool(body.include_subtasks),
                                 include_completed=bool(body.include_completed),
                                 include_dates=bool(body.include_dates))
               if source else
               {"version": PAYLOAD_VERSION, "blueprint": True, "anchor": "",
                "project": {"name": name, "description": body.description or "",
                            "color": body.color or "", "customFieldValues": {}},
                "customFields": [], "customStatuses": [], "sections": [], "tasks": []})

    now = now_iso()
    t = models.TaskProjectTemplate(
        id=new_id(db, models.TaskProjectTemplate, body.id), name=name,
        description=body.description or (source.description if source else "") or "",
        color=body.color or (source.color if source else "") or "",
        category=body.category or "",
        source_project_id=(source.id if source else ""),
        source_project_name=(source.name if source else ""),
        payload=payload,
        # Nobody chose: as private as the project it was saved from (Neil, 01/01/2027).
        access_level=body.access_level or ("org" if source is None or (source.access_level or "org") == "org" else "restricted"),
        owner_email=user["email"].lower(),
        archived=False, use_count=0, last_used_at="",
        created_at=now, modified_at=now, created_by=user["email"],
    )
    db.add(t)
    db.commit()
    db.refresh(t)
    return project_template_to_dict(t)


@router.patch("/task-project-templates/{template_id}")
def update_project_template(template_id: str, body: ProjectTemplatePatch,
                            user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    t = _get_template(db, template_id)
    assert_row_wall(db, user, t)
    _require_template_owner(t, user)
    for k, v in body.model_dump(exclude_unset=True).items():
        setattr(t, k, v)
    t.modified_at = now_iso()
    db.commit()
    db.refresh(t)
    return project_template_to_dict(t)


@router.delete("/task-project-templates/{template_id}", status_code=204)
def delete_project_template(template_id: str, user: dict = Depends(get_current_user),
                            db: Session = Depends(get_db)):
    """Delete the blueprint only. Projects already built from it are ordinary
    projects and are never touched - the template was a snapshot, not a link."""
    t = _get_template(db, template_id)
    assert_row_wall(db, user, t)
    _require_template_owner(t, user)
    # Soft delete: a template is hand-built from a project that may since have
    # changed, so a mis-click is not something you can simply redo.
    t.deleted_at = now_iso()
    t.deleted_by = user["email"]
    t.modified_at = now_iso()
    db.commit()


class RecaptureBody(BaseModel):
    """Refresh a template's payload from a project, in place. `project_id` blank
    re-reads the project it was originally captured from."""
    project_id: Optional[str] = ""
    include_tasks: Optional[bool] = True
    include_subtasks: Optional[bool] = True
    include_completed: Optional[bool] = False
    include_dates: Optional[bool] = True


@router.post("/task-project-templates/{template_id}/recapture")
def recapture_project_template(template_id: str, body: RecaptureBody,
                               user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Re-snapshot a template from its source project, keeping the template row.

    Save-as-Template deliberately mints a NEW template every time, so without
    this the only way to refresh one was to delete it and re-save - which throws
    away its name, category, sharing and use count, and breaks any habit people
    have of reaching for that card. It also gives templates captured in an older
    payload format (before custom fields and statuses were part of the snapshot)
    a way forward that is not "delete everything and start again".

    Only the payload is replaced. Projects already built from this template are
    untouched, as always - a template was never a live link."""
    t = _get_template(db, template_id)
    assert_row_wall(db, user, t)
    _require_template_owner(t, user)
    pid = (body.project_id or t.source_project_id or "").strip()
    if not pid:
        raise HTTPException(400, "This template wasn't captured from a project, so there is nothing to re-read. "
                                 "Pick a project to capture instead.")
    source = db.query(models.TaskProject).filter(models.TaskProject.id == pid).first()
    if not source:
        raise HTTPException(404, "The project this template was captured from no longer exists. "
                                 "Pick another project to capture from.")
    require_project_access(db, user, source, "editor")

    t.payload = _snapshot_project(db, source, blueprint=True,
                                  include_tasks=bool(body.include_tasks),
                                  include_subtasks=bool(body.include_subtasks),
                                  include_completed=bool(body.include_completed),
                                  include_dates=bool(body.include_dates))
    t.source_project_id = source.id
    t.source_project_name = source.name
    t.modified_at = now_iso()
    db.commit()
    db.refresh(t)
    return project_template_to_dict(t)


@router.post("/task-project-templates/{template_id}/use", status_code=201)
def use_project_template(template_id: str, body: UseTemplateBody,
                         user: dict = Depends(require_task_creator), db: Session = Depends(get_db)):
    """Build a new project from a template. Every project setting comes from
    THIS request - the template holds none of them (see the module note).
    It makes a project, so it asks what New Project asks (12/16/2026)."""
    t = _get_template(db, template_id)
    assert_row_wall(db, user, t)
    if not _template_visible(t, user):
        raise HTTPException(403, "This template isn't shared with you.")
    if not (body.name or "").strip():
        raise HTTPException(422, "Project name is required")
    settings = _settings_from(body)
    # No owner picked means the person doing this owns it, exactly as a
    # hand-made project does.
    if not (settings.owner_email or "").strip():
        settings.owner_email = user["email"].lower()
    p = _build_from_payload(
        db, t.payload if isinstance(t.payload, dict) else {}, user,
        settings=settings,
        include_tasks=bool(body.include_tasks), reset_status=bool(body.reset_status),
        # A template is always a blueprint, whatever version its payload is.
        force_blueprint=True,
    )
    t.use_count = (t.use_count or 0) + 1
    t.last_used_at = now_iso()
    db.commit()
    db.refresh(p)
    return project_to_dict(p)


@router.post("/task-projects/{project_id}/duplicate", status_code=201)
def duplicate_project(project_id: str, body: DuplicateProjectBody,
                      user: dict = Depends(require_task_creator), db: Session = Depends(get_db)):
    """Copy a project - Asana's "create a project from an existing project".

    Unlike a template this is meant to BE the project again, so it carries the
    people and the settings across unless the caller says otherwise. Snapshot-
    then-build, the same two halves the template flow runs, so a fix to one is a
    fix to all three entry points.

    The copy is NOT linked to Asana even when the original is: its tasks are new
    Nexus rows with no AsanaTaskLink, and minting Asana counterparts for a copy
    nobody has looked at yet is not what "duplicate" asks for.

    It makes a project, so it asks what New Project asks (12/16/2026)."""
    src = db.query(models.TaskProject).filter(models.TaskProject.id == project_id).first()
    if not src:
        raise HTTPException(404, "Project not found")
    require_project_access(db, user, src, "editor")
    payload = _snapshot_project(db, src, blueprint=False,
                                include_tasks=bool(body.include_tasks),
                                include_subtasks=bool(body.include_subtasks),
                                include_completed=bool(body.include_completed),
                                include_assignees=bool(body.include_assignees),
                                include_members=bool(body.include_members),
                                include_dates=bool(body.include_dates))
    settings = _settings_from(body)
    if not (settings.name or "").strip():
        settings.name = f"{src.name} (copy)"
    # A blank start date keeps the original's own anchor rather than sliding
    # the copy onto today - "duplicate" means the same plan, not a rescheduled
    # one. The dialog sends "" for blank; with Dates left out it stays blank.
    if settings.start_on is None or (not settings.start_on and body.include_dates):
        settings.start_on = src.start_on or payload.get("anchor") or ""
    p = _build_from_payload(
        db, payload, user, settings=settings,
        include_tasks=bool(body.include_tasks), include_assignees=bool(body.include_assignees),
        include_members=bool(body.include_members), include_teams=bool(body.include_teams),
        reset_status=bool(body.reset_status),
    )
    db.commit()
    db.refresh(p)
    return project_to_dict(p)


@router.get("/task-projects/{project_id}/template-preview")
def preview_project_template(project_id: str, include_subtasks: bool = True,
                             include_completed: bool = False, blueprint: bool = True,
                             user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """What a Save-as-template (blueprint=true) or a Duplicate (blueprint=false)
    would carry, without writing anything - so the dialog can say "24 tasks, 4
    sections, 2 custom fields" instead of asking people to guess. Read-only, and
    gated at viewer: it reports counts, not content."""
    p = db.query(models.TaskProject).filter(models.TaskProject.id == project_id).first()
    if not p:
        raise HTTPException(404, "Project not found")
    require_project_access(db, user, p, "viewer")
    payload = _snapshot_project(db, p, blueprint=blueprint, include_subtasks=include_subtasks,
                                include_completed=include_completed)
    tasks = payload.get("tasks") or []
    return {
        "projectId": p.id, "projectName": p.name, "blueprint": blueprint,
        "taskCount": len(tasks),
        "subtaskCount": sum(1 for t in tasks if t.get("parentKey") is not None),
        "sectionCount": len(payload.get("sections") or []),
        "fieldCount": len(payload.get("customFields") or []),
        "statusCount": len(payload.get("customStatuses") or []),
        "fieldNames": [f.get("name") for f in (payload.get("customFields") or [])],
        "statusLabels": [s.get("label") for s in (payload.get("customStatuses") or [])],
        # Only meaningful for a copy - a blueprint drops assignees by design.
        "assigneeCount": len({t.get("assigneeEmail") for t in tasks if t.get("assigneeEmail")}),
        "hasDates": any(t.get("dueOffset") is not None or t.get("startOffset") is not None for t in tasks),
        "anchor": payload.get("anchor") or "",
    }


# ── Recycle Bin ──────────────────────────────────────────────────────────────
# One bin for the whole module, not a Trash tab per screen. Tasks already had
# soft delete; projects, portfolios and teams gained it in Sept 2026 so that
# "delete" stops meaning "gone forever" for a container someone can rebuild only
# by hand.
#
# TWO SCOPES, and the difference is the point (Neil, Sept 9):
#   scope=mine  what YOU binned, plus tasks you were assigned. Role does NOT
#               widen it - a Global Admin opening their own bin was being handed
#               the whole company's deletions, which is the Manage view wearing
#               the wrong name.
#   unscoped    the whole workspace. Manager only, refused to everyone else.
_RECYCLE_KINDS = ("task", "project", "portfolio", "team", "template", "task_template")


def _binned(db: Session, model):
    return (db.query(model).execution_options(include_deleted=True)
            .filter(model.deleted_at != "", model.deleted_at.isnot(None)).all())


def _purge_at(deleted_at: str) -> str:
    """When the sweep will take it for good - the same retention the task trash
    already runs on, read from the same env var so the two cannot disagree."""
    from routers.tasks import _trash_retention_days, _iso_plus_days
    days = _trash_retention_days()
    return _iso_plus_days(deleted_at, days) if deleted_at and days > 0 else ""


@router.get("/task-recycle")
def list_recycle_bin(scope: str = "", user: dict = Depends(get_current_user),
                     db: Session = Depends(get_db)):
    """Everything binned, newest first, as one list of mixed kinds."""
    from routers.task_util import task_assignees
    me = (user.get("email") or "").lower()
    mine = (scope or "").lower() == "mine"
    if not mine and (user.get("level") or 0) < 3:
        raise HTTPException(403, "Only a manager can see the whole workspace's Recycle Bin.")

    out = []

    def add(kind, row, name, detail=""):
        deleted_by = (row.deleted_by or "")
        out.append({
            "kind": kind, "id": row.id, "name": name, "detail": detail,
            "deletedAt": row.deleted_at or "", "deletedBy": deleted_by,
            "purgeAt": _purge_at(row.deleted_at or ""),
        })

    # A task binned WITH its project is not listed on its own: it is not
    # independently restorable, and one project would otherwise bury the
    # bin under a couple of hundred rows.
    tasks = [t for t in _binned(db, models.Task)
             if not (t.deleted_with or "")
             and (not mine or (t.deleted_by or "").lower() == me or me in task_assignees(t))]
    projects = [p for p in _binned(db, models.TaskProject)
                if not mine or (p.deleted_by or "").lower() == me]
    # The project names and the counts are read together (12/16/2026): one
    # statement a binned task and one a binned project was about 280
    # statements for a manager's whole bin.
    # The projects are read WITH deleted included: a task binned from a
    # project that was itself binned afterwards would otherwise lose its
    # only bit of context.
    names: dict = {}
    want = sorted({t.project_id for t in tasks if t.project_id})
    for i in range(0, len(want), 500):
        names.update((db.query(models.TaskProject.id, models.TaskProject.name)
                      .execution_options(include_deleted=True)
                      .filter(models.TaskProject.id.in_(want[i:i + 500])).all()))
    went: dict = {}
    want = [p.id for p in projects]
    for i in range(0, len(want), 500):
        went.update((db.query(models.Task.deleted_with, func.count(models.Task.id))
                     .execution_options(include_deleted=True)
                     .filter(models.Task.deleted_with.in_(want[i:i + 500]))
                     .group_by(models.Task.deleted_with).all()))

    for t in tasks:
        add("task", t, t.title or "(untitled task)", names.get(t.project_id, ""))

    for p in projects:
        n = went.get(p.id) or 0
        add("project", p, p.name or "(untitled project)",
            f"{n} task{'' if n == 1 else 's'} binned with it" if n else "")

    for pf in _binned(db, models.TaskPortfolio):
        if mine and (pf.deleted_by or "").lower() != me:
            continue
        add("portfolio", pf, pf.name or "(untitled portfolio)",
            "Sub-portfolio" if (pf.parent_id or "") else "")

    for tm in _binned(db, models.TaskTeam):
        if mine and (tm.deleted_by or "").lower() != me:
            continue
        add("team", tm, tm.name or "(untitled team)", "")

    for tpl in _binned(db, models.TaskProjectTemplate):
        if mine and (tpl.deleted_by or "").lower() != me:
            continue
        add("template", tpl, tpl.name or "(untitled template)", "Project template")

    for tpl in _binned(db, models.TaskTemplate):
        if (mine and (tpl.deleted_by or "").lower() != me) or _hidden_template(user, "task_template", tpl):
            continue
        add("task_template", tpl, tpl.name or "(untitled template)", "Task template")

    out.sort(key=lambda r: r["deletedAt"], reverse=True)
    return _wall_recycle(db, user, out)


def _wall_recycle(db: Session, user: dict, rows: list) -> list:
    """The Recycle Bin behind a company wall (Oct 21 2026): each row is its
    record's company's, read the same way the live lists read it."""
    scope = auth.company_scope(user, db)
    if scope is None:
        return rows

    def binned(model, kind):
        want = [r["id"] for r in rows if r["kind"] == kind]
        return (db.query(model).execution_options(include_deleted=True)
                .filter(model.id.in_(want)).all()) if want else []
    ok = set()
    ok |= {("task", t.id) for t in wall_tasks(db, user, binned(models.Task, "task"))}
    ok |= {("project", p.id) for p in wall_rows(db, user, binned(models.TaskProject, "project"))}
    ok |= {("portfolio", p.id) for p in wall_rows(db, user, binned(models.TaskPortfolio, "portfolio"))}
    ok |= {("team", t.id) for t in wall_teams(db, user, binned(models.TaskTeam, "team"))}
    ok |= {("template", t.id) for t in wall_rows(db, user, binned(models.TaskProjectTemplate, "template"))}
    ok |= {("task_template", t.id) for t in binned(models.TaskTemplate, "task_template")
           if config_admits(getattr(t, "company_id", "") or "", scope)}
    return [r for r in rows if (r["kind"], r["id"]) in ok]


def _assert_recycle_wall(db: Session, user: dict, kind: str, row) -> None:
    """The per-row form of _wall_recycle, for restore and purge."""
    if _hidden_template(user, kind, row):
        raise HTTPException(404, "Not found")
    if kind == "task":
        assert_task_wall(db, user, row)
    elif kind == "team":
        assert_team_wall(db, user, row)
    elif kind == "task_template":
        # Whoever saved it may restore it, as they may delete it (delete_template):
        # only another company's template is out of reach. Anyone else needs
        # the edit right (a shared one is a Global Admin's behind a wall).
        if (row.created_by or "").lower() == (user.get("email") or "").lower():
            if not config_admits(getattr(row, "company_id", "") or "", auth.company_scope(user, db)):
                raise HTTPException(404, "Not found")
        else:
            assert_config_editable(db, user, getattr(row, "company_id", "") or "")
    else:
        assert_row_wall(db, user, row)


def _hidden_template(user: dict, kind: str, row) -> bool:
    """A task template saved from a private task is its maker's alone, in the
    bin too. The retention sweep is nobody (no email) and still clears it."""
    return bool(kind == "task_template" and user.get("email") and not template_open_to(row, user))


def _recycle_row(db: Session, kind: str, item_id: str):
    model = {"task": models.Task, "project": models.TaskProject,
             "portfolio": models.TaskPortfolio, "team": models.TaskTeam,
             "template": models.TaskProjectTemplate,
             "task_template": models.TaskTemplate}.get(kind)
    if model is None:
        raise HTTPException(422, f"Unknown kind {kind!r}")
    row = (db.query(model).execution_options(include_deleted=True)
           .filter(model.id == item_id).first())
    if not row or not (row.deleted_at or ""):
        raise HTTPException(404, "That item isn't in the Recycle Bin")
    return row


def _may_untrash_row(user: dict, row, db: Session) -> bool:
    """A manager, or whoever binned it - and for a TASK, its direct assignee
    too. Mirrors routers/tasks._may_untrash; containers have no assignee, so
    for them it is the deleter or a manager."""
    me = (user.get("email") or "").lower()
    if (user.get("level") or 0) >= 3:
        return True
    if (row.deleted_by or "").lower() == me:
        return True
    if isinstance(row, models.Task):
        from routers.task_util import task_assignees
        return me in task_assignees(row)
    return False


@router.post("/task-recycle/{kind}/{item_id}/restore")
def restore_from_recycle_bin(kind: str, item_id: str, user: dict = Depends(get_current_user),
                             db: Session = Depends(get_db)):
    row = _recycle_row(db, kind, item_id)
    _assert_recycle_wall(db, user, kind, row)
    if not _may_untrash_row(user, row, db):
        raise HTTPException(403, "Only a manager, or whoever deleted it, can restore this.")
    if kind == "team":   # the team before its projects, as every team change locks them
        (db.query(models.TaskTeam).execution_options(include_deleted=True)
         .filter(models.TaskTeam.id == item_id).with_for_update().populate_existing().first())
    now = now_iso()
    if kind == "task":
        # A task comes back with the subtasks binned WITH it (they are not
        # listed on their own) - the same restore as POST /tasks/{id}/restore.
        from routers.tasks import restore_task_tree
        restored = 1 + len(restore_task_tree(db, row, now))
        db.commit()
        return {"kind": kind, "id": item_id, "restored": restored}
    row.deleted_at = ""
    row.deleted_by = ""
    if hasattr(row, "modified_at"):
        row.modified_at = now
    restored = 1
    if kind == "team":
        # A personal team's grants went when it was binned (delete_team); its
        # members get them back with it (12/16/2026 - it came back with its
        # members listed and no access). An approved team is left alone.
        _sync_personal_team_grants(db, row, user)
    if kind == "project":
        # Exactly the tasks that went down with this project - not everything
        # binned in it, which would resurrect tasks somebody deleted on purpose
        # beforehand.
        from routers.tasks import relink_dependencies
        back = (db.query(models.Task).execution_options(include_deleted=True)
                .filter(models.Task.deleted_with == item_id).all())
        for t in back:
            t.deleted_at = ""
            t.deleted_by = ""
            t.deleted_with = ""
            t.modified_at = now
            restored += 1
        relink_dependencies(db, back, now)
    db.commit()
    return {"kind": kind, "id": item_id, "restored": restored}


@router.delete("/task-recycle/{kind}/{item_id}", status_code=204)
def purge_from_recycle_bin(kind: str, item_id: str, user: dict = Depends(get_current_user),
                           db: Session = Depends(get_db)):
    """Remove one binned item for good, ahead of the retention sweep.
    Irreversible - this is the delete the soft delete was protecting against."""
    row = _recycle_row(db, kind, item_id)
    _assert_recycle_wall(db, user, kind, row)
    if not _may_untrash_row(user, row, db):
        raise HTTPException(403, "Only a manager, or whoever deleted it, can permanently delete this.")
    if kind == "task":
        from routers.task_util import purge_task_permanently
        purge_task_permanently(db, item_id, actor_email=user["email"])
        db.commit()
        return
    if kind == "project":
        # The cascade the old hard delete ran, now deferred to here: its tasks,
        # then the membership pointers. Its archived Asana map row, if any, is
        # left alone (asana_legacy.py).
        from routers.task_util import purge_tasks_permanently
        # deleted_with too: the project's subtasks (blank project_id) went to
        # the bin with it (Oct 21 2026). All of them in one go (01/01/2027): one
        # task at a time, a project of 100 outlasted the browser.
        purge_tasks_permanently(db, [i for (i,) in db.query(models.Task.id).execution_options(include_deleted=True)
                                     .filter((models.Task.project_id == item_id)
                                             | (models.Task.deleted_with == item_id)).all()],
                                actor_email=user["email"])
        for team in db.query(models.TaskTeam).execution_options(include_deleted=True).all():
            ids = team_project_ids(team)
            if item_id in ids:
                _set_team_projects(team, [x for x in ids if x != item_id])
        for pf in db.query(models.TaskPortfolio).execution_options(include_deleted=True).all():
            if item_id in (pf.project_ids or []):
                pf.project_ids = [x for x in pf.project_ids if x != item_id]
    elif kind == "portfolio":
        # Only now do the links get severed - the row really is going.
        for proj in (db.query(models.TaskProject).execution_options(include_deleted=True)
                     .filter(models.TaskProject.portfolio_id == item_id).all()):
            proj.portfolio_id = ""
        for child in (db.query(models.TaskPortfolio).execution_options(include_deleted=True)
                      .filter(models.TaskPortfolio.parent_id == item_id).all()):
            child.parent_id = "" if (row.parent_id or "") == child.id else (row.parent_id or "")
            child.modified_at = now_iso()
    elif kind == "team":
        for t in db.query(models.Task).execution_options(include_deleted=True).filter(
                models.Task.team_id == item_id).all():
            t.team_id = ""
    db.delete(row)
    db.commit()


# ── Personal teams ───────────────────────────────────────────────────────────
# A team made from the Teams screen (the floating "+") belongs to whoever made
# it until a manager blesses it. Until then it grants NO team access - it pushes
# an INDIVIDUAL project grant to each member instead.
#
# That is the safety property the whole feature rests on: an unapproved team
# cannot widen anybody's access by existing, because everything it hands out is
# access its creator could already have granted by adding those people to the
# project by hand. Approval is what turns "my grouping" into "a team the
# workspace knows about", and only then does access come FROM the team.
def _team_pairs(team: models.TaskTeam) -> set:
    """Every (project, member) an unapproved team implies."""
    return {(pid, e) for pid in team_project_ids(team) for e in email_list(team.member_emails)}


def _sync_personal_team_grants(db: Session, team: models.TaskTeam, user: dict, before: set = frozenset()) -> None:
    """Make the project rosters follow a change to this unapproved team, made
    by `user`; `before` is what it implied until then (_team_pairs).

    Only what the change itself added is granted, and only on a project
    `user` may share - its owner, or a manager (12/22/2026). A rename grants
    nothing, so a team never puts back somebody the Share panel removed, and
    its creator cannot let anyone into a project that is no longer theirs.
    `granted_emails` records who was NOT on the roster until this team added
    them, so approval (or deletion) takes back its own grants without
    touching anyone who was a project member in their own right.
    """
    if team_is_approved(team):
        return
    wanted = _team_pairs(team)
    had = {(pid, e) for pid, emails in dict(team.granted_emails or {}).items() for e in email_list(emails)}
    gone, new = had - wanted, wanted - set(before)
    others = _other_team_grants(db, team) if gone or new else set()
    kept = had & wanted
    for pid in sorted({p for p, _ in gone | new | kept}):
        proj = (db.query(models.TaskProject).execution_options(include_deleted=True)
                .filter(models.TaskProject.id == pid).with_for_update().populate_existing().first())
        if not proj:
            continue
        _take_back(proj, {e for p, e in gone if p == pid}, others)
        roster = email_list(proj.member_emails)
        # Taken off the project since: no longer this team's grant to withdraw.
        kept -= {(pid, e) for p, e in set(kept) if p == pid and e not in roster}
        adding = [e for e in email_list(team.member_emails) if (pid, e) in new]
        if not adding or not (is_manager(user) or project_role_for(db, user.get("email"), proj) == "owner"):
            continue
        for e in dict.fromkeys(adding):
            if e not in roster:
                roster.append(e)
                kept.add((pid, e))
            elif (pid, e) in others:
                kept.add((pid, e))   # on it only through another personal team: both hold it
        if roster != email_list(proj.member_emails):
            proj.member_emails = roster
            proj.modified_at = now_iso()
    team.granted_emails = _pairs_to_grants(kept)


def _pairs_to_grants(pairs: set) -> dict:
    out: dict = {}
    for pid, e in sorted(pairs):
        out.setdefault(pid, []).append(e)
    return out


def _other_team_grants(db: Session, team: models.TaskTeam) -> set:
    """(project, member) pairs another unapproved team granted."""
    return {(pid, e) for t in db.query(models.TaskTeam).filter(models.TaskTeam.id != team.id).all()
            if not team_is_approved(t)
            for pid, emails in dict(t.granted_emails or {}).items() for e in email_list(emails)}


def _take_back(proj: models.TaskProject, emails: set, others: set) -> None:
    """Take a personal team's grants off the project's roster - never from
    somebody the Share panel gave a role (older teams recorded everyone on
    them as granted), nor from one another personal team still grants."""
    invited = {(k or "").lower() for k in (proj.member_roles or {})}
    drop = {e for e in emails if e not in invited and (proj.id, e) not in others}
    roster = [e for e in email_list(proj.member_emails) if e not in drop]
    if drop and roster != email_list(proj.member_emails):
        proj.member_emails = roster
        proj.modified_at = now_iso()


def _withdraw_personal_team_grants(db: Session, team: models.TaskTeam) -> None:
    """Take back every individual grant this team pushed.

    Used on approval - access now comes from the team itself, so leaving the
    individual grants behind would mean removing somebody from the team no
    longer removes their access, which is the failure nobody would notice.
    Also used when a personal team is binned.
    """
    granted = {pid: emails for pid, emails in dict(team.granted_emails or {}).items() if emails}
    others = _other_team_grants(db, team) if granted else set()
    for pid, emails in sorted(granted.items()):
        proj = (db.query(models.TaskProject).execution_options(include_deleted=True)
                .filter(models.TaskProject.id == pid).with_for_update().populate_existing().first())
        if proj:
            _take_back(proj, set(email_list(emails)), others)
    team.granted_emails = {}


@router.post("/task-teams/{team_id}/request-approval")
def request_team_approval(team_id: str, user: dict = Depends(get_current_user),
                          db: Session = Depends(get_db)):
    """Ask a manager to make this a real team."""
    t = _lock_team(db, team_id)
    assert_team_wall(db, user, t)
    if (t.created_by or "").lower() != (user["email"] or "").lower() and (user.get("level") or 0) < 3:
        raise HTTPException(403, "Only the person who created this team can ask for it to be approved.")
    if team_is_approved(t):
        raise HTTPException(409, "This team is already approved.")
    t.approval_status = "pending"
    t.requested_at = now_iso()
    task_notify(db, kind="team_approval_requested", for_email="admins",
                title="A Team Is Waiting for Approval",
                body=f"{t.name} - requested by {user['email']}",
                department_id=t.id,   # the team: its company picks the Administrators told
                nexus_action={"view": "tasks", "sub": "manage", "label": "Review in Manage"})
    db.commit()
    db.refresh(t)
    return team_to_dict(t)


class TeamApprovalBody(BaseModel):
    decision: str          # approved | rejected


@router.post("/task-teams/{team_id}/approval", dependencies=[Depends(require_manager)])
def decide_team_approval(team_id: str, body: TeamApprovalBody,
                         user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """A manager turns a personal team into a real one, or sends it back.

    On approval the individual grants it had been pushing are WITHDRAWN and the
    team starts conferring access itself - same people, same projects, but now
    removing somebody from the team actually removes their access.
    """
    t = _lock_team(db, team_id)
    assert_team_wall(db, user, t)
    decision = (body.decision or "").lower()
    if decision not in ("approved", "rejected"):
        raise HTTPException(422, "decision must be approved or rejected")
    if (t.approval_status or "") != "pending":
        # Another manager answered first, or the team was never sent in. A late
        # Send Back used to turn an approved team personal, its grants already gone.
        raise HTTPException(409, "This team is not waiting for approval any more. Reload to see where it stands.")

    if decision == "approved":
        _withdraw_personal_team_grants(db, t)
        t.approval_status = "approved"
    else:
        # Back to personal, not deleted - the creator keeps their grouping, and
        # the individual grants it implies stay in place.
        t.approval_status = "personal"
    t.decided_by = user["email"]
    t.decided_at = now_iso()
    if t.created_by:
        task_notify(db, kind="team_approval_decided", for_email=t.created_by,
                    title=f"Your Team Was {decision.title()}",
                    body=t.name,
                    nexus_action={"view": "tasks", "sub": "teams", "label": "View teams"})
    db.commit()
    db.refresh(t)
    return team_to_dict(t)


# ── Schedule baselines (Neil, 11/08/2026) ────────────────────────────────────
# A baseline is the project's schedule frozen on a day: every task in the
# project, subtasks included, with its dates and assignee
# (models.TaskProjectBaseline). The Timeline draws each baselined bar as a
# ghost under the current one and says how far its due date slipped, in the
# project company's working days (task_schedule.Calendar). Read and taken by
# the roles that read and change the project's tasks (viewer / editor),
# deleted by its owner.
MAX_BASELINES = 20


class BaselineBody(BaseModel):
    name: Optional[str] = ""


def _baseline_project(db: Session, user: dict, project_id: str, min_role: str) -> models.TaskProject:
    p = db.query(models.TaskProject).filter(models.TaskProject.id == project_id).first()
    if not p:
        raise HTTPException(404, "Project not found")
    require_project_access(db, user, p, min_role)
    return p


def _baseline_rows(db: Session, p: models.TaskProject) -> list:
    """The project's live tasks, the FULL project: its own rows and every
    subtask under them, each once. A baseline is the project's record, so
    it is taken over all of it (the taker is an editor); who may read which
    row is decided when it is read back (_readable)."""
    from routers.tasks import _live_descendants   # lazy, like this file's other routers.tasks imports
    rows = db.query(models.Task).filter(models.Task.project_id == p.id).all()
    rows = rows + _live_descendants(db, [r.id for r in rows])
    return list({t.id: t for t in rows}.values())


def _readable(db: Session, user: dict, rows: list) -> set:
    """The ids among `rows` the reader may see: the company wall, then the
    task list's own visibility rule."""
    from routers.task_util import task_visible_to
    return {t.id for t in wall_tasks(db, user, rows) if task_visible_to(db, user, t)}


def _snap(t: models.Task) -> dict:
    return {"id": t.id, "title": t.title or "", "start": t.start_on or "", "due": (t.due_on or "")[:10],
            "assignee": _nz(t.assignee_email)}


def _iso_day(s):
    try:
        return date.fromisoformat((s or "")[:10])
    except ValueError:
        return None


def baseline_to_dict(b: models.TaskProjectBaseline) -> dict:
    return {"id": b.id, "projectId": b.project_id, "name": b.name or "", "takenAt": b.taken_at or "",
            "takenBy": _nz(b.taken_by), "count": len(b.snapshot or [])}


@router.get("/task-projects/{project_id}/baselines")
def list_baselines(project_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _baseline_project(db, user, project_id, "viewer")
    rows = (db.query(models.TaskProjectBaseline).filter(models.TaskProjectBaseline.project_id == project_id)
            .order_by(models.TaskProjectBaseline.taken_at.desc()).all())
    return [baseline_to_dict(b) for b in rows]


@router.post("/task-projects/{project_id}/baselines", status_code=201)
def take_baseline(project_id: str, body: BaselineBody, user: dict = Depends(get_current_user),
                  db: Session = Depends(get_db)):
    p = _baseline_project(db, user, project_id, "editor")
    if db.query(models.TaskProjectBaseline).filter(models.TaskProjectBaseline.project_id == p.id).count() >= MAX_BASELINES:
        raise HTTPException(422, f"A project keeps at most {MAX_BASELINES} baselines - delete one first.")
    import task_due
    now = now_iso()
    b = models.TaskProjectBaseline(
        id=gen_id(), project_id=p.id, company_id=p.company_id or "",
        name=(body.name or "").strip()[:80] or f"Baseline {task_due.us_date(now)}",
        taken_at=now, taken_by=(user["email"] or "").lower(),
        snapshot=[_snap(t) for t in _baseline_rows(db, p)])
    db.add(b)
    db.commit()
    return baseline_to_dict(b)


@router.get("/task-projects/{project_id}/baselines/{baseline_id}/diff")
def baseline_diff(project_id: str, baseline_id: str, user: dict = Depends(get_current_user),
                  db: Session = Depends(get_db)):
    """The project now against the baseline: added, removed, moved (with the
    due date's slip in working days - positive = later) and how many stayed.
    Both sides are cut to what the READER may see before they are compared,
    so a task they cannot see is never listed - not as added, not as removed,
    not by title; a baselined task that is gone from the project is checked
    on its trashed row, and one no row is left for is dropped."""
    import task_schedule
    p = _baseline_project(db, user, project_id, "viewer")
    b = (db.query(models.TaskProjectBaseline)
         .filter(models.TaskProjectBaseline.id == baseline_id, models.TaskProjectBaseline.project_id == p.id).first())
    if not b:
        raise HTTPException(404, "Baseline not found")
    live = _baseline_rows(db, p)
    snap_all = {s["id"]: s for s in (b.snapshot or []) if isinstance(s, dict) and s.get("id")}
    gone_ids = [i for i in snap_all if i not in {t.id for t in live}]
    gone = (db.query(models.Task).execution_options(include_deleted=True).filter(models.Task.id.in_(gone_ids)).all()
            if gone_ids else [])
    readable = _readable(db, user, live + gone)
    current = {t.id: _snap(t) for t in live if t.id in readable}
    snap = {i: s for i, s in snap_all.items() if i in readable}
    cal = task_schedule.calendar_for(db, p)
    moved, unchanged = [], 0
    for i, s in snap.items():
        c = current.get(i)
        if c is None:
            continue
        if (s.get("start") or "", s.get("due") or "") == (c["start"], c["due"]):
            unchanged += 1
            continue
        d0, d1 = _iso_day(s.get("due")), _iso_day(c["due"])
        moved.append({"id": i, "title": c["title"], "from": {"start": s.get("start") or "", "due": s.get("due") or ""},
                      "to": {"start": c["start"], "due": c["due"]},
                      "slipDays": cal.between(d0, d1) if d0 and d1 else None})
    by_start = lambda r: (r.get("start") or r.get("due") or "", r.get("title") or "")   # noqa: E731
    return {**baseline_to_dict(b), "snapshot": list(snap.values()),
            "added": sorted((current[i] for i in current if i not in snap), key=by_start),
            "removed": sorted((snap[i] for i in snap if i not in current), key=by_start),
            "moved": moved, "unchanged": unchanged}


@router.delete("/task-projects/{project_id}/baselines/{baseline_id}")
def delete_baseline(project_id: str, baseline_id: str, user: dict = Depends(get_current_user),
                    db: Session = Depends(get_db)):
    p = _baseline_project(db, user, project_id, "owner")
    n = (db.query(models.TaskProjectBaseline)
         .filter(models.TaskProjectBaseline.id == baseline_id, models.TaskProjectBaseline.project_id == p.id)
         .delete(synchronize_session=False))
    if not n:
        raise HTTPException(404, "Baseline not found")
    db.commit()
    return {"ok": True}
