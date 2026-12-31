"""Announcements (Essentials, Oct 7) - company / department notices for the
Announcements dashboard tile, with per-person read and acknowledge marks.

Tables: models.Announcement (nexus_announcements) and models.AnnouncementRead
(nexus_announcement_reads). Everyone signed in can list, read and acknowledge;
create / edit / delete and the read-receipt list are administrator-level
(`require_administrator`, the AdminConsole gate).

Who sees what
  - audience 'company'    -> everyone signed in
  - audience 'department' -> people whose nexus_employees.department matches
    (case-insensitive), plus the author, plus administrators (they manage it)
  - audience 'site'       -> people whose allowed work sites
    (routers.hr.allowed_site_ids: work_site_ids, the single work_site_id
    counting as a one-site list) contain the post's `work_site_id`, plus the
    author and administrators. An EMPTY list ("any company site") is NOT a
    member, even inside the author's company and even when the site is their
    company's (Neil, 11/02/2026, Homebase lifts). The site must exist and, for
    a company-walled author, be one a company in their scope uses.
  - Company walls (auth.company_scope): an announcement has no company column,
    so its company is its AUTHOR's (auth.company_of_email_map, the same rule the
    knowledge base and documents use). Walls on -> a scoped caller sees only
    announcements from authors in their own companies; an announcement by an
    untagged author stays org-wide (shared_when_blank). Walls off -> everyone.

Bell notifications
  A new announcement puts one bell notification in front of EACH person in its
  audience (type 'announcement'). The bell's broadcast form (recipient='') is
  manager-only by design, so an employee would never see it - per-person rows
  are the only route to the whole company. Cost: one nexus_notifications row
  per recipient (~180 for a company-wide post), written in the same commit
  when the post is due at create. Reach (Neil, 11/02/2026): a post may carry
  a picture or a file (our private storage), be scheduled (`publish_at`; it
  stays hidden from staff and the bells wait until it is due) and ask for a
  notice beyond the bell (`notify`: quiet / push_teams / email). Bells for a
  scheduled post and every push / Teams / email fan-out are the publish
  pass's job (announcements_publish.run_due, every minute), never a
  request's - `notified_at` is its once-only stamp. `_audience_emails` is
  the ONE audience resolver: the bells, the publish pass and the reads
  route's "not yet acknowledged" list (the audience of a requires_ack post
  minus its acknowledgers, administrators only) all read it.

Body text is PLAIN TEXT with line breaks; the tile renders it pre-wrapped and
React escapes it, so no HTML is accepted or sanitized here.
"""
import re
import uuid
from datetime import date, datetime, timezone

import form_audience

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import case, func
from sqlalchemy.orm import Session

import auth
from auth import get_current_user, require_administrator
from database import get_db
from models import (Announcement, AnnouncementRead, HrCompanyWorkSite, HrWorkSite, NexusEmployee, NexusNotification,
                    NexusRole)
from routers.hr import allowed_site_ids
from routers.items import _validate_photo_url

router = APIRouter(prefix="", tags=["Announcements"])

TITLE_MAX = 200
BODY_MAX = 20000
LIST_LIMIT = 50
AUDIENCES = ("company", "department", "site")
NOTIFY_MODES = ("quiet", "push_teams", "email")
FILE_NAME_MAX = 200
ACK_NAMES = 2        # "Acknowledged by Ana Diaz, Bob Lee and 3 more"
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


# ── Helpers ──────────────────────────────────────────────────────────────────

def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _today() -> str:
    return date.today().isoformat()


def _person_name(e) -> str:
    """Same rule as routers.myhr._person_name: Teams displayName, then
    first+last, then the email."""
    return (e.display_name or "").strip() or f"{e.first_name or ''} {e.last_name or ''}".strip() or (e.work_email or "")


def _fallback_name(email: str) -> str:
    local = (email or "").split("@", 1)[0]
    return " ".join(p.capitalize() for p in local.replace("_", ".").split(".") if p) or (email or "")


def _people(db: Session) -> dict:
    """{email(lower) -> {name, department, company, status, external, sites}}
    for every employee with a work email - one query serves names,
    departments, walls, work sites and the notification audience."""
    out = {}
    for e in db.query(NexusEmployee).filter(NexusEmployee.work_email != "").all():
        em = (e.work_email or "").lower()
        if not em:
            continue
        out[em] = {
            "name": _person_name(e),
            "department": (e.department or "").strip(),
            "company": (e.company or "").strip(),
            "status": (e.status or "active"),
            "external": (e.identity_type or "") in ("guest", "external"),
            "sites": allowed_site_ids(e),       # [] = any company site = member of no site post
        }
    return out


