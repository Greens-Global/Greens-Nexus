"""Construction module - projects, daily logs, and jobsite media.

Backs the Construction screen (frontend/src/views/Operations.jsx), which until
now was hardcoded INIT_PROJECTS / INIT_LOGISTICS / INIT_EQUIPMENT arrays.

Patterns copied from routers/items.py, the reference implementation: server-side
notifications only, targeted at a specific recipient; permission checks resolve
the caller and never trust a body field; soft delete rather than DELETE.

THE PERMISSION SHAPE IS THE WHOLE POINT OF THIS MODULE, so it is stated once
here rather than re-derived per endpoint (as the code has it, 12/29/2026):

  Crew        files daily logs on the jobs they are on - and so does anyone
              clocked in or placed at the jobsite that day (Neil, 12/29/2026).
              Cannot see another person's draft. Cannot approve. No money.
  Manager     a job's own managers, and the manager tier inside the job's
              company: reviews, edits, approves and publishes, and sees the
              job's money (_may_review and _may_see_cost are the same people).
              A manager's own log is approved as it is filed (Neil, 12/29/2026).
  Executive   an employee named on a job reads it like the crew does; an
              OUTSIDE GUEST named only as an executive gets the published
              weekly reports and nothing else (Neil, 12/29/2026 - _reports_only).
  Admin       everything inside their company, as everywhere else in Nexus.

There is no supervisor path: a supervisor by tier is crew here.

COMPANY WALLS (Neil, 11/03/2026): every project carries `company_id` and the
role-based reach (a manager by role reads and reviews every project) stops at
the caller's companies - auth.company_scope / company_ok, the one wall the
rest of Nexus uses. A project's own lists (crew, managers, executives) are an
explicit grant made by someone inside its company, so a listed person keeps
their reach. A project with no company ('') is visible only to callers the
walls do not confine. Out-of-company reads are a 404, never a 403.

The module has no Access Group gate of its own: Construction is a baseline
screen (Sidebar.jsx has no minRole on 'ops', so crews see it), and the reach
is per jobsite - nothing more to enforce here.
"""
import math
import re
import uuid
from datetime import date, datetime, timedelta, timezone
from typing import Optional

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from sqlalchemy import func
from sqlalchemy.orm import Session

import auth
import construction_company
import construction_labor
import construction_notify
import construction_property
import construction_tasks
import construction_weather
import models
from auth import get_current_user
from database import get_db
# Idempotency-Key (field offline, Neil 11/03/2026): the phone's outbox resends
# a log create / edit / photo with the key it made, and a resend of one that
# landed gets the first answer back (idempotency.py, docs/Offline.md).
from idempotency import Idem, idempotency
from services import construction_storage as storage


# Small enough to keep here rather than import from routers/task_util. (Jobs
# may connect to Tasks fully since Neil's 11/03/2026 decision - this is just
# a uuid4 and an isoformat.)
def gen_id() -> str:
    return str(uuid.uuid4())


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


router = APIRouter(prefix="/construction", tags=["Construction"],
                   dependencies=[Depends(get_current_user)])


# ── Permissions ──────────────────────────────────────────────────────────────
def _level(user: dict) -> int:
    return int(user.get("level") or 0)


def _emails(value) -> set:
    return {(e or "").strip().lower() for e in (value or []) if (e or "").strip()}


def _me(user: dict) -> str:
    return (user.get("email") or "").strip().lower()


_SCOPE_KEY = "construction_company_scope"


def _scope(db: Session, user: dict):
    """auth.company_scope for this caller, read once per request (the session
    is per request; the scope costs a few queries)."""
    cache = db.info.setdefault(_SCOPE_KEY, {})
    key = (_me(user), int(user.get("level") or 0), user.get("acting_as") or "", user.get("real_email") or "")
    if key not in cache:
        cache[key] = auth.company_scope(user, db)
    return cache[key]


def _in_company(db: Session, user: dict, p: models.ConstructionProject) -> bool:
    """Does the caller's company wall admit this project? '' (no company) is
    admitted only to a caller the walls do not confine."""
    return auth.company_ok(getattr(p, "company_id", "") or "", _scope(db, user))


def _member(user: dict, p: models.ConstructionProject) -> bool:
    em = _me(user)
    return bool(em) and (em in _emails(p.worker_emails) or em in _emails(p.manager_emails)
                         or em in _emails(p.executive_emails))


JOB_NOT_FOUND = "Job not found"


def _project(db: Session, project_id: str, user: dict = None) -> models.ConstructionProject:
    """The live job, or 404. With `user`, also 404 when the job sits behind
    the caller's company wall and they are not on it - existence never leaks
    across the wall."""
    p = (db.query(models.ConstructionProject)
         .filter(models.ConstructionProject.id == project_id,
                 models.ConstructionProject.deleted_at == "").first())
    if not p:
        raise HTTPException(404, JOB_NOT_FOUND)
    if user is not None and not _member(user, p) and not _in_company(db, user, p):
        raise HTTPException(404, JOB_NOT_FOUND)
    return p


# ── On site (Neil, 12/29/2026: "anyone clocked in at the jobsite that day may
# file a log there") ─────────────────────────────────────────────────────────
_SITE_KEY = "construction_site_days"
_SITE_BACK = 8        # days the request's one read covers; an older day is asked for itself


def _site_window() -> tuple:
    utc = datetime.now(timezone.utc).date()
    return (utc - timedelta(days=_SITE_BACK)).isoformat(), (utc + timedelta(days=1)).isoformat()


def _site_rows(db: Session, em: str, lo: str, hi: str, job_id: str = "") -> set:
    """{(job id, YYYY-MM-DD)} this person was at a jobsite between two days:
    a live IN punch stamped `project-<id>` (construction_labor stamps it), or
    a published Shifts placement there that the weather did not call off.
    Two statements."""
    TP, S = models.TimePunch, models.ScheduledShift
    key = construction_labor.key_for(job_id) if job_id else None
    out = set()
    q = db.query(TP.jobsite, TP.local_date).filter(
        func.lower(TP.employee_email) == em, TP.kind == "in", TP.local_date >= lo, TP.local_date <= hi,
        (TP.voided == 0) | (TP.voided.is_(None)),
        (TP.jobsite == key) if key else TP.jobsite.like(construction_labor.PROJECT + "%"))
    for site, day in q.all():
        out.add(((site or "")[len(construction_labor.PROJECT):], day or ""))
    q = db.query(S.jobsite, S.work_date, S.weather_status).filter(
        func.lower(S.employee_email) == em, S.work_date >= lo, S.work_date <= hi,
        S.published == 1, S.pending_delete == 0,
        (S.jobsite == key) if key else S.jobsite.like(construction_labor.PROJECT + "%"))
    for site, day, weather in q.all():
        if (weather or "") != "cancelled":
            out.add(((site or "")[len(construction_labor.PROJECT):], day or ""))
    return out


def _on_site(db: Session, user: dict, p: models.ConstructionProject, day: str) -> bool:
    """Was the caller clocked in or placed at this jobsite on `day`? The last
    days are read once per request for every job (two statements); an older
    day is asked for by itself."""
    em = _me(user)
    if not em or not day:
        return False
    lo, hi = _site_window()
    if day < lo or day > hi:
        return (p.id, day) in _site_rows(db, em, day, day, p.id)
    cache = db.info.setdefault(_SITE_KEY, {})
    if em not in cache:
        cache[em] = _site_rows(db, em, lo, hi)
    return (p.id, day) in cache[em]


def _on_site_today(db: Session, user: dict, p: models.ConstructionProject) -> bool:
    """A live IN punch at this jobsite on the jobsite's own today, or a
    published placement there today."""
    return _on_site(db, user, p, construction_company.local_today(db, p).isoformat())


def _may_log(db: Session, user: dict, p: models.ConstructionProject, day: str = "") -> bool:
    """May this person file a daily log on this job (for `day`; none = the
    jobsite's today)?

    Deliberately NOT a level check. The whole module exists so the person
    holding the phone on the jobsite can file in two minutes, and that person is
    the lowest-privileged user in the system. Being on the job's crew or
    managers is the grant; so is being clocked in or placed at the jobsite
    that day (Neil, 12/29/2026) and being an administrator - those two inside
    the job's company, the wall comes first."""
    em = _me(user)
    if em and (em in _emails(p.worker_emails) or em in _emails(p.manager_emails)):
        return True
    if not _in_company(db, user, p):
        return False
    return _level(user) >= 4 or _on_site(db, user, p, day or construction_company.local_today(db, p).isoformat())


def _may_review(db: Session, user: dict, p: models.ConstructionProject) -> bool:
    """May this person approve?

    Level 3 is `manager` in auth.py's _LEVELS, and this bypass matches
    routers/task_util.py's require_project_role, which also opens at manager -
    inside the job's company (11/03/2026): a manager in one company never
    reviews or publishes another company's job.

    The membership term is what lets a job name its own approvers without
    promoting anyone. Nobody reviews their own log by hand - review_log
    refuses it - because a log filed by someone who may review is approved as
    it is filed (Neil, 12/29/2026)."""
    return _me(user) in _emails(p.manager_emails) or (_level(user) >= 3 and _in_company(db, user, p))


def _may_read(db: Session, user: dict, p: models.ConstructionProject) -> bool:
    """The job's people, the manager tier inside its company, and whoever is
    clocked in or placed at the jobsite today (inside the company wall)."""
    if _member(user, p):
        return True
    return _in_company(db, user, p) and (_level(user) >= 3 or _on_site_today(db, user, p))


_GUEST_KEY = "construction_is_guest"
REPORTS_ONLY = "You receive this job's published weekly reports."


def _is_guest(db: Session, user: dict) -> bool:
    """An outside person (People identity guest or external). One read a request."""
    em = _me(user)
    cache = db.info.setdefault(_GUEST_KEY, {})
    if em not in cache:
        row = (db.query(models.NexusEmployee.identity_type)
               .filter(func.lower(models.NexusEmployee.work_email) == em).first()) if em else None
        cache[em] = row is not None and (row.identity_type or "internal") in ("guest", "external")
    return cache[em]


def _reports_only(db: Session, user: dict, p: models.ConstructionProject) -> bool:
    """Is the caller on this job ONLY as an executive, and an outside guest?
    Then the published weekly reports are all they get (Neil, 12/29/2026): an
    investor named to receive the report never reads the crew's logs, photos
    or RFIs. An executive who is an employee reads the job like its crew."""
    em = _me(user)
    if not em or em not in _emails(p.executive_emails):
        return False
    if em in _emails(p.worker_emails) or em in _emails(p.manager_emails):
        return False
    return _is_guest(db, user)


def _may_read_field(db: Session, user: dict, p: models.ConstructionProject) -> bool:
    """May the caller read what the field wrote on this job - logs, photos,
    registers and the rest of the job page? Everyone who may read the job
    except a reports-only executive."""
    return _may_read(db, user, p) and not _reports_only(db, user, p)


def _field_reader(db: Session, user: dict, p: models.ConstructionProject) -> None:
    """403 in words unless the caller may read the job's field records."""
    if not _may_read(db, user, p):
        raise HTTPException(403, "You do not have access to this job.")
    if _reports_only(db, user, p):
        raise HTTPException(403, REPORTS_ONLY)


def _may_see_cost(db: Session, user: dict, p: models.ConstructionProject) -> bool:
    """Contract value: managers by role inside the company, and the job's
    own managers. Never crews or executives-by-list."""
    return _me(user) in _emails(p.manager_emails) or (_level(user) >= 3 and _in_company(db, user, p))


def _visible_projects(db: Session, user: dict) -> list:
    rows = (db.query(models.ConstructionProject)
            .filter(models.ConstructionProject.deleted_at == "").all())
    return [p for p in rows if _may_read(db, user, p)]


def _draft_hidden(db: Session, user: dict, p, log) -> bool:
    """A draft is private to its author until submitted (and to reviewers)."""
    return (log.status == "draft" and (log.author_email or "").lower() != _me(user)
            and not _may_review(db, user, p))


# ── Serialization ────────────────────────────────────────────────────────────
def _nz(v):
    return v if v not in ("", None) else None


def job_facts(db: Session, projects: list) -> dict:
    """{job id: {timeZone, today, weekStart, targetMoves, nextInspection}} for
    these jobs in two statements however many there are (12/27/2026 - a list
    asked two per job). The same answers as construction_health.target_moves
    and construction_closeout.inspection_summary."""
    ids = [p.id for p in projects]
    if not ids:
        return {}
    A, C = models.ConstructionActivity, models.ConstructionCloseoutRecord
    out = {p.id: {"timeZone": construction_company.zone_of(db, p),
                  "today": construction_company.local_today(db, p).isoformat(),
                  "weekStart": construction_company.current_week_start(db, p).isoformat(),
                  "targetMoves": [], "nextInspection": None} for p in projects}
    for a in (db.query(A).filter(A.project_id.in_(ids), A.entity_kind == "project", A.type == "target_moved")
              .order_by(A.at).all()):
        out[a.project_id]["targetMoves"].append({
            "from": (a.before or {}).get("target_finish_on", ""), "to": (a.after or {}).get("target_finish_on", ""),
            "reason": (a.after or {}).get("reason", ""), "at": a.at or "", "by": a.actor_email or ""})
    for c in (db.query(C).filter(C.project_id.in_(ids), C.deleted_at == "", C.kind == "inspection", C.due_on != "")
              .order_by(C.due_on).all()):
        d = out[c.project_id]
        if d["nextInspection"] is None and (c.result or "") in ("", "pending") and c.due_on >= d["today"]:
            d["nextInspection"] = {"id": c.id, "title": c.title or "Inspection", "ahj": c.ahj or "", "dueOn": c.due_on}
    return out


def project_to_dict(p: models.ConstructionProject, *, with_cost: bool, db: Session = None,
                    health: dict = None, names: dict = None, can_edit: bool = False, facts: dict = None,
                    me: str = "", can_log: bool = False, reports_only: bool = False) -> dict:
    """One job for the screens. A list passes each job's `facts` from one
    job_facts call; a single job works its own out.

    PEOPLE (12/29/2026): only someone who manages the job (`can_edit`) gets
    its people as addresses - Edit Job needs them. Everyone else gets NAMES
    (`managerNames`, `workerNames`, `superintendentName`, from `names`), and
    of the address lists only their own address (`me`), so "am I on this
    job" still answers. The executives - often outside investors - are named
    to the job's managers alone. `canLog` is the one answer to "may I file a
    daily log here"; `reportsOnly` says the caller receives the published
    weekly reports and nothing else."""
    me = (me or "").strip().lower()
    names = names if names is not None else {}
    people = {k: [e for e in (getattr(p, k) or []) if isinstance(e, str)]
              for k in ("manager_emails", "worker_emails", "executive_emails")}
    sup = (getattr(p, "superintendent_email", "") or "").strip().lower()

    def shown(emails: list) -> list:
        return emails if can_edit else [e for e in emails if me and (e or "").strip().lower() == me]

    def named(emails: list) -> list:
        return [names[k] for k in dict.fromkeys((e or "").strip().lower() for e in emails) if k in names]

    d = {
        "id": p.id, "name": p.name, "code": _nz(p.code), "description": p.description or "",
        "propertyId": _nz(p.property_id),
        "address": p.address or "", "status": p.status or "active", "phase": p.phase or "",
        "percentComplete": p.percent_complete or 0.0,
        "generalContractor": p.general_contractor or "",
        "startOn": p.start_on or "", "targetFinishOn": p.target_finish_on or "",
        "managerEmails": shown(people["manager_emails"]), "workerEmails": shown(people["worker_emails"]),
        "executiveEmails": shown(people["executive_emails"]),
        "managerNames": named(people["manager_emails"]), "workerNames": named(people["worker_emails"]),
        "weekStartsOn": p.week_starts_on, "reportDay": p.report_day,
        "latitude": p.latitude or 0.0, "longitude": p.longitude or 0.0,
        "geofenceRadiusM": p.geofence_radius_m or 0,
        "archived": bool(p.archived), "createdAt": p.created_at or "",
        # What Edit Job sends back as expected_modified_at (12/27/2026).
        "modifiedAt": p.modified_at or "",
        "companyId": _nz(getattr(p, "company_id", "")),
        # The Job, connected (11/03/2026): its type (work_order | project -
        # size decides which sections the Job page shows) and its task project.
        "jobType": construction_tasks.job_type_of(p),
        "taskProjectId": _nz(getattr(p, "task_project_id", "")),
        # May the caller change this job (the Edit Job sheet), file a daily
        # log on it, or only receive its published reports?
        "canEdit": bool(can_edit), "canLog": bool(can_log), "reportsOnly": bool(reports_only),
        # Field and Closeout (11/03/2026): who runs the site (the missing-log
        # bell) and the closeout state (construction_closeout).
        "superintendentEmail": _nz(sup if (can_edit or (me and sup == me)) else ""),
        "superintendentName": names.get(sup, "") if sup else "",
        "closeout": dict(getattr(p, "closeout", None) or {}),
        # Round Two (11/05/2026): the job's size, for cost per unit / square foot.
        "units": getattr(p, "units", 0) or 0, "squareFeet": getattr(p, "square_feet", 0) or 0,
        # Round Three (11/11/2026): the client, an Intacct customer, and who
        # signs for them - the default signer of a change order and a field
        # ticket. No money here, so every reader of the job gets it.
        "clientId": _nz(getattr(p, "client_id", "")), "clientName": getattr(p, "client_name", "") or "",
        "clientContactName": getattr(p, "client_contact_name", "") or "",
        "clientContactEmail": getattr(p, "client_contact_email", "") or "",
        # Round Three item 3: the cost codes the crew picks from at punch-in.
        "laborCodes": construction_labor.labor_codes_of(p),
    }
    if facts is None and db is not None:
        facts = job_facts(db, [p])[p.id]
    if facts:
        # The jobsite's own clock (construction_company): its zone, its today
        # (a new log's date) and the week the weekly report would cover now.
        d.update(facts)
    if health is not None:
        d["health"] = health
    on_job = _emails(p.manager_emails) | _emails(p.worker_emails) | _emails(p.executive_emails) | ({sup} - {""})
    d["names"] = {e: names[e] for e in on_job if e in names and (can_edit or e == me)}
    # Contract value is withheld from the crew. A daily-log screen has no
    # reason to carry it, and "the numbers leaked through the field app" is a
    # phone call nobody wants.
    if with_cost:
        d["contractValue"] = p.contract_value or 0.0
        d["currency"] = p.currency or "USD"
    return d


