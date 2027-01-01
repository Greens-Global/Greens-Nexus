"""Construction <-> Tasks: a Job's own task project (Neil, 11/03/2026, plan
https://claude.ai/artifact/B5jm924fPPQ85AEDjBoSHr, phase 2 "The Job,
Connected"; Neil: jobs connect to Tasks FULLY, as needed - this replaces
Sagar's 08/04/2026 rule that kept them apart).

ONE TASK PROJECT PER JOB, on `construction_projects.task_project_id` (a
column, not a link table: exactly one per job, read on every Job page). It
holds the job's schedule (start / due dates, dependencies), its milestones
(`Task.is_milestone`), its punch list (the "Punch" section) and feeds the
two-week look-ahead. The Tasks module owns every row; Construction only
reads them and writes through the Tasks module's own paths:

  * STAMPING - the project is built from a Tasks project TEMPLATE, through
    the templates mechanism itself (`task_projects._build_from_payload`,
    exactly what "Use Template" runs - a template build makes its rows in
    one go, sends nothing, and counts the use). One template per job type
    and company: "Work Order" (assess, parts, repair, verify, closeout) and
    "Construction Project" (preconstruction, permits, site work, framing and
    structure, MEP, finishes, punch, closeout). They are ordinary Tasks
    templates (category "Construction Work Order" / "Construction
    Project"), made the first time a company stamps a job of that type and
    owned by the person who did, so the company's managers see and edit
    them on Tasks > Templates like any other. A template someone deleted is
    never brought back: the job is stamped from the built-in default.
  * EVERY OTHER TASK WRITE goes through `routers.tasks._create_task` /
    `update_task` (punch items, Done, Verified, the milestone move) - never
    a second write path. Bulk adds go through POST /tasks/import.

PUNCH, two steps. A punch item is a task in the "Punch" section. The crew
marks it Done (completed); a job reviewer marks it Verified - the
project's custom status "Verified" (TaskCustomStatus, made by the template
by label) set WITH completed, so it stays done everywhere Tasks counts done.
No new task column: the existing custom-status mechanism fits.

MILESTONES MOVED. Each live ConstructionMilestone row becomes a milestone
task in the job's project, once (`migrate_milestones`, idempotent on
`construction_milestones.migrated_task_id`; the old table and rows are
kept as the record). Health, the weekly report and the Job page read
milestones from the task project (`task_milestones`) once a job has one.
"""
from __future__ import annotations

from datetime import date, datetime, timedelta, timezone

from fastapi import HTTPException
from sqlalchemy import func
from sqlalchemy.orm import Session

import models

VERIFIED = "Verified"
PUNCH = "Punch"
CATEGORY = {"work_order": "Construction Work Order", "project": "Construction Project"}
TEMPLATE_NAME = {"work_order": "Work Order", "project": "Construction Project"}
JOB_TYPES = ("work_order", "project")


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def job_type_of(job) -> str:
    t = (getattr(job, "job_type", "") or "project").strip()
    return t if t in JOB_TYPES else "project"


# ── The two default templates (Tasks template payload, version 2) ────────────

def _payload(sections: list, tasks: list) -> dict:
    """A blueprint payload in the Tasks templates' own shape
    (task_projects._snapshot_project): sections and tasks keyed by index,
    offsets in days from the anchor (the job's start)."""
    sec_key = {name: i for i, name in enumerate(sections)}
    title_key = {}
    out_tasks = []
    for i, t in enumerate(tasks):
        title_key[t["title"]] = i
        blocked = [title_key[b] for b in t.get("after", ()) if b in title_key]
        out_tasks.append({
            "key": i, "parentKey": None, "sectionKey": sec_key[t["section"]],
            "title": t["title"], "description": t.get("description", ""), "type": "task",
            "status": "", "statusKey": None, "priority": t.get("priority", "medium"), "tags": [],
            "assigneeEmail": "", "assigneeEmails": [], "followerEmails": [], "estimateHours": None,
            "isMilestone": bool(t.get("milestone")), "cardPreview": "", "accessLevel": "",
            "customFieldValues": {}, "startOffset": t.get("start"), "dueOffset": t.get("due"),
            "blockedByKeys": blocked, "dependencyTypes": {str(k): "FS" for k in blocked},
            "checklist": list(t.get("checklist", ())),
        })
    return {
        "version": 2, "blueprint": True, "anchor": "2026-01-01",
        "project": {"name": "", "description": "", "color": "", "icon": "", "startOffset": 0,
                    "dueOffset": max([t.get("due") or 0 for t in tasks] or [0]), "customFieldValues": {}},
        "customFields": [],
        "customStatuses": [{"key": 0, "label": VERIFIED, "color": "#16a34a", "position": 90, "scoped": True}],
        "sections": [{"key": i, "name": n, "position": i, "custom": False} for i, n in enumerate(sections)],
        "tasks": out_tasks,
        "colorRules": [],
    }


CLOSEOUT_WORK_ORDER = ["After photos taken", "Area cleaned up", "Equipment and parts returned",
                       "Requester told the work is done", "Hours and parts recorded"]
CLOSEOUT_PROJECT = ["As-built drawings filed", "Warranties collected", "Operation and maintenance manuals",
                    "Final lien waivers", "Owner walk-through and training", "Keys and access handed over"]


