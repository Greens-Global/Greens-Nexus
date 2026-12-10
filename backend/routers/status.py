"""Nexus Status (Neil, 12/10/2026, plan https://claude.ai/artifact/NxH8dvarVc2NXHxorNEj8L).

What is broken or planned, told once by IT and shown where people work. It
replaces Known Issues (help_center's routes now read from here).

  GET    /status                    everyone inside: what is open, coming up, the
                                    last 30 days, and each module's 90 days
  POST   /status                    post an incident or a planned window (Status Editor)
  PATCH  /status/{id}               change title, impact, modules, window (Editor, rev)
  POST   /status/{id}/updates       add an update; stage Resolved closes it (Editor, rev)
  POST   /status/{id}/me-too        count me in instead of a ticket (anyone inside)
  DELETE /status/{id}/me-too        take it back
  DELETE /status/{id}               a post made in error leaves the page (Status Full)

Neil's calls (12/10/2026): it lives in What's New > Status; the `status`
Access Group grant posts (Editor) and removes (Full), an Administrator by
tier; everyone inside sees every module's state; a Down incident sends ONE
Teams message and ONE email to the grant holders (never a text message).

Places, systems and jobs (Neil, 12/10/2026, the same day): a post may be
about one or more WORK SITES from the Location Library (`scope` place - the
internet, the phones, a gate, the power) or ONE CONSTRUCTION JOB (`scope`
job), not only Nexus. Status Editors post on Nexus and on places; a job's
own managers (construction._may_review) post on their job, and a job post is
read only by those who may open the job. A place or job post may TELL THE
PEOPLE AFFECTED (`notify`: none | bell | teams | email): the people who work
at the site (their allowed work sites, the members of the site's shift
groups) or on the job (managers, crew, executives, superintendent), plus the
people the poster adds - never a tenant, never an outside guest. ONE bell a
person a post (the bell is the push), rewritten in place by each update, and
ONE "Fixed" word when it is resolved; Teams messages (as the poster) and
emails go out with the bell when asked, off the request. `told` keeps who
heard, so Fixed reaches them all. A place or job post is not in the module
marks, the Down alert or the copy outside Nexus - those are Nexus's.

Rules: nothing is resolved by code. A planned window's phase is worked out
when read - no loop runs. One "Fixed" bell per Me Too person, sent by the
server when a person resolves it, the rows locked so two resolves cannot both
send it. The 90-day marks come from the incidents themselves, never from
measuring. When the Cloudflare copy is set up (NEXUS_STATUS_MIRROR_URL +
NEXUS_STATUS_MIRROR_SECRET, docs/Nexus-Status.md), every change sends it the
headlines so the down bar can still speak while this API is not answering.
"""
from __future__ import annotations

import json
import os
import re
import threading
import uuid
from datetime import datetime, timedelta, timezone
from html import escape
from typing import Optional
from zoneinfo import ZoneInfo

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

import models
from auth import _LEVELS, _MODULE_LEVEL_RANK, _module_level, get_current_user
from database import get_db

router = APIRouter(prefix="/status", tags=["Status"], dependencies=[Depends(get_current_user)])

MODULE = "status"
COMPANY_ZONE = ZoneInfo("America/Los_Angeles")   # the company's day, as Known Issues kept it
KINDS = ("incident", "planned")
IMPACTS = ("info", "slow", "down")                # a planned window is always "maintenance"
STAGES = ("investigating", "identified", "monitoring", "resolved")
STAGE_WORDS = {"investigating": "Investigating", "identified": "Identified", "monitoring": "Monitoring", "resolved": "Resolved"}
ALL = "*"
_MODULE_ID = re.compile(r"^[a-z0-9][a-z0-9_-]{0,39}$")
MAX_MODULES = 30
MAX_UPDATES = 60
TITLE_MAX = 140
BODY_MAX = 1500
HISTORY_DAYS = 90
RECENT_DAYS = 30
KNOWN_ISSUES_KEY = "help_known_issues"
IMPORTED_KEY = "status.known_issues_imported"
SCOPES = ("nexus", "place", "job")
NOTIFY = ("none", "bell", "teams", "email")
# What broke, beyond Nexus (keep in step with statusModel.js SYSTEMS).
SYSTEMS = {
    "internet": "Internet", "phones": "Phones", "wifi": "Wi-Fi", "gate": "Gate and Access",
    "power": "Power", "water": "Water", "hvac": "Heating and Cooling", "cameras": "Cameras and Alarm",
    "lights": "Lights", "doors": "Doors and Locks", "computers": "Computers", "printers": "Printers",
    "microsoft": "Email and Microsoft 365", "cubby": "Cubby", "intacct": "Intacct", "other": "Something Else",
}
MAX_SITES = 40
MAX_ALSO = 50
MAX_TOLD = 3000


# ── time ─────────────────────────────────────────────────────────────────────

def _now_dt() -> datetime:
    return datetime.now(timezone.utc)


def _iso(d: datetime) -> str:
    return d.astimezone(timezone.utc).isoformat(timespec="seconds")


def _now() -> str:
    return _iso(_now_dt())


def _parse(s: str) -> Optional[datetime]:
    s = (s or "").strip()
    if not s:
        return None
    try:
        d = datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        return None
    return d if d.tzinfo else d.replace(tzinfo=timezone.utc)


def _when(s: str, what: str) -> str:
    """A client's time, as UTC iso, or '' for none; 422 when it is not a time."""
    if not (s or "").strip():
        return ""
    d = _parse(s)
    if d is None:
        raise HTTPException(422, f"{what} must be a date and time")
    return _iso(d)


# ── who may ──────────────────────────────────────────────────────────────────

def _rank(user: dict, db: Session) -> int:
    """0 none, 1 viewer, 2 editor, 3 full. An Administrator is Full by tier."""
    if user.get("external"):
        return 0
    if user.get("level", 0) >= _LEVELS["administrator"]:
        return _MODULE_LEVEL_RANK["full"]
    return _module_level(user["email"], MODULE, db)


def _inside(user: dict = Depends(get_current_user)) -> dict:
    # An outside guest has no What's New Status and is never counted.
    if user.get("external"):
        raise HTTPException(403, "You don't have access to this screen")
    return user


