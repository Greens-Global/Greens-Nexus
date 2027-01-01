"""The Job, Connected (Neil, 11/03/2026, plan
https://claude.ai/artifact/B5jm924fPPQ85AEDjBoSHr, phase 2).

A Job (a construction_projects row - a Work Order or a Project) is the
place people look; the work itself stays in the module that already does
it best. This router is the Job's view of those modules, under the same
`/construction` prefix and the same walls as routers/construction.py (its
`_project` / `_may_read` / `_may_review` / `_may_log` are THE reach rules -
a job behind the caller's company wall is a 404, never a 403):

  Tasks          the job's task project: schedule, milestones, look-ahead
                 and the punch list (construction_tasks; every task write
                 through routers.tasks._create_task / update_task)
  Tickets        Start Job on a ticket, the job's source tickets; status
                 follows both ways in construction_ticket_sync's hook
  Asset Mgmt     the job's property, and a property's jobs (read only -
                 nothing here writes the Asset workspace)
  Shifts / Time  this week's crew from the planner, hours from the punches
                 (construction_labor - hours only, never pay)
  Forms          entries linked to the job (DocFormEntry.linked_project_id)
  Items          equipment out to the job: ordinary checkouts with a link
                 row (ConstructionJobLink kind 'checkout') - Items' own
                 tables and routes are untouched
  Search         the Jobs group in the header search

Field writes (punch items, Done, Verified, equipment links) go through ONE
idempotency mechanism (docs/Offline.md section 5, 11/03/2026): the
Idempotency-Key header (idempotency.py, nexus_idempotency_keys) - a resend
of a write that landed answers with the first answer. The phone-made ids
phase 2 introduced stay, as the RECORD's id (an item made offline can be
pointed at before it reaches the server - a Done queued behind its Add);
the outbox sends that same id as the key, and the "id already exists"
answer each create keeps is only the backstop for a resend after the key's
7 days. Done and Verified are also idempotent by state.

Punch in the field (11/03/2026, phase 3): each item has a spot (location
text, ConstructionPunchMeta) and marking a punch item Done needs a photo of
the finished work (a job photo tagged 'punch', ConstructionMedia.task_id);
Verified is one tap (undo = unverify), the verifier and time kept.
Tasks asks for the photo too (construction_tasks.punch_needs_photo).
"""
from __future__ import annotations

import uuid
from datetime import date, datetime, timedelta, timezone
from typing import Optional

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

import auth
import construction_company
import construction_labor
import construction_tasks
import models
from auth import get_current_user
from database import get_db
from idempotency import Idem, idempotency
from routers.construction import (_emails, _field_reader, _may_log, _may_read, _may_read_field, _may_review, _me,
                                  _project, _visible_projects, job_facts, project_to_dict, stamp_task_project,
                                  _may_see_cost)

router = APIRouter(prefix="/construction", tags=["Construction"],
                   dependencies=[Depends(get_current_user)])


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _readable(db: Session, job_id: str, user: dict):
    """The job, for someone who may read what the field wrote on it. An
    executive who is an outside guest receives the published weekly reports
    only (Neil, 12/29/2026) - a 403 in those words, routers.construction
    ._field_reader."""
    p = _project(db, job_id, user)
    _field_reader(db, user, p)
    return p


def _on_job(db: Session, user: dict, p) -> bool:
    """May this person work the job's punch list and equipment: whoever may
    file on it, and whoever reviews it (12/29/2026 - a company manager who
    was not on the job's lists could verify a punch item and edit the job,
    but not add an item on a walk or send one back)."""
    return _may_log(db, user, p) or _may_review(db, user, p)


def _names(db: Session, emails) -> dict:
    return construction_company.people_names(db, {(e or "").lower() for e in emails if e})


def _jobsite_today(db: Session, p) -> date:
    return construction_company.local_today(db, p)


# ── Schedule (the task project) ──────────────────────────────────────────────

def _task_row(t, names: dict) -> dict:
    from routers.tasks import task_to_dict
    d = task_to_dict(t)
    d["assigneeNames"] = {e: names.get(e, "") for e in (d.get("assigneeIds") or []) if e}
    return d


def _project_view(db: Session, p, user: dict, keep: dict = None) -> dict:
    """Everything the Schedule and Punch tabs read from the task project.
    `keep` (a dict) is handed the task rows themselves, for a caller that
    passes them on instead of reading them again (the Overview)."""
    from routers.task_util import task_assignees
    tp = construction_tasks.task_project(db, p)
    if tp is None:
        return {"taskProject": None, "tasks": [], "canStamp": _may_review(db, user, p)}
    # Every task of the job's own project. Tasks' visibility rule is not asked
    # (12/29/2026): a task in a project the reader is shown passes it by that
    # alone, so the filter kept every row here and cost three statements.
    rows = construction_tasks.project_tasks(db, tp)
    if keep is not None:
        keep["tasks"] = rows
    # The sections once; the Punch section and the Verified status by the ids
    # the job keeps (construction_tasks.punch_ids) - by name only for a job
    # from before it kept them.
    sections = db.query(models.TaskSection).filter(models.TaskSection.project_id == tp.id).all()
    sec_id = p.punch_section_id or ""
    if not any(s.id == sec_id for s in sections):
        sec_id = next((s.id for s in sections
                       if (s.name or "").strip().lower() == construction_tasks.PUNCH.lower()), "")
        if sec_id:
            p.punch_section_id = sec_id      # kept with whatever this request saves next
    ver_id = p.verified_status_id or ""
    if not ver_id:
        ver = construction_tasks.verified_status(db, tp, create=False, job=p)
        ver_id = ver.id if ver is not None else ""
    today = _jobsite_today(db, p)
    ahead = construction_tasks.look_ahead(rows, today)
    PM = models.ConstructionPunchMeta
    punch_ids = [t.id for t in rows if sec_id and t.section_id == sec_id]
    meta = {m.task_id: m for m in db.query(PM).filter(PM.task_id.in_(punch_ids)).all()} if punch_ids else {}
    # An item reopened from Tasks is no longer Verified: its old verifier is not
    # shown on it (12/27/2026).
    checked = {t.id for t in rows if ver_id and t.completed and t.status == ver_id}
    # Every name this view shows, in one read: who has each task, who did and who verified each punch item.
    names = mnames = _names(db, {e for t in rows for e in task_assignees(t)}
                            | {x for m in meta.values() for x in (m.done_by, m.verified_by) if x})
    return {
        "taskProject": {"id": tp.id, "name": tp.name, "portfolioId": tp.portfolio_id or "",
                        "startOn": tp.start_on or "", "dueOn": tp.due_on or ""},
        "tasks": [_task_row(t, names) for t in rows],
        "punchSectionId": sec_id,
        "sections": [{"id": s.id, "name": s.name or "", "position": s.position or 0}
                     for s in sorted(sections, key=lambda s: (s.position or 0, s.name or ""))],
        "verifiedStatusId": ver_id,
        "lookAheadIds": [t.id for t in ahead],
        "milestoneIds": [t.id for t in sorted((t for t in rows if t.is_milestone),
                                              key=lambda t: (t.due_on or "9999"))],
        "punch": construction_tasks.punch_counts(rows, sec_id, ver_id),
        "today": today.isoformat(),
        "canEdit": _may_review(db, user, p),
        # Who may work the punch list: whoever files on the job, and its reviewers.
        "canLog": _on_job(db, user, p),
        # Punch in the field (11/03/2026): each item's spot, Done photo and verifier.
        "punchMeta": {tid: {"location": m.location_text or "", "donePhotoUrl": m.done_photo_url or "",
                            "doneMediaId": m.done_media_id or "", "doneBy": m.done_by or "",
                            "doneByName": mnames.get(m.done_by or "", ""), "doneAt": m.done_at or "",
                            "verifiedBy": (m.verified_by or "") if tid in checked else "",
                            "verifiedByName": mnames.get(m.verified_by or "", "") if tid in checked else "",
                            "verifiedAt": (m.verified_at or "") if tid in checked else "",
                            # Round Three item 4: the sub whose item it is (an Intacct VENDORID).
                            "subVendorId": getattr(m, "sub_vendor_id", "") or ""} for tid, m in meta.items()},
    }