def _name_of(people: dict, db: Session, email: str) -> str:
    em = (email or "").lower()
    if em in people and people[em]["name"]:
        return people[em]["name"]
    role = db.query(NexusRole).filter(NexusRole.email == em).first() if em else None
    if role and role.display_name:
        return role.display_name
    return _fallback_name(em)


def _is_pinned(a: Announcement, today: str) -> bool:
    return bool(a.pinned_until) and a.pinned_until >= today


def _published(a: Announcement) -> bool:
    """The publish pass stamped this post. A 'failed:<iso>' stamp (the pass
    gave up on it) is NOT published - the administrator may move its time."""
    stamp = (a.notified_at or "").strip()
    return bool(stamp) and not stamp.startswith("failed:")


def _failed(a: Announcement) -> bool:
    return (a.notified_at or "").startswith("failed:")


def _is_scheduled(a: Announcement, now: str) -> bool:
    """Not yet published: a publish time still ahead and no publish stamp
    (compared as datetimes, see announcements_publish.parse_when). A post the
    publish pass gave up on is unpublished too - staff never see it until an
    administrator gives it a new time and it goes out."""
    import announcements_publish as pub
    if _published(a):
        return False
    if _failed(a):
        return True
    when = pub.parse_when(a.publish_at or "")
    if when is None:
        return False
    ref = pub.parse_when(now) or datetime.now(timezone.utc)
    return when > ref


def _can_see(a: Announcement, *, email: str, department: str, is_admin: bool, now: str = "", sites=()) -> bool:
    if _is_scheduled(a, now or _now()) and not is_admin:
        return False
    if is_admin or (a.author_email or "").lower() == email:
        return True
    # The one audience rule, shared with Forms (form_audience.in_audience): a
    # department matches by name, a work site by membership (an empty site
    # list - "any company site" - is never a member). Company walls are the
    # caller's business (list_announcements), so the company part is not asked.
    return form_audience.in_audience({"department": department, "sites": list(sites or ())},
                                     audience=a.audience or "company", department=a.department or "",
                                     work_site_id=(a.work_site_id or "").strip())


def _site_names(db: Session, rows) -> dict:
    """{work site id -> name} for the sites the given posts name."""
    ids = {(a.work_site_id or "").strip() for a in rows
           if (a.audience or "") == "site" and (a.work_site_id or "").strip()}
    if not ids:
        return {}
    return {s.id: s.name or "" for s in db.query(HrWorkSite).filter(HrWorkSite.id.in_(list(ids))).all()}


def _serialize(a: Announcement, *, people: dict, db: Session, mark=None, counts=None, today: str = "",
               ack_names=None, site_names=None) -> dict:
    today = today or _today()
    site_id = (a.work_site_id or "").strip() if (a.audience or "") == "site" else ""
    if site_id and site_names is None:
        site_names = _site_names(db, [a])
    out = {
        "id": a.id,
        "title": a.title or "",
        "body": a.body or "",
        "author_email": a.author_email or "",
        "author_name": _name_of(people, db, a.author_email),
        "audience": a.audience or "company",
        "department": a.department or "",
        "workSiteId": site_id,
        "workSiteName": (site_names or {}).get(site_id, "") if site_id else "",
        "pinned_until": a.pinned_until or "",
        "pinned": _is_pinned(a, today),
        "requires_ack": bool(a.requires_ack),
        "created_at": a.created_at or "",
        "updated_at": a.updated_at or "",
        "read_at": (mark.read_at if mark else "") or "",
        "acknowledged_at": (mark.acknowledged_at if mark else "") or "",
        "image_url": a.image_url or "",
        "file_url": a.file_url or "",
        "file_name": a.file_name or "",
        "publish_at": a.publish_at or "",
        "notify": a.notify or "quiet",
        "notified_at": a.notified_at or "",
        "scheduled": _is_scheduled(a, _now()),
        "failed": _failed(a),      # the publish pass gave up: give it a new time to retry
        # The date the list shows and sorts by: when it was (or will be)
        # published, else when it was written - a post scheduled a week ahead
        # must not surface buried under the posts written after it.
        "shown_at": a.publish_at or a.created_at or "",
    }
    if counts is not None:
        out["read_count"], out["ack_count"] = counts
        out["ack_names"] = list(ack_names or [])
    return out