def _need(min_level: str):
    need = _MODULE_LEVEL_RANK[min_level]

    def _check(user: dict = Depends(_inside), db: Session = Depends(get_db)):
        if _rank(user, db) < need:
            raise HTTPException(403, "Posting on Status needs the Status grant" if need <= _MODULE_LEVEL_RANK["editor"]
                                else "Only Status Full can remove a post")
        return user
    return _check


can_post = _need("editor")
can_remove = _need("full")


def _job(db: Session, job_id: str):
    if not job_id:
        return None
    return (db.query(models.ConstructionProject)
            .filter(models.ConstructionProject.id == job_id, models.ConstructionProject.deleted_at == "").first())


def _runs_job(db: Session, user: dict, p) -> bool:
    """A job's own managers (construction's review rule: the job's manager
    list, or a Manager and above inside its company) and its superintendent."""
    from routers import construction
    me = (user.get("email") or "").lower()
    return construction._may_review(db, user, p) or (
        bool(me) and me == (getattr(p, "superintendent_email", "") or "").strip().lower())


def _reads_job(db: Session, user: dict, p) -> bool:
    from routers import construction
    return construction._may_read(db, user, p)


def _may_change(db: Session, user: dict, row: models.StatusIncident, rank: int) -> bool:
    """Post an update on it, edit it: a job's runners on a job post, else a
    Status Editor."""
    if (row.scope or "nexus") == "job":
        p = _job(db, row.job_id)
        return p is not None and _runs_job(db, user, p)
    return rank >= _MODULE_LEVEL_RANK["editor"]


def _may_remove(db: Session, user: dict, row: models.StatusIncident, rank: int) -> bool:
    if rank >= _MODULE_LEVEL_RANK["full"]:
        return True
    if (row.scope or "nexus") == "job":
        p = _job(db, row.job_id)
        return p is not None and _runs_job(db, user, p)
    return False


def _may_see(db: Session, user: dict, row: models.StatusIncident, jobs: dict) -> bool:
    """A job post is read only by those who may open the job (its name never
    leaks past the wall); everything else by everyone inside."""
    if (row.scope or "nexus") != "job":
        return True
    if row.job_id not in jobs:
        p = _job(db, row.job_id)
        jobs[row.job_id] = (p, p is not None and _reads_job(db, user, p))
    return jobs[row.job_id][1]


# ── shapes ───────────────────────────────────────────────────────────────────

def _clean_modules(mods) -> list[str]:
    out: list[str] = []
    for m in mods or []:
        m = str(m or "").strip().lower()
        if m == ALL:
            return [ALL]
        if not _MODULE_ID.match(m):
            raise HTTPException(422, "Pick the modules from the list")
        if m not in out:
            out.append(m)
    if len(out) > MAX_MODULES:
        raise HTTPException(422, f"At most {MAX_MODULES} modules")
    return out


def _clean_text(s: str, limit: int, what: str, required: bool = False) -> str:
    s = (s or "").strip()
    if required and not s:
        raise HTTPException(422, f"{what} is required")
    return s[:limit]


def _phase(row: models.StatusIncident, now: datetime) -> str:
    """open | upcoming | in_progress | done - worked out when read."""
    if row.resolved_at:
        return "done"
    if row.kind != "planned":
        return "open"
    start, end = _parse(row.starts_at), _parse(row.ends_at)
    if end and now >= end:
        return "done"
    if start and now < start:
        return "upcoming"
    return "in_progress"


def _ended_at(row: models.StatusIncident, now: datetime) -> Optional[datetime]:
    if row.resolved_at:
        return _parse(row.resolved_at)
    if row.kind == "planned":
        end = _parse(row.ends_at)
        if end and now >= end:
            return end
    return None


def _out(row: models.StatusIncident, now: datetime, counts: dict, mine: set) -> dict:
    return {"id": row.id, "kind": row.kind, "title": row.title, "impact": row.impact,
            "modules": list(row.modules or []), "stage": row.stage, "phase": _phase(row, now),
            "scope": row.scope or "nexus", "siteIds": list(row.site_ids or []), "jobId": row.job_id or "",
            "systems": list(row.systems or []), "notify": row.notify or "none",
            "updates": list(row.updates or []), "nextUpdateAt": row.next_update_at or "",
            "startsAt": row.starts_at or "", "endsAt": row.ends_at or "", "resolvedAt": row.resolved_at or "",
            "createdBy": row.created_by or "", "rev": row.rev or 1,
            "meToo": counts.get(row.id, 0), "mine": row.id in mine}


def _live(db: Session):
    return db.query(models.StatusIncident).filter(models.StatusIncident.removed_at == "")


def _get(db: Session, iid: str, lock: bool = False) -> models.StatusIncident:
    q = _live(db).filter(models.StatusIncident.id == iid)
    if lock:
        q = q.with_for_update()
    row = q.first()
    if row is None:
        raise HTTPException(404, "Not found")
    return row


def _check_rev(row: models.StatusIncident, rev: Optional[int]) -> None:
    if rev is None or int(rev) != int(row.rev or 1):
        raise HTTPException(409, "Someone changed this post since you opened it. Reload it and try again.")


# ── history (the 90 days, from the incidents themselves) ─────────────────────

_WORSE = {"maintenance": 1, "slow": 2, "down": 3}