def default_payload(job_type: str) -> dict:
    if job_type == "work_order":
        return _payload(
            ["Assess", "Parts", "Repair", "Verify", PUNCH, "Closeout"],
            [
                {"section": "Assess", "title": "Assess the problem on site", "start": 0, "due": 0},
                {"section": "Assess", "title": "Photograph the condition before work", "start": 0, "due": 0},
                {"section": "Parts", "title": "List the parts and materials needed", "start": 0, "due": 1},
                {"section": "Parts", "title": "Get the parts (order or check out)", "start": 1, "due": 1},
                {"section": "Repair", "title": "Make the repair", "start": 1, "due": 2},
                {"section": "Verify", "title": "Test the fix", "start": 2, "due": 2},
                {"section": "Verify", "title": "Repair Verified", "due": 2, "milestone": True},
                {"section": "Closeout", "title": "Closeout checklist", "start": 2, "due": 3,
                 "checklist": CLOSEOUT_WORK_ORDER},
            ])
    return _payload(
        ["Preconstruction", "Permits", "Site Work", "Framing and Structure", "MEP", "Finishes", PUNCH, "Closeout"],
        [
            {"section": "Preconstruction", "title": "Kickoff meeting", "start": 0, "due": 0},
            {"section": "Preconstruction", "title": "Confirm scope, budget and schedule", "start": 0, "due": 7},
            {"section": "Preconstruction", "title": "Award subcontracts", "start": 0, "due": 14},
            {"section": "Preconstruction", "title": "Preconstruction Complete", "due": 14, "milestone": True},
            {"section": "Permits", "title": "Submit permit applications", "start": 7, "due": 14},
            {"section": "Permits", "title": "Permits Issued", "due": 30, "milestone": True},
            {"section": "Site Work", "title": "Mobilize and prepare the site", "start": 30, "due": 37},
            {"section": "Site Work", "title": "Excavation and grading", "start": 37, "due": 50},
            {"section": "Site Work", "title": "Foundations", "start": 50, "due": 65},
            {"section": "Site Work", "title": "Foundation Complete", "due": 65, "milestone": True,
             "after": ("Permits Issued",)},
            {"section": "Framing and Structure", "title": "Framing", "start": 65, "due": 95},
            {"section": "Framing and Structure", "title": "Roofing and dry-in", "start": 95, "due": 110},
            {"section": "Framing and Structure", "title": "Dried In", "due": 110, "milestone": True,
             "after": ("Foundation Complete",)},
            {"section": "MEP", "title": "Mechanical rough-in", "start": 100, "due": 125},
            {"section": "MEP", "title": "Electrical rough-in", "start": 100, "due": 125},
            {"section": "MEP", "title": "Plumbing rough-in", "start": 100, "due": 125},
            {"section": "MEP", "title": "MEP Rough-In Inspections Passed", "due": 130, "milestone": True,
             "after": ("Dried In",)},
            {"section": "Finishes", "title": "Drywall", "start": 130, "due": 150},
            {"section": "Finishes", "title": "Paint", "start": 150, "due": 160},
            {"section": "Finishes", "title": "Flooring and trim", "start": 160, "due": 175},
            {"section": "Finishes", "title": "Fixtures and equipment", "start": 170, "due": 180},
            {"section": "Finishes", "title": "Finishes Complete", "due": 180, "milestone": True,
             "after": ("MEP Rough-In Inspections Passed",)},
            {"section": "Closeout", "title": "Punch walk (add each item to the Punch list)", "start": 180, "due": 182},
            {"section": "Closeout", "title": "Final Inspection Passed", "due": 190, "milestone": True,
             "after": ("Finishes Complete",)},
            {"section": "Closeout", "title": "Closeout checklist", "start": 185, "due": 195,
             "checklist": CLOSEOUT_PROJECT},
        ])


# ── Templates: one per job type and company, ordinary Tasks templates ────────

def template_id(job_type: str, company_id: str) -> str:
    """The one id a company's template for a job type has: the company is
    in the id, so a lookup never depends on who owns the row."""
    return f"cxtpl-{job_type}-{company_id or 'org'}"[:120]


def template_owner(db: Session, job, company_id: str) -> str:
    """Who a new company template belongs to: a manager-tier person of that
    company - the job's own managers first, else the company's manager tier
    (construction_notify.reviewers) - never a crew member. '' (the system)
    when the company has none; the template wall reads the owner's company."""
    import auth
    from construction_notify import reviewers
    for em in reviewers(db, job):
        em = (em or "").strip().lower()
        if not em:
            continue
        _role, level = auth._role_for(em, db)
        if level >= auth._LEVELS["manager"] and (auth.company_of(em, db) or "") == (company_id or ""):
            return em
    return ""


def template_for(db: Session, job_type: str, company_id: str, job=None):
    """(template row or None, payload) for stamping a job of this type in
    this company. Looked up by its deterministic id (template_id); made the
    first time, owned by a manager of the company (template_owner). One a
    manager deleted or archived is never brought back - the built-in default
    stands in."""
    T = models.TaskProjectTemplate
    tid = template_id(job_type, company_id)
    t = db.query(T).filter(T.id == tid).execution_options(include_deleted=True).first()
    if t is not None:
        if (t.deleted_at or "") or t.archived:
            return None, default_payload(job_type)
        return t, (t.payload if isinstance(t.payload, dict) else default_payload(job_type))
    if job is None:
        return None, default_payload(job_type)
    owner = template_owner(db, job, company_id)
    now = _now()
    t = T(id=tid, name=TEMPLATE_NAME[job_type],
          description=("Stamped onto every new Work Order job. Edit it on Tasks > Templates."
                       if job_type == "work_order" else
                       "Stamped onto every new Construction Project job. Edit it on Tasks > Templates."),
          color="#16a34a" if job_type == "work_order" else "#2563eb", category=CATEGORY[job_type],
          source_project_id="", source_project_name="", payload=default_payload(job_type),
          access_level="org", owner_email=owner, archived=False,
          use_count=0, last_used_at="", created_at=now, modified_at=now,
          created_by=owner or "system", deleted_at="", deleted_by="")
    db.add(t)
    db.flush()
    return t, t.payload