def _job_people(projects: list) -> set:
    return {e for p in projects for e in (_emails(p.manager_emails) | _emails(p.worker_emails)
                                          | _emails(p.executive_emails)
                                          | {(getattr(p, "superintendent_email", "") or "").strip().lower()})} - {""}


def job_out(db: Session, user: dict, p: models.ConstructionProject, *, names: dict = None, facts: dict = None,
            health: dict = None, can_edit: bool = None) -> dict:
    """project_to_dict for this caller: what they may see, change and file is
    worked out here, once, for every route that answers with a job. `names`
    is passed by a list (one read for all its jobs); one job reads its own."""
    if names is None:
        names = construction_company.people_names(db, _job_people([p]))
    manages = _may_review(db, user, p) if can_edit is None else bool(can_edit)
    only_reports = _reports_only(db, user, p)
    if facts is None:
        facts = job_facts(db, [p])[p.id]
    if only_reports:
        # The jobsite's clock, and nothing the field wrote (Neil, 12/29/2026).
        facts = {k: v for k, v in facts.items() if k in ("timeZone", "today", "weekStart")}
        health = None
    return project_to_dict(p, with_cost=_may_see_cost(db, user, p), health=health, names=names,
                           can_edit=manages, facts=facts, me=_me(user),
                           can_log=_may_log(db, user, p), reports_only=only_reports)


LOG_TAGS = ("delay", "safety", "issue", "weather")


def _tags(value) -> list:
    """The crew's own tags, cleaned: known ones only, in a fixed order."""
    got = {(t or "").strip().lower() for t in (value or []) if isinstance(t, str)}
    return [t for t in LOG_TAGS if t in got]


def log_to_dict(l: models.ConstructionDailyLog, names: dict = None) -> dict:
    names = names or {}
    return {
        "id": l.id, "projectId": l.project_id, "logDate": l.log_date,
        "authorEmail": l.author_email, "status": l.status,
        "authorName": names.get((l.author_email or "").lower(), ""),
        "reviewedByName": names.get((l.reviewed_by or "").lower(), ""),
        "tags": _tags(getattr(l, "tags", None)),
        "notes": l.notes_raw or "",
        "weather": l.weather or "", "temperatureF": l.temperature_f or 0.0,
        "crewSize": l.crew_size or 0, "hoursWorked": l.hours_worked or 0.0,
        "geofenceOk": bool(l.geofence_ok),
        "aiSummary": l.ai_summary or "", "aiWorkCompleted": l.ai_work_completed or [],
        "aiCategories": l.ai_categories or [], "aiSafetyFlags": l.ai_safety_flags or [],
        "aiDelayFlags": l.ai_delay_flags or [], "aiActionItems": l.ai_action_items or [],
        "aiNextWork": l.ai_next_work or [], "aiConfidence": l.ai_confidence or 0.0,
        "aiProcessedAt": l.ai_processed_at or "",
        "reviewedBy": l.reviewed_by or "", "reviewNote": l.review_note or "",
        "submittedAt": l.submitted_at or "", "createdAt": l.created_at or "",
        # What the sheet sends back as expected_modified_at (12/29/2026), and
        # when it was decided.
        "modifiedAt": l.modified_at or "", "reviewedAt": l.reviewed_at or "",
        # The self-drafting log (11/03/2026, construction_field): delay lines,
        # what it was drafted from, where the weather came from, the signature.
        "delays": list(getattr(l, "delays", None) or []),
        "subs": list(getattr(l, "subs", None) or []),
        "prefill": dict(getattr(l, "prefill", None) or {}),
        "weatherSource": getattr(l, "weather_source", "") or "",
        "signedName": getattr(l, "signed_name", "") or "",
        "signedAt": getattr(l, "signed_at", "") or "",
    }


def media_to_dict(m: models.ConstructionMedia) -> dict:
    return {
        "id": m.id, "projectId": m.project_id, "dailyLogId": _nz(m.daily_log_id),
        "kind": m.kind, "url": m.url or "", "thumbnailUrl": m.thumbnail_url or "",
        "mimeType": m.mime_type or "", "sizeBytes": m.size_bytes or 0,
        "takenAt": m.taken_at or "", "uploadedAt": m.uploaded_at or "",
        "uploadedBy": m.uploaded_by or "",
        "description": m.description or "", "caption": m.caption or "",
        "durationS": m.duration_s or 0.0, "transcript": m.transcript or "",
        "aiCaption": m.ai_caption or "", "aiTags": m.ai_tags or [],
        # The Egnyte deep link is surfaced to the UI on purpose: it is where
        # permissions, versions and sharing actually live (routers/egnyte.py).
        "egnyteWebUrl": m.egnyte_web_url or "", "egnyteStatus": m.egnyte_status or "",
        "featured": bool(m.featured),
        # The photo timeline (11/03/2026): the crew's tags, the spot, the
        # photo a markup was drawn on, the punch item it proves.
        "tags": list(getattr(m, "tags", None) or []),
        "locationText": getattr(m, "location_text", "") or "",
        "sourceMediaId": _nz(getattr(m, "source_media_id", "")),
        "taskId": _nz(getattr(m, "task_id", "")),
        "gpsLatitude": m.gps_latitude or 0.0, "gpsLongitude": m.gps_longitude or 0.0,
    }


def _log_activity(db: Session, *, project_id: str, entity_kind: str, entity_id: str,
                  type: str, actor_email: str, detail: str = "") -> None:
    db.add(models.ConstructionActivity(
        id=gen_id(), project_id=project_id, entity_kind=entity_kind,
        entity_id=entity_id, type=type, actor_email=actor_email,
        at=now_iso(), detail=detail))