def _live(db: Session, announcement_id: str) -> Announcement:
    row = db.query(Announcement).filter(Announcement.id == announcement_id).first()
    if not row or (row.deleted_at or ""):
        raise HTTPException(status_code=404, detail="Announcement not found")
    return row


def _author_company(people: dict, email: str) -> str:
    return people.get((email or "").lower(), {}).get("company", "")


def _assert_wall(a: Announcement, people: dict, user: dict, db: Session) -> None:
    """404 (never 403) when the caller's company wall does not admit this
    announcement - an untagged author's post is shared org-wide."""
    auth.assert_company(_author_company(people, a.author_email), user, db, shared_when_blank=True)


# ── Validation ───────────────────────────────────────────────────────────────

def _bad(msg: str):
    return HTTPException(status_code=422, detail=msg)


def _text(body: dict, key: str) -> str:
    v = body.get(key, "")
    if v is None:
        return ""
    if not isinstance(v, str):
        raise _bad(f"{key} must be text.")
    return v


def _assert_site(db: Session | None, user: dict | None, site_id: str) -> None:
    """A site post's site must exist and, for a company-walled author, be a
    site one of THEIR companies uses (the hr_company_work_sites links). Walls
    off or a Global Admin: every company is theirs."""
    if db is None:
        return
    if not db.query(HrWorkSite).filter(HrWorkSite.id == site_id).first():
        raise _bad("That work site does not exist.")
    scope = auth.company_scope(user, db) if user is not None else None
    if scope is None:
        return
    companies = {ln.company_id for ln in db.query(HrCompanyWorkSite).filter(HrCompanyWorkSite.site_id == site_id).all()}
    if not (companies & scope):
        raise _bad("That work site is not one of your companies' sites.")


def _validate(body: dict, current: Announcement | None = None, *, db: Session | None = None,
              user: dict | None = None) -> dict:
    """The writable fields, checked. On a PATCH only the keys present are
    returned, so a partial update never blanks the rest. `db` and `user`
    check a site post's site against the author's companies."""
    if not isinstance(body, dict):
        raise _bad("Expected a JSON object.")
    patch = current is not None
    out = {}

    if not patch or "title" in body:
        title = _text(body, "title").strip()
        if not title:
            raise _bad("Title is required.")
        if len(title) > TITLE_MAX:
            raise _bad(f"Title must be {TITLE_MAX} characters or fewer.")
        out["title"] = title

    if not patch or "body" in body:
        text = _text(body, "body").replace("\r\n", "\n").strip()
        if not text:
            raise _bad("Body is required.")
        if len(text) > BODY_MAX:
            raise _bad(f"Body must be {BODY_MAX} characters or fewer.")
        out["body"] = text

    if not patch or "audience" in body or "department" in body or "work_site_id" in body:
        audience = (_text(body, "audience") or (current.audience if current else "") or "company").strip().lower()
        if audience not in AUDIENCES:
            raise _bad("Audience must be 'company', 'department' or 'site'.")
        if "department" in body:
            department = _text(body, "department").strip()
        else:
            department = (current.department if current else "") or ""
        if audience == "department" and not department:
            raise _bad("Department is required for a department announcement.")
        if len(department) > 120:
            raise _bad("Department must be 120 characters or fewer.")
        if "work_site_id" in body:
            site_id = _text(body, "work_site_id").strip()
        else:
            site_id = (current.work_site_id if current else "") or ""
        if audience == "site":
            if not site_id:
                raise _bad("Work site is required for a work-site announcement.")
            _assert_site(db, user, site_id)
        out["audience"] = audience
        out["department"] = department if audience == "department" else ""
        out["work_site_id"] = site_id if audience == "site" else ""

    if "pinned_until" in body:
        pinned = _text(body, "pinned_until").strip()
        if pinned:
            if not _DATE_RE.match(pinned):
                raise _bad("Pinned until must be a date (YYYY-MM-DD).")
            try:
                date.fromisoformat(pinned)
            except ValueError:
                raise _bad("Pinned until is not a real date.")
        out["pinned_until"] = pinned
    elif not patch:
        out["pinned_until"] = ""

    if "requires_ack" in body:
        v = body.get("requires_ack")
        if isinstance(v, str):
            word = v.strip().lower()
            if word in ("1", "true", "yes", "on"):
                v = True
            elif word in ("0", "false", "no", "off", ""):
                v = False
        if not isinstance(v, (bool, int)):
            raise _bad("Requires acknowledgement must be true or false.")
        out["requires_ack"] = bool(v)
    elif not patch:
        out["requires_ack"] = False

    # Reach (11/02/2026): a picture, a file, publish later, the notify choice.
    for key in ("image_url", "file_url"):
        if key in body:
            url = _text(body, key).strip()
            if url.startswith("data:"):
                raise _bad("Upload the file first; an inline data URL is not accepted.")
            _validate_photo_url(url, "Image" if key == "image_url" else "File")   # 400 outside our storage
            out[key] = url
        elif not patch:
            out[key] = ""
    if "file_name" in body:
        name = _text(body, "file_name").strip()
        if len(name) > FILE_NAME_MAX:
            raise _bad(f"File name must be {FILE_NAME_MAX} characters or fewer.")
        out["file_name"] = name
    elif not patch:
        out["file_name"] = ""
    if "publish_at" in body:
        when = _text(body, "publish_at").strip()
        if when:
            try:
                dt = datetime.fromisoformat(when.replace("Z", "+00:00"))
            except ValueError:
                raise _bad("Publish time must be a date and time.")
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            when = dt.astimezone(timezone.utc).isoformat()
        if patch and _published(current) and when != (current.publish_at or ""):
            raise _bad("This announcement is already published; its publish time cannot change.")
        if patch and when and not (current.publish_at or "").strip():
            # An immediate post's bells went out at create (the publish pass
            # may not have stamped it yet): it cannot be pulled back into the
            # future, that would hide a post people were already told about.
            import announcements_publish as pub
            if pub.parse_when(when) > datetime.now(timezone.utc):
                raise HTTPException(status_code=400, detail="This post is already published")
        if patch and when != (current.publish_at or "") and (current.notified_at or "").startswith("failed:"):
            # A failed publish, given a new time: let the pass try again.
            import announcements_publish as pub
            pub.reset_attempts(current.id)
            out["notified_at"] = ""
        out["publish_at"] = when
    elif not patch:
        out["publish_at"] = ""
    if "notify" in body:
        mode = _text(body, "notify").strip().lower() or "quiet"
        if mode not in NOTIFY_MODES:
            raise _bad("Notify must be 'quiet', 'push_teams' or 'email'.")
        out["notify"] = mode
    elif not patch:
        out["notify"] = "quiet"

    return out