# ── The job's task project ───────────────────────────────────────────────────

def _emails(v) -> list:
    out = []
    for e in v or []:
        e = (e or "").strip().lower()
        if e and e not in out:
            out.append(e)
    return out


def actor_for(db: Session, job, user: dict | None = None) -> dict | None:
    """Who the Tasks writes run as: the caller when there is one, else the
    job's first manager, else its creator (a current directory person)."""
    if user and user.get("email"):
        return user
    import task_automation
    for em in _emails(job.manager_emails) + _emails([job.created_by]):
        u = task_automation._person_user(db, em)
        if u and not u.get("external"):
            return u
    return None


def task_project(db: Session, job):
    """The job's live task project, or None."""
    pid = (getattr(job, "task_project_id", "") or "").strip()
    if not pid:
        return None
    return db.query(models.TaskProject).filter(models.TaskProject.id == pid).first()


def restore_trashed(db: Session, job):
    """The job's task project brought back from Tasks' Recycle Bin, with the
    tasks that went down with it (what Tasks' own restore puts back), or None
    when it is not there. A binned project is restored, never replaced
    (12/29/2026): a new one left the job's schedule, milestones and punch
    history behind in the bin for good. Does NOT commit."""
    pid = (getattr(job, "task_project_id", "") or "").strip()
    if not pid:
        return None
    P, T = models.TaskProject, models.Task
    row = db.query(P).filter(P.id == pid).execution_options(include_deleted=True).first()
    if row is None or not (row.deleted_at or ""):
        return None
    now = _now()
    row.deleted_at, row.deleted_by, row.modified_at = "", "", now
    for t in db.query(T).filter(T.deleted_with == pid).execution_options(include_deleted=True).all():
        t.deleted_at, t.deleted_by, t.deleted_with, t.modified_at = "", "", "", now
    db.flush()
    return row


def sync_members(job, project, removed=()) -> None:
    """The job's managers and crew are editors on its task project (the crew
    marks punch items Done; reviewers verify). `removed` - whoever this save
    took off the job - leaves the task project too (12/27/2026: a sub's guest
    kept editing the schedule); a person someone added on Tasks stays. When
    the one removed owned it, the job's first manager owns it now."""
    gone = set(_emails(removed)) - set(_emails(job.manager_emails)) - set(_emails(job.worker_emails))
    owner = (project.owner_email or "").strip().lower()
    if owner in gone:
        heirs = _emails(job.manager_emails)
        if heirs:
            project.owner_email = heirs[0]
        else:
            gone.discard(owner)     # nobody to hand it to - never a project with no owner
    roles = {e: r for e, r in (project.member_roles or {}).items() if (e or "").strip().lower() not in gone}
    members = [e for e in (project.member_emails or []) if (e or "").strip().lower() not in gone]
    if (project.owner_email or "").strip().lower() != owner:
        roles[project.owner_email] = "owner"
    for em in _emails(job.manager_emails) + _emails(job.worker_emails):
        if em not in members:
            members.append(em)
        roles.setdefault(em, "editor")
    project.member_emails = members
    project.member_roles = roles


def take_off_tasks(db: Session, job, project, removed) -> int:
    """Whoever was taken off the job leaves the assignees and followers of its
    OPEN tasks too (12/29/2026): Tasks shows a project to anyone who is given
    work in it, so one punch item still in a removed person's name kept the
    whole schedule in front of them. Work they finished stays in their name -
    that is the record of who did it. Returns how many tasks changed."""
    gone = set(_emails(removed)) - set(_emails(job.manager_emails)) - set(_emails(job.worker_emails))
    if not gone:
        return 0
    from routers.task_util import log_activity, set_task_assignees, task_assignees
    from routers.tasks import _live_descendants
    T = models.Task
    rows = db.query(T).filter(T.project_id == project.id).all()
    rows = rows + _live_descendants(db, [t.id for t in rows])
    n = 0
    for t in rows:
        if t.completed:
            continue
        had = task_assignees(t)
        followers = [e for e in (t.follower_emails or []) if isinstance(e, str)]
        left = [e for e in had if e in gone] + [e for e in followers if e.strip().lower() in gone]
        if not left:
            continue
        if any(e in gone for e in had):
            set_task_assignees(t, [e for e in had if e not in gone])
        t.follower_emails = [e for e in followers if e.strip().lower() not in gone]
        t.modified_at = _now()
        log_activity(db, type="updated", actor_email="", entity_id=t.id, entity_code=t.code or "",
                     entity_title=t.title or "",
                     detail=f"took {', '.join(sorted(set(e.strip().lower() for e in left)))} off this task - "
                            f"no longer on the job {job.name or ''}".rstrip())
        n += 1
    return n


def off_job_projects(db: Session, email: str, project_ids) -> set:
    """Of these task projects, the ones that are a live job's and whose job
    this person is no longer on. Tasks asks it for an OUTSIDE GUEST only
    (routers.task_util.visible_project_ids, 12/29/2026): a sub's guest taken
    off a job stops seeing its schedule even though finished work there is
    still in their name. One statement, and none when there is nothing to ask."""
    ids = sorted({i for i in (project_ids or []) if i})
    em = (email or "").strip().lower()
    if not ids or not em:
        return set()
    P = models.ConstructionProject
    out = set()
    for pid, mgrs, crew in (db.query(P.task_project_id, P.manager_emails, P.worker_emails)
                            .filter(P.task_project_id.in_(ids), P.deleted_at == "").all()):
        if em not in _emails(mgrs) and em not in _emails(crew):
            out.add(pid)
    return out