@router.get("/projects/{job_id}/schedule")
def job_schedule(job_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    p = _readable(db, job_id, user)
    return _project_view(db, p, user)


@router.post("/projects/{job_id}/task-project", status_code=201)
def make_task_project(job_id: str, body: dict = None, user: dict = Depends(get_current_user),
                      db: Session = Depends(get_db)):
    """Stamp the job's task project now (a job made before 11/03/2026, or
    one whose template did not build). A reviewer's act; idempotent."""
    p = _project(db, job_id, user)
    if not _may_review(db, user, p):
        raise HTTPException(403, "Only a job manager can set up the schedule.")
    if construction_tasks.task_project(db, p) is None:
        stamp_task_project(db, p, user, str((body or {}).get("templateId") or ""))
        if construction_tasks.task_project(db, p) is None:
            raise HTTPException(409, "The schedule could not be set up - try again.")
        construction_tasks.migrate_milestones(db, p, user)
    return _project_view(db, p, user)


class PortfolioIn(BaseModel):
    portfolio_id: str = ""


@router.post("/projects/{job_id}/portfolio")
def add_to_portfolio(job_id: str, body: PortfolioIn, user: dict = Depends(get_current_user),
                     db: Session = Depends(get_db)):
    """A program of jobs is a Tasks portfolio: "Add to Portfolio" puts the
    job's task project in one ('' takes it out) through Tasks' own project
    update (its owner check and the portfolio's wall)."""
    p = _project(db, job_id, user)
    if not _may_review(db, user, p):
        raise HTTPException(403, "Only a job manager can change its portfolio.")
    tp = construction_tasks.task_project(db, p)
    if tp is None:
        raise HTTPException(409, "Set up the job's schedule first.")
    from routers import task_projects
    task_projects.update_project(tp.id, task_projects.ProjectBody(portfolio_id=body.portfolio_id or ""), user, db)
    return {"portfolioId": body.portfolio_id or ""}


# ── Punch list ───────────────────────────────────────────────────────────────

class PunchIn(BaseModel):
    id: Optional[str] = None            # made on the phone (offline outbox) - a resend answers with the item
    title: str
    description: Optional[str] = ""
    assignee_emails: Optional[list] = None
    due_on: Optional[str] = ""
    location_text: Optional[str] = ""   # the spot on the site, in words (11/03/2026)


def _meta(db: Session, job, task_id: str):
    """The punch item's side row (made on first need, not committed)."""
    m = db.get(models.ConstructionPunchMeta, task_id)
    if m is None:
        m = models.ConstructionPunchMeta(task_id=task_id, project_id=job.id, modified_at=_now())
        db.add(m)
        db.flush()   # autoflush is off: the next lookup in this request must find it
    return m


def _punch_task(db: Session, task_id: str, user: dict, punch_only: bool = True):
    """(job, task project, task) for a punch item (or, `punch_only` False,
    any task of the job's project - a work order's steps) the caller may reach."""
    t = db.query(models.Task).filter(models.Task.id == task_id).first()
    if t is None:
        raise HTTPException(404, "Punch item not found")
    job = construction_tasks.job_for_task_project(db, t.project_id or "")
    if job is None:
        raise HTTPException(404, "Punch item not found")
    job = _project(db, job.id, user)
    if not _may_read_field(db, user, job):
        raise HTTPException(404, "Punch item not found")
    tp = construction_tasks.task_project(db, job)
    sec = construction_tasks.punch_section(db, tp, create=False, job=job) if tp else None
    if tp is None or t.project_id != tp.id or (punch_only and (sec is None or t.section_id != sec.id)):
        raise HTTPException(404, "Punch item not found")
    return job, tp, t


@router.post("/projects/{job_id}/punch", status_code=201)
def add_punch_item(job_id: str, body: PunchIn, background_tasks: BackgroundTasks,
                   user: dict = Depends(get_current_user), db: Session = Depends(get_db),
                   idem: Idem = Depends(idempotency)):
    """A punch item: a task in the job's "Punch" section, made through
    routers.tasks._create_task. The crew and the job's managers may add one."""
    from routers import tasks as tasks_router
    hit = idem.replay(db, user)
    if hit is not None:
        return hit
    p = _project(db, job_id, user)
    if not _on_job(db, user, p):
        raise HTTPException(403, "You are not on this job.")
    title = (body.title or "").strip()[:300]
    if not title:
        raise HTTPException(422, "Say what needs fixing.")
    # A job with no schedule yet (one made before 11/03/2026) gets the
    # template's sections and statuses only from here - never the template's
    # tasks dated from a start that may be long past.
    tp = construction_tasks.ensure_task_project(db, p, user, include_tasks=False)
    if tp is None:
        raise HTTPException(409, "Set up the job's schedule first.")
    sec = construction_tasks.punch_section(db, tp, job=p)
    db.commit()
    tid = (body.id or "").strip()[:64]
    if tid:
        was = db.query(models.Task).filter(models.Task.id == tid).execution_options(include_deleted=True).first()
        if was is not None:
            if was.project_id != tp.id:
                raise HTTPException(409, "That id is taken.")
            return _task_row(was, _names(db, was.assignee_emails or []))
    people = sorted(_emails(body.assignee_emails or []))
    try:
        made = tasks_router._create_task(
            tasks_router.TaskCreate(id=tid or None, title=title, description=body.description or "",
                                    project_id=tp.id, section_id=sec.id, assignee_emails=people,
                                    due_on=(body.due_on or "")[:10]),
            background_tasks, user, db, check_people=True)
    except HTTPException as e:
        # The phone's own resend, racing the first try: it answers with the
        # item, as above - a 409 would ask the crew to settle a conflict.
        was = (db.query(models.Task).filter(models.Task.id == tid, models.Task.project_id == tp.id).first()
               if e.status_code == 409 and tid else None)
        if was is None:
            raise
        return _task_row(was, _names(db, was.assignee_emails or []))
    t = db.query(models.Task).filter(models.Task.id == made["id"]).first()
    spot = (body.location_text or "").strip()[:200]
    if spot:
        _meta(db, p, t.id).location_text = spot
    out = _task_row(t, _names(db, people))
    out["punchMeta"] = {"location": spot}
    idem.remember(db, user, out, 201)
    lost = idem.commit(db, user)
    return lost if lost is not None else out


class DoneIn(BaseModel):
    done: bool = True
    # The finished work (11/03/2026): a photo the browser already put in this
    # job's construction-media folder - required to mark a punch item Done.
    photo: Optional[dict] = None


@router.post("/punch/{task_id}/done")
def punch_done(task_id: str, body: DoneIn, background_tasks: BackgroundTasks,
               user: dict = Depends(get_current_user), db: Session = Depends(get_db),
               idem: Idem = Depends(idempotency)):
    """The crew's step: Done (or not done) - a punch item, or any step of the
    job's task project (a work order's Tasks tab). Through update_task.
    Idempotent - asking for the state it is already in changes nothing.
    Taking Done back also takes Verified away."""
    from routers import tasks as tasks_router
    from routers.construction_field import JobMediaBody, make_media
    hit = idem.replay(db, user)
    if hit is not None:
        return hit
    job, tp, t = _punch_task(db, task_id, user, punch_only=False)
    if not _on_job(db, user, job):
        raise HTTPException(403, "You are not on this job.")
    sec = construction_tasks.punch_section(db, tp, create=False, job=job)
    is_punch = sec is not None and t.section_id == sec.id
    ver = construction_tasks.verified_status(db, tp, create=False, job=job)
    # Verified is the reviewer's (12/29/2026): any crew member could take Done
    # back on an item a manager had verified, and the Verified went with it.
    if (is_punch and not body.done and t.completed and ver is not None and t.status == ver.id
            and not _may_review(db, user, job)):
        raise HTTPException(403, "A job manager verified this item - only a job manager can send it back.")
    # ONE transaction (review M7, 11/03/2026): the Done photo, the punch meta,
    # the task's update and the Idempotency-Key's answer all land in
    # update_task's one commit, or none of them does. Nothing commits before.
    if is_punch and bool(body.done) and not t.completed:
        m = db.get(models.ConstructionPunchMeta, t.id)
        if not body.photo and not (m and m.done_media_id):
            raise HTTPException(422, "Add a photo of the finished work to mark it Done.")
        if body.photo:
            from routers.construction_field import _ID
            try:
                pb = JobMediaBody(**{k: v for k, v in body.photo.items() if k in JobMediaBody.model_fields})
            except Exception:   # noqa: BLE001 - a malformed photo is the person's to fix
                raise HTTPException(422, "The photo did not upload - take it again.")
            pb.kind = "photo"
            pid = (pb.id or "").strip()
            if pid and not _ID.match(pid):
                raise HTTPException(422, "A photo id is 8 to 64 letters, digits, '.', '_', ':' or '-'.")
            was = db.get(models.ConstructionMedia, pid) if pid else None
            if was is not None:
                # A resend of the same photo (the key expired): the row it made.
                if was.project_id != job.id or (was.uploaded_by or "").lower() != _me(user):
                    raise HTTPException(409, "That photo id is taken.")
                media = was
            else:
                media = make_media(db, user, job, pb, task_id=t.id, extra_tags=("punch",))
            meta = _meta(db, job, t.id)
            meta.done_media_id, meta.done_photo_url = media.id, media.url or ""
        meta = _meta(db, job, t.id)
        meta.done_by, meta.done_at, meta.modified_at = _me(user), _now(), _now()
    elif is_punch and not body.done and t.completed:
        meta = db.get(models.ConstructionPunchMeta, t.id)
        if meta is not None:
            # Done and Verified are taken back, and so is the Done photo
            # (12/29/2026): the next Done needs a photo of the work as it is
            # THEN - the old one showed the work that was sent back. The photo
            # itself stays on the job as evidence (its media row, tagged punch).
            meta.done_by = meta.done_at = meta.verified_by = meta.verified_at = ""
            meta.done_media_id = meta.done_photo_url = ""
            meta.modified_at = _now()
    db.flush()
    if bool(t.completed) != bool(body.done):
        # The key's answer goes into update_task's commit too; its body is
        # filled in with the task as it stands right after.
        idem.remember(db, user, {"id": t.id, "completed": bool(body.done)}, 200)
        # Taken back from Verified, its status goes too: Tasks leaves a custom
        # status alone, and an open item still read Verified (12/27/2026).
        undo = {"status": "not_started"} if not body.done and ver is not None and t.status == ver.id else {}
        # An open item that still carries the Verified status (reopened in
        # Tasks before 12/29/2026) lands as plain Done - never as Verified.
        if body.done and ver is not None and t.status == ver.id:
            undo = {"status": "completed"}
        tasks_router.update_task(t.id, tasks_router.TaskUpdate(completed=bool(body.done), **undo), background_tasks, user, db)
        db.refresh(t)
        out = _task_row(t, _names(db, t.assignee_emails or []))
        if idem._pending is not None:
            import json
            idem._pending.response_json = json.dumps(out, default=str)
            db.commit()
        return out
    db.refresh(t)
    out = _task_row(t, _names(db, t.assignee_emails or []))
    idem.remember(db, user, out, 200)
    lost = idem.commit(db, user)
    return lost if lost is not None else out


class SpotIn(BaseModel):
    location_text: str = ""


@router.post("/punch/{task_id}/spot")
def punch_spot(task_id: str, body: SpotIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db),
               idem: Idem = Depends(idempotency)):
    """Where on the site a punch item is, in words (the crew or a manager)."""
    hit = idem.replay(db, user)
    if hit is not None:
        return hit
    job, tp, t = _punch_task(db, task_id, user)
    if not _on_job(db, user, job):
        raise HTTPException(403, "You are not on this job.")
    m = _meta(db, job, t.id)
    m.location_text, m.modified_at = (body.location_text or "").strip()[:200], _now()
    db.flush()
    out = {"taskId": t.id, "location": m.location_text}
    idem.remember(db, user, out, 200)
    lost = idem.commit(db, user)
    return lost if lost is not None else out