# ── Projects ─────────────────────────────────────────────────────────────────
@router.get("/projects")
def list_projects(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    rows = sorted(_visible_projects(db, user), key=lambda p: (bool(p.archived), (p.name or "").lower()))
    facts = job_facts(db, rows)
    names = construction_company.people_names(db, _job_people(rows))
    return [job_out(db, user, p, names=names, facts=facts[p.id]) for p in rows]


@router.get("/meta")
def module_meta(user: dict = Depends(get_current_user)):
    """What the screens need to know about the server: whether AI is on
    (ai_switch - Neil, Oct 29 2026: off unless Neil or Visesh turns it on).
    While it is off every AI chip, label, sort and helper is hidden."""
    import construction_ai
    return {"aiEnabled": construction_ai.configured(), "tags": list(LOG_TAGS)}


def _not_a_number(value, depth: int = 0) -> bool:
    """Is there an Infinity or a NaN anywhere in this body?"""
    if isinstance(value, float):
        return not math.isfinite(value)
    if depth > 6:
        return False
    if isinstance(value, dict):
        return any(_not_a_number(v, depth + 1) for v in value.values())
    if isinstance(value, (list, tuple)):
        return any(_not_a_number(v, depth + 1) for v in value)
    return False


class _Body(BaseModel):
    """Every body this router takes (12/29/2026): typed, with a length on
    each piece of text, and no number that is not a number - Infinity typed
    as an hours figure was saved and then failed every list that carried it."""
    model_config = ConfigDict(allow_inf_nan=False)

    @model_validator(mode="before")
    @classmethod
    def _real_numbers(cls, data):
        # Refused here, in words: left to the field check, the refusal itself
        # could not be written out (its answer quotes the value, and Infinity
        # is not JSON).
        if _not_a_number(data):
            raise HTTPException(422, "One of the figures is not a number - check what was typed.")
        return data


_ID = Field(default=None, max_length=64)


def _text(n: int, default=""):
    return Field(default=default, max_length=n)


_PEOPLE = Field(default=None, max_length=500)


class ProjectBody(_Body):
    # Made on the phone when the client has one (the offline outbox resends
    # it): a create that already landed answers with the job it made.
    id: Optional[str] = _ID
    name: Optional[str] = _text(400, None)
    job_type: Optional[str] = _text(40, None)          # work_order | project (default project)
    task_template_id: Optional[str] = _text(64, None)  # a Tasks project template; '' = the job type's own
    code: Optional[str] = _text(60)
    description: Optional[str] = _text(4000)
    property_id: Optional[str] = _text(64)
    address: Optional[str] = _text(300)
    status: Optional[str] = _text(40, None)
    phase: Optional[str] = _text(80)
    percent_complete: Optional[float] = None
    contract_value: Optional[float] = None
    currency: Optional[str] = _text(20, None)
    general_contractor: Optional[str] = _text(200)
    start_on: Optional[str] = _text(10)
    target_finish_on: Optional[str] = _text(10)
    manager_emails: Optional[list] = _PEOPLE
    worker_emails: Optional[list] = _PEOPLE
    executive_emails: Optional[list] = _PEOPLE
    latitude: Optional[float] = None
    longitude: Optional[float] = None
    geofence_radius_m: Optional[int] = None
    week_starts_on: Optional[int] = None
    report_day: Optional[int] = None
    archived: Optional[bool] = None
    # Who runs the site day to day (11/03/2026) - the missing-log bell.
    superintendent_email: Optional[str] = _text(254, None)
    # Round Two (11/05/2026): the job's size, and the reason Edit Job must
    # give when it moves the target finish.
    units: Optional[int] = None
    square_feet: Optional[int] = None
    change_reason: Optional[str] = _text(1000, None)
    # The modifiedAt Edit Job opened with (12/27/2026): a job somebody else
    # saved meanwhile is a 409, never a silent overwrite of their crew.
    expected_modified_at: Optional[str] = _text(40, None)


PROJECT_STATUSES = ("active", "on_hold", "complete", "archived")
_DAY = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_EMAIL = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
JOB_CHANGED = "Someone else changed this job while you had it open. Open Edit Job again to see it, then make your change."
MAX_CONTRACT = 10_000_000_000      # ten billion: no job is worth more, and a slip of the keys is


def _real_day(v) -> bool:
    """A full date that exists: 2026-12-27, never 2026-13-45."""
    if not _DAY.match(str(v or "")):
        return False
    try:
        date.fromisoformat(str(v))
        return True
    except ValueError:
        return False


def _us(v) -> str:
    """2026-12-27 -> 12/27/2026 for a sentence a person reads."""
    try:
        return date.fromisoformat(str(v or "")[:10]).strftime("%m/%d/%Y")
    except ValueError:
        return str(v or "")


def _clean_emails(value, field: str) -> list:
    if not isinstance(value, list):
        raise HTTPException(422, "Pick the people from the list.")
    out = []
    for e in value:
        em = (e or "").strip().lower() if isinstance(e, str) else ""
        if not _EMAIL.match(em) or len(em) > 254:
            raise HTTPException(422, f"{str(e)[:80]!r} is not an email address")
        if em not in out:
            out.append(em)
    return out


NOT_WORKING = ("offboarded", "inactive")


def _check_people(db: Session, user: dict, added: list) -> None:
    """Crew, managers and whoever runs the site come from the Nexus People
    list (the picker's /myhr/directory) - each one a person working here now,
    whatever the walls say (12/29/2026: with the walls off any address at all
    could be typed in as a manager, who sees the job's money) - and from
    inside the caller's companies: a walled manager cannot put another
    company's people on their job."""
    added = [e for e in dict.fromkeys(added) if e]
    if not added:
        return
    E = models.NexusEmployee
    working = {(em or "").lower() for em, status in
               db.query(E.work_email, E.status).filter(func.lower(E.work_email).in_(added)).all()
               if (status or "active") not in NOT_WORKING}
    scope = _scope(db, user)
    for em in added:
        if em not in working:
            raise HTTPException(422, f"{em} is not in People. Pick the person from the list.")
        if not auth.person_in_scope(em, scope, db):
            raise HTTPException(422, f"{em} is not in your company's people.")


def _validate(db: Session, user: dict, p, data: dict) -> dict:
    """Clean a create / edit body. Raises 422 with a sentence."""
    out = dict(data)
    if "name" in out and out["name"] is not None:
        out["name"] = (out["name"] or "").strip()[:200]
        if not out["name"]:
            raise HTTPException(422, "Give the job a name.")
    out.pop("id", None)
    out.pop("task_template_id", None)
    out.pop("expected_modified_at", None)
    if out.get("job_type") is not None and out["job_type"] not in construction_tasks.JOB_TYPES:
        raise HTTPException(422, "A job is a Work Order or a Project")
    if out.get("status") is not None:
        if out["status"] not in PROJECT_STATUSES:
            raise HTTPException(422, "Status must be Active, On Hold, Complete or Archived")
        out["archived"] = out["status"] == "archived"
    if out.get("percent_complete") is not None:
        pc = float(out["percent_complete"])
        if not math.isfinite(pc) or not (0 <= pc <= 100):
            raise HTTPException(422, "Percent complete must be between 0 and 100")
        out["percent_complete"] = round(pc, 1)
    for k in ("start_on", "target_finish_on"):
        if k in out and out[k] and not _real_day(out[k]):
            raise HTTPException(422, "Dates must be full dates")
    if out.get("start_on") or out.get("target_finish_on"):
        # A date sent alone is held against the one already saved.
        start, finish = (out[k] if out.get(k) is not None else (getattr(p, k, "") if p is not None else "")
                         for k in ("start_on", "target_finish_on"))
        if start and finish and finish < start:
            raise HTTPException(422, "The target finish cannot be before the start")
    for k in ("manager_emails", "worker_emails", "executive_emails"):
        if out.get(k) is not None:
            out[k] = _clean_emails(out[k], k)
    if out.get("superintendent_email") is not None:
        sup = (out["superintendent_email"] or "").strip().lower()
        if sup:
            if not _EMAIL.match(sup):
                raise HTTPException(422, f"{sup[:80]!r} is not an email address")
            if p is None or sup != (getattr(p, "superintendent_email", "") or "").lower():
                _check_people(db, user, [sup])
        out["superintendent_email"] = sup
    had = set() if p is None else (_emails(p.manager_emails) | _emails(p.worker_emails))
    # Whoever runs the site is on the job (12/27/2026): someone just named has
    # to be on its crew or managers, and someone taken off the job is no
    # longer its superintendent - the missing-log bell asked a person who
    # could not open the job.
    if p is not None and any(out.get(k) is not None for k in ("manager_emails", "worker_emails", "superintendent_email")):
        on_job = {e for k in ("manager_emails", "worker_emails")
                  for e in _emails(out[k] if out.get(k) is not None else getattr(p, k))}
        named, was = out.get("superintendent_email"), (getattr(p, "superintendent_email", "") or "").lower()
        if named and named != was and named not in on_job:
            raise HTTPException(422, "Add the superintendent to the job's crew or managers first.")
        # Only when THIS edit takes them off: an older job's superintendent
        # who was never on either list keeps the site.
        runs = was if named is None else named
        if runs and runs in had and runs not in on_job:
            out["superintendent_email"] = ""
    _check_people(db, user, [e for k in ("manager_emails", "worker_emails")
                             for e in (out.get(k) or []) if e not in had])
    # Outside parties (Round Three item 4, 11/11/2026): a guest or external
    # person may be on the crew - the reads keep them to the jobs they are
    # on - but never a manager: a job's managers see its money.
    new_mgrs = [e for e in (out.get("manager_emails") or [])
                if p is None or e not in _emails(p.manager_emails)]
    if new_mgrs:
        E = models.NexusEmployee
        for (em, kind) in db.query(E.work_email, E.identity_type).filter(func.lower(E.work_email).in_(new_mgrs)).all():
            if (kind or "internal") in ("guest", "external"):
                raise HTTPException(422, f"{em} is a guest - a guest can be on the crew, not a manager.")
    # Executives: an outside address (an investor) is allowed - it only ever
    # gets the published report by email - but one that is a Nexus person
    # passes the same wall as the crew and the managers (review, 11/03/2026).
    had_exec = set() if p is None else _emails(p.executive_emails)
    new_exec = [e for e in (out.get("executive_emails") or []) if e not in had_exec]
    if new_exec:
        people = {(r[0] or "").lower() for r in db.query(models.NexusEmployee.work_email)
                  .filter(func.lower(models.NexusEmployee.work_email).in_(new_exec)).all()}
        _check_people(db, user, [e for e in new_exec if e in people])
    if out.get("property_id"):
        import property_links
        property_links.require_linkable(db, out["property_id"], user)
    if out.get("contract_value") is not None:
        cv = float(out["contract_value"])
        if not math.isfinite(cv) or cv < 0:
            raise HTTPException(422, "Contract value cannot be negative")
        if cv > MAX_CONTRACT:
            raise HTTPException(422, "That contract value is too large - check the figure.")
    if out.get("currency") is not None:
        cur = (out["currency"] or "").strip().upper()
        if cur and not re.fullmatch(r"[A-Z]{3}", cur):
            raise HTTPException(422, "Currency is a three-letter code, like USD.")
        out["currency"] = cur or None
    # The jobsite's point and its (advisory) fence: a real place on the map.
    for k, top in (("latitude", 90), ("longitude", 180)):
        if out.get(k) is not None and not (-top <= float(out[k]) <= top):
            raise HTTPException(422, "That point is not on the map - check the latitude and longitude.")
    if out.get("geofence_radius_m") is not None and not (0 <= int(out["geofence_radius_m"]) <= 100_000):
        raise HTTPException(422, "The jobsite radius is between 0 and 100,000 meters.")
    for k in ("week_starts_on", "report_day"):
        if out.get(k) is not None and not (0 <= int(out[k]) <= 6):
            raise HTTPException(422, "Pick a day of the week")
    for k in ("units", "square_feet"):
        if out.get(k) is not None:
            if not (0 <= int(out[k]) <= 10_000_000):
                raise HTTPException(422, "Units and square feet are whole numbers, 0 or more")
            out[k] = int(out[k])
    return out


@router.post("/projects", status_code=201)
def create_project(body: ProjectBody, user: dict = Depends(get_current_user),
                   db: Session = Depends(get_db)):
    return create_job(body, user, db)


def create_job(body: ProjectBody, user: dict, db: Session, company_id: str = None, before_commit=None):
    """New Job (the route) and Start Job (routers/construction_jobs.py).
    `company_id` - the company the job belongs to when the caller is not the
    one to say (Start Job: the ticket's company, else its property's);
    None = the creator's, else the property's. `before_commit(job)` writes
    beside it in the same transaction."""
    if _level(user) < 3:
        raise HTTPException(403, "Only a manager can start a job.")
    if not (body.name or "").strip():
        raise HTTPException(422, "Give the job a name.")
    cid = (body.id or "").strip()[:64]
    if cid:
        was = db.get(models.ConstructionProject, cid)
        if was is not None:
            if (was.created_by or "").lower() != _me(user) or was.deleted_at:
                raise HTTPException(409, "That job id is taken.")
            return job_out(db, user, was, can_edit=True)
    data = _validate(db, user, None, body.model_dump(exclude_unset=True))
    now = now_iso()
    p = models.ConstructionProject(
        id=cid or gen_id(), name=data["name"], code=body.code or "",
        job_type=data.get("job_type") or "project",
        description=body.description or "",
        property_id=body.property_id or "",
        address=body.address or "", status=data.get("status") or "active", phase=body.phase or "",
        percent_complete=data.get("percent_complete") or 0.0,
        contract_value=body.contract_value or 0.0, currency=data.get("currency") or "USD",
        general_contractor=body.general_contractor or "",
        start_on=body.start_on or "", target_finish_on=body.target_finish_on or "",
        units=data.get("units") or 0, square_feet=data.get("square_feet") or 0,
        # The creator is a manager by default. Without this the person who just
        # made the project cannot review anything in it, which reads as a bug.
        manager_emails=data["manager_emails"] if data.get("manager_emails") is not None else [_me(user)],
        worker_emails=data.get("worker_emails") or [],
        executive_emails=data.get("executive_emails") or [],
        latitude=body.latitude or 0.0, longitude=body.longitude or 0.0,
        geofence_radius_m=body.geofence_radius_m if body.geofence_radius_m is not None else 500,
        week_starts_on=body.week_starts_on if body.week_starts_on is not None else 1,
        report_day=body.report_day if body.report_day is not None else 5,
        archived=bool(data.get("archived")),
        created_by=user["email"], created_at=now, modified_at=now,
        # The company wall (11/03/2026): the job lands on its creator's side.
        company_id=(company_id if company_id is not None else
                    (auth.company_of(user, db) or construction_company.company_from_property(db, body.property_id or ""))),
    )
    # A job on a property with no jobsite of its own stands where the
    # property does (12/04/2026, construction_property.py) - no second typing.
    construction_property.fill_place(db, p)
    # Project-based weather (Neil, 10/30/2026): the address is the jobsite's
    # weather point, found now so the first look at the project has a sky.
    if not construction_weather.has_point(p):
        construction_weather.geocode(p)
    db.add(p)
    _log_activity(db, project_id=p.id, entity_kind="project", entity_id=p.id,
                  type="created", actor_email=user["email"], detail="created this job")
    if p.property_id:
        construction_property.log_linked(db, p, user["email"])
    _emit(db, "job.created", p, user)
    if before_commit is not None:
        before_commit(p)
    db.commit()
    db.refresh(p)
    stamp_task_project(db, p, user, body.task_template_id or "")
    return job_out(db, user, p, can_edit=True)


def _emit(db: Session, key: str, subject, user: dict, changes: dict = None, extra: dict = None) -> None:
    """workflows.emit at the module's choke points (Neil, 11/03/2026 - the
    construction pack, workflows/packs/construction.py), inside the
    transaction. Never raises."""
    import workflows
    workflows.emit(db, key, subject=subject, actor=_me(user), changes=changes, extra=extra)


def stamp_task_project(db: Session, p, user: dict, template_id: str = "") -> None:
    """Give a job its task project (construction_tasks), committed on its
    own: a template that will not build never undoes the job itself - the
    Schedule tab offers it again."""
    try:
        if construction_tasks.ensure_task_project(db, p, user, template_id) is not None:
            db.commit()
            db.refresh(p)
    except Exception as e:   # noqa: BLE001 - the job stands; its schedule can be made later
        db.rollback()
        print(f"[construction] task project for {p.id}: {getattr(e, 'detail', e)}")


class MapLinkIn(_Body):
    link: str = Field(max_length=2000)


@router.post("/resolve-link")
def resolve_project_link(body: MapLinkIn, user: dict = Depends(get_current_user)):
    """A jobsite placed from its Google Maps link (Pranshu, 11/02/2026), the
    same way as a work site: the exact point the weather is read at, and the
    address the link names. The work-site reader, behind New Project's gate."""
    if _level(user) < 3:
        raise HTTPException(403, "Only a manager can start a job.")
    from routers.hr import MapLinkIn as HrLink, resolve_work_site_link
    return resolve_work_site_link(HrLink(link=body.link), user)


# What Edit Job changed, in the words on the sheet (the job's History).
_JOB_FIELDS = {
    "name": "Name", "job_type": "Job Type", "code": "Job Number", "description": "Description",
    "property_id": "Property", "address": "Address", "status": "Status", "phase": "Phase",
    "percent_complete": "Percent Complete", "contract_value": "Contract Value", "currency": "Currency",
    "general_contractor": "General Contractor", "start_on": "Start", "target_finish_on": "Target Finish",
    "manager_emails": "Managers", "worker_emails": "Crew", "executive_emails": "Executives",
    "latitude": "Map Point", "longitude": "Map Point", "geofence_radius_m": "Jobsite Radius",
    "week_starts_on": "Week Start", "report_day": "Report Day", "archived": "Archived",
    "superintendent_email": "Superintendent", "units": "Units", "square_feet": "Square Feet",
}


@router.patch("/projects/{project_id}")
def update_project(project_id: str, body: ProjectBody,
                   user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The Edit Job sheet. Contract value is read and written only by the
    people allowed to see it (_may_see_cost) - for anyone else it is dropped
    from the change and left out of the answer."""
    p = _project(db, project_id, user)
    if not _may_review(db, user, p):
        raise HTTPException(403, "Only a manager of this job can change it.")
    data = body.model_dump(exclude_unset=True)
    # A new address is looked up on the map BEFORE the job's row is locked
    # (12/29/2026): the lookup waits its turn and then on an outside service,
    # and a change order being signed on this job waited behind it.
    point = None
    if (data.get("address") is not None and (data["address"] or "") != (p.address or "")
            and "latitude" not in data and "longitude" not in data):
        from types import SimpleNamespace
        spot = SimpleNamespace(address=data["address"] or "", latitude=0.0, longitude=0.0)
        construction_weather.geocode(spot)
        point = (spot.latitude or 0.0, spot.longitude or 0.0)
    # Locked and read again, so the check below and the save are one step.
    p = (db.query(models.ConstructionProject).filter(models.ConstructionProject.id == p.id)
         .with_for_update().populate_existing().first())
    expected = data.pop("expected_modified_at", None)
    if expected is not None and expected != (p.modified_at or ""):
        raise HTTPException(409, JOB_CHANGED)
    if not _may_see_cost(db, user, p):
        data.pop("contract_value", None)
        data.pop("currency", None)
    data = _validate(db, user, p, data)
    # A target finish that moves needs a reason (Round Two, 11/05/2026): kept
    # with before and after on the activity log, said on the health row and
    # the weekly report. The first date set needs none.
    reason = (data.pop("change_reason", None) or "").strip()[:300]
    target_was = p.target_finish_on or ""
    moved = target_was and data.get("target_finish_on") is not None and data["target_finish_on"] != target_was
    if moved and not reason:
        raise HTTPException(422, "Say why the target finish moved.")
    address_was = p.address or ""
    property_was = p.property_id or ""
    status_was, phase_was = p.status or "active", p.phase or ""
    team_was = _emails(p.manager_emails) | _emails(p.worker_emails)
    changed = sorted({_JOB_FIELDS.get(k, k) for k, v in data.items()
                      if v is not None and v != getattr(p, k, None)})
    for k, v in data.items():
        if v is not None:
            setattr(p, k, v)
    if moved:
        db.add(models.ConstructionActivity(
            id=gen_id(), project_id=p.id, entity_kind="project", entity_id=p.id, type="target_moved",
            actor_email=user["email"], at=now_iso(),
            detail=f"moved the target finish from {_us(target_was)} to {_us(p.target_finish_on)}: {reason}",
            before={"target_finish_on": target_was}, after={"target_finish_on": p.target_finish_on, "reason": reason}))
    if (p.address or "") != address_was and "latitude" not in data and "longitude" not in data:
        p.latitude, p.longitude = point or (0.0, 0.0)
    if (p.property_id or "") != property_was and p.property_id:
        # Linked to a property: its place when the job has none, and one line
        # on the property's Activity Log (construction_property.py).
        construction_property.fill_place(db, p)
        construction_property.log_linked(db, p, user["email"], how="Linked in Construction")
    if moved and p.property_id:
        construction_property.log_target_moved(db, p, user["email"], target_was, p.target_finish_on or "", reason)
    if "latitude" in data or "longitude" in data or (p.address or "") != address_was:
        p.time_zone = ""   # a new point: its forecast says its zone again
    p.modified_at = now_iso()
    _log_activity(db, project_id=p.id, entity_kind="project", entity_id=p.id,
                  type="edited", actor_email=user["email"],
                  detail=("changed " + ", ".join(changed)) if changed else "saved with no change")
    if (p.status or "active") != status_was:
        # The ticket sync (construction_ticket_sync) names who completed it.
        p._nx_actor = _me(user)
        _emit(db, "job.status_changed", p, user, changes={"status": (status_was, p.status)})
        if status_was == "complete":
            # A job taken back from Complete is no longer closed out
            # (12/29/2026): it stops reading "Closed Out" and can be closed
            # out again when it is done.
            import construction_closeout
            reopen = getattr(construction_closeout, "reopen", None)
            if reopen is not None:
                reopen(p)
    if (p.phase or "") != phase_was:
        _emit(db, "job.phase_changed", p, user, changes={"phase": (phase_was, p.phase)})
    tp = construction_tasks.task_project(db, p)
    if tp is not None and ("manager_emails" in data or "worker_emails" in data):
        construction_tasks.sync_members(
            p, tp, removed=team_was - _emails(p.manager_emails) - _emails(p.worker_emails))
    db.commit()
    db.refresh(p)
    return job_out(db, user, p)


# ── Daily logs ───────────────────────────────────────────────────────────────
def _log_names(db: Session, logs) -> dict:
    return construction_company.people_names(
        db, {(l.author_email or "") for l in logs} | {(l.reviewed_by or "") for l in logs})


LOG_DAYS = 60      # what the list answers with when no date is asked for


@router.get("/projects/{project_id}/logs")
def list_logs(project_id: str, date_from: str = "", date_to: str = "",
              user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """A job's daily logs, newest first: the last LOG_DAYS days on the
    jobsite's clock unless `date_from` asks for more (12/29/2026 - a job a
    year old sent every log it ever had to every phone that opened it)."""
    p = _project(db, project_id, user)
    _field_reader(db, user, p)
    for v in (date_from, date_to):
        if v and not _real_day(v):
            raise HTTPException(422, "Dates must be full dates")
    if not date_from:
        date_from = (construction_company.local_today(db, p) - timedelta(days=LOG_DAYS)).isoformat()
    q = (db.query(models.ConstructionDailyLog)
         .filter(models.ConstructionDailyLog.project_id == project_id,
                 models.ConstructionDailyLog.deleted_at == "",
                 models.ConstructionDailyLog.log_date >= date_from))
    if date_to:
        q = q.filter(models.ConstructionDailyLog.log_date <= date_to)
    # A draft is private to its author until submitted. A half-written log read
    # over somebody's shoulder is how workers learn to stop writing them.
    rows = [l for l in q.all() if not _draft_hidden(db, user, p, l)]
    names = _log_names(db, rows)
    return [log_to_dict(l, names) for l in sorted(rows, key=lambda l: (l.log_date, l.created_at),
                                                  reverse=True)]


class LogBody(_Body):
    # Made on the phone (the offline outbox): a log started with no signal
    # carries the id the phone gave it, so its photos can be queued against
    # it before the server has seen it (docs/Offline.md).
    id: Optional[str] = _ID
    log_date: Optional[str] = _text(10, None)
    notes_raw: Optional[str] = _text(20_000)
    weather: Optional[str] = _text(200)
    temperature_f: Optional[float] = None
    crew_size: Optional[int] = None
    hours_worked: Optional[float] = None
    gps_latitude: Optional[float] = None
    gps_longitude: Optional[float] = None
    gps_accuracy_m: Optional[float] = None
    tags: Optional[list] = Field(default=None, max_length=20)
    # The self-drafting log (11/03/2026, construction_field).
    delays: Optional[list] = Field(default=None, max_length=50)
    subs: Optional[list] = Field(default=None, max_length=50)     # subs on site (Round Two, 11/05/2026)
    weather_source: Optional[str] = _text(20, None)
    # A log started offline carries the prefill the phone drafted it from.
    prefill: Optional[dict] = None
    # The modifiedAt the sheet last saw (12/29/2026): a log somebody ELSE
    # saved since is a 409 with the saved log, never a silent overwrite.
    expected_modified_at: Optional[str] = _text(40, None)


_LOG_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{7,63}$")
WEATHER_SOURCES = ("forecast", "typed", "")
MAX_CREW = 999
LOG_CHANGED = "Someone else changed this log while you had it open."
OFF_THE_JOB = "You are no longer on this job."


def _clean_log_fields(data: dict, was=None) -> dict:
    """A log body, cleaned (422 with a sentence on a bad one): delays, subs,
    weather_source and prefill, and the figures - a crew of 0 to 999, hours no
    more than 24 a person, a temperature that can happen. A map point that is
    not on the map is dropped, never refused: GPS is advisory, and a refused
    log is a day's update lost."""
    import construction_field
    if "delays" in data:
        try:
            data["delays"] = construction_field.clean_delays(data["delays"])
        except ValueError as e:
            raise HTTPException(422, str(e))
    if "subs" in data:
        try:
            data["subs"] = construction_field.clean_subs(data["subs"])
        except ValueError as e:
            raise HTTPException(422, str(e))
    if "weather_source" in data and data["weather_source"] is not None \
            and data["weather_source"] not in WEATHER_SOURCES:
        raise HTTPException(422, "The weather is from the forecast or typed.")
    if "prefill" in data and data["prefill"] is not None:
        import json
        if len(json.dumps(data["prefill"], default=str)) > 60_000:
            raise HTTPException(422, "That log's draft record is too large.")
    crew = data.get("crew_size")
    if crew is not None and not (0 <= crew <= MAX_CREW):
        raise HTTPException(422, f"Crew size is between 0 and {MAX_CREW}.")
    hours = data.get("hours_worked")
    if hours is not None:
        people = crew if crew else ((getattr(was, "crew_size", 0) or 0) if was is not None else 0)
        if hours < 0 or hours > 24 * (people or MAX_CREW):
            raise HTTPException(422, "Hours cannot be more than 24 a person in a day.")
    temp = data.get("temperature_f")
    if temp is not None and not (-130 <= temp <= 140):
        raise HTTPException(422, "That temperature is off the scale - check it.")
    lat, lon, acc = data.get("gps_latitude"), data.get("gps_longitude"), data.get("gps_accuracy_m")
    if (lat is not None and not -90 <= lat <= 90) or (lon is not None and not -180 <= lon <= 180):
        data["gps_latitude"] = data["gps_longitude"] = None
    if acc is not None and not 0 <= acc <= 1_000_000:
        data["gps_accuracy_m"] = None
    return data


def _my_draft(db: Session, p, log_date: str, em: str):
    L = models.ConstructionDailyLog
    return (db.query(L).filter(L.project_id == p.id, L.log_date == log_date,
                               func.lower(L.author_email) == em, L.status == "draft",
                               L.deleted_at == "").order_by(L.created_at).first())


@router.post("/projects/{project_id}/logs", status_code=201)
def create_log(project_id: str, body: LogBody, user: dict = Depends(get_current_user),
               db: Session = Depends(get_db), idem: Idem = Depends(idempotency)):
    """Opens a draft. Called the moment the worker taps Start Daily Log, before
    any media exists, so photos have somewhere to attach as they upload rather
    than being held on the phone until a final Submit.

    `log_date` is the JOBSITE's date (construction_company.local_today) when
    the phone does not send one - a log filed at 6 PM on a Pacific site never
    lands on tomorrow because the server runs on UTC. An earlier day may be
    named (the day a log is owed for); a later one never."""
    hit = idem.replay(db, user)
    if hit is not None:
        return hit
    p = _project(db, project_id, user)
    today = construction_company.local_today(db, p).isoformat()
    log_date = (body.log_date or "").strip() or today
    if not _real_day(log_date):
        raise HTTPException(422, "The log's date must be a full date.")
    if log_date > today:
        raise HTTPException(422, "A log cannot be dated after today.")
    if not _may_log(db, user, p, log_date):
        raise HTTPException(403, "You are not on this job, and were not clocked in there that day.")
    em = _me(user)
    cid = (body.id or "").strip()
    if cid:
        if not _LOG_ID.match(cid):
            raise HTTPException(422, "A daily log id is 8 to 64 letters, digits, '.', '_', ':' or '-'.")
        was = db.get(models.ConstructionDailyLog, cid)
        if was is not None:
            # A resend of a start that landed (its answer lost, the key expired):
            # the same person's same log answers with itself.
            if was.project_id != p.id or (was.author_email or "").lower() != em or was.deleted_at:
                raise HTTPException(409, "That daily log id is taken.")
            return log_to_dict(was)
    data = _clean_log_fields(body.model_dump(exclude_unset=True))
    lat, lon = data.get("gps_latitude"), data.get("gps_longitude")
    now = now_iso()

    def resume(existing):
        if lat and lon:
            _set_gps(p, existing, lat, lon, data.get("gps_accuracy_m"))
            db.commit()
            db.refresh(existing)
        return log_to_dict(existing)

    # One draft per person per day. Tapping Start twice - which happens when the
    # app is backgrounded on site - must resume, not fork the day into two logs
    # that each hold half the photos.
    existing = _my_draft(db, p, log_date, em)
    if existing:
        return resume(existing)
    l = models.ConstructionDailyLog(
        id=cid or gen_id(), project_id=project_id, log_date=log_date,
        author_email=user["email"], status="draft",
        notes_raw=body.notes_raw or "", weather=body.weather or "",
        temperature_f=data.get("temperature_f") or 0.0,
        crew_size=data.get("crew_size") or 0, hours_worked=data.get("hours_worked") or 0.0,
        gps_latitude=lat or 0.0, gps_longitude=lon or 0.0,
        gps_accuracy_m=data.get("gps_accuracy_m") or 0.0,
        geofence_ok=_within_geofence(p, lat, lon),
        tags=_tags(body.tags),
        delays=data.get("delays") or [], weather_source=data.get("weather_source") or "",
        subs=data.get("subs") or [],
        created_at=now, modified_at=now, modified_by=em,
    )
    # The log drafts itself (11/03/2026, construction_field): an empty start
    # is filled from the jobsite's forecast, the day's punches and a Weather
    # Call; what the phone sent (offline, from its own copy) is kept as sent.
    # Read BEFORE the job's row is locked - the forecast is an outside call.
    import construction_field
    if data.get("prefill"):
        l.prefill = {**data["prefill"], "from": "phone"}
    else:
        construction_field.apply_prefill(l, construction_field.prefill(db, user, p, log_date))
    l.tags = _tags(construction_field.tags_with_delays(l.tags or [], l.delays or []))
    # The job's row is locked while the draft is looked for once more and
    # made (12/29/2026): two Starts at the same moment - a double tap, a phone
    # and a laptop - queue here, and the second answers with the first's log.
    (db.query(models.ConstructionProject.id).filter(models.ConstructionProject.id == p.id)
     .with_for_update().first())
    existing = _my_draft(db, p, log_date, em)
    if existing:
        return resume(existing)
    db.add(l)
    db.flush()
    idem.remember(db, user, log_to_dict(l), 201)
    lost = idem.commit(db, user)
    if lost is not None:
        return lost
    db.refresh(l)
    return log_to_dict(l)


def _within_geofence(p: models.ConstructionProject, lat, lon) -> bool:
    """Advisory only - the result is recorded, never enforced.

    Jobsite coverage is bad and phone GPS drifts tens of meters indoors or beside
    steel. Rejecting an out-of-fence log would mean the day's update is simply
    never filed, which is strictly worse than an unverified one. The manager sees
    the flag and decides."""
    if not p.geofence_radius_m or not p.latitude or not p.longitude or not lat or not lon:
        return True
    # Equirectangular approximation: at jobsite scale (hundreds of meters) the
    # error against haversine is centimeters, and this avoids the trig.
    dy = (lat - p.latitude) * 111_320
    dx = (lon - p.longitude) * 111_320 * max(0.01, abs(math.cos(math.radians(p.latitude))))
    return (dx * dx + dy * dy) ** 0.5 <= p.geofence_radius_m


def _set_gps(p, l, lat, lon, accuracy=None) -> None:
    """Record where the phone was and work out the (advisory) geofence check -
    whenever GPS arrives, on create AND on every later save (11/03/2026)."""
    l.gps_latitude, l.gps_longitude = float(lat or 0.0), float(lon or 0.0)
    if accuracy is not None:
        l.gps_accuracy_m = float(accuracy or 0.0)
    l.geofence_ok = _within_geofence(p, l.gps_latitude, l.gps_longitude)


def _log_writer(db: Session, user: dict, p, l, *, others: bool, to: str = "edit") -> None:
    """May the caller still write on this log? Its author while they may file
    on the job for the log's own day (12/29/2026: someone taken off a job
    went on editing and submitting the draft they had there); `others` says
    who else - a reviewer for an edit or a photo, an administrator for a
    submit."""
    if (l.author_email or "").lower() == _me(user):
        if not _may_log(db, user, p, l.log_date) and not _may_review(db, user, p):
            raise HTTPException(403, OFF_THE_JOB)
        return
    if not others:
        raise HTTPException(403, f"You can only {to} your own daily log.")


@router.patch("/logs/{log_id}")
def update_log(log_id: str, body: LogBody, user: dict = Depends(get_current_user),
               db: Session = Depends(get_db), idem: Idem = Depends(idempotency)):
    # A resend of an edit that already landed answers as it did then - it is
    # never applied a second time over an edit made after it.
    hit = idem.replay(db, user)
    if hit is not None:
        return hit
    # Locked: the state check, the "saved since" check and the save are one step.
    l = _get_log(db, log_id, lock=True)
    p = _project(db, l.project_id, user)
    em = _me(user)
    _log_writer(db, user, p, l, others=_may_review(db, user, p))
    if l.status not in ("draft", "needs_info"):
        raise HTTPException(409, "This log has been submitted and can no longer be edited.")
    data = body.model_dump(exclude_unset=True)
    # Saved by SOMEBODY ELSE since the sheet last read it: the answer carries
    # the saved log, and the person chooses (docs/Offline.md - Keep Mine sends
    # again with the new modifiedAt). The author's own earlier saves, queued
    # on a phone and landing one after another, are never a conflict.
    expected = data.pop("expected_modified_at", None)
    last_by = (getattr(l, "modified_by", "") or l.author_email or "").lower()
    if expected is not None and expected != (l.modified_at or "") and last_by != em:
        raise HTTPException(409, {"message": LOG_CHANGED, "modifiedAt": l.modified_at or "",
                                  "log": log_to_dict(l, _log_names(db, [l]))})
    data = _clean_log_fields(data, l)
    data.pop("id", None)
    data.pop("prefill", None)          # the record of the draft is written once, at start
    gps = {k: data.pop(k) for k in ("gps_latitude", "gps_longitude", "gps_accuracy_m") if k in data}
    if "tags" in data:
        data["tags"] = _tags(data["tags"])
    if "delays" in data:
        import construction_field
        base = data.get("tags") if "tags" in data else list(l.tags or [])
        data["tags"] = _tags(construction_field.tags_with_delays(base, data["delays"]))
    if data.get("log_date") is not None:
        if not _real_day(data["log_date"]):
            raise HTTPException(422, "The log's date must be a full date.")
        if data["log_date"] > construction_company.local_today(db, p).isoformat():
            raise HTTPException(422, "A log cannot be dated after today.")
    for k, v in data.items():
        if v is not None:
            setattr(l, k, v)
    if gps.get("gps_latitude") and gps.get("gps_longitude"):
        _set_gps(p, l, gps["gps_latitude"], gps["gps_longitude"], gps.get("gps_accuracy_m"))
    l.modified_at, l.modified_by = now_iso(), em
    db.flush()
    idem.remember(db, user, log_to_dict(l), 200)
    lost = idem.commit(db, user)
    if lost is not None:
        return lost
    db.refresh(l)
    return log_to_dict(l)


def _get_log(db: Session, log_id: str, lock: bool = False) -> models.ConstructionDailyLog:
    """The live log, or 404. `lock` takes its row lock (Postgres FOR UPDATE)
    for the state changes - an edit, submit, review, reopen, removing a photo
    - so two people acting at once queue instead of both passing the state
    check."""
    q = (db.query(models.ConstructionDailyLog)
         .filter(models.ConstructionDailyLog.id == log_id,
                 models.ConstructionDailyLog.deleted_at == ""))
    l = (q.with_for_update() if lock else q).first()
    if not l:
        raise HTTPException(404, "Daily log not found")
    return l


def _claim(db: Session, l, allowed: tuple, **values) -> None:
    """Move a log on only if it is still in one of `allowed` states - one
    conditional UPDATE whose row count says whether this request won. A
    second manager deciding the same log a moment later gets a 409, never a
    second decision (review, 11/03/2026). `l` is re-read afterwards."""
    n = (db.query(models.ConstructionDailyLog)
         .filter(models.ConstructionDailyLog.id == l.id,
                 models.ConstructionDailyLog.status.in_(allowed),
                 models.ConstructionDailyLog.deleted_at == "")
         .update(values, synchronize_session=False))
    if n != 1:
        db.rollback()
        raise HTTPException(409, "This log changed while you were looking at it - reload it and try again.")
    db.refresh(l)


@router.delete("/logs/{log_id}", status_code=204)
def discard_log(log_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Discard a draft (12/29/2026): its author, and only a draft that was
    never submitted - a log that has been in front of a reviewer is a record.
    Kept, not erased (`deleted_at`), with its photos, which were never filed
    as evidence. Asked twice, it answers the same."""
    L = models.ConstructionDailyLog
    l = db.query(L).filter(L.id == log_id).with_for_update().first()
    if l is None:
        raise HTTPException(404, "Daily log not found")
    p = _project(db, l.project_id, user)
    if (l.author_email or "").lower() != _me(user):
        raise HTTPException(403, "Only the person who started this log can discard it.")
    if l.deleted_at:
        return
    if l.status != "draft" or (l.submitted_at or ""):
        raise HTTPException(409, "This log was submitted - it is kept as the day's record.")
    M = models.ConstructionMedia
    photos = db.query(M).filter(M.daily_log_id == l.id, M.deleted_at == "").all()
    printed = _published_media(db, p.id) if photos else set()
    if any(m.id in printed for m in photos):
        raise HTTPException(409, "A photo on this log is printed in a published weekly report - the log is kept.")
    now = now_iso()
    for m in photos:
        m.deleted_at = now
    l.deleted_at, l.modified_at, l.modified_by = now, now, _me(user)
    _log_activity(db, project_id=p.id, entity_kind="log", entity_id=l.id, type="discarded",
                  actor_email=user["email"], detail=f"discarded the draft for {_us(l.log_date)}")
    db.commit()


class SubmitBody(_Body):
    # The typed-name signature (11/03/2026): the person's own name, typed.
    signed_name: Optional[str] = _text(200)


BY_A_MANAGER = "Filed by a job manager"


@router.post("/logs/{log_id}/submit")
def submit_log(log_id: str, body: Optional[SubmitBody] = None, user: dict = Depends(get_current_user),
               db: Session = Depends(get_db), idem: Idem = Depends(idempotency)):
    """The worker's last action. Returns immediately.

    A log filed by someone who may review the job is APPROVED as it is filed
    (Neil, 12/29/2026: "a job manager's own log counts in the weekly report
    without a second person approving it") - `reviewed_by` is the author, the
    note says so, and no reviewer is asked. Everyone else's goes to review.

    With AI on, the expensive part - captioning, summarization - is queued as
    ConstructionAIJob rows and runs after this responds. With AI off (the
    default, ai_switch) nothing is queued: a submitted log IS ready for review
    the moment it lands (11/03/2026), never stuck "processing". The Egnyte
    record copy and thumbnails were queued at upload and do not wait on this."""
    import construction_ai
    hit = idem.replay(db, user)
    if hit is not None:
        return hit
    l = _get_log(db, log_id, lock=True)
    p = _project(db, l.project_id, user)
    mine = (l.author_email or "").lower() == _me(user)
    _log_writer(db, user, p, l, others=_level(user) >= 4 and _in_company(db, user, p), to="submit")
    if l.status not in ("draft", "needs_info"):
        said = {"submitted": "submitted", "processed": "submitted", "approved": "approved"}.get(l.status, l.status)
        raise HTTPException(409, f"This log is already {said}.")

    media = (db.query(models.ConstructionMedia)
             .filter(models.ConstructionMedia.daily_log_id == log_id,
                     models.ConstructionMedia.deleted_at == "").all())
    if not media and not (l.notes_raw or "").strip():
        raise HTTPException(422, "Add at least one photo, video, voice note or written note.")

    now = now_iso()
    signed = " ".join(((body.signed_name if body else "") or "").split())[:120]
    was_status = l.status
    own_review = mine and _may_review(db, user, p)
    values = {"status": "submitted", "submitted_at": now, "modified_at": now, "modified_by": _me(user)}
    if own_review:
        values.update(status="approved", reviewed_by=l.author_email or user["email"], reviewed_at=now,
                      review_note=BY_A_MANAGER)
    if signed:
        values.update(signed_name=signed, signed_at=now)
    _claim(db, l, ("draft", "needs_info"), **values)

    # Captions are an INPUT to the log summary, so the summary waits on them:
    # priority orders the queue and depends_on is the hard gate.
    #
    # PHOTOS ONLY, and nothing is queued for audio. Both of those are corrections
    # to what this used to do, and both were silent failures rather than errors:
    #
    #   - Captioning a video sent the .mp4 URL as a vision image block, which the
    #     API rejects. The job burned all four attempts and died. Frames would
    #     have to be extracted first, and there is no ffmpeg here.
    #   - Audio and video queued `media_transcribe`, which nothing drains (see
    #     ConstructionAIJob.kind). Because the summary listed those job ids in
    #     depends_on, its dependency check never cleared - so ANY log carrying a
    #     voice note or a clip was blocked forever and never summarized at all.
    #
    # A video or voice note still reaches the manager: it is filed to Egnyte, it
    # shows in the log, and the worker's own note and photo captions still drive
    # the summary. It just contributes nothing the model can read.
    jobs = []
    if construction_ai.configured():
        for m in media:
            if m.kind == "photo" and not (m.ai_caption or "").strip():
                jobs.append(_queue(db, p.id, "media_caption", m.id, priority=20))
        _queue(db, p.id, "log_summarize", l.id, priority=50, depends_on=jobs)
        queued = len(jobs) + 1
    else:
        queued = 0

    _log_activity(db, project_id=p.id, entity_kind="log", entity_id=l.id,
                  type="submitted", actor_email=user["email"],
                  detail=(f"{len(media)} file{'s' if len(media) != 1 else ''}" if media else "notes only")
                  + (", approved as filed by a job manager" if own_review else ""))
    # Bells go in the same transaction as the status change: a log that says
    # "submitted" while nobody was told is the state this workflow cannot have.
    if own_review:
        # Nobody is asked to review it; a reviewer's bell from an earlier
        # filing (sent back since) is answered.
        construction_notify.settle(db, l.id, "log_submitted")
    else:
        construction_notify.log_submitted(db, p, l)
    # Filed again: the author's own "Daily Log Sent Back" is answered (12/27/2026).
    construction_notify.settle(db, l.id, "log_needs_info")
    _emit(db, "daily_log.submitted", l, user)
    if own_review:
        _emit(db, "daily_log.reviewed", l, user, changes={"status": (was_status, "approved")},
              extra={"decision": "approve", "note": BY_A_MANAGER})
    # The morning "log missing" bell for this day is answered (construction_field).
    import construction_field
    construction_field.close_reminder(db, p, l.log_date)
    db.flush()
    out = {**log_to_dict(l), "queuedJobs": queued}
    idem.remember(db, user, out, 200)
    lost = idem.commit(db, user)
    if lost is not None:
        return lost
    db.refresh(l)
    return {**log_to_dict(l), "queuedJobs": queued}


def _queue(db: Session, project_id: str, kind: str, subject_id: str, *,
           priority: int = 100, depends_on: list = None) -> str:
    job = models.ConstructionAIJob(
        id=gen_id(), project_id=project_id, kind=kind, subject_id=subject_id,
        status="queued", priority=priority, depends_on=depends_on or [],
        queued_at=now_iso())
    db.add(job)
    db.flush()   # sessions are autoflush=False; the id must be visible to callers
    return job.id


REVIEWABLE = ("submitted", "processed", "needs_info")


class ReviewBody(_Body):
    decision: Optional[str] = _text(20, None)      # approve | needs_info
    note: Optional[str] = _text(2000)


@router.post("/logs/{log_id}/review")
def review_log(log_id: str, body: ReviewBody, user: dict = Depends(get_current_user),
               db: Session = Depends(get_db)):
    """Manager approves a log or bounces it back. A worker can never reach here -
    publishing is a manager act, which is the entire point of the workflow.

    The log's state decides (11/03/2026): only a submitted (or sent back)
    log is reviewed - never a draft, never an approved one (that takes an
    explicit Reopen, with a reason), and never by its own author."""
    l = _get_log(db, log_id, lock=True)
    p = _project(db, l.project_id, user)
    if not _may_review(db, user, p):
        raise HTTPException(403, "Only a manager of this job can review daily logs.")
    if (l.author_email or "").lower() == _me(user):
        raise HTTPException(403, "You cannot review your own daily log - another manager has to.")
    decision, note = body.decision, (body.note or "").strip()
    if decision not in ("approve", "needs_info"):
        raise HTTPException(422, "Choose Approve or Send Back.")
    if l.status == "approved":
        raise HTTPException(409, "This log is already approved. Reopen it first to change the decision.")
    if l.status not in REVIEWABLE:
        raise HTTPException(409, "This log has not been submitted yet.")
    if decision == "needs_info" and not note:
        raise HTTPException(422, "Say what the crew should add before sending the log back.")
    at = now_iso()
    was_status = l.status
    _claim(db, l, REVIEWABLE, status="approved" if decision == "approve" else "needs_info",
           reviewed_by=user["email"], reviewed_at=at, modified_at=at, modified_by=_me(user),
           review_note=note)
    _log_activity(db, project_id=p.id, entity_kind="log", entity_id=l.id,
                  type=decision, actor_email=user["email"], detail=l.review_note)
    # The sent-back case is the whole reason this exists: review_note is a
    # question for the person on site, and it used to be written to the row and
    # shown to nobody.
    construction_notify.log_reviewed(db, p, l)
    _emit(db, "daily_log.reviewed", l, user, changes={"status": (was_status, l.status)},
          extra={"decision": decision, "note": l.review_note or ""})
    db.commit()
    db.refresh(l)
    return log_to_dict(l)


class ReopenBody(_Body):
    reason: Optional[str] = _text(2000)


@router.post("/logs/{log_id}/reopen")
def reopen_log(log_id: str, body: ReopenBody, user: dict = Depends(get_current_user),
               db: Session = Depends(get_db)):
    """The one way back from Approved (11/03/2026): a job reviewer, with a
    reason, on the record (the job's History and the author's bell). The log
    goes back into review; a published report keeps what it printed."""
    l = _get_log(db, log_id, lock=True)
    p = _project(db, l.project_id, user)
    if not _may_review(db, user, p):
        raise HTTPException(403, "Only a manager of this job can reopen a daily log.")
    reason = (body.reason or "").strip()[:500]
    if not reason:
        raise HTTPException(422, "Say why the log is being reopened.")
    if l.status != "approved":
        raise HTTPException(409, "Only an approved log can be reopened.")
    _claim(db, l, ("approved",), status="submitted", modified_at=now_iso(), modified_by=_me(user))
    _log_activity(db, project_id=p.id, entity_kind="log", entity_id=l.id,
                  type="reopened", actor_email=user["email"], detail=reason)
    construction_notify.log_reopened(db, p, l, user["email"], reason)
    db.commit()
    db.refresh(l)
    return log_to_dict(l)


# ── Media ────────────────────────────────────────────────────────────────────
class MediaBody(_Body):
    kind: str = Field(max_length=20)
    storage_path: Optional[str] = _text(1000)
    url: Optional[str] = None           # a link, or a small inline (data:) image - storage.validate sizes it
    thumbnail_url: Optional[str] = None
    mime_type: Optional[str] = _text(120)
    size_bytes: Optional[int] = Field(default=0, ge=0)
    taken_at: Optional[str] = _text(40)
    description: Optional[str] = _text(2000)
    original_name: Optional[str] = _text(300)
    duration_s: Optional[float] = Field(default=None, ge=0, le=86_400)
    gps_latitude: Optional[float] = None
    gps_longitude: Optional[float] = None


def _on_the_map(lat, lon) -> tuple:
    """(lat, lon) when both are a point on the map, else (0, 0) - advisory, never refused."""
    if lat is None or lon is None or not (-90 <= lat <= 90 and -180 <= lon <= 180):
        return 0.0, 0.0
    return float(lat), float(lon)


@router.post("/logs/{log_id}/media", status_code=201)
def register_media(log_id: str, body: MediaBody, user: dict = Depends(get_current_user),
                   db: Session = Depends(get_db), idem: Idem = Depends(idempotency)):
    """Records a file the client already uploaded to Supabase.

    Bytes go browser -> Supabase directly, never through this API: routing a
    100 MB clip through the request would hold it in a gunicorn worker's memory
    for the length of a jobsite LTE upload. This endpoint records where it
    landed and queues the Egnyte record copy.

    The links are checked (11/03/2026, storage.check_media): the file must be
    in the construction-media bucket under this job's own folder, because the
    server later fetches it into Egnyte and into the PDF executives receive.

    With an Idempotency-Key a resend of a photo already recorded (the answer
    was lost to the signal) returns that row - never a second copy of it."""
    hit = idem.replay(db, user)
    if hit is not None:
        return hit
    l = _get_log(db, log_id)
    p = _project(db, l.project_id, user)
    _log_writer(db, user, p, l, others=_may_review(db, user, p), to="attach media to")
    if l.status not in ("draft", "needs_info"):
        raise HTTPException(409, "This log has been submitted; media can no longer be added.")
    if body.kind == "drawing":
        raise HTTPException(422, "Drawings go on the job's Drawings tab.")

    err = storage.validate(body.kind, body.size_bytes or 0, body.mime_type or "")
    if err:
        raise HTTPException(413 if "limit is" in err else 422, err)
    bad = storage.check_media(url=body.url or "", storage_path=body.storage_path or "",
                              thumbnail_url=body.thumbnail_url or "", project_id=p.id)
    if bad:
        raise HTTPException(422, bad)

    now = now_iso()
    mid = gen_id()
    lat, lon = _on_the_map(body.gps_latitude, body.gps_longitude)
    import construction_field
    # An inline (data:) row has no Supabase object, so it gets no storage_path -
    # synthesizing one would describe an object that does not exist and send the
    # rebuild sweep looking for it.
    inline = storage.is_inline(body.url or "")
    m = models.ConstructionMedia(
        id=mid, project_id=p.id, daily_log_id=l.id, kind=body.kind,
        storage_path="" if inline else (storage.object_path(body.url or "") or body.storage_path or ""),
        url=body.url or "", thumbnail_url=body.thumbnail_url or "",
        mime_type=body.mime_type or "", size_bytes=body.size_bytes or 0,
        taken_at=construction_field.taken_at(body.taken_at, "", construction_field._zone(db, p)),
        uploaded_at=now, uploaded_by=user["email"],
        description=(body.description or "")[:500],
        duration_s=body.duration_s or 0.0,
        gps_latitude=lat, gps_longitude=lon,
        # 'pending' even when Egnyte is unconfigured: the sweep files it once
        # EGNYTE_DOMAIN/EGNYTE_TOKEN exist. Failing the worker's upload for an
        # operator problem would lose the day's update.
        # 'skipped' for an inline row - there is no object to file, and leaving
        # it 'pending' would show a record copy as perpetually owed.
        egnyte_status="skipped" if inline else "pending",
    )
    db.add(m)
    # Neither job has anything to do with an inline row: no bytes to fetch into
    # Egnyte, and the image is already the size it was sent at.
    if not inline:
        _queue(db, p.id, "egnyte_sync", mid, priority=30)
        # Queued at upload rather than at submit: the grid shows a draft's photos
        # while the worker is still adding to it, so the thumbnail is wanted
        # before Submit is ever pressed. Skipped for kinds with no still frame.
        if storage.can_thumbnail(body.kind, body.mime_type or ""):
            _queue(db, p.id, "derive_rendition", mid, priority=25)
    db.flush()
    idem.remember(db, user, media_to_dict(m), 201)
    lost = idem.commit(db, user)
    if lost is not None:
        return lost
    db.refresh(m)
    return media_to_dict(m)


@router.get("/logs/{log_id}/media")
def list_media(log_id: str, user: dict = Depends(get_current_user),
               db: Session = Depends(get_db)):
    l = _get_log(db, log_id)
    p = _project(db, l.project_id, user)
    # A log's own author reads its photos back even on a day they are not on
    # site (the draft they are finishing); everyone else as a reader of the job.
    if (l.author_email or "").lower() != _me(user):
        _field_reader(db, user, p)
    # The same privacy as list_logs (11/03/2026): someone else's draft is not
    # there to read, photos included.
    if _draft_hidden(db, user, p, l):
        raise HTTPException(404, "Daily log not found")
    rows = (db.query(models.ConstructionMedia)
            .filter(models.ConstructionMedia.daily_log_id == log_id,
                    models.ConstructionMedia.deleted_at == "",
                    models.ConstructionMedia.duplicate_of == "").all())
    return [media_to_dict(m) for m in sorted(rows, key=lambda m: (m.sort_order, m.uploaded_at))]


def _published_media(db: Session, project_id: str) -> set:
    """The ids of every file a published weekly report of this job printed."""
    reports = (db.query(models.ConstructionWeeklyReport.media_ids)
               .filter(models.ConstructionWeeklyReport.project_id == project_id,
                       models.ConstructionWeeklyReport.status.in_(("published", "superseded")),
                       models.ConstructionWeeklyReport.deleted_at == "").all())
    return {i for r in reports for i in (r.media_ids or [])}


def _in_published_report(db: Session, m) -> bool:
    return m.id in _published_media(db, m.project_id)


REMOVE_HOURS = 24      # how long a job photo's uploader may take it back


def _proves_verified_punch(db: Session, m) -> bool:
    """Is this the Done photo of a punch item that has been verified?"""
    PM = models.ConstructionPunchMeta
    q = db.query(PM.task_id).filter(PM.project_id == m.project_id, PM.verified_at != "")
    by_id = q.filter(PM.done_media_id == m.id).first() is not None
    return by_id or bool(m.url and q.filter(PM.done_photo_url == m.url).first() is not None)


@router.delete("/media/{media_id}", status_code=204)
def delete_media(media_id: str, reason: str = "", user: dict = Depends(get_current_user),
                 db: Session = Depends(get_db)):
    """Soft delete. Nothing is ever hard-deleted, and the Egnyte record copy
    is NOT removed - that file is the job's record and lives under Egnyte's
    own retention. Printed in a published weekly report, a file stays,
    whoever asks.

    A DAILY LOG's photo, only while the log is still being written
    (11/03/2026): a photo is evidence - once its log is submitted or approved
    it stays, a manager included. Its uploader may take it out only while
    the log is a draft that was NEVER submitted; once a log has been in front
    of a reviewer (sent back, or approved and reopened and sent back) only a
    manager may, with a reason on the record. The log's row is locked
    meanwhile, so a Submit at the same moment cannot slip past the state
    check.

    A JOB photo - the timeline's Add Photos, a punch Done photo, a markup
    (12/29/2026: one added by mistake could never be removed, by anyone, and
    was refused as "part of a submitted daily log"): its uploader within
    REMOVE_HOURS hours, or a manager of the job with a reason - unless it is
    the Done photo of a punch item that has been verified."""
    if len(reason or "") > 500:
        raise HTTPException(422, "Keep the reason under 500 characters.")
    m = (db.query(models.ConstructionMedia)
         .filter(models.ConstructionMedia.id == media_id,
                 models.ConstructionMedia.deleted_at == "").first())
    if not m:
        raise HTTPException(404, "Media not found")
    p = _project(db, m.project_id, user)
    mine = (m.uploaded_by or "").lower() == _me(user)
    manager = _may_review(db, user, p)
    said = (reason or "").strip()
    if _in_published_report(db, m):
        raise HTTPException(409, "This file is printed in a published weekly report and is kept as the record.")
    if m.daily_log_id:
        log = _get_log(db, m.daily_log_id, lock=True)
        if log.status not in ("draft", "needs_info"):
            raise HTTPException(409, "This file is part of a submitted daily log and is kept as evidence.")
        never_submitted = log.status == "draft" and not (log.submitted_at or "")
        if not (mine and never_submitted):
            if not manager:
                raise HTTPException(403, "This file was already in front of a reviewer - a manager has to remove it."
                                    if mine else "You can only remove media you uploaded.")
            if not said:
                raise HTTPException(422, "Say why this file is being removed.")
    else:
        if (m.kind or "") == "drawing":
            raise HTTPException(409, "A drawing is removed on the job's Drawings tab.")
        if _proves_verified_punch(db, m):
            raise HTTPException(409, "This photo proves a punch item that was verified - it is kept with the item.")
        try:
            age = datetime.now(timezone.utc) - datetime.fromisoformat((m.uploaded_at or "").replace("Z", "+00:00"))
            fresh = age <= timedelta(hours=REMOVE_HOURS)
        except ValueError:
            fresh = False
        if not (mine and fresh):
            if not manager:
                raise HTTPException(403, f"A photo can be removed by the person who added it for {REMOVE_HOURS} hours. "
                                         "After that a manager of the job removes it." if mine
                                    else "You can only remove a photo you added.")
            if not said:
                raise HTTPException(422, "Say why this photo is being removed.")
    n = (db.query(models.ConstructionMedia)
         .filter(models.ConstructionMedia.id == m.id, models.ConstructionMedia.deleted_at == "")
         .update({"deleted_at": now_iso()}, synchronize_session=False))
    if n != 1:
        db.rollback()
        raise HTTPException(404, "Media not found")
    _log_activity(db, project_id=p.id, entity_kind="media", entity_id=m.id,
                  type="deleted", actor_email=user["email"],
                  detail=said[:500] or "removed by the person who added it")
    db.commit()


# ── Manager review ───────────────────────────────────────────────────────────
@router.get("/review-queue")
def review_queue(project_id: str = "", user: dict = Depends(get_current_user),
                 db: Session = Depends(get_db)):
    """Every log awaiting a decision, across all projects this manager reviews
    (`project_id` narrows it to one jobsite - Site Activity's picker).

    One request rather than the client fanning out per project: a manager with
    twelve jobsites would otherwise make twelve calls to render one list, and the
    ordering below has to be computed across all of them anyway.

    Ordered by what needs a human first, not by date:
      with AI on    1. logs the AI was unsure about (low confidence)
                    2. logs carrying a safety flag (the AI's or the crew's tag)
      with AI off   1. logs the crew tagged Safety, then any other tag
      then oldest first. Never the caller's own log - it is not theirs to
    review."""
    import construction_ai
    ai_on = construction_ai.configured()
    projects = [p for p in _visible_projects(db, user) if _may_review(db, user, p)]
    if project_id:
        projects = [p for p in projects if p.id == project_id]
    if not projects:
        return []
    by_id = {p.id: p for p in projects}
    me = _me(user)
    rows = [l for l in (db.query(models.ConstructionDailyLog)
                        .filter(models.ConstructionDailyLog.project_id.in_(list(by_id)),
                                models.ConstructionDailyLog.status.in_(("submitted", "processed")),
                                models.ConstructionDailyLog.deleted_at == "").all())
            if (l.author_email or "").lower() != me]

    def rank(l):
        tags = _tags(getattr(l, "tags", None))
        if ai_on:
            # Unprocessed logs sort as unknown-confidence rather than 0.0, or every
            # log still queued for AI would jump the queue ahead of real findings.
            conf = l.ai_confidence if l.ai_processed_at else 0.5
            return (0 if conf < 0.5 else 1,
                    0 if ((l.ai_safety_flags or []) or "safety" in tags) else 1,
                    l.log_date, l.created_at or "")
        return (0 if "safety" in tags else 1 if tags else 2, l.log_date, l.created_at or "")

    names = _log_names(db, rows)
    counts = {}
    if rows:
        from sqlalchemy import func
        counts = dict(db.query(models.ConstructionMedia.daily_log_id, func.count(models.ConstructionMedia.id))
                      .filter(models.ConstructionMedia.daily_log_id.in_([l.id for l in rows]),
                              models.ConstructionMedia.deleted_at == "")
                      .group_by(models.ConstructionMedia.daily_log_id).all())
    out = []
    for l in sorted(rows, key=rank):
        d = log_to_dict(l, names)
        d["projectName"] = by_id[l.project_id].name
        d["mediaCount"] = int(counts.get(l.id, 0))
        d["awaitingAi"] = ai_on and not l.ai_processed_at
        out.append(d)
    return out

# ── Milestones, RFIs, submittals ─────────────────────────────────────────────
# The three registers the weekly report prints but nothing could populate until
# now: generate() already resolves milestone_ids / rfi_ids / submittal_ids, and
# construction_pdf renders them, so every one of those sections came out empty.
#
# All three are manager-write, project-read. A worker files what they saw on
# site; an RFI's ball-in-court and a milestone slipping are contractual events,
# and letting the field edit them is how a delay claim loses its paperwork.

def milestone_to_dict(m: models.ConstructionMilestone) -> dict:
    return {
        "id": m.id, "projectId": m.project_id, "name": m.name,
        "description": m.description or "",
        "targetDate": m.target_date or "", "actualDate": m.actual_date or "",
        "status": m.status or "upcoming", "critical": bool(m.critical),
        # Surfaced so the UI can show "AI thinks this is done - confirm?" without
        # ever having moved the milestone itself.
        "aiDetectedAt": m.ai_detected_at or "", "aiEvidence": m.ai_evidence or [],
        "confirmedBy": m.confirmed_by or "", "createdAt": m.created_at or "",
    }


def rfi_to_dict(r: models.ConstructionRfi) -> dict:
    return {
        "id": r.id, "projectId": r.project_id, "number": r.number or "",
        "subject": r.subject or "", "question": r.question or "",
        "answer": r.answer or "", "status": r.status or "open",
        "ballInCourt": r.ball_in_court or "", "submittedBy": r.submitted_by or "",
        "submittedOn": r.submitted_on or "", "dueOn": r.due_on or "",
        "answeredOn": r.answered_on or "",
        "costImpact": r.cost_impact or 0.0,
        "scheduleImpactDays": r.schedule_impact_days or 0,
        "responderEmail": _nz(getattr(r, "responder_email", "")),
        "documentUrls": list(getattr(r, "document_urls", None) or []),
        "answeredBy": getattr(r, "answered_by", "") or "",
        "createdAt": r.created_at or "",
    }


def submittal_to_dict(s: models.ConstructionSubmittal) -> dict:
    return {
        "id": s.id, "projectId": s.project_id, "number": s.number or "",
        "title": s.title or "", "specSection": s.spec_section or "",
        "status": s.status or "pending", "revision": s.revision or 0,
        "submittedBy": s.submitted_by or "", "submittedOn": s.submitted_on or "",
        "dueOn": s.due_on or "", "returnedOn": s.returned_on or "",
        "documentUrls": s.document_urls or [], "createdAt": s.created_at or "",
        "approverEmail": _nz(getattr(s, "approver_email", "")),
    }


_REGISTERS = {
    "milestones":  (models.ConstructionMilestone,  milestone_to_dict,  "milestone"),
    "rfis":        (models.ConstructionRfi,        rfi_to_dict,        "rfi"),
    "submittals":  (models.ConstructionSubmittal,  submittal_to_dict,  "submittal"),
}

# Only these columns may be written from a request body. An allow-list rather
# than model_dump(): the three registers share one set of endpoints, and without
# it a client could set `ai_detected_at` or `confirmed_by` on a milestone and
# forge the AI's suggestion or a manager's sign-off.
_REGISTER_FIELDS = {
    "milestones": {"name", "description", "target_date", "actual_date", "status", "critical"},
    "rfis": {"number", "subject", "question", "answer", "status", "ball_in_court",
             "submitted_by", "submitted_on", "due_on", "answered_on",
             "cost_impact", "schedule_impact_days", "responder_email", "document_urls"},
    "submittals": {"number", "title", "spec_section", "status", "revision",
                   "submitted_by", "submitted_on", "due_on", "returned_on",
                   "document_urls", "approver_email"},
}


_REGISTER_STATUSES = {
    "milestones": ("upcoming", "at_risk", "hit", "missed"),
    "rfis": ("open", "answered", "closed", "void"),
    "submittals": ("pending", "submitted", "approved", "approved_as_noted", "revise_resubmit", "rejected"),
}
_REGISTER_DATES = {"target_date", "actual_date", "submitted_on", "due_on", "answered_on", "returned_on"}


# The submittal decisions a reviewer makes (the submittal.decided event).
SUBMITTAL_DECISIONS = ("approved", "approved_as_noted", "revise_resubmit", "rejected")
# What the named responder / approver may write on their own row.
RESPONDER_FIELDS = {"answer", "answered_on", "status"}
APPROVER_FIELDS = {"status", "returned_on"}


OUT_SUBMITTAL = ("pending", "submitted")     # still waiting on the approver
_REGISTER_ASKS = {"rfis": ("rfi_assigned", ("open",)),
                  "submittals": ("submittal_assigned", OUT_SUBMITTAL)}
# The day an RFI was answered / a submittal came back, by the status that says so.
_REGISTER_BACK = {"rfis": ("answered_on", ("answered",), ("open",)),
                  "submittals": ("returned_on", SUBMITTAL_DECISIONS, OUT_SUBMITTAL)}


def _settle_register_asks(db: Session, kind: str, row, before: dict) -> None:
    if kind not in _REGISTER_ASKS:
        return
    ask, waiting = _REGISTER_ASKS[kind]
    if (row.deleted_at or "") or (row.status or waiting[0]) not in waiting:
        construction_notify.settle(db, row.id, ask)
        return
    now_owed = (getattr(row, "responder_email" if kind == "rfis" else "approver_email", "") or "").lower()
    was = (before.get("person") or "").lower()
    if was and was != now_owed:
        construction_notify.settle(db, row.id, ask, recipients=[was])


def _stamp_back(db: Session, kind: str, row, p, data: dict, status_was: str) -> None:
    """Answered / decided with no day given is dated today on site - left
    blank, the row went on aging forever (12/27/2026). Put back to open, the
    old day goes."""
    if kind not in _REGISTER_BACK or (row.status or "") == status_was:
        return
    col, back, out = _REGISTER_BACK[kind]
    if data.get(col):
        return
    if (row.status or "") in back and not getattr(row, col):
        setattr(row, col, construction_company.local_today(db, p).isoformat())
    elif (row.status or "") in out and status_was not in out:
        setattr(row, col, "")


def _register_events(db: Session, kind: str, row, user: dict, p, *, created: bool, before: dict) -> None:
    """The RFI / submittal events and the one bell to the person who owes the
    answer or the decision (Neil, 11/03/2026). `before` = the row's
    status / named person before this write ({} on create). That bell is
    settled when the row is answered, decided, closed or given to somebody
    else (12/27/2026), and rung again when it is reopened."""
    if not created:
        _settle_register_asks(db, kind, row, before)
    if kind == "rfis":
        if created:
            _emit(db, "rfi.opened", row, user)
        elif (row.status or "") == "answered" and before.get("status") != "answered":
            _emit(db, "rfi.answered", row, user, changes={"status": (before.get("status") or "", "answered")})
        who = (getattr(row, "responder_email", "") or "").lower()
        if who and who != _me(user) and (created or who != before.get("person") or before.get("status") != "open") and (row.status or "open") == "open":
            construction_notify.bell(
                db, kind="rfi_assigned", recipient=who, ref_id=row.id, family=("rfi_assigned",),
                title=f"RFI to Answer - {p.name}",
                body=f"{row.number + ' ' if row.number else ''}{row.subject or 'An RFI'}"
                     + (f" - due {construction_notify._us(row.due_on)}" if row.due_on else ""),
                requested_by=_me(user), label="Open RFIs", sub=f"project:{p.id}:rfis", company=p.company_id or "")
    elif kind == "submittals":
        if (row.status or "") in SUBMITTAL_DECISIONS and before.get("status") != row.status:
            _emit(db, "submittal.decided", row, user, changes={"status": (before.get("status") or "", row.status)})
        who = (getattr(row, "approver_email", "") or "").lower()
        if who and who != _me(user) and (created or who != before.get("person") or before.get("status") not in OUT_SUBMITTAL) and (row.status or "") in OUT_SUBMITTAL:
            construction_notify.bell(
                db, kind="submittal_assigned", recipient=who, ref_id=row.id, family=("submittal_assigned",),
                title=f"Submittal to Decide - {p.name}",
                body=f"{row.number + ' ' if row.number else ''}{row.title or 'A submittal'}"
                     + (f" - due {construction_notify._us(row.due_on)}" if row.due_on else ""),
                requested_by=_me(user), label="Open Submittals", sub=f"project:{p.id}:rfis", company=p.company_id or "")


def _register_person(db: Session, user: dict, data: dict, p) -> None:
    """The responder / approver is a Nexus person inside the caller's
    companies who can open the job's field records (_may_read_field - its
    crew, managers or employee executives, or a manager inside its company):
    their Approvals row lands on the job, so naming someone who cannot read
    it is refused."""
    import task_automation
    for k in ("responder_email", "approver_email"):
        if data.get(k):
            em = str(data[k]).strip().lower()
            if not _EMAIL.match(em):
                raise HTTPException(422, f"{str(data[k])[:80]!r} is not an email address")
            _check_people(db, user, [em])
            who = task_automation._person_user(db, em)
            if who is None or not _may_read_field(db, who, p):
                raise HTTPException(422, f"{em} cannot open this job - add them to its crew or managers first.")
            data[k] = em


class RegisterBody(_Body):
    """A milestone, an RFI or a submittal (the three share these routes).
    Only the fields in _REGISTER_FIELDS for the kind are ever written."""
    id: Optional[str] = _ID
    # milestone
    name: Optional[str] = _text(300, None)
    description: Optional[str] = _text(4000, None)
    target_date: Optional[str] = _text(10, None)
    actual_date: Optional[str] = _text(10, None)
    critical: Optional[bool] = None
    # shared
    status: Optional[str] = _text(40, None)
    number: Optional[str] = _text(40, None)
    submitted_by: Optional[str] = _text(200, None)
    submitted_on: Optional[str] = _text(10, None)
    due_on: Optional[str] = _text(10, None)
    document_urls: Optional[list] = Field(default=None, max_length=50)
    # RFI
    subject: Optional[str] = _text(300, None)
    question: Optional[str] = _text(20_000, None)
    answer: Optional[str] = _text(20_000, None)
    ball_in_court: Optional[str] = _text(200, None)
    answered_on: Optional[str] = _text(10, None)
    cost_impact: Optional[float] = None
    schedule_impact_days: Optional[int] = None
    responder_email: Optional[str] = _text(254, None)
    # submittal
    title: Optional[str] = _text(300, None)
    spec_section: Optional[str] = _text(100, None)
    revision: Optional[int] = None
    returned_on: Optional[str] = _text(10, None)
    approver_email: Optional[str] = _text(254, None)

    @field_validator("number", "spec_section", mode="before")
    @classmethod
    def _as_text(cls, v):
        # "7" typed into a number box arrives as 7.
        return str(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else v


_REGISTER_LABELS = {
    "name": "Name", "description": "Description", "target_date": "Target Date", "actual_date": "Actual Date",
    "status": "Status", "critical": "Critical", "number": "Number", "subject": "Subject", "question": "Question",
    "answer": "Answer", "ball_in_court": "Ball In Court", "submitted_by": "Submitted By",
    "submitted_on": "Submitted", "due_on": "Due", "answered_on": "Answered", "cost_impact": "Cost Impact",
    "schedule_impact_days": "Schedule Impact", "responder_email": "Responder", "document_urls": "Files",
    "title": "Title", "spec_section": "Spec Section", "revision": "Revision", "returned_on": "Returned",
    "approver_email": "Approver",
}
_REGISTER_WORD = {"milestones": ("a milestone", "milestones"), "rfis": ("an RFI", "RFIs"),
                  "submittals": ("a submittal", "submittals")}


def _register_data(kind: str, body, p) -> dict:
    """The allow-listed fields of a register body, checked: known statuses,
    full dates, figures in range, and document links that are files in this
    job's own storage (11/03/2026 - the same rule as a daily log's photos)."""
    sent = body.model_dump(exclude_unset=True) if isinstance(body, BaseModel) else dict(body or {})
    data = {k: v for k, v in sent.items() if k in _REGISTER_FIELDS[kind] and v is not None}
    if "status" in data and data["status"] not in _REGISTER_STATUSES[kind]:
        raise HTTPException(422, "Pick a status from the list")
    for k in _REGISTER_DATES & set(data):
        if data[k] and not _real_day(data[k]):
            raise HTTPException(422, "Dates must be full dates")
    if "cost_impact" in data and abs(data["cost_impact"]) > MAX_CONTRACT:
        raise HTTPException(422, "That cost impact is too large - check the figure.")
    if "schedule_impact_days" in data and not (-3650 <= data["schedule_impact_days"] <= 3650):
        raise HTTPException(422, "A schedule impact is a number of days, up to ten years.")
    if "revision" in data and not (0 <= data["revision"] <= 999):
        raise HTTPException(422, "A revision is a number from 0 to 999.")
    if "number" in data:
        data["number"] = " ".join(str(data["number"]).split())
    if "document_urls" in data:
        bad = storage.check_document_urls(data["document_urls"], p.id)
        if bad:
            raise HTTPException(422, bad)
    return data


def _register(kind: str):
    if kind not in _REGISTERS:
        raise HTTPException(404, "Unknown register")
    return _REGISTERS[kind]


# Per-job numbers (Round Three, 11/11/2026): RFI-001 / SUB-001 when the
# person leaves Number empty - the way field tickets and change orders are
# numbered (construction_changes.next_number, never reused). A number the
# architect assigned is still typed in and kept as typed.
#
# ONE number, one row (12/29/2026): a job read RFI 1, 003, 004 and 003 again,
# and one with no number at all. A number another live row on the job holds
# is refused, a number is never cleared, and the job's row is locked while
# one is given out, so two people adding at once never get the same one.
_REGISTER_PREFIX = {"rfis": "RFI", "submittals": "SUB"}


def _own_number(prefix: str):
    """Matches a number of our own form - "7", "007", "RFI-7", "rfi 007" -
    with the figure in group 1. Another party's form ("ASI-2024") does not."""
    return re.compile(rf"^(?:{re.escape(prefix)}[- ]?)?0*(\d{{1,6}})$", re.IGNORECASE)


def _number_key(prefix: str, number) -> str:
    """What makes two numbers the same one: "3", "003" and "RFI-003" are."""
    text = " ".join(str(number or "").split())
    m = _own_number(prefix).match(text)
    return f"#{int(m.group(1))}" if m else text.lower()


def _next_register_number(db: Session, model, project_id: str, prefix: str) -> str:
    """One past the highest number of OUR OWN form (RFI-007) on the job, void
    and removed rows included. A number typed in another form (the
    architect's "ASI-2024") is kept as typed and never moves the sequence
    (review, 11/11/2026)."""
    # A plain number typed by hand ("1", "003") counts too (12/29/2026): four
    # RFIs read 1, 003, 004 and RFI-001 on one job. Another party's own form
    # ("ASI-2024") still never moves the sequence.
    own = _own_number(prefix)
    top = 0
    for (n,) in db.query(model.number).filter(model.project_id == project_id).all():
        m = own.match(str(n or "").strip())
        if m:
            top = max(top, int(m.group(1)))
    return f"{prefix}-{top + 1:03d}"


def _lock_job(db: Session, p) -> None:
    """The job's row lock (Postgres FOR UPDATE): what is numbered or made
    once per job queues behind it."""
    (db.query(models.ConstructionProject.id).filter(models.ConstructionProject.id == p.id)
     .with_for_update().first())


def _number_free(db: Session, kind: str, model, p, number: str, row_id: str = "") -> None:
    """409 when another live row of this register on the job holds the number."""
    prefix = _REGISTER_PREFIX[kind]
    key = _number_key(prefix, number)
    for rid, n in db.query(model.id, model.number).filter(model.project_id == p.id, model.deleted_at == "").all():
        if rid != row_id and (n or "").strip() and _number_key(prefix, n) == key:
            what = "RFI" if kind == "rfis" else "Submittal"
            raise HTTPException(409, f"{what} {n} is already on this job - give this one another number.")


def _register_out(db: Session, user: dict, p, kind: str, rows: list) -> list:
    """The register rows as the caller may read them. An RFI's Cost Impact is
    a dollar figure, so it follows the contract value (_may_see_cost): None
    for everyone else (Round Three, 11/11/2026). An RFI made into a change
    order carries `changeOrder` {id, number} - the number only, never the
    amount - so the sheet says where it went instead of offering a second."""
    to_dict = _REGISTERS[kind][1]
    out = [to_dict(r) for r in rows]
    if kind != "rfis":
        return out
    cost = _may_see_cost(db, user, p)
    ids = [r["id"] for r in out]
    made = {}
    if ids:
        C = models.ConstructionChangeOrder
        for c in (db.query(C).filter(C.rfi_id.in_(ids), C.deleted_at == "", C.status != "void")
                  .order_by(C.created_at).all()):
            made.setdefault(c.rfi_id, {"id": c.id, "number": c.number or ""})
    for d in out:
        if not cost:
            d["costImpact"] = None
        d["changeOrder"] = made.get(d["id"])
    return out


@router.get("/projects/{project_id}/register/{kind}")
def list_register(project_id: str, kind: str, user: dict = Depends(get_current_user),
                  db: Session = Depends(get_db)):
    model, _, _ = _register(kind)
    p = _project(db, project_id, user)
    _field_reader(db, user, p)
    rows = (db.query(model)
            .filter(model.project_id == project_id, model.deleted_at == "").all())
    # Milestones read as a schedule, so they sort by date. The other two are
    # registers people cite by number, and a register that reorders itself when
    # a due date is edited is one nobody can read down.
    key = ((lambda r: (r.target_date or "9999", r.name or ""))
           if kind == "milestones" else
           (lambda r: (r.created_at or "", r.number or "")))
    return _register_out(db, user, p, kind, sorted(rows, key=key))


@router.post("/projects/{project_id}/register/{kind}", status_code=201)
def create_register(project_id: str, kind: str, body: RegisterBody,
                    user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    model, _, entity = _register(kind)
    p = _project(db, project_id, user)
    if not _may_review(db, user, p):
        raise HTTPException(403, f"Only a manager of this job can add {_REGISTER_WORD[kind][0]}.")
    data = _register_data(kind, body, p)
    _register_person(db, user, data, p)
    if "cost_impact" in data and not _may_see_cost(db, user, p):
        raise HTTPException(403, "Only a manager who can see the job's money can set a cost impact.")
    if kind == "milestones" and not (data.get("name") or "").strip():
        raise HTTPException(422, "Give the milestone a name.")
    now = now_iso()
    # An id made on the phone (offline outbox): a resend answers with the row.
    rid = (body.id or "").strip()[:64]
    if rid:
        was = db.query(model).filter(model.id == rid).first()
        if was is not None:
            # Another job's row, or one that was removed since (12/29/2026: a
            # removed row answered "created" and nothing appeared).
            if was.project_id != p.id or (was.deleted_at or ""):
                raise HTTPException(409, "That id is taken.")
            return _register_out(db, user, p, kind, [was])[0]
    if kind in _REGISTER_PREFIX:
        _lock_job(db, p)
        if data.get("number"):
            _number_free(db, kind, model, p, data["number"])
        else:
            data["number"] = _next_register_number(db, model, p.id, _REGISTER_PREFIX[kind])
    # An RFI entered with its answer already in hand (back-entry) is Answered,
    # not Open: left Open it aged, went Overdue and marked the job At Risk.
    if kind == "rfis" and str(data.get("answer") or "").strip() and not data.get("status"):
        data["status"] = "answered"
    row = model(id=rid or gen_id(), project_id=p.id, created_at=now, modified_at=now, **data)
    _stamp_back(db, kind, row, p, data, "")
    db.add(row)
    _log_activity(db, project_id=p.id, entity_kind=entity, entity_id=row.id,
                  type="created", actor_email=user["email"],
                  detail=" ".join(x for x in (data.get("number") or "",
                                              data.get("name") or data.get("subject") or data.get("title") or "") if x))
    _register_events(db, kind, row, user, p, created=True, before={})
    db.commit()
    db.refresh(row)
    return _register_out(db, user, p, kind, [row])[0]


@router.patch("/register/{kind}/{row_id}")
def update_register(kind: str, row_id: str, body: RegisterBody,
                    user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    model, _, entity = _register(kind)
    row = db.query(model).filter(model.id == row_id, model.deleted_at == "").first()
    if not row:
        raise HTTPException(404, "Not found")
    p = _project(db, row.project_id, user)
    data = _register_data(kind, body, p)
    one, many = _REGISTER_WORD[kind]
    if not _may_review(db, user, p):
        # The person named to answer an RFI / decide a submittal (11/03/2026 -
        # their Approvals row opens here) gives the answer or the decision,
        # and nothing else.
        own = {"rfis": ("responder_email", RESPONDER_FIELDS), "submittals": ("approver_email", APPROVER_FIELDS)}.get(kind)
        if not own or (getattr(row, own[0], "") or "").lower() != _me(user) or not _may_read_field(db, user, p) \
                or set(data) - own[1]:
            raise HTTPException(403, f"Only a manager of this job can change {many}.")
        if "status" in data and data["status"] not in (("answered",) if kind == "rfis" else SUBMITTAL_DECISIONS):
            raise HTTPException(403, "Only a manager of this job can set that status.")
        # ... and only while it is still waiting on them (12/29/2026): an RFI
        # a manager closed or voided was answered again by its responder. The
        # outside link already refused anything that is not open.
        waiting = _REGISTER_ASKS[kind][1]
        if (row.status or waiting[0]) not in waiting:
            raise HTTPException(409, "This is no longer waiting on you - a manager of the job has to reopen it first.")
    _register_person(db, user, data, p)
    if "cost_impact" in data and not _may_see_cost(db, user, p):
        raise HTTPException(403, "Only a manager who can see the job's money can set a cost impact.")
    if kind in _REGISTER_PREFIX and "number" in data and data["number"] != (row.number or ""):
        if not data["number"]:
            raise HTTPException(422, f"{'An RFI' if kind == 'rfis' else 'A submittal'} keeps a number - type one.")
        _lock_job(db, p)
        _number_free(db, kind, model, p, data["number"], row.id)
    before = {"status": row.status or "",
              "person": (getattr(row, "responder_email", "") if kind == "rfis"
                         else getattr(row, "approver_email", "") if kind == "submittals" else "") or ""}
    changed = sorted({_REGISTER_LABELS.get(k, k) for k, v in data.items() if v != getattr(row, k, None)})
    for k, v in data.items():
        setattr(row, k, v)
    _stamp_back(db, kind, row, p, data, before["status"])
    # An answer given or the RFI reopened inside Nexus is no longer the
    # outside party's (review, 11/11/2026): the outside credit goes.
    if kind == "rfis" and ("answer" in data or data.get("status") == "open"):
        row.answered_by = ""
    # Confirming a milestone is a human act with a name attached, and the only
    # way ai_detected_at's suggestion ever becomes a state change.
    if kind == "milestones" and data.get("status") in ("hit", "missed"):
        row.confirmed_by = user["email"]
    row.modified_at = now_iso()
    _log_activity(db, project_id=p.id, entity_kind=entity, entity_id=row.id,
                  type="edited", actor_email=user["email"],
                  detail=("changed " + ", ".join(changed)) if changed else "saved with no change")
    _register_events(db, kind, row, user, p, created=False, before=before)
    db.commit()
    db.refresh(row)
    return _register_out(db, user, p, kind, [row])[0]


@router.delete("/register/{kind}/{row_id}", status_code=204)
def delete_register(kind: str, row_id: str, user: dict = Depends(get_current_user),
                    db: Session = Depends(get_db)):
    """Soft delete - a published report's provenance still points at these ids."""
    model, _, entity = _register(kind)
    row = db.query(model).filter(model.id == row_id, model.deleted_at == "").first()
    if not row:
        raise HTTPException(404, "Not found")
    p = _project(db, row.project_id, user)
    if not _may_review(db, user, p):
        raise HTTPException(403, f"Only a manager of this job can remove {_REGISTER_WORD[kind][1]}.")
    row.deleted_at = now_iso()
    _settle_register_asks(db, kind, row, {})
    _log_activity(db, project_id=p.id, entity_kind=entity, entity_id=row.id,
                  type="deleted", actor_email=user["email"],
                  detail=" ".join(x for x in (getattr(row, "number", "") or "",
                                              getattr(row, "name", "") or getattr(row, "subject", "")
                                              or getattr(row, "title", "") or "") if x))
    db.commit()


# ── Weekly reports ───────────────────────────────────────────────────────────
def report_to_dict(r: models.ConstructionWeeklyReport, names: dict = None, with_cost: bool = False) -> dict:
    """`with_cost`: the reader passes _may_see_cost - the change orders' dollar
    lines are shown (construction_report.money_sections), else counts only."""
    import construction_report
    return {
        "approvedByName": (names or {}).get((r.approved_by or "").lower(), ""),
        # Written by the model, or assembled from the logs without it.
        "aiWritten": bool(r.ai_model) and not (r.ai_model or "").startswith("fallback"),
        "id": r.id, "projectId": r.project_id, "weekStart": r.week_start,
        "weekEnd": r.week_end or "", "title": r.title or "",
        "status": r.status or "draft", "version": r.version or 1,
        "supersedesId": _nz(r.supersedes_id),
        "sections": construction_report.money_sections(r, with_cost), "sectionOrder": r.section_order or [],
        "stats": r.stats or {}, "risks": r.risks or [],
        "recommendations": r.recommendations or [],
        "executiveSummary": r.executive_summary or "",
        "managerNotes": r.manager_notes or "",
        "dailyLogIds": r.daily_log_ids or [], "mediaIds": r.media_ids or [],
        "pairIds": list(getattr(r, "pair_ids", None) or []),
        "pdfUrl": r.pdf_url or "", "generatedAt": r.generated_at or "",
        "approvedBy": r.approved_by or "", "publishedAt": r.published_at or "",
    }


@router.get("/projects/{project_id}/reports")
def list_reports(project_id: str, user: dict = Depends(get_current_user),
                 db: Session = Depends(get_db)):
    p = _project(db, project_id, user)
    if not _may_read(db, user, p):
        raise HTTPException(403, "You do not have access to this job.")
    rows = (db.query(models.ConstructionWeeklyReport)
            .filter(models.ConstructionWeeklyReport.project_id == project_id,
                    models.ConstructionWeeklyReport.deleted_at == "").all())
    # Executives see published only. A draft an executive read and quoted before
    # a manager finished editing it is the failure this module's review gate
    # exists to prevent.
    if not _may_review(db, user, p):
        rows = [r for r in rows if r.status == "published"]
    names = construction_company.people_names(db, {r.approved_by or "" for r in rows})
    cost = _may_see_cost(db, user, p)
    return [report_to_dict(r, names, with_cost=cost) for r in
            sorted(rows, key=lambda r: (r.week_start, r.version), reverse=True)]


class GenerateBody(_Body):
    week_start: Optional[str] = _text(40, None)


@router.post("/projects/{project_id}/reports/generate", status_code=201)
def generate_report(project_id: str, body: Optional[GenerateBody] = None,
                    user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Draft (or redraft) one week. Manager-only: it supersedes a published
    report."""
    p = _project(db, project_id, user)
    if not _may_review(db, user, p):
        raise HTTPException(403, "Only a manager of this job can draft a report.")
    # ONE week rule (11/03/2026): the project's week_starts_on on the jobsite's
    # clock. Any day of a week names that week; no day = the week on site now.
    raw = ((body.week_start if body else "") or "").strip()
    if raw:
        try:
            day = date.fromisoformat(raw[:10])
        except ValueError:
            raise HTTPException(422, "Pick the week by one of its days.")
        if day > construction_company.local_today(db, p):
            raise HTTPException(422, "That week has not started yet on site.")
        week_start = construction_company.week_start_for(
            day, construction_company.week_starts(p)).isoformat()
    else:
        week_start = construction_company.current_week_start(db, p).isoformat()
    import construction_report
    try:
        try:
            r = construction_report.generate(db, p, week_start, user["email"])
        except ValueError:
            raise
        except Exception as e:   # noqa: BLE001
            # The model or the line to it failed (only ever with AI on): the
            # report is drafted from the job's own rows instead of refusing
            # the button (12/29/2026) - three quarters of it never needed a
            # model. Nothing was saved by the failed try.
            if not construction_report.configured():
                raise
            print(f"[construction] report draft without AI for {p.id} week {week_start}: {str(e)[:200]}")
            db.rollback()
            p = _project(db, project_id, user)
            r = construction_report.generate(db, p, week_start, user["email"], use_ai=False)
    except ValueError as e:
        raise HTTPException(422, str(e))
    except Exception as e:   # noqa: BLE001
        print(f"[construction] report draft failed for {p.id} week {week_start}: {e}")
        raise HTTPException(502, "Could not draft the report. Try again in a moment.")
    _log_activity(db, project_id=p.id, entity_kind="report", entity_id=r.id,
                  type="generated", actor_email=user["email"],
                  detail=f"week of {_us(week_start)}")
    from sqlalchemy.exc import IntegrityError
    try:
        db.commit()
    except IntegrityError:
        # Someone (the scheduler, a second click) wrote this week's version a
        # moment ago - the unique project/week/version index. Theirs stands.
        db.rollback()
        r = (db.query(models.ConstructionWeeklyReport)
             .filter(models.ConstructionWeeklyReport.project_id == p.id,
                     models.ConstructionWeeklyReport.week_start == week_start,
                     models.ConstructionWeeklyReport.deleted_at == "")
             .order_by(models.ConstructionWeeklyReport.version.desc()).first())
        if r is None:
            raise HTTPException(409, "This week's report changed while it was drafting - try again.")
        return report_to_dict(r, with_cost=_may_see_cost(db, user, p))
    db.refresh(r)
    return report_to_dict(r, with_cost=_may_see_cost(db, user, p))


def _report(db, report_id):
    r = (db.query(models.ConstructionWeeklyReport)
         .filter(models.ConstructionWeeklyReport.id == report_id,
                 models.ConstructionWeeklyReport.deleted_at == "").first())
    if not r:
        raise HTTPException(404, "Report not found")
    return r


REPORT_REPLACED = "A newer version of this report was published - this one is kept as the record."


class ReportBody(_Body):
    """What a manager may change on a draft. The dollar lines kept for cost
    viewers (`cost_exposure`) are the server's own and are not taken from a
    request (12/29/2026)."""
    sections: Optional[dict] = Field(default=None, max_length=40)       # {section key: its text}
    title: Optional[str] = _text(300, None)
    manager_notes: Optional[str] = _text(20_000, None)
    executive_summary: Optional[str] = _text(20_000, None)
    risks: Optional[list] = Field(default=None, max_length=100)
    recommendations: Optional[list] = Field(default=None, max_length=100)
    section_order: Optional[list] = Field(default=None, max_length=40)
    media_ids: Optional[list] = Field(default=None, max_length=1000)
    pair_ids: Optional[list] = Field(default=None, max_length=500)


def _small(value, what: str, limit: int = 60_000):
    """A list a manager typed (risks, recommendations) - of a size a person types."""
    import json
    if len(json.dumps(value, default=str)) > limit:
        raise HTTPException(422, f"The {what} are too long.")
    return value


@router.patch("/reports/{report_id}")
def update_report(report_id: str, body: ReportBody, user: dict = Depends(get_current_user),
                  db: Session = Depends(get_db)):
    """Manager edits. Section edits write to `text` only - `ai_text` is never
    overwritten, so "what did the model actually say" survives every edit."""
    r = _report(db, report_id)
    p = _project(db, r.project_id, user)
    if not _may_review(db, user, p):
        raise HTTPException(403, "Only a manager of this job can edit a report.")
    if r.status == "published":
        raise HTTPException(409, "A published report is kept as it went out. Redraft the week to make a new version.")
    if r.status == "superseded":
        raise HTTPException(409, REPORT_REPLACED)
    sent = body.model_dump(exclude_unset=True)
    now = now_iso()
    edits = sent.get("sections") or {}
    if edits:
        sections = dict(r.sections or {})
        for key, text in edits.items():
            if not isinstance(key, str) or len(key) > 60 or not isinstance(text, str) or len(text) > 40_000:
                raise HTTPException(422, "A section is its words - and no more than 40,000 characters of them.")
            cur = dict(sections.get(key) or {"ai_text": "", "sources": []})
            cur["text"] = text
            cur["edited_by"], cur["edited_at"] = user["email"], now
            sections[key] = cur
        r.sections = sections
    for field in ("title", "manager_notes", "executive_summary"):
        if sent.get(field) is not None:
            setattr(r, field, sent[field])
    for field in ("risks", "recommendations"):
        if sent.get(field) is not None:
            setattr(r, field, _small(sent[field], field))
    if sent.get("section_order") is not None:
        # The sections' own keys, each once - never anything a screen could not list.
        order = [k for k in dict.fromkeys(sent["section_order"]) if isinstance(k, str) and len(k) <= 60]
        if len(order) != len(sent["section_order"]):
            raise HTTPException(422, "The section order is a list of the report's sections.")
        r.section_order = order
    if sent.get("media_ids") is not None:
        # Only this job's own, live photos (11/03/2026): the report is printed
        # and emailed, so an id from another job never gets into it.
        wanted = [i for i in sent["media_ids"] if isinstance(i, str)]
        mine = {m.id for m in db.query(models.ConstructionMedia.id)
                .filter(models.ConstructionMedia.id.in_(wanted or [""]),
                        models.ConstructionMedia.project_id == r.project_id,
                        models.ConstructionMedia.deleted_at == "").all()}
        r.media_ids = [i for i in wanted if i in mine]
    if sent.get("pair_ids") is not None:
        # Before / after pairs (11/03/2026): this job's live pairs only.
        wanted = [i for i in sent["pair_ids"] if isinstance(i, str)]
        mine = {x.id for x in db.query(models.ConstructionPhotoPair.id)
                .filter(models.ConstructionPhotoPair.id.in_(wanted or [""]),
                        models.ConstructionPhotoPair.project_id == r.project_id,
                        models.ConstructionPhotoPair.deleted_at == "").all()}
        r.pair_ids = [i for i in wanted if i in mine]
    r.modified_at = now
    _log_activity(db, project_id=p.id, entity_kind="report", entity_id=r.id,
                  type="edited", actor_email=user["email"],
                  detail=f"edited the week of {_us(r.week_start)}")
    db.commit()
    db.refresh(r)
    return report_to_dict(r, with_cost=_may_see_cost(db, user, p))


@router.post("/reports/{report_id}/publish")
def publish_report(report_id: str, background_tasks: BackgroundTasks,
                   user: dict = Depends(get_current_user),
                   db: Session = Depends(get_db)):
    """Approve and publish in one act. Publishing freezes the report - later
    edits produce a new version rather than mutating what an executive may
    already be holding a link to."""
    r = _report(db, report_id)
    p = _project(db, r.project_id, user)
    if not _may_review(db, user, p):
        raise HTTPException(403, "Only a manager of this job can publish a report.")
    if r.status == "published":
        return report_to_dict(r, with_cost=_may_see_cost(db, user, p))
    if r.status == "superseded":
        raise HTTPException(409, REPORT_REPLACED)
    now = now_iso()
    # One conditional UPDATE decides who published it (12/27/2026): a second
    # press at the same moment gets the published report, never a second email.
    W = models.ConstructionWeeklyReport
    n = (db.query(W).filter(W.id == r.id, W.status.notin_(("published", "superseded")), W.deleted_at == "")
         .update({"status": "published", "approved_by": user["email"], "approved_at": now,
                  "published_at": now, "modified_at": now}, synchronize_session=False))
    if n != 1:
        db.rollback()
        r = _report(db, report_id)
        if r.status != "published":
            raise HTTPException(409, REPORT_REPLACED)
        return report_to_dict(r, with_cost=_may_see_cost(db, user, _project(db, r.project_id, user)))
    db.refresh(r)
    # The week's earlier published version stays readable until this one is
    # out (construction_report.generate); only now does it step aside.
    for old in (db.query(models.ConstructionWeeklyReport)
                .filter(models.ConstructionWeeklyReport.project_id == r.project_id,
                        models.ConstructionWeeklyReport.week_start == r.week_start,
                        models.ConstructionWeeklyReport.status == "published",
                        models.ConstructionWeeklyReport.id != r.id,
                        models.ConstructionWeeklyReport.deleted_at == "").all()):
        old.status, old.modified_at = "superseded", now
    _log_activity(db, project_id=p.id, entity_kind="report", entity_id=r.id,
                  type="published", actor_email=user["email"],
                  detail=f"version {r.version}, week of {_us(r.week_start)}")
    # The week's "Weekly Report Drafted" bells are answered (12/27/2026) -
    # with no executive to send to, delivery never rewrote them.
    construction_notify.settle(db, construction_notify._report_ref(p, r), "report_draft")
    _emit(db, "report.published", r, user, extra={"job_id": p.id, "week_start": r.week_start, "version": r.version})
    db.commit()
    db.refresh(r)
    # Delivery runs after the response: rendering a PDF of jobsite photos and
    # then waiting on Graph is not something the manager who pressed Publish
    # should sit through, and a mail failure must never un-publish a report.
    background_tasks.add_task(construction_notify.deliver_published_report, r.id)
    return report_to_dict(r, with_cost=_may_see_cost(db, user, p))


@router.get("/reports/{report_id}/pdf")
def report_pdf(report_id: str, user: dict = Depends(get_current_user),
               db: Session = Depends(get_db)):
    """Render the report as a PDF.

    Rendered on demand rather than stored: a manager edits a section and the very
    next download must reflect it. Caching a file would mean either a stale
    document or an invalidation rule that gets it wrong once."""
    from fastapi.responses import Response
    r = _report(db, report_id)
    p = _project(db, r.project_id, user)
    if not _may_read(db, user, p):
        raise HTTPException(403, "You do not have access to this job.")
    # Executives may hold a link to a draft's id; only published content leaves.
    if r.status != "published" and not _may_review(db, user, p):
        raise HTTPException(403, "This report has not been published yet.")

    # A removed photo, or another job's, never prints (11/03/2026).
    media = {m.id: m for m in db.query(models.ConstructionMedia)
             .filter(models.ConstructionMedia.id.in_(r.media_ids or [""]),
                     models.ConstructionMedia.project_id == r.project_id,
                     models.ConstructionMedia.deleted_at == "").all()} if r.media_ids else {}
    logs = (db.query(models.ConstructionDailyLog)
            .filter(models.ConstructionDailyLog.id.in_(r.daily_log_ids or [""]))
            .order_by(models.ConstructionDailyLog.log_date).all()) if r.daily_log_ids else []

    import construction_pdf
    try:
        import construction_report
        pdf = construction_pdf.build(r, p, media, logs, pairs=construction_report.report_pairs(db, r),
                                     with_cost=_may_see_cost(db, user, p))
    except Exception as e:   # noqa: BLE001
        print(f"[construction] report PDF {r.id}: {e}")
        raise HTTPException(502, "Could not make the PDF. Try again in a moment.")
    safe = "".join(c for c in (r.title or "weekly-report") if c.isalnum() or c in " -_").strip() or "weekly-report"
    return Response(pdf, media_type="application/pdf", headers={
        "Content-Disposition": f'inline; filename="{safe} v{r.version or 1}.pdf"'})


# ── Dashboard ────────────────────────────────────────────────────────────────
def health_for(db: Session, projects: list, *, tasks=None, rfis=None, last_log=None,
               live_properties=None) -> dict:
    """{job id: health row} for these jobs - batched reads (milestones, RFIs,
    the last filed log per job, the linked properties), then
    construction_health on the jobsite's own today.

    A caller that already holds the rows passes them and that read is not
    made again (12/29/2026 - the job page read its tasks and RFIs twice):
      tasks            the Task rows of these jobs' task projects (any of them;
                       the milestones are picked out here)
      rfis             the jobs' live ConstructionRfi rows
      last_log         {job id: the latest day a log was submitted for}
      live_properties  the ids of the linked properties that are live in
                       Asset Management"""
    import construction_health
    ids = [p.id for p in projects]
    if not ids:
        return {}
    M, R, L = models.ConstructionMilestone, models.ConstructionRfi, models.ConstructionDailyLog
    ms, rf = {}, {}
    # A job with a task project reads its milestones from there (11/03/2026,
    # construction_tasks) - the old rows were moved in and are kept as record,
    # so they are read only for a job that has no task project yet.
    by_tp = {p.task_project_id: p.id for p in projects if (getattr(p, "task_project_id", "") or "")}
    old_style = [p.id for p in projects if p.id not in set(by_tp.values())]
    if old_style:
        for m in db.query(M).filter(M.project_id.in_(old_style), M.deleted_at == "").all():
            ms.setdefault(m.project_id, []).append(m)
    if by_tp:
        from types import SimpleNamespace
        T = models.Task
        for pid in by_tp.values():
            ms[pid] = []
        # Judged on each jobsite's own day (12/27/2026), never the server's.
        today_of = {p.id: construction_company.local_today(db, p).isoformat() for p in projects}
        rows = tasks if tasks is not None else (
            db.query(T).filter(T.project_id.in_(sorted(by_tp)), T.is_milestone.is_(True)).all())
        for t in rows:
            # The same tasks the job's needs count (12/29/2026,
            # construction_health.counted): the top-level ones.
            if (not t.is_milestone or t.project_id not in by_tp
                    or not construction_health.counted(t.parent_task_id)):
                continue
            due = (t.due_on or "")[:10]
            today = today_of[by_tp[t.project_id]]
            ms[by_tp[t.project_id]].append(SimpleNamespace(
                id=t.id, name=t.title or "", target_date=due,
                status="hit" if t.completed else ("missed" if due and due < today else "upcoming")))
    for r in (rfis if rfis is not None else db.query(R).filter(R.project_id.in_(ids), R.deleted_at == "").all()):
        if not (getattr(r, "deleted_at", "") or ""):
            rf.setdefault(r.project_id, []).append(r)
    last = last_log if last_log is not None else dict(
        db.query(L.project_id, func.max(L.log_date))
        .filter(L.project_id.in_(ids), L.deleted_at == "", L.status != "draft")
        .group_by(L.project_id).all())
    # No Property (12/04/2026): linked to a property that is live in Asset
    # Management - one read for the page, never a guess from the name.
    pids = sorted({p.property_id for p in projects if (p.property_id or "")})
    if live_properties is not None:
        live_props = set(live_properties)
    else:
        live_props = {a.id for a in db.query(models.PropertyAsset).filter(models.PropertyAsset.id.in_(pids)).all()
                      if not (a.payload or {}).get("deleted")} if pids else set()
    return {p.id: construction_health.health(p, milestones=ms.get(p.id, []), rfis=rf.get(p.id, []),
                                             last_log_date=last.get(p.id) or "",
                                             today=construction_company.local_today(db, p),
                                             property_ok=(p.property_id or "") in live_props)
            for p in projects}


@router.get("/overview")
def overview(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Backs the Construction Overview cards, which were hardcoded (156 / 12 / 0
    / 94%). Every number here is derived; a stat with no real source is omitted
    rather than invented.

    11/03/2026: jobs come worst first with their health row
    (construction_health), the open ones only (active and on hold); "Pending
    Review" counts the logs the caller can actually decide (not their own);
    and the crew's own tags over the last 7 days on site replace the AI's
    safety flags, which read 0 forever while AI is off."""
    import construction_ai
    import construction_attention
    import construction_health
    projects = _visible_projects(db, user)
    # A reports-only executive's jobs are listed, with nothing from the field.
    field = [p for p in projects if not _reports_only(db, user, p)]
    ids = [p.id for p in field]
    open_ = [p for p in projects if (p.status or "active") in ("active", "on_hold") and not p.archived]
    open_field = [p for p in open_ if p in field]
    active = [p for p in open_ if (p.status or "active") == "active"]
    by_id = {p.id: p for p in field}
    workforce = len({e for p in open_field for e in _emails(p.worker_emails)})
    me = _me(user)
    reviewable = {p.id for p in projects if _may_review(db, user, p)}
    # Counted in the database, and only the last week's rows read (12/27/2026).
    L = models.ConstructionDailyLog
    pending = (db.query(func.count(L.id)).filter(L.project_id.in_(sorted(reviewable)), L.deleted_at == "",
                                                 L.status.in_(("submitted", "processed")),
                                                 func.lower(func.coalesce(L.author_email, "")) != me).scalar()
               or 0) if reviewable else 0
    since = {pid: (construction_company.local_today(db, p) - timedelta(days=6)).isoformat()
             for pid, p in by_id.items()}
    recent = [l for l in (db.query(L.project_id, L.log_date, L.tags, L.ai_safety_flags)
                          .filter(L.project_id.in_(ids), L.deleted_at == "", L.status != "draft",
                                  L.log_date >= min(since.values())).all() if ids else [])
              if (l.log_date or "") >= since.get(l.project_id, "9999")]
    tags = {t: 0 for t in LOG_TAGS}
    for l in recent:
        for t in _tags(getattr(l, "tags", None)):
            tags[t] += 1
    health = health_for(db, open_field)
    # What each job needs, in words (the 12/27/2026 pass, construction_attention).
    needs = construction_attention.for_jobs(db, open_field, lambda p: construction_company.local_today(db, p),
                                            health, reviewable=reviewable)
    on_site = {e for n in needs.values() for e in (n.get("onSite") or {}).get("people", [])}
    names = construction_company.people_names(db, _job_people(open_) | on_site)
    facts = job_facts(db, open_)
    rows = [job_out(db, user, p, names=names, facts=facts[p.id], health=health.get(p.id)) for p in open_]
    for r in rows:
        need = needs.get(r["id"]) or {}
        r["attention"] = need.get("items", [])
        site = dict(need.get("onSite") or {"people": [], "last": ""})
        # Counted before the names: two people not in People read as one.
        site["count"] = len(site["people"])
        if not r["canEdit"]:
            # Names, not addresses, for everyone who does not manage the job.
            site["people"] = sorted({names.get(e) or "Someone not in People" for e in site["people"]})
        r["onSite"] = site
    rows.sort(key=construction_health.sort_key)
    ai_on = construction_ai.configured()
    return {
        "aiEnabled": ai_on,
        "totalWorkforce": workforce,
        "activeSites": len(active),
        "safetyFlags": sum(len(l.ai_safety_flags or []) for l in recent) if ai_on else tags["safety"],
        "tagCounts": tags,
        "pendingReview": int(pending),
        "logsThisWeek": len(recent),
        "onSiteCount": len(on_site),
        # Complete and archived jobs are not in `projects`; the screen offers
        # them (GET /projects) instead of saying there are no jobs.
        "finished": len(projects) - len(open_),
        "projects": rows,
    }


@router.get("/projects/{project_id}")
def get_project(project_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """One job, with its health row - what a job's address
    (/construction/project:<id>) opens, whatever its status."""
    p = _project(db, project_id, user)
    if not _may_read(db, user, p):
        raise HTTPException(403, "You do not have access to this job.")
    health = None if _reports_only(db, user, p) else health_for(db, [p]).get(p.id)
    return job_out(db, user, p, health=health)


# ── History (12/29/2026) ─────────────────────────────────────────────────────
# Every change on a job has been written to construction_activity since the
# module began - who reopened a log and why, why a photo was removed, what
# Edit Job changed - and no screen could read it. One reader, for the people
# who review the job, in plain words with US dates. A row that carries
# dollars (commitments, budget lines, draws, an applied change order) is for
# the people who may see the job's money.
_MONEY_ROWS = {"commitment", "budget_line", "draw"}
_MONEY_TYPES = {("project", "budget_lines_added"), ("change_order", "applied"),
                ("change_order", "sub_applied"), ("change_order", "sub_reversed")}
_ISO_DAY = re.compile(r"\b(\d{4})-(\d{2})-(\d{2})(?![\dT:])")
_DOLLARS = re.compile(r"-?\(?\$\s?[\d,]+(?:\.\d+)?\)?")
# (entity kind, type) -> the words. "{}" takes the row's own detail. A pair not
# listed reads as its detail, which most writers make a sentence of its own
# ("approved CO-001"), behind the kind's word where the detail opens on a number
# (_HISTORY_LEAD); with no detail, its type in words.
_HISTORY_LEAD = {"commitment": "Commitment", "budget_line": "Budget line"}
_HISTORY = {
    ("commitment", "commitment_added"): "Added commitment {}", ("budget_line", "budget_line_added"): "Added budget line {}",
    ("project", "budget_lines_added"): "Added {}", ("project", "photo_report"): "Made a photo report: {}",
    ("project", "sub_added"): "Put {}", ("project", "sub_ended"): "Took {}",
    ("project", "created"): "Started the job", ("project", "edited"): "Edited the job: {}",
    ("project", "target_moved"): "{}", ("project", "company_placed"): "The job was {}",
    ("log", "submitted"): "Filed the daily log{day} - {}", ("log", "approve"): "Approved the daily log{day}",
    ("log", "needs_info"): "Sent the daily log{day} back: {}", ("log", "reopened"): "Reopened the daily log{day}: {}",
    ("log", "discarded"): "Discarded a daily log draft{day}",
    ("media", "deleted"): "Removed a photo: {}",
    ("report", "generated"): "Drafted the weekly report, {}", ("report", "edited"): "Edited the weekly report",
    ("report", "published"): "Published the weekly report, {}",
    ("rfi", "created"): "Added an RFI: {}", ("rfi", "edited"): "Edited an RFI: {}",
    ("rfi", "deleted"): "Removed an RFI: {}",
    ("submittal", "created"): "Added a submittal: {}", ("submittal", "edited"): "Edited a submittal: {}",
    ("submittal", "deleted"): "Removed a submittal: {}",
    ("milestone", "created"): "Added a milestone: {}", ("milestone", "edited"): "Edited a milestone: {}",
    ("milestone", "deleted"): "Removed a milestone: {}",
}


def _history_detail(detail: str, cost: bool, edited: bool = False) -> str:
    """A row's own words, for a person: ISO days as MM/DD/YYYY, the old
    column names Edit Job once wrote as the labels on the sheet, and no
    dollar for someone who may not see the job's money."""
    text = " ".join((detail or "").split())
    keys = [k.strip() for k in text.split(",")]
    labels = {**_JOB_FIELDS, **_REGISTER_LABELS}
    if edited and text and all(k in labels or k == "change_reason" for k in keys):
        text = "changed " + ", ".join(sorted({labels[k] for k in keys if k in labels}))
    elif text == "no fields":
        text = "saved with no change"
    text = _ISO_DAY.sub(lambda m: f"{m.group(2)}/{m.group(3)}/{m.group(1)}", text)
    return text if cost else _DOLLARS.sub("an amount", text)


def _history_text(a, cost: bool, log_days: dict) -> str:
    detail = _history_detail(a.detail or "", cost, edited=(a.type or "") == "edited")
    words = _HISTORY.get((a.entity_kind or "", a.type or ""))
    if words is None:
        lead = _HISTORY_LEAD.get(a.entity_kind or "", "")
        text = f"{lead} {detail}".strip() if detail else (a.type or "changed").replace("_", " ")
    else:
        day = log_days.get(a.entity_id or "", "")
        text = words.replace("{day}", f" for {_us(day)}" if day else "").replace("{}", detail)
    text = re.sub(r"\s*[-:,]\s*$", "", text.strip())
    return f"{text[:1].upper()}{text[1:]}"


@router.get("/projects/{project_id}/activity")
def job_activity(project_id: str, limit: int = 50, before: str = "", entity_id: str = "",
                 user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The job's History, newest first: {rows: [{id, at, actorName, text,
    entity, entityId}], more}. `before` is the `at` of the last row already
    shown; `entity_id` narrows it to one record (a commitment's own sheet).
    Three statements."""
    p = _project(db, project_id, user)
    if not _may_review(db, user, p):
        raise HTTPException(403, "Only a manager of this job can read its history.")
    if len(before or "") > 40 or len(entity_id or "") > 100:
        raise HTTPException(422, "That is not a place in the history.")
    limit = max(1, min(int(limit or 50), 200))
    cost = _may_see_cost(db, user, p)
    A = models.ConstructionActivity
    q = db.query(A).filter(A.project_id == p.id)
    if entity_id:
        q = q.filter(A.entity_id == entity_id)
    if not cost:
        q = q.filter(A.entity_kind.notin_(sorted(_MONEY_ROWS)))
    if before:
        q = q.filter(A.at < before)
    # One more than asked says whether there is more. Rows written at the same
    # instant as the last one shown come with it, so "before" never skips one.
    got = q.order_by(A.at.desc(), A.id.desc()).limit(limit + 40).all()
    if not cost:
        got = [a for a in got if (a.entity_kind or "", a.type or "") not in _MONEY_TYPES]
    page = got[:limit]
    while len(page) < len(got) and (got[len(page)].at or "") == (page[-1].at or ""):
        page.append(got[len(page)])
    more = len(got) > len(page)
    names = construction_company.people_names(db, {a.actor_email or "" for a in page})
    log_ids = sorted({a.entity_id for a in page if (a.entity_kind or "") == "log" and a.entity_id})
    L = models.ConstructionDailyLog
    log_days = dict(db.query(L.id, L.log_date).filter(L.id.in_(log_ids)).all()) if log_ids else {}
    return {"rows": [{"id": a.id, "at": a.at or "",
                      "actorName": (names.get((a.actor_email or "").lower()) or a.actor_email or "Nexus"),
                      "text": _history_text(a, cost, log_days),
                      "entity": a.entity_kind or "", "entityId": a.entity_id or ""} for a in page],
            "more": more}


# ── Site weather (Neil, call of 10/30/2026) ──────────────────────────────────
_WEATHER_WAIT = 12.0          # seconds the whole answer may take, however many jobsites
_WEATHER_DOWN_SEC = 60        # a point that just failed is not asked again for this long
_WEATHER_DOWN: dict = {}      # (lat, lon, units) -> (monotonic time, the reason it gave)
WEATHER_OUT = "Weather is unavailable right now."


def _weather_row(spot, units: str, cfg: dict) -> dict:
    """One jobsite's weather row, in a worker thread: no database, only the
    point. A failure is remembered for a minute, so an outage costs each
    point one try and not one on every look at the jobs list."""
    import time
    key = (round(spot.latitude or 0.0, 2), round(spot.longitude or 0.0, 2), units)
    down = _WEATHER_DOWN.get(key)
    if down and time.monotonic() - down[0] < _WEATHER_DOWN_SEC:
        reason = down[1]
    else:
        try:
            return construction_weather.site_weather(spot, units, cfg)
        except Exception as e:   # noqa: BLE001 - one site's outage never blanks the rest
            reason = str(getattr(e, "detail", None) or WEATHER_OUT)[:200]
            if len(_WEATHER_DOWN) > 2000:
                _WEATHER_DOWN.clear()
            _WEATHER_DOWN[key] = (time.monotonic(), reason)
    return {"projectId": spot.id, "name": spot.name, "address": spot.address,
            "latitude": spot.latitude, "longitude": spot.longitude, "weather": None, "reason": reason}


@router.get("/weather")
def site_weather(units: str = "imperial", user: dict = Depends(get_current_user),
                 db: Session = Depends(get_db)):
    """Every active jobsite the caller may see, with its weather: now, today,
    the next days, the first wet hour and a flag (rain / storm / wind / heat).
    One row per job; a job with no map point says why. The forecast is the
    widget's cache (10 minutes a point). The jobsites are asked TOGETHER, a
    few at a time, inside one overall wait (12/29/2026: one after another,
    ten jobs with the forecast service down held the jobs list for 80
    seconds on every look). The zone each forecast answers is kept as the
    jobsite's clock (construction_company)."""
    from concurrent.futures import ThreadPoolExecutor, wait
    from types import SimpleNamespace
    units = "metric" if units == "metric" else "imperial"
    cfg = construction_weather.watch_config(db)
    active = sorted((p for p in _visible_projects(db, user)
                     if (p.status or "active") == "active" and not p.archived and not _reports_only(db, user, p)),
                    key=lambda p: (p.name or "").lower())
    if not active:
        return {"sites": [], "units": units}
    # Plain copies for the threads: a session's rows are never read off its thread.
    spots = [SimpleNamespace(id=p.id, name=p.name, address=p.address or "",
                             latitude=p.latitude or 0.0, longitude=p.longitude or 0.0) for p in active]
    pool = ThreadPoolExecutor(max_workers=min(8, len(spots)), thread_name_prefix="cx-weather")
    try:
        jobs = [pool.submit(_weather_row, s, units, cfg) for s in spots]
        wait(jobs, timeout=_WEATHER_WAIT)
    finally:
        pool.shutdown(wait=False, cancel_futures=True)
    sites, zoned = [], False
    for p, s, job in zip(active, spots, jobs):
        row = job.result() if job.done() and not job.cancelled() else {
            "projectId": s.id, "name": s.name, "address": s.address, "latitude": s.latitude,
            "longitude": s.longitude, "weather": None, "reason": WEATHER_OUT}
        zoned = construction_company.remember_zone(p, (row.get("weather") or {}).get("timezone") or "") or zoned
        sites.append(row)
    if zoned:
        db.commit()
    return {"sites": sites, "units": units}


# ── Egnyte: files filed at the construction root (Neil, 11/03/2026) ─────────
@router.get("/egnyte/root-filed")
def egnyte_root_filed(limit: int = 2000, user: dict = Depends(get_current_user),
                      db: Session = Depends(get_db)):
    """READ ONLY. Construction files already in Egnyte that sit outside their
    job's property folder (every file filed before 11/03/2026 went to the
    construction root - the sweep read a Property model that does not exist),
    each with the folder the sweep would file it in today. Nothing is moved,
    copied or deleted: the list is for Neil to decide on a move.

    Managers and administrators, inside their company walls (a job in another
    company is not listed); deleted jobs and media, other people's draft-log
    media and a private property's name and folder are left out
    (construction_worker.root_filed_report). A sync route on purpose - it lists Egnyte once per
    property, so FastAPI runs it in its thread pool, off the event loop."""
    if _level(user) < 3:
        raise HTTPException(403, "Managers and administrators only.")
    import construction_worker
    limit = max(1, min(int(limit or 2000), 5000))
    jobs = [p for p in db.query(models.ConstructionProject)
            .filter(models.ConstructionProject.property_id != "",
                    models.ConstructionProject.deleted_at == "")
            .order_by(models.ConstructionProject.name).all()
            if _in_company(db, user, p)]
    return construction_worker.root_filed_report(db, jobs, user, limit=limit)