_SAME = object()


def carry_job_changes(db: Session, job) -> None:
    """What changed on the job, carried to its task project and its meeting
    notes inside the same save (12/29/2026) - called for every job a flush
    writes (construction_ticket_sync's hook), so Edit Job, Close Out and any
    other path are covered alike:

      name, start, target finish   the project's name, start and due
      archived                     the project is archived / brought back
      someone taken off            leaves the project's members, the assignees
                                   and followers of its open tasks, and the
                                   job's meeting notes
      someone added                joins the project and the meeting notes

    The project's own rows are written here, not through Tasks' project
    update: that route is the project OWNER's and commits, and this runs
    inside the job's own save for whoever may edit the job."""
    from sqlalchemy import inspect

    attrs = inspect(job).attrs

    def was(name):
        h = getattr(attrs, name).history
        if not h.has_changes():
            return _SAME
        return h.deleted[0] if h.deleted else None

    old = {k: was(k) for k in ("name", "start_on", "target_finish_on", "archived", "manager_emails", "worker_emails")}
    if all(v is _SAME for v in old.values()):
        return
    people_changed = old["manager_emails"] is not _SAME or old["worker_emails"] is not _SAME
    removed, added = set(), set()
    if people_changed:
        before = set()
        for k in ("manager_emails", "worker_emails"):
            before |= set(_emails(getattr(job, k) if old[k] is _SAME else old[k]))
        now = set(_emails(job.manager_emails)) | set(_emails(job.worker_emails))
        removed, added = before - now, now - before
    tp = task_project(db, job)
    if tp is not None:
        touched = False
        if old["name"] is not _SAME and (job.name or "").strip() and tp.name != job.name:
            tp.name, touched = job.name, True
        if old["start_on"] is not _SAME and (job.start_on or "") and (tp.start_on or "") != str(job.start_on)[:10]:
            tp.start_on, touched = str(job.start_on)[:10], True
        if (old["target_finish_on"] is not _SAME and (job.target_finish_on or "")
                and (tp.due_on or "") != str(job.target_finish_on)[:10]):
            tp.due_on, touched = str(job.target_finish_on)[:10], True
        if old["archived"] is not _SAME and bool(tp.archived) != bool(job.archived):
            tp.archived, touched = bool(job.archived), True
        if people_changed:
            sync_members(job, tp, removed=removed)
            take_off_tasks(db, job, tp, removed)
            touched = True
        if touched:
            tp.modified_at = _now()
    if removed or added:
        from routers.construction_jobs import meeting_shares_follow
        meeting_shares_follow(db, job, removed, added)


def picked_template(db: Session, template_id: str, user: dict):
    """A Tasks project template the caller picked on New Job - one they may
    use (the templates' own wall and visibility rules), else None."""
    if not template_id:
        return None
    from routers import task_projects
    from routers.task_util import wall_rows
    t = db.query(models.TaskProjectTemplate).filter(models.TaskProjectTemplate.id == template_id).first()
    if t is None or t.archived or not wall_rows(db, user, [t]) or not task_projects._template_visible(t, user):
        return None
    return t


def has_old_milestones(db: Session, job) -> bool:
    M = models.ConstructionMilestone
    return db.query(M.id).filter(M.project_id == job.id, M.deleted_at == "").first() is not None


def ensure_task_project(db: Session, job, user: dict | None = None, template_id: str = "",
                        include_tasks: bool | None = None):
    """The job's task project, stamped from its type's template the first
    time (or the template picked on New Job). Does NOT commit; returns the
    TaskProject or None when nobody can act for the job.

    `include_tasks` None = the template's tasks only for a job that has not
    started: no milestones of its own and no start date in the past. A job
    already under way (made before 11/03/2026, or started) gets the
    template's sections and statuses only - its own milestones are moved in,
    and no template task is dated from a start that has passed. The punch
    list's first item passes False (sections only, always).

    Two requests at once never build two projects: the job row is locked
    and task_project_id read again before anything is built."""
    p = task_project(db, job)
    if p is not None:
        return p
    P = models.ConstructionProject
    locked = (db.query(P).filter(P.id == job.id).with_for_update().populate_existing().first())
    if locked is not None:
        job = locked
        p = task_project(db, job)
        if p is not None:
            return p
    # In Tasks' Recycle Bin: brought back with its tasks, never replaced.
    p = restore_trashed(db, job)
    if p is not None:
        return p
    actor = actor_for(db, job, user)
    if actor is None:
        return None
    from routers import task_projects
    jt = job_type_of(job)
    tpl = picked_template(db, template_id, actor)
    if tpl is not None:
        payload = tpl.payload if isinstance(tpl.payload, dict) else default_payload(jt)
    else:
        tpl, payload = template_for(db, jt, job.company_id or "", job)
    owner = (_emails(job.manager_emails) or [(actor.get("email") or "").lower()])[0]
    members = _emails(job.manager_emails) + _emails(job.worker_emails)
    # "Today" is the jobsite's (12/27/2026): on the server's day a job made on a
    # California evening was dated tomorrow, or read as already started and
    # given no tasks at all.
    import construction_company
    today = construction_company.local_today(db, job).isoformat()
    settings = task_projects.ProjectSettings(
        name=job.name, description=(job.description or "")[:2000],
        owner_email=owner, member_emails=members,
        member_roles={em: "editor" for em in members if em != owner},
        access_level="restricted",
        start_on=(job.start_on or today),
    )
    if include_tasks is None:
        started = bool(job.start_on) and str(job.start_on)[:10] < today
        include_tasks = not has_old_milestones(db, job) and not started
    p = task_projects._build_from_payload(db, payload, actor, settings=settings, include_tasks=bool(include_tasks),
                                          reset_status=True, force_blueprint=True)
    if tpl is not None:
        tpl.use_count = (tpl.use_count or 0) + 1
        tpl.last_used_at = _now()
    job.task_project_id = p.id
    # A new project is a new punch list: the ids it is read by start over.
    job.punch_section_id, job.verified_status_id = "", ""
    db.flush()
    sec = punch_section(db, p, create=False, job=job)
    ver = verified_status(db, p, create=False, job=job)
    if sec is not None or ver is not None:
        db.flush()
    return p