class VerifyIn(BaseModel):
    verified: bool = True


@router.post("/punch/{task_id}/verify")
def punch_verify(task_id: str, body: VerifyIn, background_tasks: BackgroundTasks,
                 user: dict = Depends(get_current_user), db: Session = Depends(get_db),
                 idem: Idem = Depends(idempotency)):
    """The reviewer's step: Verified - the project's "Verified" custom status
    set WITH completed (so the item stays done everywhere Tasks counts done).
    Only a Done item; unverify puts it back to plain Done."""
    from routers import tasks as tasks_router
    hit = idem.replay(db, user)
    if hit is not None:
        return hit
    job, tp, t = _punch_task(db, task_id, user)
    if not _may_review(db, user, job):
        raise HTTPException(403, "Only a job manager can verify punch items.")
    ver = construction_tasks.verified_status(db, tp, job=job)
    db.commit()
    # The task's own status says whether it is Verified now (12/27/2026): one
    # reopened from Tasks and done again kept its first verifier and day.
    was_verified = bool(t.completed) and t.status == ver.id
    if body.verified:
        if not t.completed:
            raise HTTPException(409, "Mark it Done first - the crew's step comes before Verified.")
        if not was_verified:
            tasks_router.update_task(t.id, tasks_router.TaskUpdate(status=ver.id, completed=True), background_tasks, user, db)
    elif was_verified:
        tasks_router.update_task(t.id, tasks_router.TaskUpdate(status="completed", completed=True), background_tasks, user, db)
    m = _meta(db, job, t.id)
    if body.verified and (not was_verified or not m.verified_at):
        m.verified_by, m.verified_at = _me(user), _now()
        from routers.construction import _emit
        _emit(db, "punch.verified", job, user, extra={"task_id": t.id, "title": t.title or ""})
    elif not body.verified:
        m.verified_by = m.verified_at = ""
    m.modified_at = _now()
    db.commit()
    db.refresh(t)
    out = _task_row(t, _names(db, t.assignee_emails or []))
    idem.remember(db, user, out, 200)
    lost = idem.commit(db, user)
    return lost if lost is not None else out


# ── Tickets: Start Job, the job's source tickets ─────────────────────────────

def _ticket_links(db: Session, job_id: str = "", ticket_id: str = "", kind: str = "ticket") -> list:
    L = models.ConstructionJobLink
    q = db.query(L).filter(L.kind == kind, L.ended_at == "")
    if job_id:
        q = q.filter(L.project_id == job_id)
    if ticket_id:
        q = q.filter(L.ref_id == ticket_id)
    return q.order_by(L.created_at).all()


def _ticket_card(t) -> dict:
    """The source ticket's line on the job. Never its pictures (12/27/2026): the
    list held the ones on the desk's internal notes, for every reader."""
    return {"id": t.id, "code": t.code or "", "subject": t.subject or "",
            "status": "open" if (t.status or "") == "new" else (t.status or ""),
            "requesterEmail": (t.requester_email or "").lower(),
            "propertyId": t.property_asset_id or "", "propertyName": t.property_name or "",
            "createdAt": t.created_at or ""}


TICKET_DONE = ("resolved", "closed")


class _AlreadyStarted(Exception):
    """Somebody else started this ticket's job a moment ago."""


def _live_job(db: Session, ticket_id: str):
    """The job this ticket has now, or None."""
    P, L = models.ConstructionProject, models.ConstructionJobLink
    return (db.query(P).join(L, L.project_id == P.id)
            .filter(L.kind == "ticket", L.ended_at == "", L.ref_id == ticket_id, P.deleted_at == "")
            .order_by(L.created_at).first())


class StartJobIn(BaseModel):
    id: Optional[str] = None             # made on the phone - a resend answers with the job
    project_id: Optional[str] = ""       # link to this existing job instead of making one
    name: Optional[str] = ""
    worker_emails: Optional[list] = None
    manager_emails: Optional[list] = None
    task_template_id: Optional[str] = ""


@router.post("/tickets/{ticket_id}/start-job", status_code=201)
def start_job(ticket_id: str, body: StartJobIn, user: dict = Depends(get_current_user),
              db: Session = Depends(get_db)):
    """Tickets ARE the maintenance work orders; "Start Job" gives one a Job
    when it needs a crew, materials or more than a day. A Work Order job,
    prefilled from the ticket (its subject, description, property, requester),
    linked ticket <-> job. A
    ticket with a live job answers with that job (one job per ticket unless
    another is named). The ticket keeps its SLA and its queue; its status
    follows the job's (construction_ticket_sync). Never a confidential
    (Ask HR) ticket - it is a 404 here, as for Create Task. Managers make
    jobs (as New Job), from the desk's own ticket access."""
    from routers.construction import ProjectBody, create_job
    from routers.tickets import _may_patch_ticket
    from routers.task_util import log_activity
    import property_links
    t = db.query(models.TaskTicket).filter(models.TaskTicket.id == ticket_id).first()
    if t is None:
        raise HTTPException(404, "Ticket not found")
    import ticket_roles
    ticket_roles.assert_company(t.company_id or "", user, db)   # the TICKET wall (12/27/2026)
    if not _may_patch_ticket(db, t, user):
        raise HTTPException(403, "You don't have access to this ticket")
    if int(user.get("level") or 0) < 3:
        raise HTTPException(403, "Only a manager can start a job.")
    job = None if body.project_id else _live_job(db, t.id)
    if job is not None:
        return {"job": project_to_dict(job, with_cost=_may_see_cost(db, user, job), db=db,
                                       can_edit=_may_review(db, user, job), me=_me(user)), "created": False}
    # A ticket that is already Resolved or Closed starts no job (12/29/2026):
    # the job's finish had nothing left to resolve. Reopen it first.
    if (t.status or "") in TICKET_DONE:
        raise HTTPException(409, "This ticket is already resolved. Reopen it to start a job from it.")

    def link(j, words: str) -> None:
        db.add(models.ConstructionJobLink(id=str(uuid.uuid4()), project_id=j.id, kind="ticket", ref_id=ticket_id,
                                          created_by=_me(user), created_at=_now(), ended_at="", note=""))
        log_activity(db, type="job_linked", actor_email=_me(user), entity_kind="ticket", entity_id=t.id,
                     entity_code=t.code or "", entity_title=t.subject or "", detail=f"{words} {j.name}")
        db.add(models.ConstructionActivity(
            id=str(uuid.uuid4()), project_id=j.id, entity_kind="project", entity_id=j.id, type="ticket_linked",
            actor_email=_me(user), at=_now(), detail=f"linked ticket {t.code or t.subject or t.id}"))
        t.modified_at = _now()

    def lock() -> None:
        db.query(models.TaskTicket.id).filter(models.TaskTicket.id == ticket_id).with_for_update().first()

    def link_new(j) -> None:
        # In the new job's own transaction, under the ticket's row lock
        # (12/27/2026): two people pressing Start Job at once made two jobs.
        lock()
        if _live_job(db, ticket_id) is not None:
            raise _AlreadyStarted()
        link(j, "started the job")

    if body.project_id:
        job = _project(db, body.project_id, user)
        if not _may_review(db, user, job):
            raise HTTPException(403, "Only a job manager can add a ticket to it.")
        created = False
    else:
        prop_id = t.property_asset_id or ""
        place = t.property_name or ""
        if prop_id:
            prop = db.get(models.PropertyAsset, prop_id)
            if prop is None or not property_links.viewable(prop, user):
                prop_id = ""
            else:
                # The property's own address and point (create_job fills them,
                # construction_property.py) beat its name as a jobsite.
                import construction_property
                if construction_property.address_line(prop.payload or {}) or construction_property.point_of(prop.payload or {}):
                    place = ""
        desc = (t.description or "").strip()
        req = (t.requester_email or "").lower()
        lines = [f"From ticket {t.code or ''}".strip() + (f", requested by {req}." if req else ".")]
        if desc:
            lines.append(desc)
        # The job is the TICKET's company's (else its property's) - never just
        # the starter's: a manager who works another company's desk starts a
        # job for that company.
        import construction_company
        company = (t.company_id or "") or construction_company.company_from_property(db, prop_id or t.property_asset_id or "")
        try:
            job_dict = create_job(ProjectBody(
                id=body.id or None, name=(body.name or t.subject or "Work Order").strip()[:200],
                job_type="work_order", description="\n\n".join(lines)[:4000], property_id=prop_id,
                address=place, worker_emails=body.worker_emails or None,
                manager_emails=body.manager_emails or None, task_template_id=body.task_template_id or ""),
                user, db, company_id=company or None, before_commit=link_new)
        except _AlreadyStarted:
            db.rollback()
            job = _live_job(db, ticket_id)
            return {"job": project_to_dict(job, with_cost=_may_see_cost(db, user, job), db=db,
                                           can_edit=_may_review(db, user, job), me=_me(user)), "created": False}
        job = db.get(models.ConstructionProject, job_dict["id"])
        created = True
    lock()
    if not _ticket_links(db, job_id=job.id, ticket_id=ticket_id):
        link(job, "started the job" if created else "added this ticket to the job")
    db.commit()
    db.refresh(job)
    return {"job": project_to_dict(job, with_cost=_may_see_cost(db, user, job), db=db,
                                   can_edit=_may_review(db, user, job), me=_me(user)), "created": created}