def _history(rows: list, now: datetime) -> dict:
    """{module key: {"days": {iso day: worst}, "downMinutes": n}} for
    the last 90 company days. Info notices and windows not begun count for
    nothing; a planned window marks its days but is never downtime."""
    since = now - timedelta(days=HISTORY_DAYS)
    out: dict = {}
    for r in rows:
        level = "maintenance" if r.kind == "planned" else r.impact
        if level not in _WORSE:
            continue
        start = _parse(r.starts_at) or _parse(r.created_at)
        if start is None or start > now:
            continue
        end = _ended_at(r, now) or now
        start, end = max(start, since), min(end, now)
        if end <= start:
            continue
        for key in (r.modules or []) or []:
            h = out.setdefault(key, {"days": {}, "downMinutes": 0})
            day = start.astimezone(COMPANY_ZONE).date()
            last = end.astimezone(COMPANY_ZONE).date()
            while day <= last:
                k = day.isoformat()
                if _WORSE[level] > _WORSE.get(h["days"].get(k, ""), 0):
                    h["days"][k] = level
                day += timedelta(days=1)
            if level == "down":
                h["downMinutes"] += int((end - start).total_seconds() // 60)
    return out


# ── Known Issues, moved here once ────────────────────────────────────────────

_SEVERITY_IMPACT = {"info": "info", "warning": "slow", "outage": "down"}


def import_known_issues_once(db: Session) -> int:
    """Live Known Issues become open incidents on no screen in particular, once
    (a nexus_settings mark). Nothing is sent: they were already public."""
    if db.get(models.NexusSetting, IMPORTED_KEY) is not None:
        return 0
    made = 0
    row = db.get(models.NexusSetting, KNOWN_ISSUES_KEY)
    try:
        issues = json.loads(row.value) if row and row.value else []
    except (TypeError, ValueError):
        issues = []
    today = _now_dt().astimezone(COMPANY_ZONE).date().isoformat()
    for i in issues if isinstance(issues, list) else []:
        if not isinstance(i, dict) or not (i.get("title") or "").strip():
            continue
        if (i.get("until") or "") and i["until"] < today:
            continue
        at = i.get("posted_at") or _now()
        by = (i.get("posted_by") or "").lower()
        db.add(models.StatusIncident(
            id=uuid.uuid4().hex, kind="incident", title=str(i["title"]).strip()[:TITLE_MAX],
            impact=_SEVERITY_IMPACT.get(i.get("severity"), "info"), modules=[], stage="investigating",
            updates=[{"id": uuid.uuid4().hex[:12], "at": at, "by": by, "stage": "investigating",
                      "body": (i.get("note") or "").strip()[:BODY_MAX]}],
            starts_at=at, created_by=by, created_at=at, updated_by=by, updated_at=at, rev=1))
        made += 1
    db.add(models.NexusSetting(key=IMPORTED_KEY, value=json.dumps({"made": made, "at": _now()}),
                               updated_by="", updated_at=_now()))
    try:
        db.commit()
    except IntegrityError:
        db.rollback()      # another worker moved them at the same moment
        return 0
    return made


# ── reads ────────────────────────────────────────────────────────────────────

def snapshot(db: Session, user: Optional[dict] = None) -> dict:
    """The page. With no `user` (the copy outside Nexus) only the Nexus posts;
    with one, every post they may see, each saying whether it was told to
    them and whether they may change or remove it."""
    now = _now_dt()
    since = _iso(now - timedelta(days=HISTORY_DAYS + 1))
    rows = (_live(db).filter((models.StatusIncident.resolved_at == "") | (models.StatusIncident.resolved_at >= since))
            .order_by(models.StatusIncident.starts_at.desc()).all())
    email = ((user or {}).get("email") or "").lower()
    jobs: dict = {}
    if user is None:
        rows = [r for r in rows if (r.scope or "nexus") == "nexus"]
    else:
        rows = [r for r in rows if _may_see(db, user, r, jobs)]
    rank = _rank(user, db) if user is not None else 0
    ids = [r.id for r in rows]
    counts: dict = {}
    mine: set = set()
    if ids:
        for iid, em in db.query(models.StatusMeToo.incident_id, models.StatusMeToo.email).filter(
                models.StatusMeToo.incident_id.in_(ids)).all():
            counts[iid] = counts.get(iid, 0) + 1
            if email and em == email:
                mine.add(iid)
    recent_since = now - timedelta(days=RECENT_DAYS)
    open_, planned, recent = [], [], []
    site_ids: set = set()
    for r in rows:
        ph = _phase(r, now)
        d = _out(r, now, counts, mine)
        site_ids.update(r.site_ids or [])
        if user is not None:
            d["forMe"] = bool(email) and email in (r.told or [])
            d["canEdit"] = _may_change(db, user, r, rank)
            d["canRemove"] = _may_remove(db, user, r, rank)
        if ph == "open":
            open_.append(d)
        elif ph in ("upcoming", "in_progress"):
            planned.append(d)
        else:
            ended = _ended_at(r, now)
            if ended and ended >= recent_since:
                recent.append(d)
    planned.sort(key=lambda d: d["startsAt"])
    recent.sort(key=lambda d: d["resolvedAt"] or d["endsAt"], reverse=True)
    places = {}
    if site_ids:
        places = {i: n for i, n in db.query(models.HrWorkSite.id, models.HrWorkSite.name)
                  .filter(models.HrWorkSite.id.in_(sorted(site_ids))).all()}
    job_names = {jid: p.name for jid, (p, ok) in jobs.items() if ok and p is not None}
    return {"open": open_, "planned": planned, "recent": recent,
            "history": _history([r for r in rows if (r.scope or "nexus") == "nexus"], now),
            "historyDays": HISTORY_DAYS, "now": _iso(now), "today": now.astimezone(COMPANY_ZONE).date().isoformat(),
            "places": places, "jobs": job_names}


@router.get("")
def read_status(user: dict = Depends(_inside), db: Session = Depends(get_db)):
    import_known_issues_once(db)
    rank = _rank(user, db)
    out = snapshot(db, user)
    out.update({"canPost": rank >= _MODULE_LEVEL_RANK["editor"], "canRemove": rank >= _MODULE_LEVEL_RANK["full"]})
    return out


# ── writes ───────────────────────────────────────────────────────────────────

class PostIn(BaseModel):
    kind: str = "incident"
    title: str
    impact: str = "slow"
    modules: list[str] = []
    stage: str = "investigating"
    body: str = ""
    nextUpdateAt: str = ""
    startsAt: str = ""
    endsAt: str = ""
    scope: str = "nexus"
    siteIds: list[str] = []
    jobId: str = ""
    systems: list[str] = []
    notify: str = "none"
    alsoTell: list[str] = []


class EditIn(BaseModel):
    rev: int
    title: Optional[str] = None
    impact: Optional[str] = None
    modules: Optional[list[str]] = None
    startsAt: Optional[str] = None
    endsAt: Optional[str] = None
    nextUpdateAt: Optional[str] = None
    siteIds: Optional[list[str]] = None
    systems: Optional[list[str]] = None
    notify: Optional[str] = None
    alsoTell: Optional[list[str]] = None


class UpdateIn(BaseModel):
    rev: int
    stage: str
    body: str
    nextUpdateAt: str = ""


class AudienceIn(BaseModel):
    scope: str = "place"
    siteIds: list[str] = []
    jobId: str = ""
    alsoTell: list[str] = []


def _window(kind: str, starts: str, ends: str) -> tuple[str, str]:
    if kind != "planned":
        return starts, ""
    if not starts or not ends:
        raise HTTPException(422, "A planned window needs a start and an end")
    if _parse(ends) <= _parse(starts):
        raise HTTPException(422, "The window must end after it starts")
    return starts, ends


def _clean_systems(keys) -> list[str]:
    out: list[str] = []
    for k in keys or []:
        k = str(k or "").strip().lower()
        if k not in SYSTEMS:
            raise HTTPException(422, "Pick what is affected from the list")
        if k not in out:
            out.append(k)
    return out


def _clean_sites(db: Session, ids) -> list[str]:
    out = [str(i or "").strip() for i in ids or [] if str(i or "").strip()]
    out = list(dict.fromkeys(out))
    if len(out) > MAX_SITES:
        raise HTTPException(422, f"At most {MAX_SITES} locations")
    if out:
        have = {i for (i,) in db.query(models.HrWorkSite.id).filter(models.HrWorkSite.id.in_(out)).all()}
        if set(out) - have:
            raise HTTPException(422, "Pick the locations from the list")
    return out


def _clean_also(db: Session, emails, facts: Optional[dict] = None) -> list[str]:
    import form_audience
    out = list(dict.fromkeys((str(e or "").strip().lower() for e in emails or [] if str(e or "").strip())))
    if len(out) > MAX_ALSO:
        raise HTTPException(422, f"At most {MAX_ALSO} people added by hand")
    facts = facts if facts is not None else form_audience.people_facts(db)
    if any(not form_audience.eligible(facts.get(e)) for e in out):
        raise HTTPException(422, "Pick people from the People list")
    return out


def _clean_notify(v: str, scope: str) -> str:
    v = (v or "none").strip().lower()
    if v not in NOTIFY:
        raise HTTPException(422, "Tell is None, Bell, Bell and Teams or Bell and Email")
    # A Nexus post is told by the line on every screen and the Down alert.
    return v if scope != "nexus" else "none"


def _scope_check(db: Session, user: dict, rank: int, scope: str, site_ids: list, job_id: str):
    """Who may post where; returns the job for a job post."""
    if scope not in SCOPES:
        raise HTTPException(422, "Where is Nexus, locations or a job")
    if scope == "job":
        p = _job(db, job_id)
        if p is None or not _reads_job(db, user, p):
            raise HTTPException(404, "Job not found")
        if not _runs_job(db, user, p):
            raise HTTPException(403, "Only the job's managers can post a known issue on it")
        return p
    if rank < _MODULE_LEVEL_RANK["editor"]:
        raise HTTPException(403, "Posting on Status needs the Status grant")
    if scope == "place" and not site_ids:
        raise HTTPException(422, "Pick at least one location")
    return None


# ── who is affected ──────────────────────────────────────────────────────────

def audience(db: Session, row_or_scope, site_ids=None, job=None, also=None, facts: Optional[dict] = None) -> list[str]:
    """Everyone a place or job post reaches: the people who work at the sites
    (their allowed work sites - form_audience's site rule - and the members of
    the sites' shift groups) or on the job (managers, crew, executives,
    superintendent), plus the people added by hand. Internal people still here
    only - never a guest, never a tenant."""
    import form_audience
    if isinstance(row_or_scope, models.StatusIncident):
        row = row_or_scope
        scope, site_ids, also = row.scope or "nexus", list(row.site_ids or []), list(row.also_tell or [])
        job = _job(db, row.job_id) if scope == "job" else None
    else:
        scope = row_or_scope
    if scope == "nexus":
        return []
    facts = facts if facts is not None else form_audience.people_facts(db)
    out: set = set()

    def add(em):
        em = (em or "").strip().lower()
        if em and form_audience.eligible(facts.get(em)):
            out.add(em)
    if scope == "place" and site_ids:
        sites = set(site_ids)
        for em, f in facts.items():
            if sites & set(f.get("sites") or []):
                add(em)
        groups = [g for (g,) in db.query(models.ShiftGroup.id).filter(
            models.ShiftGroup.work_site_id.in_(sorted(sites)),
            (models.ShiftGroup.archived == 0) | (models.ShiftGroup.archived.is_(None))).all()]
        if groups:
            for (em,) in db.query(models.ShiftGroupMember.employee_email).filter(
                    models.ShiftGroupMember.group_id.in_(groups)).all():
                add(em)
    if scope == "job" and job is not None:
        for field in (job.manager_emails, job.worker_emails, job.executive_emails):
            for em in field or []:
                add(em if isinstance(em, str) else "")
        add(getattr(job, "superintendent_email", "") or "")
    for em in also or []:
        add(em)
    return sorted(out)[:MAX_TOLD]


def _where_words(db: Session, row: models.StatusIncident) -> str:
    """'At Austin North - Internet' / 'On Smith Remodel - Power'."""
    parts = []
    if (row.scope or "nexus") == "place" and row.site_ids:
        names = [n for (n,) in db.query(models.HrWorkSite.name).filter(models.HrWorkSite.id.in_(list(row.site_ids))).all()]
        if names:
            parts.append("At " + (", ".join(sorted(names)[:3]) + (f" and {len(names) - 3} more" if len(names) > 3 else "")))
    if (row.scope or "nexus") == "job":
        p = _job(db, row.job_id)
        if p is not None:
            parts.append(f"On {p.name}")
    systems = [SYSTEMS[k] for k in row.systems or [] if k in SYSTEMS]
    if systems:
        parts.append(", ".join(systems))
    return " - ".join(parts)


def _bell_words(db: Session, row: models.StatusIncident) -> tuple[str, str]:
    lead = "Planned" if row.kind == "planned" else {"down": "Down", "slow": "Known Issue", "info": "Notice"}.get(row.impact, "Known Issue")
    last = (row.updates or [])[-1]["body"] if row.updates else ""
    where = _where_words(db, row)
    body = " ".join(x for x in (f"{where}." if where else "", last.split("\n")[0]) if x)
    return f"{lead}: {row.title}"[:200], body[:300]


_OPEN_STATUS = json.dumps({"view": "whats-new", "sub": "status"})


def _tell_new(db: Session, row: models.StatusIncident, poster: str) -> list[str]:
    """One bell to each affected person not told yet (the bell is the push);
    the caller commits. Returns who was just told."""
    if (row.notify or "none") == "none" or row.resolved_at:
        return []
    told = set(row.told or [])
    new = [e for e in audience(db, row) if e not in told and e != poster]
    if not new:
        return []
    title, body = _bell_words(db, row)
    now = _now()
    for em in new:
        db.add(models.NexusNotification(
            id=str(uuid.uuid4()), type="status_notice", recipient=em, title=title, body=body,
            ref_id=f"status:{row.id}", item_name="", requested_by=poster, action=_OPEN_STATUS,
            actioned=False, read_by="", company="", created_at=now))
    row.told = sorted(told | set(new))
    return new


def _refresh_bells(db: Session, row: models.StatusIncident) -> None:
    """Each update rewrites the bells already sent, in place - never a second bell."""
    if not row.told:
        return
    title, body = _bell_words(db, row)
    (db.query(models.NexusNotification)
     .filter(models.NexusNotification.type == "status_notice", models.NexusNotification.ref_id == f"status:{row.id}")
     .update({"title": title, "body": body}, synchronize_session=False))


# ── writes ───────────────────────────────────────────────────────────────────

@router.get("/places")
def places(user: dict = Depends(_inside), db: Session = Depends(get_db)):
    """What the post sheet offers: the Location Library's sites to a Status
    Editor, and the jobs the caller runs."""
    rank = _rank(user, db)
    sites = []
    if rank >= _MODULE_LEVEL_RANK["editor"]:
        sites = [{"id": i, "name": n or "Unnamed Site"} for i, n in
                 db.query(models.HrWorkSite.id, models.HrWorkSite.name).order_by(models.HrWorkSite.name).all()]
    jobs = [{"id": p.id, "name": p.name} for p in
            db.query(models.ConstructionProject).filter(models.ConstructionProject.deleted_at == "",
                                                        models.ConstructionProject.archived.isnot(True))
            .order_by(models.ConstructionProject.name).all()
            if _runs_job(db, user, p)]
    return {"sites": sites, "jobs": jobs, "systems": [{"key": k, "label": v} for k, v in SYSTEMS.items()]}


@router.post("/audience")
def audience_count(body: AudienceIn, user: dict = Depends(_inside), db: Session = Depends(get_db)):
    """How many people a place or job post would tell - a count, never names."""
    import form_audience
    rank = _rank(user, db)
    sites = _clean_sites(db, body.siteIds)
    # A count before any location is picked is simply 0, never a refusal.
    p = _scope_check(db, user, rank, body.scope, sites or ["-"], body.jobId)
    facts = form_audience.people_facts(db)
    also = _clean_also(db, body.alsoTell, facts)
    who = audience(db, body.scope, site_ids=sites, job=p, also=also, facts=facts)
    me = (user["email"] or "").lower()
    return {"count": len([e for e in who if e != me])}


@router.post("")
def post(body: PostIn, tasks: BackgroundTasks, user: dict = Depends(_inside), db: Session = Depends(get_db)):
    kind = body.kind if body.kind in KINDS else None
    if kind is None:
        raise HTTPException(422, "Kind is an incident or a planned window")
    rank = _rank(user, db)
    scope = (body.scope or "nexus").strip().lower()
    sites = _clean_sites(db, body.siteIds) if scope == "place" else []
    job = _scope_check(db, user, rank, scope, sites, body.jobId)
    impact = "maintenance" if kind == "planned" else body.impact
    if kind == "incident" and impact not in IMPACTS:
        raise HTTPException(422, "Impact is Info, Slow or Down")
    stage = body.stage if body.stage in STAGES[:-1] else None
    if stage is None:
        raise HTTPException(422, "A new post starts Investigating, Identified or Monitoring")
    now, email = _now(), (user["email"] or "").lower()
    starts, ends = _window(kind, _when(body.startsAt, "Start") or (now if kind == "incident" else ""),
                           _when(body.endsAt, "End"))
    text_ = _clean_text(body.body, BODY_MAX, "The first update")
    row = models.StatusIncident(
        id=uuid.uuid4().hex, kind=kind, title=_clean_text(body.title, TITLE_MAX, "A title", required=True),
        impact=impact, modules=_clean_modules(body.modules) if scope == "nexus" else [], stage=stage,
        updates=[{"id": uuid.uuid4().hex[:12], "at": now, "by": email, "stage": stage, "body": text_}] if text_ else [],
        next_update_at=_when(body.nextUpdateAt, "Next update"), starts_at=starts, ends_at=ends,
        scope=scope, site_ids=sites, job_id=job.id if job is not None else "", systems=_clean_systems(body.systems),
        notify=_clean_notify(body.notify, scope), also_tell=_clean_also(db, body.alsoTell) if scope != "nexus" else [],
        told=[], created_by=email, created_at=now, updated_by=email, updated_at=now, rev=1)
    db.add(row)
    new = _tell_new(db, row, email)
    db.commit()
    _after_change(db, row, user, tasks, told=new)
    return read_status(user=user, db=db)


def _get_for(db: Session, iid: str, user: dict, lock: bool = False) -> models.StatusIncident:
    row = _get(db, iid, lock=lock)
    if not _may_see(db, user, row, {}):
        raise HTTPException(404, "Not found")
    return row


def _need_change(db: Session, user: dict, row: models.StatusIncident) -> None:
    if not _may_change(db, user, row, _rank(user, db)):
        raise HTTPException(403, "Only the job's managers can change this post" if (row.scope or "nexus") == "job"
                            else "Posting on Status needs the Status grant")


@router.patch("/{iid}")
def edit(iid: str, body: EditIn, tasks: BackgroundTasks, user: dict = Depends(_inside), db: Session = Depends(get_db)):
    row = _get_for(db, iid, user, lock=True)
    _need_change(db, user, row)
    _check_rev(row, body.rev)
    scope = row.scope or "nexus"
    if body.title is not None:
        row.title = _clean_text(body.title, TITLE_MAX, "A title", required=True)
    if body.impact is not None and row.kind == "incident":
        if body.impact not in IMPACTS:
            raise HTTPException(422, "Impact is Info, Slow or Down")
        row.impact = body.impact
    if body.modules is not None and scope == "nexus":
        row.modules = _clean_modules(body.modules)
    if body.siteIds is not None and scope == "place":
        sites = _clean_sites(db, body.siteIds)
        if not sites:
            raise HTTPException(422, "Pick at least one location")
        row.site_ids = sites
    if body.systems is not None:
        row.systems = _clean_systems(body.systems)
    if body.alsoTell is not None and scope != "nexus":
        row.also_tell = _clean_also(db, body.alsoTell)
    if body.notify is not None:
        row.notify = _clean_notify(body.notify, scope)
    if body.startsAt is not None or body.endsAt is not None:
        starts = _when(body.startsAt, "Start") if body.startsAt is not None else row.starts_at
        ends = _when(body.endsAt, "End") if body.endsAt is not None else row.ends_at
        row.starts_at, row.ends_at = _window(row.kind, starts or row.starts_at, ends)
    if body.nextUpdateAt is not None and not row.resolved_at:
        row.next_update_at = _when(body.nextUpdateAt, "Next update")
    row.rev = (row.rev or 1) + 1
    email = (user["email"] or "").lower()
    row.updated_by, row.updated_at = email, _now()
    _refresh_bells(db, row)
    new = _tell_new(db, row, email)       # a location or person added now hears too
    db.commit()
    _after_change(db, row, user, tasks, told=new)
    return read_status(user=user, db=db)


@router.post("/{iid}/updates")
def add_update(iid: str, body: UpdateIn, tasks: BackgroundTasks, user: dict = Depends(_inside),
               db: Session = Depends(get_db)):
    row = _get_for(db, iid, user, lock=True)
    _need_change(db, user, row)
    _check_rev(row, body.rev)
    if row.resolved_at:
        raise HTTPException(409, "This one is resolved. Post a new incident if it is back.")
    if body.stage not in STAGES:
        raise HTTPException(422, "Pick a stage")
    text_ = _clean_text(body.body, BODY_MAX, "The update", required=True)
    if len(row.updates or []) >= MAX_UPDATES:
        raise HTTPException(422, f"At most {MAX_UPDATES} updates on one post")
    now, email = _now(), (user["email"] or "").lower()
    row.updates = list(row.updates or []) + [{"id": uuid.uuid4().hex[:12], "at": now, "by": email,
                                              "stage": body.stage, "body": text_}]
    row.stage = body.stage
    if body.stage == "resolved":
        row.resolved_at = now
        row.next_update_at = ""
    else:
        row.next_update_at = _when(body.nextUpdateAt, "Next update")
    row.rev = (row.rev or 1) + 1
    row.updated_by, row.updated_at = email, now
    fixed: list[str] = []
    if body.stage == "resolved":
        fixed = _fixed_bells(db, row, text_, email)
    else:
        _refresh_bells(db, row)
    db.commit()
    _after_change(db, row, user, tasks, fixed=fixed)
    return read_status(user=user, db=db)


@router.delete("/{iid}")
def remove(iid: str, user: dict = Depends(_inside), db: Session = Depends(get_db)):
    row = _get_for(db, iid, user, lock=True)
    if not _may_remove(db, user, row, _rank(user, db)):
        raise HTTPException(403, "Only Status Full can remove a post")
    row.removed_at, row.removed_by = _now(), (user["email"] or "").lower()
    db.commit()
    _mirror_later(db)
    return read_status(user=user, db=db)


@router.post("/{iid}/me-too")
def me_too(iid: str, user: dict = Depends(_inside), db: Session = Depends(get_db)):
    row = _get_for(db, iid, user)
    if row.kind != "incident" or row.resolved_at:
        raise HTTPException(409, "This one is not open")
    email = (user["email"] or "").lower()
    have = db.query(models.StatusMeToo).filter(models.StatusMeToo.incident_id == iid,
                                               models.StatusMeToo.email == email).first()
    if have is None:
        db.add(models.StatusMeToo(id=uuid.uuid4().hex, incident_id=iid, email=email, created_at=_now()))
        try:
            db.commit()
        except IntegrityError:
            db.rollback()      # the same press twice at once: one row stands
    return _me_too_out(db, iid, email)


@router.delete("/{iid}/me-too")
def me_too_undo(iid: str, user: dict = Depends(_inside), db: Session = Depends(get_db)):
    _get_for(db, iid, user)
    email = (user["email"] or "").lower()
    db.query(models.StatusMeToo).filter(models.StatusMeToo.incident_id == iid, models.StatusMeToo.email == email,
                                        models.StatusMeToo.notified_at == "").delete(synchronize_session=False)
    db.commit()
    return _me_too_out(db, iid, email)


def _me_too_out(db: Session, iid: str, email: str) -> dict:
    rows = db.query(models.StatusMeToo.email).filter(models.StatusMeToo.incident_id == iid).all()
    return {"id": iid, "meToo": len(rows), "mine": any(e == email for (e,) in rows)}


# ── the "Fixed" bell ─────────────────────────────────────────────────────────

def _fixed_bells(db: Session, row: models.StatusIncident, note: str, poster: str = "") -> list[str]:
    """One bell to each person waiting on it - the Me Too people not told yet
    and, on a place or job post, everyone told about it - ONE bell a person
    even when they are both. The caller commits. The Me Too rows are locked and
    `fixed_told_at` is stamped, so a second resolve racing this one sends
    nothing. Returns the people told about the post (for Teams / email)."""
    who = (db.query(models.StatusMeToo).filter(models.StatusMeToo.incident_id == row.id,
                                               models.StatusMeToo.notified_at == "")
           .with_for_update().all())
    now = _now()
    told = [] if row.fixed_told_at else [e for e in (row.told or []) if e != poster]
    if told:
        row.fixed_told_at = now
    first = (note or "").strip().split("\n")[0][:300] or "It is working again."
    where = _where_words(db, row) if (row.scope or "nexus") != "nexus" else ""
    body = (f"{where}. {first}" if where else first)[:300]
    sent: set = set()
    for m in who:
        m.notified_at = now
        sent.add(m.email)
    for em in sorted(sent | set(told)):
        db.add(models.NexusNotification(
            id=str(uuid.uuid4()), type="status_fixed", recipient=em,
            title=f"Fixed: {row.title}"[:200], body=body, ref_id=f"status:{row.id}", item_name="",
            requested_by="", action=_OPEN_STATUS, actioned=False, read_by="", company="", created_at=now))
    return told


# ── Teams and email: the Down alert to the grant holders, and a place or job
#    post's word to the people affected ─────────────────────────────────────

def grant_holders(db: Session, min_level: str = "editor") -> list[str]:
    """Everyone an Access Group gives the Status grant at `min_level` or above."""
    need = _MODULE_LEVEL_RANK[min_level]
    out: set = set()
    for gid, mods in db.query(models.NexusGroup.id, models.NexusGroup.allowed_modules).all():
        best = 0
        for part in (mods or "").split(","):
            mid, _, level = part.strip().partition(":")
            if mid == MODULE:
                best = max(best, _MODULE_LEVEL_RANK.get(level, _MODULE_LEVEL_RANK["viewer"]))
        if best >= need:
            for (em,) in db.query(models.NexusGroupMember.email).filter(models.NexusGroupMember.group_id == gid).all():
                if em:
                    out.add(em.strip().lower())
    return sorted(out)


def _open_url() -> str:
    try:
        from app_url import app_url
        return f"{app_url().rstrip('/')}/whats-new?tab=status"
    except Exception:
        return ""


def _alert_text(row: models.StatusIncident) -> str:
    last = (row.updates or [])[-1]["body"] if row.updates else ""
    return last or "IT is looking into it."


# (lead word, its color, the line under it) for each kind of message.
_LEADS = {
    "down": ("Down", "#b91c1c", "You get this because you hold the Status grant."),
    "posted": ("Known Issue", "#b45309", "You get this because it affects where you work."),
    "fixed": ("Fixed", "#15803d", "You get this because you were told about it."),
}


def _message_words(db: Session, row: models.StatusIncident, moment: str, note: str = "") -> tuple[str, str, str]:
    lead = _LEADS[moment][0]
    if moment == "posted" and row.kind == "planned":
        lead = "Planned"
    elif moment == "posted" and row.impact == "down":
        lead = "Down"
    where = _where_words(db, row) if (row.scope or "nexus") != "nexus" else ""
    text_ = note or (_alert_text(row) if moment != "fixed" else "It is working again.")
    return lead, where, text_


def teams_html(row: models.StatusIncident, poster: str, moment: str = "down", where: str = "",
               text_: str = "", lead: str = "") -> str:
    import teams_post
    link = _open_url()
    lead = lead or _LEADS[moment][0]
    html = (f"<p><b>{escape(lead)}: {escape(row.title)}</b></p>"
            + (f"<p>{escape(where)}</p>" if where else "")
            + f"<p>{escape(text_ or _alert_text(row))}</p>"
            f"<p>Posted by {escape(poster)} on Status.</p>"
            + (f'<p><a href="{escape(link)}">Open Status in Nexus</a></p>' if link else ""))
    return teams_post.with_signature(html)


def email_html(db: Session, row: models.StatusIncident, poster: str, recipient: str, moment: str = "down",
               where: str = "", text_: str = "", lead: str = "") -> str:
    import email_theme
    th = email_theme.current()
    accent = th.color("#166534")
    font = "Inter, -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif"
    link = _open_url()
    word, color, why = _LEADS[moment]
    lead = lead or word
    button = (f'<tr><td style="padding:20px 28px 24px"><a href="{escape(link)}" style="display:inline-block;background:{accent};'
              f'color:#ffffff;text-decoration:none;font-family:{font};font-size:14px;font-weight:600;padding:10px 18px;'
              f'border-radius:8px">Open Status</a></td></tr>') if link else ""
    where_row = (f'<tr><td style="padding:8px 28px 0;font-family:{font};font-size:14px;font-weight:600;color:#374151">'
                 f'{escape(where)}</td></tr>') if where else ""
    return (
        f'<div style="background:#f6f7f9;padding:24px 12px">'
        f'<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;margin:0 auto;'
        f'background:#ffffff;border:1px solid #e5e7eb;border-radius:12px;overflow:hidden">'
        f'<tr><td style="{th.band()};padding:16px 28px">{th.logo_block(email_theme.logo_for(db, "", recipient))}</td></tr>'
        f'<tr><td style="padding:22px 28px 0;font-family:{font};font-size:22px;line-height:1.3;font-weight:700;color:#111827">'
        f'<span style="color:{color}">{escape(lead)}:</span> {escape(row.title)}</td></tr>'
        f'{where_row}'
        f'<tr><td style="padding:12px 28px 0;font-family:{font};font-size:15px;line-height:1.6;color:#1f2937">'
        f'{escape(text_ or _alert_text(row))}</td></tr>'
        f'<tr><td style="padding:10px 28px 0;font-family:{font};font-size:13px;color:#6b7280">'
        f'Posted by {escape(poster)} on Status. {why}</td></tr>'
        f'{button}'
        f'<tr><td style="padding:0 28px 22px">{th.footer_lines("#9ca3af")}</td></tr>'
        f'</table></div>')


def _name(db: Session, email: str) -> str:
    try:
        r = db.query(models.NexusRole).filter(models.NexusRole.email == email).first()
        return (r.display_name or "").strip() or email if r else email
    except Exception:
        return email


def _send(db: Session, row: models.StatusIncident, poster: str, who: list[str], *, teams: bool, mail: bool,
          moment: str, note: str = "") -> dict:
    """Teams messages as the poster (like any ticket DM - no live sign-in, no
    messages, and one bell to the poster saying so) and themed emails, one
    each. Off the request; a failure on one person never stops the rest."""
    out = {"teams": 0, "email": 0}
    who = [e for e in who if e and e != poster]
    if not who:
        return out
    name = _name(db, poster)
    lead, where, text_ = _message_words(db, row, moment, note)
    queued = []
    if teams:
        try:
            import bff_session
            can_teams = bool(bff_session.graph_token_for_email(db, poster))
        except Exception:
            can_teams = False
        if can_teams:
            html = teams_html(row, name, moment, where, text_, lead)
            for em in who:
                m = models.TicketTeamsMessage(id=str(uuid.uuid4()), ticket_id=f"status:{row.id}", agent_email=poster,
                                              requester_email=em, html=html, created_at=_now(), kind="status")
                db.add(m)
                queued.append(m.id)
            db.commit()
            out["teams"] = len(queued)
        elif moment != "down":
            db.add(models.NexusNotification(
                id=str(uuid.uuid4()), type="status_notice", recipient=poster,
                title=f"Teams Messages Not Sent: {row.title}"[:200],
                body="Nexus could not send them as you - sign in to Nexus again. The bells went out.",
                ref_id=f"status:{row.id}:teams", item_name="", requested_by="", action=_OPEN_STATUS,
                actioned=False, read_by="", company="", created_at=_now()))
            db.commit()
    if mail:
        try:
            import graph_mail
            from announcements_publish import _from_mailbox
            sender = _from_mailbox(db)
            for em in who:
                try:
                    graph_mail.send_mail(from_email=sender, to=[em], cc=None, subject=f"{lead}: {row.title}",
                                         html=email_html(db, row, name, em, moment, where, text_, lead))
                    out["email"] += 1
                except Exception as e:  # noqa: BLE001 - an email never fails a post
                    print(f"[status] email to {em} failed for {row.id}: {e}")
        except Exception as e:  # noqa: BLE001
            print(f"[status] email skipped for {row.id}: {e}")
    if queued:
        from routers.tickets import _deliver_teams_dm
        for mid in queued:
            _deliver_teams_dm(mid)
    return out


def alert_down(db: Session, row: models.StatusIncident, poster: str) -> dict:
    """The Down alert on a Nexus incident: one Teams message and one email to
    each grant holder, once per incident (`alerted_at`). The caller holds the
    row; runs after the response, off the request."""
    if row.alerted_at or row.kind != "incident" or row.impact != "down" or (row.scope or "nexus") != "nexus":
        return {"teams": 0, "email": 0}
    row.alerted_at = _now()
    db.commit()
    return _send(db, row, poster, grant_holders(db), teams=True, mail=True, moment="down")


def tell_affected(db: Session, row: models.StatusIncident, poster: str, who: list[str], moment: str) -> dict:
    """The Teams / email word to the people affected by a place or job post,
    as its `notify` asks (the bells were written in the request)."""
    mode = row.notify or "none"
    if mode not in ("teams", "email") or not who:
        return {"teams": 0, "email": 0}
    note = ""
    if moment == "fixed":
        note = ((row.updates or [])[-1]["body"] if row.updates else "") or "It is working again."
    return _send(db, row, poster, who, teams=mode == "teams", mail=mode == "email", moment=moment, note=note)


def _later(row_id: str, poster: str, told: list, fixed: list) -> None:
    from database import SessionLocal
    db = SessionLocal()
    try:
        row = db.query(models.StatusIncident).filter(models.StatusIncident.id == row_id).with_for_update().first()
        if row is None:
            return
        alert_down(db, row, poster)
        if told:
            tell_affected(db, row, poster, told, "posted")
        if fixed:
            tell_affected(db, row, poster, fixed, "fixed")
    except Exception as e:  # noqa: BLE001 - the post stands whatever the alert does
        print(f"[status] sending failed for {row_id}: {e}")
    finally:
        db.close()


def _after_change(db: Session, row: models.StatusIncident, user: dict, tasks: BackgroundTasks,
                  told: Optional[list] = None, fixed: Optional[list] = None) -> None:
    down = (row.kind == "incident" and row.impact == "down" and not row.alerted_at and not row.resolved_at
            and (row.scope or "nexus") == "nexus")
    talk = (row.notify or "none") in ("teams", "email") and (told or fixed)
    if down or talk:
        tasks.add_task(_later, row.id, (user["email"] or "").lower(), list(told or []), list(fixed or []))
    if (row.scope or "nexus") == "nexus":
        _mirror_later(db)


# ── the copy outside Nexus (Cloudflare, docs/Nexus-Status.md) ────────────────

def mirror_payload(db: Session) -> dict:
    """Headlines only: what is open and coming up - never a person or a count."""
    s = snapshot(db)

    def head(d):
        last = d["updates"][-1]["body"] if d["updates"] else ""
        return {"title": d["title"], "impact": d["impact"], "stage": d["stage"], "modules": d["modules"],
                "startsAt": d["startsAt"], "endsAt": d["endsAt"], "nextUpdateAt": d["nextUpdateAt"],
                "lastUpdate": last[:300]}
    return {"kind": "snapshot", "updatedAt": s["now"], "open": [head(d) for d in s["open"]],
            "planned": [head(d) for d in s["planned"]]}


def mirror_configured() -> bool:
    return bool(os.getenv("NEXUS_STATUS_MIRROR_URL", "").strip() and os.getenv("NEXUS_STATUS_MIRROR_SECRET", "").strip())


def _send_mirror(payload: dict) -> None:
    try:
        import requests
        requests.post(os.environ["NEXUS_STATUS_MIRROR_URL"].strip(), json=payload, timeout=8,
                      headers={"X-Status-Secret": os.environ["NEXUS_STATUS_MIRROR_SECRET"].strip()})
    except Exception as e:  # noqa: BLE001 - the copy is best effort; the next change sends it again
        print(f"[status] mirror failed: {e}")


def _mirror_later(db: Session) -> None:
    """Off the request: one POST of the headlines, in its own thread."""
    if not mirror_configured():
        return
    try:
        payload = mirror_payload(db)
    except Exception as e:  # noqa: BLE001
        print(f"[status] mirror payload failed: {e}")
        return
    threading.Thread(target=_send_mirror, args=(payload,), daemon=True).start()