# ── Sections, statuses ───────────────────────────────────────────────────────
# BY ID (12/29/2026). The punch list was "the section named Punch" and
# Verified "the status labelled Verified", and both names can be changed in
# Tasks by the crew: a renamed section emptied the list and switched "Done
# needs a photo" off. The job now keeps both ids (`punch_section_id`,
# `verified_status_id`), written when the project is stamped; a job from
# before finds them by name once, the first time either is asked for in a
# request that saves, and reads by id from then on.

def _keep(job, attr: str, value: str) -> None:
    if job is not None and (getattr(job, attr, "") or "") != value:
        setattr(job, attr, value)   # saved with whatever the request commits next


def punch_section(db: Session, project, create: bool = True, job=None):
    """The project's Punch section (None when there is none and `create` is
    off). `job` saves the lookup of the job when the caller holds it."""
    S = models.TaskSection
    if job is None:
        job = job_for_task_project(db, project.id)
    sid = (getattr(job, "punch_section_id", "") or "") if job is not None else ""
    if sid:
        s = db.get(S, sid)
        if s is not None and s.project_id == project.id:
            return s
    rows = db.query(S).filter(S.project_id == project.id).all()
    for s in rows:
        if (s.name or "").strip().lower() == PUNCH.lower():
            _keep(job, "punch_section_id", s.id)
            return s
    if not create:
        return None
    s = S(id=f"sec-{project.id[:8]}-{len(rows)}-punch", project_id=project.id, name=PUNCH,
          position=max([r.position or 0 for r in rows] or [0]) + 1, created_at=_now(), custom=False)
    if db.get(S, s.id) is not None:
        import uuid
        s.id = str(uuid.uuid4())
    db.add(s)
    db.flush()
    _keep(job, "punch_section_id", s.id)
    return s


def verified_status(db: Session, project, create: bool = True, job=None):
    """The custom status "Verified" this project uses: the one the job keeps
    by id, else matched by label (the way templates match statuses) and kept,
    scoped to the project when made here."""
    C = models.TaskCustomStatus
    if job is None:
        job = job_for_task_project(db, project.id)
    vid = (getattr(job, "verified_status_id", "") or "") if job is not None else ""
    if vid:
        s = db.get(C, vid)
        if s is not None:
            return s
    hit = None
    for s in db.query(C).all():
        if (s.label or "").strip().lower() != VERIFIED.lower():
            continue
        scope = list(s.project_ids or [])
        if project.id in scope:
            hit = s
            break
        if not scope and hit is None:
            hit = s
    if hit is None and create:
        import uuid
        hit = C(id=str(uuid.uuid4()), label=VERIFIED, color="#16a34a", position=90,
                project_ids=[project.id], asana_option_gid="", asana_option_gids=[],
                company_id=getattr(project, "company_id", "") or "")
        db.add(hit)
        db.flush()
    if hit is not None:
        _keep(job, "verified_status_id", hit.id)
    return hit


def punch_ids(db: Session, job) -> tuple:
    """(punch section id, Verified status id) for a job with a task project -
    '' for one it does not have. No statement once the job keeps both."""
    from types import SimpleNamespace
    pid = (getattr(job, "task_project_id", "") or "").strip()
    if not pid:
        return "", ""
    sid, vid = (job.punch_section_id or ""), (job.verified_status_id or "")
    stub = SimpleNamespace(id=pid, company_id=getattr(job, "company_id", "") or "")
    if not sid:
        sec = punch_section(db, stub, create=False, job=job)
        sid = sec.id if sec is not None else ""
    if not vid:
        ver = verified_status(db, stub, create=False, job=job)
        vid = ver.id if ver is not None else ""
    return sid, vid


def punch_waiting(db: Session, jobs) -> dict:
    """{job id: punch items Done and not yet Verified} - what a job's
    reviewers still owe (12/29/2026: nobody was asked to verify). `jobs` is
    job rows or job ids; a task project's id is answered under that id too.
    Two statements for a list, one when rows that keep their ids are passed."""
    P, T = models.ConstructionProject, models.Task
    rows = [j for j in (jobs or []) if not isinstance(j, str)]
    ids = sorted({j for j in (jobs or []) if isinstance(j, str) and j})
    asked = {}                                  # job id -> the keys it is answered under
    if ids:
        for j in db.query(P).filter((P.id.in_(ids)) | (P.task_project_id.in_(ids)), P.deleted_at == "").all():
            rows.append(j)
            asked[j.id] = [k for k in (j.id, j.task_project_id or "") if k in ids]
    by_tp = {}
    for j in rows:
        pid = (getattr(j, "task_project_id", "") or "").strip()
        if not pid:
            continue
        sid, vid = punch_ids(db, j)
        if sid:
            by_tp[pid] = (j, sid, vid)
    out = {k: 0 for j in rows for k in asked.get(j.id, [j.id])}
    if not by_tp:
        return out
    for pid, sec, status, n in (db.query(T.project_id, T.section_id, T.status, func.count(T.id))
                                .filter(T.project_id.in_(sorted(by_tp)), T.completed.is_(True),
                                        T.section_id.in_(sorted({v[1] for v in by_tp.values()})))
                                .group_by(T.project_id, T.section_id, T.status).all()):
        j, sid, vid = by_tp[pid]
        if sec != sid or (vid and status == vid):
            continue
        for k in asked.get(j.id, [j.id]):
            out[k] = out.get(k, 0) + int(n)
    return out