@router.get("/tickets/{ticket_id}/jobs")
def ticket_jobs(ticket_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The jobs a ticket is linked to (the Job chip in the ticket drawer) -
    only those the caller may read, and only for a ticket they may read."""
    from routers.tickets import _may_patch_ticket, _require_ticket_participant
    t = db.query(models.TaskTicket).filter(models.TaskTicket.id == ticket_id).first()
    if t is None:
        raise HTTPException(404, "Ticket not found")
    _require_ticket_participant(db, user, t)
    out = []
    for lk in _ticket_links(db, ticket_id=t.id):
        job = db.query(models.ConstructionProject).filter(models.ConstructionProject.id == lk.project_id,
                                                          models.ConstructionProject.deleted_at == "").first()
        # _may_read is the wall: the job's own people, or a manager inside its company.
        if job is not None and _may_read(db, user, job):
            out.append({"id": job.id, "name": job.name, "status": job.status or "active",
                        "jobType": construction_tasks.job_type_of(job)})
    # Offered only to someone Start Job would let through (12/27/2026), and
    # never on a ticket that is already resolved or closed (12/29/2026).
    return {"jobs": out, "canStart": (int(user.get("level") or 0) >= 3 and (t.status or "") not in TICKET_DONE
                                      and _may_patch_ticket(db, t, user))}


@router.post("/projects/{job_id}/tickets/{ticket_id}/unlink")
def unlink_ticket(job_id: str, ticket_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Take a ticket off a job (12/29/2026: a ticket added to a job by
    mistake stayed on it for good, and was resolved when that job finished).
    A job manager's act. The link is ended, never deleted, with a line on the
    job and in the ticket's history; the ticket itself is untouched. Asking
    again for one already off answers the same."""
    from routers.task_util import log_activity
    p = _project(db, job_id, user)
    if not _may_review(db, user, p):
        raise HTTPException(403, "Only a job manager can take a ticket off the job.")
    links = _ticket_links(db, job_id=p.id, ticket_id=ticket_id)
    if links:
        t = db.query(models.TaskTicket).filter(models.TaskTicket.id == ticket_id).first()
        code = (t.code if t is not None else "") or "a ticket"
        for lk in links:
            lk.ended_at, lk.note = _now(), "taken off the job"
        db.add(models.ConstructionActivity(
            id=str(uuid.uuid4()), project_id=p.id, entity_kind="project", entity_id=p.id, type="ticket_unlinked",
            actor_email=_me(user), at=_now(), detail=f"took ticket {code} off the job"))
        if t is not None:
            log_activity(db, type="job_unlinked", actor_email=_me(user), entity_kind="ticket", entity_id=t.id,
                         entity_code=t.code or "", entity_title=t.subject or "",
                         detail=f"took this ticket off the job {p.name}")
            t.modified_at = _now()
        db.commit()
    return {"ok": True}


# ── Equipment (Items checkouts linked to the job) ───────────────────────────

def _checkout_card(c, names: dict) -> dict:
    holder = (c.requested_by_email or "").lower()
    return {"checkoutId": c.id, "itemId": c.item_id or "", "itemName": c.item_name or "",
            "itemType": c.item_type or "", "status": c.status or "", "holderEmail": holder,
            "holderName": names.get(holder, "") or c.requested_by or "",
            "handedOverAt": c.handed_over_at or c.allocated_at or "", "returnedAt": c.returned_at or ""}


@router.get("/projects/{job_id}/equipment")
def job_equipment(job_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Equipment out to the job (open links), and for the job's people the
    checkouts they hold that could be added."""
    p = _readable(db, job_id, user)
    C = models.ItemCheckout
    links = _ticket_links(db, job_id=p.id, kind="checkout")
    by_id = {c.id: c for c in db.query(C).filter(C.id.in_([lk.ref_id for lk in links] or [""])).all()}
    people = sorted(_emails(p.worker_emails) | _emails(p.manager_emails))
    held = []
    if _on_job(db, user, p):
        linked = set(by_id)
        held = [c for c in db.query(C).filter(C.requested_by_email.in_(people or [""]),
                                              C.status.in_(("allocated", "pending_receipt"))).all()
                if c.id not in linked]
    names = _names(db, [c.requested_by_email for c in list(by_id.values()) + held])
    out = []
    for lk in links:
        c = by_id.get(lk.ref_id)
        if c is not None:
            out.append({"linkId": lk.id, "linkedAt": lk.created_at, **_checkout_card(c, names)})
    # Fleet and heavy equipment (Round Two item 7, construction_fleet.py).
    import construction_fleet as fleet
    flinks = fleet.live_links(db, job_id=p.id)
    assets = {a.id: a for a in db.query(models.PropertyAsset).filter(
        models.PropertyAsset.id.in_([lk.ref_id for lk in flinks] or [""])).all()}
    tickets = fleet.open_tickets(db, list(assets))
    fl = [fleet.card(db, lk, assets[lk.ref_id], tickets) for lk in flinks if lk.ref_id in assets]
    may_link = _may_review(db, user, p)
    return {"equipment": out, "candidates": [_checkout_card(c, names) for c in held],
            "canEdit": _on_job(db, user, p), "fleet": fl, "canLinkFleet": may_link,
            "fleetCandidates": fleet.candidates(db, user, p.id) if may_link else []}


class EquipmentIn(BaseModel):
    id: Optional[str] = None        # made on the phone - a resend answers with the link
    checkout_id: str


@router.post("/projects/{job_id}/equipment", status_code=201)
def link_equipment(job_id: str, body: EquipmentIn, user: dict = Depends(get_current_user),
                   db: Session = Depends(get_db), idem: Idem = Depends(idempotency)):
    """Put an ordinary Items checkout on the job. Only a checkout that is out
    (allocated or awaiting receipt) to one of the job's people; one live job
    per checkout - moving it ends the old link (history kept)."""
    hit = idem.replay(db, user)
    if hit is not None:
        return hit
    p = _project(db, job_id, user)
    if not _on_job(db, user, p):
        raise HTTPException(403, "You are not on this job.")
    L = models.ConstructionJobLink
    if body.id:
        was = db.get(L, body.id)
        if was is not None:
            if was.project_id != p.id:
                raise HTTPException(409, "That id is taken.")
            return {"linkId": was.id}
    c = db.get(models.ItemCheckout, body.checkout_id)
    people = _emails(p.worker_emails) | _emails(p.manager_emails)
    if c is None or (c.requested_by_email or "").lower() not in people or c.status not in ("allocated", "pending_receipt"):
        raise HTTPException(422, "Pick equipment that is checked out to someone on this job.")
    for old in db.query(L).filter(L.kind == "checkout", L.ref_id == c.id, L.ended_at == "").all():
        if old.project_id == p.id:
            return {"linkId": old.id}
        old.ended_at = _now()
        old.note = f"moved to {p.name}"
    lk = L(id=(body.id or str(uuid.uuid4()))[:64], project_id=p.id, kind="checkout", ref_id=c.id,
           created_by=_me(user), created_at=_now(), ended_at="", note="")
    db.add(lk)
    db.add(models.ConstructionActivity(id=str(uuid.uuid4()), project_id=p.id, entity_kind="project",
                                       entity_id=p.id, type="equipment_linked", actor_email=_me(user),
                                       at=_now(), detail=f"{c.item_name or 'equipment'} on the job"))
    db.flush()
    idem.remember(db, user, {"linkId": lk.id}, 201)
    lost = idem.commit(db, user)
    return lost if lost is not None else {"linkId": lk.id}


@router.post("/equipment-links/{link_id}/end")
def end_equipment(link_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db),
                  idem: Idem = Depends(idempotency)):
    hit = idem.replay(db, user)
    if hit is not None:
        return hit
    lk = db.get(models.ConstructionJobLink, link_id)
    if lk is None or lk.kind not in ("checkout", "fleet"):
        raise HTTPException(404, "Not found")
    p = _project(db, lk.project_id, user)
    if not (_may_review(db, user, p) if lk.kind == "fleet" else _on_job(db, user, p)):
        raise HTTPException(403, "Only a job manager takes a machine off the job." if lk.kind == "fleet"
                            else "You are not on this job.")
    if not lk.ended_at:
        lk.ended_at = _now()
        lk.note = lk.note or "taken off the job"
    idem.remember(db, user, {"ok": True}, 200)
    lost = idem.commit(db, user)
    return lost if lost is not None else {"ok": True}


class FleetIn(BaseModel):
    id: Optional[str] = None        # made on the phone - a resend answers with the link
    asset_id: str


@router.post("/projects/{job_id}/fleet", status_code=201)
def link_fleet(job_id: str, body: FleetIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db),
               idem: Idem = Depends(idempotency)):
    """Put a vehicle or a piece of heavy equipment from Asset Management on
    the job (Round Two item 7). A job manager, picking from the assets they
    can see; one live job per machine - moving it ends the old link."""
    import construction_fleet as fleet
    hit = idem.replay(db, user)
    if hit is not None:
        return hit
    p = _project(db, job_id, user)
    if not _may_review(db, user, p):
        raise HTTPException(403, "Only a job manager puts a machine on the job.")
    lk = fleet.link(db, user, p, body.asset_id, (body.id or "").strip())
    a = db.get(models.PropertyAsset, lk.ref_id)
    db.add(models.ConstructionActivity(id=str(uuid.uuid4()), project_id=p.id, entity_kind="project",
                                       entity_id=p.id, type="equipment_linked", actor_email=_me(user), at=_now(),
                                       detail=f"{(a.payload or {}).get('name') or a.name or 'equipment'} on the job"))
    db.flush()
    idem.remember(db, user, {"linkId": lk.id}, 201)
    lost = idem.commit(db, user)
    return lost if lost is not None else {"linkId": lk.id}


class ReadingIn(BaseModel):
    value: float
    date: Optional[str] = None      # the day read; the jobsite's today when left out


@router.post("/fleet-links/{link_id}/reading")
def log_fleet_reading(link_id: str, body: ReadingIn, user: dict = Depends(get_current_user),
                      db: Session = Depends(get_db), idem: Idem = Depends(idempotency)):
    """Log the machine's hours (or a vehicle's miles) from the job - anyone on
    the job, the machine on it now (Neil, 12/04/2026). It becomes the
    asset's own reading in Asset Management, nothing else on the asset.
    Never dated after the jobsite's today (12/29/2026: Asset Management reads
    the newest reading by date, so a mistyped future day held the meter). A
    resend with the same Idempotency-Key answers with the first answer - a
    second press no longer added a second odometer row. `lower` says the
    reading is under the last one (a replaced meter, or a slip to look at)."""
    import construction_fleet as fleet
    import construction_property
    hit = idem.replay(db, user)
    if hit is not None:
        return hit
    lk = db.get(models.ConstructionJobLink, link_id)
    if lk is None or lk.kind != "fleet":
        raise HTTPException(404, "Not found")
    p = _project(db, lk.project_id, user)
    if not _on_job(db, user, p):
        raise HTTPException(403, "You are not on this job.")
    if lk.ended_at:
        raise HTTPException(409, "That machine is no longer on this job.")
    if not (0 <= body.value < 10_000_000):
        raise HTTPException(422, "Give the reading on the meter.")
    today = _jobsite_today(db, p).isoformat()
    day = (body.date or "").strip()[:10] or today
    try:
        date.fromisoformat(day)
    except ValueError:
        raise HTTPException(422, "The date must be a full date.")
    if day > today:
        raise HTTPException(422, "A reading cannot be dated after today.")
    out = fleet.log_reading(db, user, p, lk, float(body.value), day, construction_property._person(db, _me(user)))
    db.add(models.ConstructionActivity(id=str(uuid.uuid4()), project_id=p.id, entity_kind="project", entity_id=p.id,
                                       type="meter_reading", actor_email=_me(user), at=_now(),
                                       detail=f"logged {out['reading']:g} {out['unit']} on the machine"))
    idem.remember(db, user, out, 200)
    lost = idem.commit(db, user)
    return lost if lost is not None else out


# ── Field: crew, hours, forms, photos ────────────────────────────────────────

@router.get("/projects/{job_id}/labor")
def job_labor(job_id: str, date_from: str = "", date_to: str = "", unplaced: int = 0,
              user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Hours worked on the job, by day and person, from Time Clock punches
    stamped with its jobsite. HOURS ONLY - no rate, no cost, ever, so the
    pay-hidden rule holds for every caller. A job reviewer sees everyone;
    anyone else on the job sees their own hours. `unplaced=1` adds, for a
    reviewer, the last two weeks' days the job's people worked with no job on
    the punch (`unplaced`: [{email, date, hours}]) - what Put On This Job
    (POST .../labor/place) can move here."""
    p = _readable(db, job_id, user)
    only = "" if _may_review(db, user, p) else _me(user)
    out = construction_labor.hours(db, p, date_from=date_from[:10], date_to=date_to[:10], only_email=only)
    if unplaced and not only:
        since = (_jobsite_today(db, p) - timedelta(days=UNPLACED_DAYS)).isoformat()
        out["unplaced"] = construction_labor.unplaced_days(db, p, since)
    out["names"] = _names(db, list(out["byPerson"]) + [r["email"] for r in out.get("unplaced") or []])
    out["ownOnly"] = bool(only)
    return out