# ── Notifications ────────────────────────────────────────────────────────────

def _audience_emails(a: Announcement, people: dict, author_scope) -> list[str]:
    """Who a new announcement is for: active internal employees with a work
    email, narrowed to the department for a department post, to the site's
    people for a site post (their allowed work sites hold the site; an empty
    list - "any company site" - is never a member, Neil 11/02/2026) and to
    the author's company wall when the walls are on. The author is skipped.
    THE audience resolver: the bells, the publish pass and the not-yet-
    acknowledged list all read it."""
    author = (a.author_email or "").lower()
    audience = a.audience or "company"
    dept = (a.department or "").strip().lower()
    site_id = (a.work_site_id or "").strip()
    out = []
    for em, p in people.items():
        if em == author or not form_audience.eligible(p):
            continue
        if not form_audience.in_audience(p, audience=audience, department=dept, work_site_id=site_id):
            continue
        if author_scope is not None and not auth.company_ok(p["company"], author_scope, shared_when_blank=True):
            continue
        out.append(em)
    return out


def _notify_audience(db: Session, a: Announcement, people: dict, author_scope, author_name: str,
                     recipients: list[str] | None = None) -> int:
    """One bell notification per person in the audience (see module docstring
    for why not a broadcast row). Returns how many were written. The publish
    pass passes the `recipients` still missing a bell."""
    if recipients is None:
        recipients = _audience_emails(a, people, author_scope)
    now = _now()
    title = f"Announcement: {a.title}"
    body = (a.body or "")[:280] + ("..." if len(a.body or "") > 280 else "")
    if author_name:
        body = f"{author_name}: {body}"
    for em in recipients:
        db.add(NexusNotification(
            id=str(uuid.uuid4()),
            type="announcement",
            recipient=em,
            title=title,
            body=body,
            ref_id=a.id,
            item_name="",
            requested_by=a.author_email or "",
            # "Push + Teams": the author asked for the phone push (push.py
            # pushes only priority bells otherwise - Neil, 12/31/2026).
            action='{"push": true}' if (a.notify or "").strip().lower() == "push_teams" else "",
            actioned=False,
            read_by="",
            company=people.get(em, {}).get("company", ""),
            created_at=now,
        ))
    # Bell only: push / Teams / email are the publish pass's (announcements_publish).
    return len(recipients)