def project_tasks(db: Session, project) -> list:
    """Every live top-level task of the project (subtasks reach it through
    their parent, and the schedule draws the parent)."""
    T = models.Task
    return (db.query(T).filter(T.project_id == project.id).all())


def task_milestones(db: Session, job) -> list:
    """The job's milestones from its task project as milestone-shaped rows
    (id, name, target_date, status, critical) - what construction_health
    and the weekly report read once a job has a project. [] without one."""
    from types import SimpleNamespace
    p = task_project(db, job)
    if p is None:
        return None
    import construction_company
    today = construction_company.local_today(db, job).isoformat()
    out = []
    import construction_health
    for t in project_tasks(db, p):
        # The top-level ones - the one rule for which tasks count as the job's
        # milestones (construction_health.counted, 12/29/2026).
        if not t.is_milestone or not construction_health.counted(t.parent_task_id):
            continue
        due = (t.due_on or "")[:10]
        status = "hit" if t.completed else ("missed" if due and due < today else "upcoming")
        out.append(SimpleNamespace(id=t.id, name=t.title or "", target_date=due, status=status,
                                   critical=False, actual_date=_job_day(db, job, t.completed_at or ""),
                                   description=""))
    return out


def _job_day(db: Session, job, iso: str) -> str:
    """The jobsite's own day a moment fell on (12/29/2026): a milestone ticked
    done at 6:00 PM in California was dated the next day, by UTC, in health
    and the weekly report - and on a week's last evening landed in the week
    after. '' stays ''; something that is not a time keeps its first ten."""
    if not iso:
        return ""
    import construction_company
    try:
        at = datetime.fromisoformat(str(iso).replace("Z", "+00:00"))
    except ValueError:
        return str(iso)[:10]
    # A day with no time, or the midnight the milestone move wrote for a day
    # (migrate_milestones), IS the day - never shifted.
    if len(str(iso)) <= 10 or str(iso)[10:] == "T00:00:00+00:00":
        return str(iso)[:10]
    return construction_company.local_today(db, job, now=at).isoformat()


RISK_DAYS = 7


def risky_milestones(db: Session, jobs) -> list:
    """[(job, task, 'missed' | 'at_risk')] - the open milestones of these jobs'
    task projects that are past due (missed) or due within RISK_DAYS (at
    risk), against each jobsite's own today. Insights' At-Risk Milestones
    reads this - ONE source, the task project (Neil, 11/03/2026); the old
    construction_milestones rows were moved in and are kept as the record."""
    import construction_company
    by_tp = {j.task_project_id: j for j in jobs if (getattr(j, "task_project_id", "") or "")}
    if not by_tp:
        return []
    T = models.Task
    out = []
    today_of = {}
    import construction_health
    for t in db.query(T).filter(T.project_id.in_(sorted(by_tp)), T.is_milestone.is_(True)).all():
        if t.completed or not (t.due_on or "") or not construction_health.counted(t.parent_task_id):
            continue
        job = by_tp[t.project_id]
        if job.id not in today_of:
            today_of[job.id] = construction_company.local_today(db, job)
        today = today_of[job.id]
        try:
            due = date.fromisoformat((t.due_on or "")[:10])
        except ValueError:
            continue
        if due < today:
            out.append((job, t, "missed"))
        elif (due - today).days <= RISK_DAYS:
            out.append((job, t, "at_risk"))
    out.sort(key=lambda x: (x[1].due_on or ""))
    return out


# ── The one-time milestone move ──────────────────────────────────────────────

class _Now:
    """BackgroundTasks stand-in (as cubby_tasks): runs what is queued now."""
    def add_task(self, fn, *a, **kw):
        try:
            fn(*a, **kw)
        except Exception as e:   # noqa: BLE001 - an email never fails the move
            print(f"[construction-tasks] background: {e}")


