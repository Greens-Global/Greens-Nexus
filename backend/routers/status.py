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

def snapshot(db: Session, email: str = "") -> dict:
    now = _now_dt()
    since = _iso(now - timedelta(days=HISTORY_DAYS + 1))
    rows = (_live(db).filter((models.StatusIncident.resolved_at == "") | (models.StatusIncident.resolved_at >= since))
            .order_by(models.StatusIncident.starts_at.desc()).all())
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
    for r in rows:
        ph = _phase(r, now)
        d = _out(r, now, counts, mine)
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
    return {"open": open_, "planned": planned, "recent": recent, "history": _history(rows, now),
            "historyDays": HISTORY_DAYS, "now": _iso(now), "today": now.astimezone(COMPANY_ZONE).date().isoformat()}


@router.get("")
def read_status(user: dict = Depends(_inside), db: Session = Depends(get_db)):
    import_known_issues_once(db)
    rank = _rank(user, db)
    out = snapshot(db, (user["email"] or "").lower())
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


class EditIn(BaseModel):
    rev: int
    title: Optional[str] = None
    impact: Optional[str] = None
    modules: Optional[list[str]] = None
    startsAt: Optional[str] = None
    endsAt: Optional[str] = None
    nextUpdateAt: Optional[str] = None


class UpdateIn(BaseModel):
    rev: int
    stage: str
    body: str
    nextUpdateAt: str = ""


def _window(kind: str, starts: str, ends: str) -> tuple[str, str]:
    if kind != "planned":
        return starts, ""
    if not starts or not ends:
        raise HTTPException(422, "A planned window needs a start and an end")
    if _parse(ends) <= _parse(starts):
        raise HTTPException(422, "The window must end after it starts")
    return starts, ends


@router.post("")
def post(body: PostIn, tasks: BackgroundTasks, user: dict = Depends(can_post), db: Session = Depends(get_db)):
    kind = body.kind if body.kind in KINDS else None
    if kind is None:
        raise HTTPException(422, "Kind is an incident or a planned window")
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
        impact=impact, modules=_clean_modules(body.modules), stage=stage,
        updates=[{"id": uuid.uuid4().hex[:12], "at": now, "by": email, "stage": stage, "body": text_}] if text_ else [],
        next_update_at=_when(body.nextUpdateAt, "Next update"), starts_at=starts, ends_at=ends,
        created_by=email, created_at=now, updated_by=email, updated_at=now, rev=1)
    db.add(row)
    db.commit()
    _after_change(db, row, user, tasks)
    return read_status(user=user, db=db)


@router.patch("/{iid}")
def edit(iid: str, body: EditIn, tasks: BackgroundTasks, user: dict = Depends(can_post), db: Session = Depends(get_db)):
    row = _get(db, iid, lock=True)
    _check_rev(row, body.rev)
    if body.title is not None:
        row.title = _clean_text(body.title, TITLE_MAX, "A title", required=True)
    if body.impact is not None and row.kind == "incident":
        if body.impact not in IMPACTS:
            raise HTTPException(422, "Impact is Info, Slow or Down")
        row.impact = body.impact
    if body.modules is not None:
        row.modules = _clean_modules(body.modules)
    if body.startsAt is not None or body.endsAt is not None:
        starts = _when(body.startsAt, "Start") if body.startsAt is not None else row.starts_at
        ends = _when(body.endsAt, "End") if body.endsAt is not None else row.ends_at
        row.starts_at, row.ends_at = _window(row.kind, starts or row.starts_at, ends)
    if body.nextUpdateAt is not None and not row.resolved_at:
        row.next_update_at = _when(body.nextUpdateAt, "Next update")
    row.rev = (row.rev or 1) + 1
    row.updated_by, row.updated_at = (user["email"] or "").lower(), _now()
    db.commit()
    _after_change(db, row, user, tasks)
    return read_status(user=user, db=db)


@router.post("/{iid}/updates")
def add_update(iid: str, body: UpdateIn, tasks: BackgroundTasks, user: dict = Depends(can_post),
               db: Session = Depends(get_db)):
    row = _get(db, iid, lock=True)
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
    if body.stage == "resolved":
        _fixed_bells(db, row, text_)
    db.commit()
    _after_change(db, row, user, tasks)
    return read_status(user=user, db=db)


@router.delete("/{iid}")
def remove(iid: str, user: dict = Depends(can_remove), db: Session = Depends(get_db)):
    row = _get(db, iid, lock=True)
    row.removed_at, row.removed_by = _now(), (user["email"] or "").lower()
    db.commit()
    _mirror_later(db)
    return read_status(user=user, db=db)


@router.post("/{iid}/me-too")
def me_too(iid: str, user: dict = Depends(_inside), db: Session = Depends(get_db)):
    row = _get(db, iid)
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
    _get(db, iid)
    email = (user["email"] or "").lower()
    db.query(models.StatusMeToo).filter(models.StatusMeToo.incident_id == iid, models.StatusMeToo.email == email,
                                        models.StatusMeToo.notified_at == "").delete(synchronize_session=False)
    db.commit()
    return _me_too_out(db, iid, email)


def _me_too_out(db: Session, iid: str, email: str) -> dict:
    rows = db.query(models.StatusMeToo.email).filter(models.StatusMeToo.incident_id == iid).all()
    return {"id": iid, "meToo": len(rows), "mine": any(e == email for (e,) in rows)}


# ── the "Fixed" bell ─────────────────────────────────────────────────────────