UNPLACED_DAYS = 14


class PlaceDayIn(BaseModel):
    email: str
    date: str


@router.post("/projects/{job_id}/labor/place")
def place_labor_day(job_id: str, body: PlaceDayIn, user: dict = Depends(get_current_user),
                    db: Session = Depends(get_db), idem: Idem = Depends(idempotency)):
    """Put On This Job (12/29/2026): a day one of the job's people worked
    with no job on the punch counts here. A job manager's act, for someone on
    the job's crew or managers, for a day up to the jobsite's today. It writes
    ONLY the jobsite on that day's IN punches that carry none - never a time,
    a category or a punch already on another job - so the time sheet and pay
    are untouched (construction_labor.place_day)."""
    from construction_field import _us
    hit = idem.replay(db, user)
    if hit is not None:
        return hit
    p = _project(db, job_id, user)
    if not _may_review(db, user, p):
        raise HTTPException(403, "Only a job manager can put hours on the job.")
    em, day = (body.email or "").strip().lower(), (body.date or "").strip()[:10]
    if em not in (_emails(p.worker_emails) | _emails(p.manager_emails)):
        raise HTTPException(422, "That person is not on this job's crew or managers.")
    try:
        date.fromisoformat(day)
    except ValueError:
        raise HTTPException(422, "The date must be a full date.")
    if day > _jobsite_today(db, p).isoformat():
        raise HTTPException(422, "Hours cannot be put on a day after today.")
    n = construction_labor.place_day(db, p, em, day)
    if not n:
        raise HTTPException(409, "There is no punch that day without a job on it.")
    name = _names(db, [em]).get(em) or em
    db.add(models.ConstructionActivity(id=str(uuid.uuid4()), project_id=p.id, entity_kind="project", entity_id=p.id,
                                       type="labor_placed", actor_email=_me(user), at=_now(),
                                       detail=f"put {name}'s hours of {_us(day)} on this job"))
    out = {"punches": n, "email": em, "date": day}
    idem.remember(db, user, out, 200)
    lost = idem.commit(db, user)
    return lost if lost is not None else out