def migrate_milestones(db: Session, job, user: dict | None = None) -> int:
    """Move the job's live construction milestones into its task project as
    milestone tasks. Idempotent: a row already moved (migrated_task_id) is
    skipped, and the old row is kept. Writes through _create_task (and
    update_task for a hit milestone); commits per row. Returns how many."""
    M = models.ConstructionMilestone
    def pending():
        return (db.query(M).filter(M.project_id == job.id, M.deleted_at == "",
                                   (M.migrated_task_id == "") | (M.migrated_task_id.is_(None)))
                .order_by(M.target_date).all())
    if not pending():
        return 0
    actor = actor_for(db, job, user)
    if actor is None:
        return 0
    p = ensure_task_project(db, job, actor, include_tasks=False)
    if p is None:
        return 0
    db.commit()
    rows = pending()
    from routers import tasks as tasks_router
    import construction_company
    moved_on = f"{construction_company.local_today(db, job):%m/%d/%Y}"   # the day it really moved
    n = 0
    for m in rows:
        notes = [m.description or ""]
        if m.critical:
            notes.append("On the critical path.")
        notes.append(f"Moved from the Construction milestones list on {moved_on}.")
        body = tasks_router.TaskCreate(title=m.name or "Milestone", is_milestone=True, project_id=p.id,
                                       due_on=(m.target_date or "")[:10],
                                       description="\n".join(x for x in notes if x))

        def stamp(t, m=m):
            # Locked, re-read: a second start moving the same row at once finds it taken.
            row = db.query(M).filter(M.id == m.id).with_for_update().populate_existing().first()
            if row is None or (row.migrated_task_id or ""):
                raise RuntimeError("already moved")
            row.migrated_task_id = t.id
            row.modified_at = _now()
            # A hit milestone is done in the SAME transaction as its stamp
            # (the Tasks completion fields, as _apply_completion lands them) -
            # a stamped row is never left half moved.
            if (m.status or "") == "hit":
                t.completed = True
                t.status = "completed"
                t.completed_at = ((m.actual_date or m.target_date or "")[:10] + "T00:00:00+00:00") if (m.actual_date or m.target_date) else _now()
        try:
            tasks_router._create_task(body, _Now(), actor, db, before_commit=stamp, quiet=True)
            n += 1
        except Exception as e:   # noqa: BLE001 - one row never stops the rest; tried again next start
            db.rollback()
            print(f"[construction-tasks] milestone {m.id}: {getattr(e, 'detail', e)}")
    return n


def migrate_all(db: Session) -> int:
    """Startup pass: every live job with milestones not yet moved."""
    M, P = models.ConstructionMilestone, models.ConstructionProject
    ids = {r[0] for r in db.query(M.project_id).filter(
        M.deleted_at == "", (M.migrated_task_id == "") | (M.migrated_task_id.is_(None))).all()}
    n = 0
    for job in db.query(P).filter(P.id.in_(sorted(ids)), P.deleted_at == "").all() if ids else []:
        n += migrate_milestones(db, job)
    return n


# ── Read model for the Job page ──────────────────────────────────────────────

def look_ahead(tasks: list, today: date, days: int = 14) -> list:
    """Open tasks working in the next two weeks (start or due within the
    window, or already running), by date."""
    end = (today + timedelta(days=days)).isoformat()
    t0 = today.isoformat()
    out = []
    for t in tasks:
        if t.completed:
            continue
        s, d = (t.start_on or "")[:10], (t.due_on or "")[:10]
        if not s and not d:
            continue
        first, last = s or d, d or s
        if first <= end and last >= t0:
            out.append(t)
    return sorted(out, key=lambda t: ((t.start_on or t.due_on or ""), t.title or ""))


def punch_counts(tasks: list, section_id: str, verified_id: str) -> dict:
    items = [t for t in tasks if section_id and t.section_id == section_id]
    verified = [t for t in items if verified_id and t.completed and t.status == verified_id]
    done = [t for t in items if t.completed and t not in verified]
    return {"open": len([t for t in items if not t.completed]), "done": len(done),
            "verified": len(verified), "total": len(items)}


def job_for_task_project(db: Session, project_id: str):
    """The job a task project belongs to (the Job chip on a task)."""
    if not project_id:
        return None
    P = models.ConstructionProject
    return db.query(P).filter(P.task_project_id == project_id, P.deleted_at == "").first()


# ── Done needs a photo, from any door (Round Two, 12/04/2026) ────────────────
# The construction punch route always asked for a photo of the finished work
# before Done. Ticking the same task done from Tasks (the list, the board, a
# bulk edit, an Outlook button) did not - the known gap. Tasks' one completion
# path (routers.tasks._land_completion) now asks this, so every door is the
# same: a punch item with no Done photo stays open and the person is sent to
# the job's Punch tab, where the camera is.

PUNCH_PHOTO_NEEDED = ("Add a photo of the finished work to mark this punch item Done - "
                      "open it on the job's Punch tab in Construction.")


def punch_job(db: Session, t):
    """The live job whose punch item this task is, or None. Nothing is asked
    for a task with no project or no section; one statement otherwise (two
    for a job that does not keep its punch section's id yet)."""
    if not (t.project_id or "") or not (t.section_id or ""):
        return None
    import request_memo   # a batch asks about one project on every row
    job = request_memo.get(db, f"punch_job:{t.project_id}", lambda: job_for_task_project(db, t.project_id))
    if job is None:
        return None
    sid = getattr(job, "punch_section_id", "") or ""
    if not sid:
        sec = db.get(models.TaskSection, t.section_id)
        if sec is None or (sec.name or "").strip().lower() != PUNCH.lower():
            return None
        _keep(job, "punch_section_id", sec.id)
        return job
    return job if t.section_id == sid else None


def punch_needs_photo(db: Session, t) -> bool:
    """True for a task in a live job's Punch section that has no Done photo."""
    if punch_job(db, t) is None:
        return False
    m = db.get(models.ConstructionPunchMeta, t.id)
    return not (m and (m.done_media_id or m.done_photo_url))


def punch_reopened(db: Session, t) -> None:
    """A punch item put back to not done, from any door (Tasks' one
    completion path asks, as it asks punch_needs_photo): who did it, who
    verified it and the Done photo are taken off its side row, so the next
    Done needs a photo of the work as it is then (12/29/2026 - the old photo,
    of the work that was sent back, let it be closed again). The photo itself
    stays on the job."""
    if punch_job(db, t) is None:
        return
    m = db.get(models.ConstructionPunchMeta, t.id)
    if m is not None and (m.done_media_id or m.done_photo_url or m.done_by or m.verified_by):
        m.done_by = m.done_at = m.verified_by = m.verified_at = ""
        m.done_media_id = m.done_photo_url = ""
        m.modified_at = _now()