# ── Endpoints ────────────────────────────────────────────────────────────────

@router.get("/announcements")
def list_announcements(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Announcements the caller can see (company-wide + their department),
    pinned first, then newest first, each with the caller's read / acknowledged
    state. Administrators also get read / acknowledge counts."""
    email = (user.get("email") or "").lower()
    is_admin = int(user.get("level") or 0) >= 4
    people = _people(db)
    department = people.get(email, {}).get("department", "")
    sites = people.get(email, {}).get("sites", [])
    scope = auth.company_scope(user, db)
    today = _today()
    now = _now()

    rows = (db.query(Announcement)
            .filter(Announcement.deleted_at == "")
            .order_by(Announcement.created_at.desc())
            .all())
    rows = [a for a in rows if _can_see(a, email=email, department=department, is_admin=is_admin, now=now, sites=sites)]
    if scope is not None:
        rows = [a for a in rows
                if auth.company_ok(_author_company(people, a.author_email), scope, shared_when_blank=True)]
    # Stable: pinned block first, each block newest first by the date shown
    # (publish_at when scheduled or published later, else created_at).
    rows.sort(key=lambda a: a.publish_at or a.created_at or "", reverse=True)
    rows.sort(key=lambda a: 0 if _is_pinned(a, today) else 1)
    rows = rows[:LIST_LIMIT]
    ids = [a.id for a in rows]
    if not ids:
        return []
    site_names = _site_names(db, rows)

    marks = {m.announcement_id: m for m in
             db.query(AnnouncementRead)
               .filter(AnnouncementRead.announcement_id.in_(ids), AnnouncementRead.email == email).all()}
    counts = None
    ack_names = {}
    if is_admin:
        counts = {}
        for aid, reads, acks in (
            db.query(AnnouncementRead.announcement_id,
                     func.sum(case((AnnouncementRead.read_at != "", 1), else_=0)),
                     func.sum(case((AnnouncementRead.acknowledged_at != "", 1), else_=0)))
              .filter(AnnouncementRead.announcement_id.in_(ids))
              .group_by(AnnouncementRead.announcement_id).all()):
            counts[aid] = (int(reads or 0), int(acks or 0))
        # The first acknowledgers' names, in the order they acknowledged.
        for m in (db.query(AnnouncementRead)
                    .filter(AnnouncementRead.announcement_id.in_(ids), AnnouncementRead.acknowledged_at != "")
                    .order_by(AnnouncementRead.acknowledged_at.asc()).all()):
            names = ack_names.setdefault(m.announcement_id, [])
            if len(names) < ACK_NAMES:
                names.append(_name_of(people, db, m.email))
    return [_serialize(a, people=people, db=db, mark=marks.get(a.id),
                       counts=(counts.get(a.id, (0, 0)) if counts is not None else None), today=today,
                       ack_names=ack_names.get(a.id), site_names=site_names)
            for a in rows]


@router.post("/announcements", status_code=201)
def create_announcement(body: dict, user: dict = Depends(require_administrator), db: Session = Depends(get_db)):
    fields = _validate(body, db=db, user=user)
    now = _now()
    a = Announcement(id=str(uuid.uuid4()), author_email=(user.get("email") or "").lower(),
                     created_at=now, updated_at=now, deleted_at="", **fields)
    db.add(a)
    people = _people(db)
    author_name = _name_of(people, db, a.author_email)
    import announcements_publish as pub
    if pub.is_due(a, now):
        # Due now: the bells are instant, as before. The push / Teams / email
        # fan-out (and the notified_at stamp) is the publish pass's, within
        # the minute - never in a request. A scheduled post waits for the pass.
        _notify_audience(db, a, people, auth.company_scope(user, db), author_name)
    db.commit()
    db.refresh(a)
    return _serialize(a, people=people, db=db, counts=(0, 0))


@router.patch("/announcements/{announcement_id}")
def update_announcement(announcement_id: str, body: dict, user: dict = Depends(require_administrator), db: Session = Depends(get_db)):
    a = _live(db, announcement_id)
    people = _people(db)
    _assert_wall(a, people, user, db)
    fields = _validate(body, current=a, db=db, user=user)
    for k, v in fields.items():
        setattr(a, k, v)
    a.updated_at = _now()
    db.commit()
    db.refresh(a)
    email = (user.get("email") or "").lower()
    mark = (db.query(AnnouncementRead)
              .filter(AnnouncementRead.announcement_id == a.id, AnnouncementRead.email == email).first())
    return _serialize(a, people=people, db=db, mark=mark, counts=_counts_for(db, a.id))


def _counts_for(db: Session, announcement_id: str) -> tuple[int, int]:
    marks = db.query(AnnouncementRead).filter(AnnouncementRead.announcement_id == announcement_id).all()
    return (sum(1 for m in marks if m.read_at), sum(1 for m in marks if m.acknowledged_at))


@router.delete("/announcements/{announcement_id}")
def delete_announcement(announcement_id: str, user: dict = Depends(require_administrator), db: Session = Depends(get_db)):
    """Soft delete: the row and its read marks stay; the list hides it."""
    a = _live(db, announcement_id)
    _assert_wall(a, _people(db), user, db)
    a.deleted_at = _now()
    a.updated_at = a.deleted_at
    db.commit()
    return {"ok": True, "id": a.id, "deleted_at": a.deleted_at}


def _upsert_mark(db: Session, a: Announcement, email: str, *, ack: bool) -> AnnouncementRead:
    now = _now()
    mark = (db.query(AnnouncementRead)
              .filter(AnnouncementRead.announcement_id == a.id, AnnouncementRead.email == email).first())
    if not mark:
        mark = AnnouncementRead(id=str(uuid.uuid4()), announcement_id=a.id, email=email, read_at=now, acknowledged_at="")
        db.add(mark)
    if not mark.read_at:
        mark.read_at = now
    if ack and not mark.acknowledged_at:
        mark.acknowledged_at = now
    db.commit()
    db.refresh(mark)
    return mark


def _assert_published(a: Announcement, user: dict) -> None:
    """A scheduled post is nobody's to read or acknowledge but an administrator's."""
    if _is_scheduled(a, _now()) and int(user.get("level") or 0) < 4:
        raise HTTPException(status_code=404, detail="Announcement not found")


@router.post("/announcements/{announcement_id}/read")
def mark_announcement_read(announcement_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    a = _live(db, announcement_id)
    _assert_published(a, user)
    people = _people(db)
    _assert_wall(a, people, user, db)
    mark = _upsert_mark(db, a, (user.get("email") or "").lower(), ack=False)
    return {"id": a.id, "read_at": mark.read_at, "acknowledged_at": mark.acknowledged_at or ""}


@router.post("/announcements/{announcement_id}/ack")
def acknowledge_announcement(announcement_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Acknowledge (also marks read). Allowed whether or not the announcement
    asks for it - an extra acknowledgement is harmless."""
    a = _live(db, announcement_id)
    _assert_published(a, user)
    people = _people(db)
    _assert_wall(a, people, user, db)
    mark = _upsert_mark(db, a, (user.get("email") or "").lower(), ack=True)
    return {"id": a.id, "read_at": mark.read_at, "acknowledged_at": mark.acknowledged_at}


@router.get("/announcements/{announcement_id}/reads")
def announcement_reads(announcement_id: str, user: dict = Depends(require_administrator), db: Session = Depends(get_db)):
    """Who has read / acknowledged one announcement (administrators only):
    `reads` acknowledged first, then most recent read first; for a post that
    requires acknowledgment also `notAcknowledged` - its audience
    (`_audience_emails`, the author's reach) minus the acknowledgers, by name
    (Neil, 11/02/2026)."""
    a = _live(db, announcement_id)
    people = _people(db)
    _assert_wall(a, people, user, db)
    marks = (db.query(AnnouncementRead)
               .filter(AnnouncementRead.announcement_id == a.id, AnnouncementRead.read_at != "").all())
    out = [{"email": m.email, "name": _name_of(people, db, m.email),
            "read_at": m.read_at or "", "acknowledged_at": m.acknowledged_at or ""} for m in marks]
    out.sort(key=lambda r: r["read_at"], reverse=True)
    out.sort(key=lambda r: 0 if r["acknowledged_at"] else 1)
    result = {"reads": out}
    if a.requires_ack:
        import announcements_publish as pub
        acked = {(m.email or "").lower() for m in marks if m.acknowledged_at}
        pending = [{"email": em, "name": _name_of(people, db, em)}
                   for em in _audience_emails(a, people, pub._scope_for(db, a.author_email or ""))
                   if em not in acked]
        pending.sort(key=lambda r: (r["name"].lower(), r["email"]))
        result["notAcknowledged"] = pending
    return result