@router.get("/projects/{job_id}/forms")
def job_forms(job_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Form entries linked to the job (inspections, safety, toolbox talks):
    the title, who, when and the status - never the answers, which stay
    behind the Forms reach rule on the entry itself (Documents > Forms).
    Only the entries that rule (form_audience - the ONE reach rule) lets the
    caller see at all."""
    import form_audience
    p = _readable(db, job_id, user)
    E = models.DocFormEntry
    reach = form_audience.viewer_reach(db, user)
    rows = [e for e in (db.query(E).filter(E.linked_project_id == p.id, E.deleted_at == "")
                        .order_by(E.submitted_at.desc()).limit(300).all()) if reach(e)][:100]
    names = _names(db, [e.submitted_by for e in rows])
    return {"entries": [{"id": e.id, "title": e.title or "Form", "status": e.status or "submitted",
                         "submittedBy": (e.submitted_by or "").lower(),
                         "submittedByName": names.get((e.submitted_by or "").lower(), ""),
                         "submittedAt": e.submitted_at or ""} for e in rows]}


@router.get("/projects/{job_id}/photos")
def job_photos(job_id: str, limit: int = 60, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The job's newest photos: the job's own (Add Photos, a punch item's
    Done photo) and its daily logs' - a submitted log's to everyone on the
    job, a draft's only to its author (and reviewers), the same privacy as
    the logs; removed photos never show. The job's own photos are ALWAYS in
    the list (12/29/2026: they showed only while the job had no daily log).
    One list, construction_field.newest_photos."""
    import construction_field
    p = _readable(db, job_id, user)
    return {"photos": construction_field.newest_photos(db, user, p, limit)}


# ── The Overview's connected facts ───────────────────────────────────────────

SITE_TICKETS_SHOWN = 8


def _site_tickets(db: Session, user: dict, p, prop, skip: set) -> dict:
    """Open tickets at the jobsite (Neil, 12/04/2026, plan Round Two -
    Tickets): the open tickets at the job's property and its parcels, under
    the ticket desk's own walls (tickets.ListScope - the company wall, and off
    the desk only the tickets the caller is part of), so the Overview never
    names a ticket the caller could not open. The job's own source tickets
    are left out (their own card shows them). Most urgent first."""
    import property_links
    from sqlalchemy import func
    from routers import tickets as TK
    if prop is None or not property_links.viewable(prop, user):
        return {"tickets": [], "total": 0}
    ids = property_links.group_ids(db, prop, user)
    T_ = models.TaskTicket
    scope = TK.ListScope(db, user)
    q = scope.apply(db.query(T_).filter(T_.property_asset_id.in_(ids or [""]),
                                        ~func.coalesce(T_.status, "").in_(property_links.CLOSED_STATES)))
    rows = [t for t in q.all() if t.id not in skip and not (getattr(t, "deleted_at", "") or "") and scope.admits(t)]
    rank = {"urgent": 0, "high": 1, "medium": 2, "low": 3}
    rows.sort(key=lambda t: (rank.get(t.priority or "", 9), t.created_at or ""))
    return {"tickets": [{"id": t.id, "code": t.code or "", "subject": t.subject or "",
                         "status": "open" if (t.status or "") == "new" else (t.status or ""),
                         "priority": t.priority or "", "assigneeEmail": (t.assignee_email or "").lower(),
                         "equipmentAssetId": getattr(t, "equipment_asset_id", "") or ""}
                        for t in rows[:SITE_TICKETS_SHOWN]],
            "total": len(rows), "desk": scope.desk}


@router.get("/projects/{job_id}/connected")
def job_connected(job_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """What the Job page's Overview shows beside the health row: the next
    milestones, what needs the caller, punch counts, the last log, this
    week's crew, the source tickets and the property.

    Counted in statements (12/29/2026 - each is a round trip): the job's
    daily logs are read ONCE, as columns, for the review count, the last log
    and the open Safety tags; the RFI and submittal counts are one statement;
    the job's links are one read for its tickets and its subs; the week's
    punches are one read for the hours and for who has been on site; every
    name is looked up together at the end. What this read already holds - the
    tasks, the last log's day, the days with a log, the property, the subs,
    the punches, the punch items waiting - is handed to the health and
    attention rules (health_for, construction_attention.for_jobs), so the
    answer is theirs and they read none of it again."""
    import property_links
    from sqlalchemy import func
    import construction_attention
    import construction_closeout
    import construction_safety
    from routers.construction import health_for
    p = _readable(db, job_id, user)
    me = _me(user)
    reviewer = _may_review(db, user, p)
    held: dict = {}
    view = _project_view(db, p, user, keep=held)
    tasks = {t["id"]: t for t in view.get("tasks") or []}
    day = _jobsite_today(db, p)
    today = view.get("today") or day.isoformat()
    next_ms = [tasks[i] for i in view.get("milestoneIds") or [] if i in tasks
               and not tasks[i].get("completed") and (tasks[i].get("dueOn") or "") >= today][:3]
    L, R, S = models.ConstructionDailyLog, models.ConstructionRfi, models.ConstructionSubmittal
    needs = {"logsToReview": 0, "rfisToAnswer": 0, "submittalsToDecide": 0, "myPunch": 0}
    logs = (db.query(L.id, L.log_date, L.status, L.author_email, L.submitted_at, L.crew_size, L.hours_worked, L.tags)
            .filter(L.project_id == p.id, L.deleted_at == "").all())
    if reviewer:
        needs["logsToReview"] = sum(1 for lg in logs if lg.status in ("submitted", "processed")
                                    and (lg.author_email or "") != me)
    needs["rfisToAnswer"], needs["submittalsToDecide"] = db.query(
        db.query(func.count(R.id)).filter(R.project_id == p.id, R.deleted_at == "", R.status == "open",
                                          R.responder_email == me).scalar_subquery(),
        db.query(func.count(S.id)).filter(S.project_id == p.id, S.deleted_at == "",
                                          S.status.in_(("pending", "submitted")),
                                          S.approver_email == me).scalar_subquery()).one()
    psec = view.get("punchSectionId") or ""
    needs["myPunch"] = len([t for t in tasks.values() if psec and t.get("sectionId") == psec
                            and not t.get("completed") and me in (t.get("assigneeIds") or [])])
    last = max((lg for lg in logs if lg.status != "draft"),
               key=lambda lg: (lg.log_date or "", lg.submitted_at or ""), default=None)
    JL = models.ConstructionJobLink
    links = db.query(JL).filter(JL.project_id == p.id, JL.ended_at == "").order_by(JL.created_at).all()
    refs = [lk.ref_id for lk in links if lk.kind == "ticket"]
    by_ref = {t.id: t for t in db.query(models.TaskTicket).filter(models.TaskTicket.id.in_(refs)).all()} if refs else {}
    tickets = [_ticket_card(by_ref[i]) for i in refs if i in by_ref]
    prop = None
    row = db.get(models.PropertyAsset, p.property_id) if p.property_id else None
    site = _site_tickets(db, user, p, row, {t["id"] for t in tickets})
    if p.property_id:
        if row is not None and property_links.viewable(row, user):
            pay = row.payload or {}
            prop = {"id": row.id, "name": property_links.display_name(row),
                    "address": pay.get("address") or "", "city": pay.get("city") or "",
                    "state": pay.get("state") or ""}
    crew = construction_labor.crew_this_week(db, p, day)
    inspections = construction_closeout.inspection_summary(db, p, today)
    filed = [lg for lg in logs if lg.status != "draft"]
    since = (day - timedelta(days=construction_attention.LOG_DAYS)).isoformat()
    has_project = held.get("tasks") is not None
    health = health_for(
        db, [p], tasks=held.get("tasks") if has_project else None,
        last_log={p.id: last.log_date} if last else {},
        live_properties=[row.id] if row is not None and not (row.payload or {}).get("deleted") else [])
    # The crew is shown no hours here (GET /labor gives each their own), so
    # the week's punches are read for a reviewer only - and then serve both
    # the hours (the last 7 days) and who has been on site.
    punches = construction_labor.window_rows(db, p, since) if reviewer else None
    here = construction_attention.for_jobs(
        db, [p], lambda j: day, health, [p.id] if reviewer else None,
        tasks=held.get("tasks") if has_project else None,
        sub_links=[(lk.project_id, lk.ref_id) for lk in links if lk.kind == "sub"],
        punches=None if punches is None else [(r.jobsite, r.employee_email, r.local_date) for r in punches
                                             if (r.kind or "") == "in"
                                             and (r.jobsite or "") == construction_labor.key_for(p.id)],
        logged={p.id: {lg.log_date or "" for lg in filed if (lg.log_date or "") >= since}},
        punch_waiting={p.id: (view.get("punch") or {}).get("done", 0)} if reviewer else None).get(p.id) or {}
    on_site = here.get("onSite") or {"people": [], "last": ""}
    hours = (construction_labor.hours(db, p, date_from=(day - timedelta(days=6)).isoformat(), rows=punches)
             if reviewer else {"byPerson": {}, "total": 0})
    names = _names(db, [c["email"] for c in crew["people"]] + [t.get("requesterEmail") for t in tickets]
                   + [t["assigneeEmail"] for t in site["tickets"] if t["assigneeEmail"]]
                   + ([last.author_email] if last else []) + list(on_site["people"]))
    for c in crew["people"]:
        c["name"] = names.get(c["email"], "")
    ahead = [tasks[i] for i in view.get("lookAheadIds") or [] if i in tasks and not tasks[i].get("completed")]
    # Read as a list of days: what is due first comes first (the Schedule keeps its own order).
    ahead.sort(key=lambda t: (t.get("dueOn") or t.get("startOn") or "", t.get("title") or ""))
    return {
        "attention": here.get("items") or [],
        "onSite": {"last": on_site["last"], "hours": hours["total"],
                   "people": [{"email": e, "name": names.get(e, ""), "hours": hours["byPerson"].get(e, 0)} for e in on_site["people"]]},
        "ahead": ahead[:12], "aheadTotal": len(ahead),
        "meetings": _meetings(db, p, me),
        "safety": construction_safety.facts(db, p, day, open_log_tags=[
            lg.tags for lg in logs if lg.status in construction_safety.OPEN_LOG]),
        "taskProjectId": (view.get("taskProject") or {}).get("id", ""),
        "nextMilestones": next_ms,
        "needsYou": needs,
        "punch": view.get("punch") or {"open": 0, "done": 0, "verified": 0, "total": 0},
        "lastLog": ({"id": last.id, "logDate": last.log_date, "status": last.status,
                     "authorName": names.get((last.author_email or "").lower(), ""),
                     "crewSize": last.crew_size or 0, "hoursWorked": last.hours_worked or 0}
                    if last else None),
        "crew": crew,
        "tickets": tickets,
        "siteTickets": site,
        "property": prop,
        "inspections": inspections,
        "names": names,
    }


# ── Meetings (Round Two item 10, 11/05/2026): Notes whose source is the job ──

MEETING_HEADINGS = ("Attendees", "Safety", "Schedule", "RFIs And Submittals", "Open Items", "Action Items")
MEETINGS_ON_CARD = 5


def _meeting_source(p) -> dict:
    return {"kind": "construction_job", "id": p.id, "label": p.name or "Job",
            "url": f"/construction/project:{p.id}:overview"}


def _meeting_notes(db: Session, p) -> list:
    """Every live note whose source is this job, newest first."""
    import json
    from routers import notes
    N = models.NexusNote
    key = '"kind": "construction_job", "id": ' + json.dumps(p.id)
    return [n for n in db.query(N).filter(N.trashed_at == "", N.source.like(f"%{key}%"))
            .order_by(N.created_at.desc()).limit(200).all()
            if (notes._source_out(n) or {}).get("id") == p.id]


def _meetings(db: Session, p, me: str) -> list:
    """The job's meeting notes the caller may read (the Notes rule: owner and
    shares only), newest first."""
    from routers import notes
    rows = [n for n in _meeting_notes(db, p) if notes._access(n, me)][:MEETINGS_ON_CARD]
    return [{"id": n.id, "title": n.title or "Meeting", "day": n.day or "", "createdAt": n.created_at or ""}
            for n in rows]


def meeting_shares_follow(db: Session, p, removed, added) -> int:
    """The job's meeting notes follow its people (12/29/2026): whoever is
    taken off the job is taken off every one of them, and whoever joins is
    given them - a manager to edit, the crew to read. The shares were written
    once, when the meeting was made, so a person taken off kept the minutes
    and a person added never saw them. Someone the note's owner shared it
    with by hand is left alone. Called inside the job's own save
    (construction_tasks.carry_job_changes); does not commit."""
    import json
    from routers import notes
    gone = {(e or "").strip().lower() for e in removed or []}
    new = {(e or "").strip().lower() for e in added or []} - gone
    if not gone and not new:
        return 0
    managers = _emails(p.manager_emails)
    n = 0
    for note in _meeting_notes(db, p):
        owner = (note.owner_email or "").lower()
        was = notes._shares(note)
        now = [x for x in was if x["email"] not in gone]
        have = {x["email"] for x in now}
        for e in sorted(new - have - {owner, ""}):
            now.append({"email": e, "can": "edit" if e in managers else "read"})
        now = now[:notes.SHARES_MAX]
        if now != was:
            note.shared_with = json.dumps(now)
            n += 1
    return n


@router.post("/projects/{job_id}/meetings", status_code=201)
def new_meeting(job_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db),
                idem: Idem = Depends(idempotency)):
    """New Meeting: a note titled "<Job> Meeting MM/DD/YYYY" with the Meeting
    Minutes headings, its source the job, shared with the job's managers (Can
    Edit) and crew (Can Read) who are in the caller's Nexus People - no bell,
    the job's Meetings card lists it. Everything after is Notes as it is.
    For the people who work the job - its crew, its managers and its
    reviewers (12/29/2026): someone who only reads the job, an executive on
    its list, could start a note that went to the whole crew. The shares then
    follow the job's people (meeting_shares_follow)."""
    import json
    from html import escape
    from routers import notes
    from routers.myhr import people_directory
    hit = idem.replay(db, user)
    if hit is not None:
        return hit
    p = _readable(db, job_id, user)
    if not _on_job(db, user, p):
        raise HTTPException(403, "Only the job's crew and managers can start a meeting note.")
    me = _me(user)
    today = _jobsite_today(db, p)
    n = notes._new_note(me, kind="note", title=f"{p.name or 'Job'} Meeting {today:%m/%d/%Y}"[:notes.TITLE_MAX],
                        day=today.isoformat(), color="", pinned=False)
    notes._set_body(n, "".join(f"<h2>{escape(h)}</h2><p></p>" for h in MEETING_HEADINGS))
    n.source = notes._clean_source(_meeting_source(p))
    people = {(x.get("email") or "").lower() for x in people_directory(False, user, db)}
    shares = {}
    for e in _emails(p.worker_emails):
        shares[e] = "read"
    for e in _emails(p.manager_emails):
        shares[e] = "edit"
    n.shared_with = json.dumps([{"email": e, "can": c} for e, c in shares.items()
                                if e != me and e in people][:notes.SHARES_MAX])
    notes._content_changed(n, me)
    db.add(n)
    db.flush()
    out = notes._full(n, me)
    idem.remember(db, user, out, 201)
    lost = idem.commit(db, user)
    return lost if lost is not None else out


# ── Lookups other modules call ───────────────────────────────────────────────

@router.get("/task-projects/{task_project_id}/job")
def job_for_task_project(task_project_id: str, user: dict = Depends(get_current_user),
                         db: Session = Depends(get_db)):
    """The Job chip on a task: the job whose task project this is, when the
    caller may read the job ({"job": None} otherwise - never a 403 here)."""
    job = construction_tasks.job_for_task_project(db, task_project_id)
    if job is None or not _may_read(db, user, job):
        return {"job": None}
    return {"job": {"id": job.id, "name": job.name, "jobType": construction_tasks.job_type_of(job)}}


def _seen_property(db: Session, property_id: str, user: dict):
    """The property, or 404 for one the caller may not see: a private one,
    or one outside their Asset Management scope rows (nexus_access_scopes,
    the same reach GET /property-assets/workspace applies). Returns
    (property, allowed ids or None)."""
    import property_links
    prop = db.get(models.PropertyAsset, property_id)
    if prop is None or not property_links.viewable(prop, user):
        raise HTTPException(404, "Property not found")
    allowed = auth.scoped_ids(user.get("email", ""), "property-asset", db)
    if allowed is not None and property_id not in allowed:
        raise HTTPException(404, "Property not found")
    return prop, allowed


@router.get("/properties/{property_id}/facts")
def property_facts(property_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """What Edit Job offers from the job's property (12/04/2026,
    construction_property.py): its address and point, units, square feet and
    ledger entity - each OFFERED ("Use the Property's 412"), never copied."""
    import construction_property
    prop, _ = _seen_property(db, property_id, user)
    return construction_property.facts(prop)


def _stage_context(db: Session, job_id: str, user: dict):
    """(job, property) when the caller may be offered a stage move on this
    job's property: a job manager who can see the property and holds Asset
    Management's edit grant (its own save checks it again). Else None."""
    p = _project(db, job_id, user)
    if not _may_review(db, user, p) or not (p.property_id or "").strip():
        return None
    try:
        prop, _ = _seen_property(db, p.property_id, user)
        from routers import property_assets as pa
        pa.require_asset_write(user=user, db=db)
    except HTTPException:
        return None
    return p, prop


@router.get("/projects/{job_id}/property-stage")
def property_stage(job_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The stage move this job offers its property (Round Two item 5,
    construction_property.stage_offer) - `offer` is null when there is none
    or the caller may not make it."""
    import construction_property
    ctx = _stage_context(db, job_id, user)
    return {"offer": construction_property.stage_offer(db, *ctx) if ctx else None}


class StageBody(BaseModel):
    action: str            # move | decline
    suggest: str           # the move the person saw
    stage: str = ""        # the stage they saw it from


@router.post("/projects/{job_id}/property-stage")
def decide_property_stage(job_id: str, body: StageBody, user: dict = Depends(get_current_user),
                          db: Session = Depends(get_db)):
    """Move It (through Asset Management's own per-row save, as the caller)
    or Not Now (kept on the job for this move). A move that is no longer the
    one on offer is a 409 - the property changed since the screen read it."""
    import construction_property as cprop
    ctx = _stage_context(db, job_id, user)
    if not ctx:
        raise HTTPException(403, "Moving the property's stage needs edit access to Asset Management.")
    p, prop = ctx
    offer = cprop.stage_offer(db, p, prop)
    if not offer or offer["suggest"] != body.suggest or offer["stage"] != (body.stage or "").strip():
        raise HTTPException(409, "The property's stage has changed since this was offered - look again.")
    if body.action == "decline":
        db.add(models.ConstructionActivity(
            id=uuid.uuid4().hex, project_id=p.id, entity_kind="project", entity_id=p.id, type="stage_declined",
            actor_email=_me(user), at=datetime.now(timezone.utc).isoformat(),
            detail=f"kept {offer['propertyName']} at {offer['stage'] or 'no stage'} (not {offer['suggest']})",
            after={"from": offer["stage"], "to": offer["suggest"]}))
        db.commit()
        return {"offer": None}
    if body.action != "move":
        raise HTTPException(422, "action must be move or decline")
    from routers import property_assets as pa
    row, entry = cprop.stage_row(prop, offer["suggest"])
    entry["user"] = cprop._person(db, _me(user))
    entry["reason"] = f"Offered by Construction: {p.name or 'a job'}"
    out = pa.post_changes(pa.Changes(properties=pa.RowOps(upsert=[row]), logs=pa.LogOps(append=[entry])), db, user)
    if prop.id in (out.get("conflicts") or []):
        raise HTTPException(409, "Someone changed the property in Asset Management since - look again.")
    refused = [r for r in out.get("refused") or [] if r.get("id") == prop.id]
    if refused:
        raise HTTPException(409, refused[0].get("message") or "Asset Management did not take the change.")
    db.add(models.ConstructionActivity(
        id=uuid.uuid4().hex, project_id=p.id, entity_kind="project", entity_id=p.id, type="stage_moved",
        actor_email=_me(user), at=datetime.now(timezone.utc).isoformat(),
        detail=f"moved {offer['propertyName']} from {offer['stage'] or 'no stage'} to {offer['suggest']}",
        before={"stage": offer["stage"]}, after={"stage": offer["suggest"]}))
    db.commit()
    return {"offer": None, "stage": offer["suggest"]}


@router.get("/projects/{job_id}/property-facts")
def property_facts_offer(job_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The property's new units and building area this closed-out project
    offers (plan item 9, construction_property.facts_offer) - null when there
    is none or the caller may not make it (the stage move's own rule)."""
    import construction_property
    ctx = _stage_context(db, job_id, user)
    return {"offer": construction_property.facts_offer(db, *ctx) if ctx else None}


class FactsBody(BaseModel):
    action: str                         # save | decline
    units: Optional[int] = None         # the figures the person saves (may differ from the offer)
    square_feet: Optional[int] = None


@router.post("/projects/{job_id}/property-facts")
def decide_property_facts(job_id: str, body: FactsBody, user: dict = Depends(get_current_user),
                          db: Session = Depends(get_db)):
    """Save (Asset Management's own per-row save, as the caller, only the
    parts on offer) or Not Now (kept on the job)."""
    import construction_property as cprop
    ctx = _stage_context(db, job_id, user)
    if not ctx:
        raise HTTPException(403, "Changing the property needs edit access to Asset Management.")
    p, prop = ctx
    offer = cprop.facts_offer(db, p, prop)
    if not offer:
        raise HTTPException(409, "There is nothing to offer the property now - look again.")

    def note(kind: str, detail: str, after: dict):
        db.add(models.ConstructionActivity(
            id=uuid.uuid4().hex, project_id=p.id, entity_kind="project", entity_id=p.id, type=kind,
            actor_email=_me(user), at=datetime.now(timezone.utc).isoformat(), detail=detail, after=after))

    if body.action == "decline":
        note("facts_declined", f"kept {offer['propertyName']}'s units and size as they are", {})
        db.commit()
        return {"offer": None}
    if body.action != "save":
        raise HTTPException(422, "action must be save or decline")
    values = {}
    for part, given in (("units", body.units), ("squareFeet", body.square_feet)):
        if part not in offer or given is None:
            continue
        if not isinstance(given, int) or given < 0 or given > 100_000_000:
            raise HTTPException(422, "Units and square feet are whole numbers.")
        if given != offer[part]["now"]:
            values[part] = given
    if not values:
        raise HTTPException(422, "Nothing changed - use Not Now to keep the property as it is.")
    from routers import property_assets as pa
    row, entry = cprop.facts_row(prop, values)
    entry["user"] = cprop._person(db, _me(user))
    entry["reason"] = f"From the job {p.name or ''} at close out".strip()
    out = pa.post_changes(pa.Changes(properties=pa.RowOps(upsert=[row]), logs=pa.LogOps(append=[entry])), db, user)
    if prop.id in (out.get("conflicts") or []):
        raise HTTPException(409, "Someone changed the property in Asset Management since - look again.")
    refused = [r for r in out.get("refused") or [] if r.get("id") == prop.id]
    if refused:
        raise HTTPException(409, refused[0].get("message") or "Asset Management did not take the change.")
    note("facts_moved", "updated " + offer["propertyName"] + ": " + ", ".join(
        f"{c['field']} {c['from'] or 'blank'} to {c['to']}" for c in entry["changes"]), {"values": values})
    db.commit()
    return {"offer": None, "saved": values}


def _schedule_lines(db: Session, jobs: list, user: dict) -> dict:
    """{job id: {nextMilestone, lateTasks}} for the property's Work rail
    (12/04/2026, Tasks and Tickets plan): the job's next open milestone and
    how many of its open tasks are past due on the jobsite's today - read
    from the job's task project through Tasks' own visibility rule, so a
    task the caller could not open is never counted."""
    from routers.task_util import task_is_visible, visible_project_ids
    out = {}
    vis = None
    for j in jobs:
        tp = construction_tasks.task_project(db, j)
        if tp is None:
            continue
        if vis is None:
            vis = visible_project_ids(db, user)
        today = _jobsite_today(db, j).isoformat()
        rows = [t for t in construction_tasks.project_tasks(db, tp)
                if not t.completed and task_is_visible(t, user, vis | ({tp.id} if _may_read(db, user, j) else set()))]
        ms = sorted((t for t in rows if t.is_milestone and (t.due_on or "")[:10] >= today), key=lambda t: t.due_on or "")
        out[j.id] = {"nextMilestone": {"title": ms[0].title or "", "dueOn": (ms[0].due_on or "")[:10]} if ms else None,
                     "lateTasks": sum(1 for t in rows if (t.due_on or "")[:10] and (t.due_on or "")[:10] < today)}
    return out


@router.get("/properties/{property_id}/jobs")
def property_jobs(property_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """A property's jobs for its Asset Management page (read only): open
    ones and the five most recent finished ones the caller may read. 404
    for a property the caller may not see (_seen_property)."""
    import property_links
    prop, allowed = _seen_property(db, property_id, user)
    ids = set(property_links.group_ids(db, prop, user) or [property_id])
    if allowed is not None:
        ids = {i for i in ids if i in allowed} | {property_id}
    P = models.ConstructionProject
    # A vehicle or machine shows the job it is on (Round Two item 7).
    import construction_fleet
    on_ids = {lk.project_id for lk in construction_fleet.live_links(db, asset_id=property_id)}
    rows = [j for j in db.query(P).filter((P.property_id.in_(sorted(ids))) | (P.id.in_(sorted(on_ids) or [""])),
                                          P.deleted_at == "").all()
            if _may_read(db, user, j)]
    from routers.construction import health_for
    open_ = [j for j in rows if (j.status or "active") in ("active", "on_hold") and not j.archived]
    done = sorted([j for j in rows if j not in open_], key=lambda j: j.modified_at or "", reverse=True)[:5]
    health = health_for(db, open_)
    sched = _schedule_lines(db, open_, user)
    facts = job_facts(db, open_ + done)
    me = _me(user)
    return {"open": [{**project_to_dict(j, with_cost=False, facts=facts[j.id], health=health.get(j.id), me=me),
                      **sched.get(j.id, {})} for j in open_],
            "recent": [project_to_dict(j, with_cost=False, facts=facts[j.id], me=me) for j in done]}


@router.get("/properties/{property_id}/subs")
def property_subs(property_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The subs who worked on this property's jobs, for its Vendors in Asset
    Management (Neil, 12/04/2026, construction plan
    https://claude.ai/artifact/42b1pfYfdYoDoRzycPSDBX) - READ ONLY. One row
    per Intacct VENDORID: its trades, the jobs here it was on (on the job
    now or not) and its papers' state by vendor_compliance's one rule.
    Only jobs the caller may read count (a sub is read the way the job's
    Subs tab reads it); the papers are kept on the Subs tab or the vendor's
    Compliance tab in Accounting, never here. 404 for a property the caller
    may not see (_seen_property)."""
    import property_links
    import vendor_compliance as vc
    prop, allowed = _seen_property(db, property_id, user)
    ids = set(property_links.group_ids(db, prop, user) or [property_id])
    if allowed is not None:
        ids = {i for i in ids if i in allowed} | {property_id}
    P, L = models.ConstructionProject, models.ConstructionJobLink
    jobs = {j.id: j for j in db.query(P).filter(P.property_id.in_(sorted(ids)), P.deleted_at == "").all()
            if _may_read(db, user, j)}
    links = db.query(L).filter(L.kind == "sub", L.project_id.in_(sorted(jobs) or [""])).all() if jobs else []
    papers = {r.vendor_id: r for r in db.query(models.VendorCompliance)
              .filter(models.VendorCompliance.vendor_id.in_(sorted({lk.ref_id for lk in links}) or [""])).all()}
    today = construction_company.local_today(db, next(iter(jobs.values()), None))
    by_vendor: dict = {}
    for lk in sorted(links, key=lambda x: x.created_at or ""):
        row = by_vendor.setdefault(lk.ref_id, {"vendorId": lk.ref_id, "trades": [], "jobs": []})
        if (lk.note or "") and lk.note not in row["trades"]:
            row["trades"].append(lk.note)
        j = jobs[lk.project_id]
        row["jobs"].append({"id": j.id, "name": j.name or "", "onJob": not (lk.ended_at or ""),
                            "since": lk.created_at or "", "ended": lk.ended_at or ""})
    out = []
    for vid, row in by_vendor.items():
        c = vc.to_dict(papers.get(vid), today, vid)
        out.append({**row, "name": c["vendorName"] or vid,
                    "compliance": {"state": c["state"], "issues": c["issues"]}})
    out.sort(key=lambda r: (not any(j["onJob"] for j in r["jobs"]), r["name"].lower()))
    return {"subs": out, "today": today.isoformat()}


@router.get("/my-jobs")
def my_jobs(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The jobs the caller is on, those they are placed at today first (Fill
    a Form's job picker): [{id, name, onShiftToday}]."""
    me = _me(user)
    S = models.ScheduledShift
    rows = [p for p in _visible_projects(db, user) if (p.status or "active") == "active" and not p.archived]
    days = {p.id: _jobsite_today(db, p).isoformat() for p in rows}
    placed = {(js, d) for js, d in db.query(S.jobsite, S.work_date).filter(
        S.employee_email == me, S.work_date.in_(sorted(set(days.values()))),
        S.published == 1, S.pending_delete == 0).all()} if rows else set()
    today_keys = {pid for pid, d in days.items() if (construction_labor.key_for(pid), d) in placed}
    mine = [p for p in rows if p.id in today_keys or me in (_emails(p.worker_emails) | _emails(p.manager_emails))]
    mine.sort(key=lambda p: (p.id not in today_keys, (p.name or "").lower()))
    return {"jobs": [{"id": p.id, "name": p.name, "onShiftToday": p.id in today_keys,
                      "jobType": construction_tasks.job_type_of(p)} for p in mine]}


@router.get("/my-cost-codes")
def my_cost_codes(date: str = "", minute: int = -1, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """What the Time Clock offers at punch-in (Round Three item 3, 11/11/2026):
    the job the caller is placed at on `date` (their local day) and its
    labor cost codes - {jobId, jobName, codes: [{code, name}]}, or
    {codes: []} when the day's shift is on no job with labor codes. Code
    names only, never a figure. `minute` (the caller's local minute of the
    day) picks the placement holding that time when there are several -
    the same rule the punch's jobsite stamp uses (review, 11/11/2026)."""
    import re as _re
    day = (date or "").strip()[:10]
    if not _re.match(r"^\d{4}-\d{2}-\d{2}$", day):
        return {"codes": []}
    js = construction_labor.placement_jobsite(db, _me(user), day, minute if 0 <= minute < 1440 else None)
    if not js.startswith(construction_labor.PROJECT):
        return {"codes": []}
    p = db.get(models.ConstructionProject, js[len(construction_labor.PROJECT):])
    if p is None or p.deleted_at or not _may_read(db, user, p):
        return {"codes": []}
    codes = construction_labor.labor_codes_of(p)
    return {"jobId": p.id, "jobName": p.name, "codes": codes} if codes else {"codes": []}


@router.get("/search")
def search_jobs(q: str = "", limit: int = 6, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The Jobs group of the header search: jobs the caller may read
    (_visible_projects - the company wall and the job's own lists) whose
    name, code, address or phase holds the text. Prefix matches first."""
    term = (q or "").strip().lower()
    if len(term) < 2:
        return {"jobs": [], "total": 0}
    limit = max(1, min(int(limit or 6), 20))
    hits = []
    for p in _visible_projects(db, user):
        hay = " ".join([p.name or "", p.code or "", p.address or "", p.phase or ""]).lower()
        if term in hay:
            hits.append(((0 if (p.name or "").lower().startswith(term) else 1), (p.name or "").lower(), p))
    hits.sort(key=lambda h: (h[0], h[1]))
    return {"jobs": [{"id": p.id, "name": p.name, "code": p.code or "", "address": p.address or "",
                      "status": p.status or "active", "jobType": construction_tasks.job_type_of(p)}
                     for _, _, p in hits[:limit]],
            "total": len(hits)}