# ── What Tasks asks before it changes a job's punch list (12/29/2026) ────────
# The crew are editors on the job's task project, so Tasks' own screens could
# do what Construction's routes refuse: a crew member marked their own item
# Verified by picking the status, undid a manager's Verified, moved an item
# out of Punch and closed it with no photo, renamed the section, or binned the
# whole project. Tasks' write paths ask these (routers/tasks.py update_task,
# bulk_update, the section routes; routers/task_projects.py delete_project) -
# one call each, and nothing is asked for a task or section outside a job.

VERIFY_ONLY = "Only a job manager can verify a punch item or take Verified back - open it on the job's Punch tab in Construction."
MOVE_ONLY = "Only a job manager can move a punch item off the job's punch list."
DELETE_ONLY = ("Only a job manager can delete this punch item. You can delete one you added yourself "
               "until it is verified.")
_GUARDED = ("status", "completed", "section_id", "project_id", "parent_task_id")


def guard_task_change(db: Session, t, user: dict, data: dict) -> None:
    """403 when `data` would set or take away Verified on a punch item, or
    move the item out of the Punch section, and the caller may not review
    the job (routers.construction._may_review - the job's managers, or a
    manager inside its company)."""
    if not any(k in data for k in _GUARDED):
        return
    job = punch_job(db, t)
    if job is None:
        _guard_landing(db, t, user, data)
        return
    _sid, ver = punch_ids(db, job)
    was_verified = bool(ver) and bool(t.completed) and (t.status or "") == ver   # as the Punch tab reads it
    status = data.get("status")
    verifies = bool(ver) and status is not None and status != (t.status or "") and (status == ver or was_verified)
    reopens = was_verified and data.get("completed") is not None and not data["completed"]
    moves = (("section_id" in data and (data["section_id"] or "") != (t.section_id or ""))
             or ("project_id" in data and (data["project_id"] or "") != (t.project_id or ""))
             or bool(data.get("parent_task_id")))
    if not (verifies or reopens or moves):
        return
    from routers.construction import _may_review
    if not _may_review(db, user, job):
        raise HTTPException(403, VERIFY_ONLY if (verifies or reopens) else MOVE_ONLY)


def guard_new_task(db: Session, user: dict, project_id: str, section_id: str, status: str,
                   completed: bool = False, has_photo: bool = False) -> None:
    """A task landing in a live job's Punch section, made there or moved in
    (01/01/2027): never one already Verified unless the person may review the
    job (403), nor one already Done without its Done photo (422) - both were
    ways round the punch list's two rules. An open item is anyone's to add who
    may add work to the project."""
    from types import SimpleNamespace
    job = punch_job(db, SimpleNamespace(project_id=project_id, section_id=section_id))
    if job is None:
        return
    _sid, ver = punch_ids(db, job)
    verified = bool(ver) and status == ver
    if verified:
        from routers.construction import _may_review
        if not _may_review(db, user, job):
            raise HTTPException(403, VERIFY_ONLY)
    if (verified or completed or status == "completed") and not has_photo:
        raise HTTPException(422, PUNCH_PHOTO_NEEDED)


def _guard_landing(db: Session, t, user: dict, data: dict) -> None:
    """guard_task_change for a task that is not a punch item yet and that
    `data` would put in the Punch section."""
    if not data.get("section_id"):
        return
    status = data.get("status") or t.status or ""
    done = data["completed"] if data.get("completed") is not None else (
        bool(t.completed) and data.get("status") in (None, t.status))
    m = db.get(models.ConstructionPunchMeta, t.id)
    guard_new_task(db, user, (data["project_id"] if "project_id" in data else t.project_id) or "",
                   data["section_id"], status, bool(done), bool(m and (m.done_media_id or m.done_photo_url)))


def guard_task_delete(db: Session, tasks, user: dict) -> None:
    """403 when `tasks` (a task and everything under it) hold a punch item the
    caller may not delete. Neil, 01/01/2027: the crew may delete an item they
    added themselves while it is not verified; a Verified one, or somebody
    else's, only by someone who may review the job."""
    from routers.construction import _may_review
    me = (user.get("email") or "").strip().lower()
    reviewer: dict = {}
    for t in tasks:
        job = punch_job(db, t)
        if job is None:
            continue
        if job.id not in reviewer:
            reviewer[job.id] = _may_review(db, user, job)
        if reviewer[job.id]:
            continue
        _sid, ver = punch_ids(db, job)
        verified = bool(ver) and bool(t.completed) and (t.status or "") == ver
        if verified or (t.created_by or "").strip().lower() != me:
            raise HTTPException(403, DELETE_ONLY)


def guard_section(db: Session, section, new_name=None) -> None:
    """409 for renaming (`new_name`) or deleting (None) the Punch section of a
    live job: it IS the job's punch list."""
    if not (section.project_id or ""):
        return
    if new_name is not None and (new_name or "").strip() == (section.name or "").strip():
        return
    job = job_for_task_project(db, section.project_id)
    if job is None:
        return
    sid = getattr(job, "punch_section_id", "") or ""
    if (section.id == sid) if sid else ((section.name or "").strip().lower() == PUNCH.lower()):
        raise HTTPException(409, f"This is the punch list of the job {job.name or ''}. It cannot be renamed or deleted.")


def guard_project_delete(db: Session, project) -> None:
    """409 for binning a project a live job points at."""
    job = job_for_task_project(db, project.id)
    if job is not None:
        raise HTTPException(409, f"This is the schedule of the job {job.name or ''}.")