def _fixed_bells(db: Session, row: models.StatusIncident, note: str) -> int:
    """One bell to each Me Too person not told yet; the caller commits. The rows
    are locked, so a second resolve racing this one finds them already stamped."""
    who = (db.query(models.StatusMeToo).filter(models.StatusMeToo.incident_id == row.id,
                                               models.StatusMeToo.notified_at == "")
           .with_for_update().all())
    now = _now()
    first = (note or "").strip().split("\n")[0][:300] or "It is working again."
    for m in who:
        m.notified_at = now
        db.add(models.NexusNotification(
            id=str(uuid.uuid4()), type="status_fixed", recipient=m.email,
            title=f"Fixed: {row.title}"[:200], body=first, ref_id=f"status:{row.id}", item_name="",
            requested_by="", action=json.dumps({"view": "whats-new", "sub": "status"}),
            actioned=False, read_by="", company="", created_at=now))
    return len(who)


# ── the Down alert: one Teams message and one email to the grant holders ─────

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


def teams_html(row: models.StatusIncident, poster: str) -> str:
    import teams_post
    link = _open_url()
    html = (f"<p><b>Down: {escape(row.title)}</b></p><p>{escape(_alert_text(row))}</p>"
            f"<p>Posted by {escape(poster)} on Status.</p>"
            + (f'<p><a href="{escape(link)}">Open Status in Nexus</a></p>' if link else ""))
    return teams_post.with_signature(html)


def email_html(db: Session, row: models.StatusIncident, poster: str, recipient: str) -> str:
    import email_theme
    th = email_theme.current()
    accent = th.color("#166534")
    font = "Inter, -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif"
    link = _open_url()
    button = (f'<tr><td style="padding:20px 28px 24px"><a href="{escape(link)}" style="display:inline-block;background:{accent};'
              f'color:#ffffff;text-decoration:none;font-family:{font};font-size:14px;font-weight:600;padding:10px 18px;'
              f'border-radius:8px">Open Status</a></td></tr>') if link else ""
    return (
        f'<div style="background:#f6f7f9;padding:24px 12px">'
        f'<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;margin:0 auto;'
        f'background:#ffffff;border:1px solid #e5e7eb;border-radius:12px;overflow:hidden">'
        f'<tr><td style="{th.band()};padding:16px 28px">{th.logo_block(email_theme.logo_for(db, "", recipient))}</td></tr>'
        f'<tr><td style="padding:22px 28px 0;font-family:{font};font-size:22px;line-height:1.3;font-weight:700;color:#111827">'
        f'<span style="color:#b91c1c">Down:</span> {escape(row.title)}</td></tr>'
        f'<tr><td style="padding:12px 28px 0;font-family:{font};font-size:15px;line-height:1.6;color:#1f2937">'
        f'{escape(_alert_text(row))}</td></tr>'
        f'<tr><td style="padding:10px 28px 0;font-family:{font};font-size:13px;color:#6b7280">'
        f'Posted by {escape(poster)} on Status. You get this because you hold the Status grant.</td></tr>'
        f'{button}'
        f'<tr><td style="padding:0 28px 22px">{th.footer_lines("#9ca3af")}</td></tr>'
        f'</table></div>')


def _name(db: Session, email: str) -> str:
    try:
        r = db.query(models.NexusRole).filter(models.NexusRole.email == email).first()
        return (r.display_name or "").strip() or email if r else email
    except Exception:
        return email


def alert_down(db: Session, row: models.StatusIncident, poster: str) -> dict:
    """Queue the Teams messages (posted as the person who posted, like any
    ticket DM) and send the emails, once per incident (`alerted_at`). The
    caller holds the row; runs after the response, off the request."""
    out = {"teams": 0, "email": 0}
    if row.alerted_at or row.kind != "incident" or row.impact != "down":
        return out
    row.alerted_at = _now()
    db.commit()
    who = [e for e in grant_holders(db) if e != poster]
    if not who:
        return out
    name = _name(db, poster)
    try:
        import bff_session
        can_teams = bool(bff_session.graph_token_for_email(db, poster))
    except Exception:
        can_teams = False
    queued = []
    if can_teams:
        html = teams_html(row, name)
        for em in who:
            m = models.TicketTeamsMessage(id=str(uuid.uuid4()), ticket_id=f"status:{row.id}", agent_email=poster,
                                          requester_email=em, html=html, created_at=_now(), kind="status")
            db.add(m)
            queued.append(m.id)
        db.commit()
        out["teams"] = len(queued)
    try:
        import graph_mail
        from announcements_publish import _from_mailbox
        sender = _from_mailbox(db)
        for em in who:
            try:
                graph_mail.send_mail(from_email=sender, to=[em], cc=None, subject=f"Down: {row.title}",
                                     html=email_html(db, row, name, em))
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


def _alert_later(row_id: str, poster: str) -> None:
    from database import SessionLocal
    db = SessionLocal()
    try:
        row = db.query(models.StatusIncident).filter(models.StatusIncident.id == row_id).with_for_update().first()
        if row is not None:
            alert_down(db, row, poster)
    except Exception as e:  # noqa: BLE001 - the post stands whatever the alert does
        print(f"[status] alert failed for {row_id}: {e}")
    finally:
        db.close()


def _after_change(db: Session, row: models.StatusIncident, user: dict, tasks: BackgroundTasks) -> None:
    if row.kind == "incident" and row.impact == "down" and not row.alerted_at and not row.resolved_at:
        tasks.add_task(_alert_later, row.id, (user["email"] or "").lower())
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
