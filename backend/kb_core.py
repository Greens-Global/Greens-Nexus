"""Shared Knowledge Base rules (Oct 2026 rebuild): ids, versions, codes,
bells, the activity log, review dates, sign-off and training status. Both
routers, the daily scan and the migration use these so there is one rule
for each thing.
"""
from __future__ import annotations

import hashlib
import json
import re
import uuid
from datetime import datetime, timedelta, timezone

from sqlalchemy import func, or_
from sqlalchemy.orm import Session
from functools import lru_cache
from types import SimpleNamespace

import code_sequence
import kb_audience
import kb_blocks
import models
import request_memo
from notify_company import notification_company

PAGE_TYPES = ("how_to", "sop", "policy", "reference")
PAGE_TYPE_LABEL = {"how_to": "How-To", "sop": "SOP", "policy": "Policy", "reference": "Reference"}
DEPT_ABBR = {
    "Operations": "OPS", "Revenue Management": "RM", "Real Estate Development": "RED",
    "People (HR)": "HR", "People": "HR", "Accounting": "ACC", "IT": "IT",
    "Marketing": "MKT", "Administration": "ADM", "Learning": "LRN",
}
DEFAULT_MAX_TRIES = 3
DEFAULT_PASS_PCT = 80


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


# Which calendar day it is (Oct 29 2026): due dates and overdue counts follow
# the PERSON's own day, so a Pacific employee is not a day overdue after 5 PM
# (the UTC day had flipped). today() is the organization's day, for stamps and
# page review dates; today_for() is one person's. utc_day() is only for the
# once-a-day dedupe keys, which compare against UTC timestamps.
# Policies may be signed through Nexus Sign (Release 3, Oct 29 2026,
# kb_policy_sign.py). False hides the editor option and makes every page sign
# in-page, keeping each page's stored choice.
NEXUS_SIGN_FOR_POLICIES = True

ORG_TZ = "America/Los_Angeles"
_ZONE_TTL_S = 600
_zones: dict[str, tuple[float, str]] = {}


def day_in(tz: str, at: datetime | None = None) -> str:
    """The calendar day in one zone, now or at `at`."""
    from zoneinfo import ZoneInfo
    try:
        zone = ZoneInfo(tz or ORG_TZ)
    except Exception:  # noqa: BLE001 - an unknown zone name reads as the organization's
        zone = ZoneInfo(ORG_TZ)
    return (at or datetime.now(timezone.utc)).astimezone(zone).date().isoformat()


def today() -> str:
    """The organization's calendar day (Pacific)."""
    return day_in(ORG_TZ)


def utc_day() -> str:
    return now()[:10]


def zone_for(db: Session, email: str) -> str:
    """A person's time zone: the one they chose in their task email settings,
    else their company's (an India company is on India time), else Pacific.
    Cached for ten minutes - a compliance list asks once per person."""
    import time
    email = (email or "").lower().strip()
    if not email:
        return ORG_TZ
    hit = _zones.get(email)
    if hit and hit[0] > time.monotonic():
        return hit[1]
    tz = ""
    try:
        # The zone the person set for themselves wins (person_zone.py, 11/13/2026).
        import person_zone
        tz = person_zone.stored(db, email)
        if not tz:
            row = db.query(models.TaskNotifyPref.prefs).filter(models.TaskNotifyPref.email == email).first()
            raw = row[0] if row else None
            if isinstance(raw, str):
                raw = json.loads(raw or "{}")
            tz = str((raw or {}).get("timezone") or "") if isinstance(raw, dict) else ""
        if not tz:
            import auth
            import hr_analytics
            tz = hr_analytics.company_tz(db, auth.company_of(email, db))
    except Exception:  # noqa: BLE001 - a missing zone never stops a page or the daily scan
        tz = ""
    tz = tz or ORG_TZ
    _zones[email] = (time.monotonic() + _ZONE_TTL_S, tz)
    return tz


def today_for(db: Session, email: str) -> str:
    """This person's own calendar day."""
    return day_in(zone_for(db, email)) if email else today()


def new_id(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex[:12]}"


def add_days(iso: str, days: int) -> str:
    try:
        d = datetime.fromisoformat(iso[:10])
    except ValueError:
        return ""
    return (d + timedelta(days=days)).date().isoformat()


def add_months(iso: str, months: int) -> str:
    if not iso:
        return ""
    try:
        y, m, da = (int(x) for x in iso[:10].split("-"))
    except (ValueError, IndexError):
        return ""
    m0 = (m - 1) + (months or 0)
    y += m0 // 12
    m = m0 % 12 + 1
    return f"{y:04d}-{m:02d}-{min(da, 28):02d}"


def days_between(a: str, b: str) -> int:
    """b - a in days (both ISO dates); 0 when either is blank."""
    try:
        return (datetime.fromisoformat(b[:10]) - datetime.fromisoformat(a[:10])).days
    except ValueError:
        return 0


# ----------------------------------------------------------------- versions

def version_str(major: int, minor: int) -> str:
    return f"{int(major or 0)}.{int(minor or 0)}"


def parse_version(s: str) -> tuple[int, int]:
    m = re.match(r"^\s*v?(\d+)(?:\.(\d+))?", s or "")
    if not m:
        return 0, 0
    return int(m.group(1)), int(m.group(2) or 0)


def bump(major: int, minor: int, kind: str) -> tuple[int, int]:
    if kind == "major" or major == 0:
        return (max(major, 0) + 1, 0)
    return (major, minor + 1)


# ----------------------------------------------------------------- codes

def departments_of(d: models.KbDocument) -> list[str]:
    """The departments a page applies to (Neil, 11/02/2026: an SOP "applies
    to which departments... it could be many"). Kept in the original
    comma-separated `departments` column, so nothing migrates; '' = only
    its collection's department, if any."""
    return list(dict.fromkeys(p.strip() for p in (d.departments or "").split(",") if p.strip()))


def set_departments(d: models.KbDocument, names) -> None:
    clean = list(dict.fromkeys(str(n).strip() for n in (names or []) if str(n).strip()))[:12]
    d.departments = ",".join(n.replace(",", " ") for n in clean)[:500]


def _dept_prefix(db: Session, d: models.KbDocument) -> str:
    dept = ""
    if d.collection_id:
        c = db.query(models.KbCollection).filter(models.KbCollection.id == d.collection_id).first()
        while c and not c.department and c.parent_id:
            c = db.query(models.KbCollection).filter(models.KbCollection.id == c.parent_id).first()
        dept = (c.department or "") if c else ""
    if not dept and d.departments:
        parts = [p for p in d.departments.split(",") if p.strip()]
        dept = parts[0].strip() if len(parts) == 1 else ""
    return DEPT_ABBR.get(dept, "COR") if dept else "COR"


def _seed_code(prefix: str):
    def seed(db: Session) -> int:
        best = 0
        for (code,) in db.query(models.KbDocument.doc_code).all():
            if code and code.startswith(prefix + "-"):
                try:
                    best = max(best, int(code.split("-")[1]))
                except (ValueError, IndexError):
                    pass
        return best
    return seed


def assign_code(db: Session, d: models.KbDocument) -> str:
    """OPS-014 style, handed out under the shared counter lock, once."""
    if d.doc_code:
        return d.doc_code
    prefix = _dept_prefix(db, d)
    n = code_sequence.next_number(db, f"kb_code_{prefix}", _seed_code(prefix))
    taken = {c for (c,) in db.query(models.KbDocument.doc_code).filter(models.KbDocument.doc_code != "").all()}
    while f"{prefix}-{n:03d}" in taken:
        n = code_sequence.next_number(db, f"kb_code_{prefix}", _seed_code(prefix))
    d.doc_code = f"{prefix}-{n:03d}"
    return d.doc_code


def assign_course_code(db: Session, c: models.KbCourse) -> str:
    if c.course_code:
        return c.course_code

    def seed(db_: Session) -> int:
        best = 0
        for (code,) in db_.query(models.KbCourse.course_code).all():
            if code and code.startswith("LRN-"):
                try:
                    best = max(best, int(code.split("-")[1]))
                except (ValueError, IndexError):
                    pass
        return best
    n = code_sequence.next_number(db, "kb_code_LRN", seed)
    c.course_code = f"LRN-{n:03d}"
    return c.course_code


def cert_serial(db: Session) -> str:
    year = today()[:4]

    def seed(db_: Session) -> int:
        best = 0
        for (s,) in db_.query(models.KbCertificate.serial).all():
            m = re.match(rf"^CERT-{year}-(\d+)$", s or "")
            if m:
                best = max(best, int(m.group(1)))
        return best
    n = code_sequence.next_number(db, f"kb_cert_{year}", seed)
    return f"CERT-{year}-{n:05d}"


# ----------------------------------------------------------------- bells and log

def notify(db: Session, *, recipient: str, ntype: str, title: str, body: str,
           ref_id: str = "", item_name: str = "", sub: str = "", requested_by: str = "",
           dedupe_today: bool = False, priority: int = 0) -> bool:
    """A bell that opens the page / course it is about. Never one per item
    when `dedupe_today` is on: same type + ref + recipient once a day - an
    OPEN one: a notice settled because its record moved on
    (bell_checks/kb.py) never swallows a new ask about the same record."""
    email = (recipient or "").lower().strip()
    if not email or email == (requested_by or "").lower():
        return False
    if dedupe_today:
        day = utc_day()   # created_at is a UTC timestamp
        dup = db.query(models.NexusNotification).filter(
            models.NexusNotification.type == ntype, models.NexusNotification.recipient == email,
            models.NexusNotification.ref_id == ref_id, models.NexusNotification.created_at >= day,
            or_(models.NexusNotification.actioned.is_(False), models.NexusNotification.actioned.is_(None))).first()
        if dup:
            return False
    action = json.dumps({"view": "sop", "sub": sub, "label": "Open"}) if sub else ""
    db.add(models.NexusNotification(
        id=str(uuid.uuid4()), type=ntype, recipient=email, title=title[:200], body=body[:1000],
        ref_id=ref_id, item_name=(item_name or "")[:200], requested_by=requested_by or "", action=action,
        actioned=False, read_by="", company=notification_company(db, requested_by or email, email),
        created_at=now(), priority=priority))
    return True


def event(db: Session, *, kind: str, actor: str, doc_id: str = "", course_id: str = "",
          note: str = "", version: str = "", actor_name: str = "") -> models.KbEvent:
    e = models.KbEvent(id=new_id("evt"), doc_id=doc_id, course_id=course_id, kind=kind, version=version,
                       actor_email=(actor or "").lower(), actor_name=actor_name or "", note=(note or "")[:1000], created_at=now())
    db.add(e)
    return e


# ----------------------------------------------------------------- review dates

def review_months(db: Session, d: models.KbDocument) -> int:
    if d.review_every_months:
        return int(d.review_every_months)
    if d.collection_id:
        c = db.query(models.KbCollection).filter(models.KbCollection.id == d.collection_id).first()
        if c and c.review_every_months:
            return int(c.review_every_months)
    return 12


def next_review(db: Session, d: models.KbDocument) -> str:
    base = d.verified_at or d.published_at or d.effective_date or ""
    return add_months(base[:10], review_months(db, d)) if base else ""


def review_state(db: Session, d: models.KbDocument) -> dict:
    """{next_review, days_overdue, stale, banner} - stale = past the review
    date; banner = 30+ days past (readers see it)."""
    if d.status != "approved":
        return {"next_review": "", "days_overdue": 0, "stale": False, "banner": False}
    nr = next_review(db, d)
    if not nr:
        return {"next_review": "", "days_overdue": 0, "stale": True, "banner": False}
    over = days_between(nr, today())
    return {"next_review": nr, "days_overdue": max(0, over), "stale": over > 0, "banner": over >= 30}


# ----------------------------------------------------------------- content

def set_content(d: models.KbDocument, blocks: dict) -> None:
    d.blocks = kb_blocks.dumps(blocks)
    d.content_text = kb_blocks.plain_text(blocks)


def content_hash(text: str) -> str:
    return hashlib.sha256((text or "").encode("utf-8")).hexdigest()


def publish(db: Session, d: models.KbDocument, *, blocks: dict, title: str, summary: str,
            change_kind: str, change_note: str, author: str, approved_by: str) -> models.KbPageVersion:
    """Make `blocks` the live page: bump the version, write the version row,
    stamp verified, hand out the code on first publish. The caller commits."""
    major, minor = bump(d.major or 0, d.minor or 0, change_kind)
    d.major, d.minor = major, minor
    d.version = version_str(major, minor)
    d.title = title or d.title
    d.summary = summary if summary is not None else d.summary
    set_content(d, blocks)
    d.status = "approved"
    d.published_at = now()
    d.verified_at = today()
    d.verified_by = approved_by or author
    if not d.effective_date:
        d.effective_date = today()
    d.updated_at = now()
    assign_code(db, d)
    v = models.KbPageVersion(id=new_id("ver"), doc_id=d.id, major=major, minor=minor, version=d.version,
                             title=d.title, summary=d.summary or "", blocks=d.blocks, content_text=d.content_text,
                             change_kind=change_kind, change_note=change_note or "", author_email=(author or "").lower(),
                             approved_by=(approved_by or "").lower(), published_at=d.published_at)
    db.add(v)
    # keep the OLD history list growing too - the old screens' readers of
    # revision_history (nothing is dropped, nothing is reset)
    try:
        hist = json.loads(d.revision_history or "[]")
    except ValueError:
        hist = []
    hist.insert(0, {"version": d.version, "date": today(), "author": author, "notes": f"Published ({change_kind}). {change_note or ''}".strip()})
    d.revision_history = json.dumps(hist)
    return v


# ----------------------------------------------------------------- sign-offs

def policy_audience_emails(db: Session, d: models.KbDocument) -> set[str]:
    """Who must sign: the page's audience, plus everyone on a training plan
    that lists it. The Employee Handbook: the employees it is for."""
    import kb_handbook
    if kb_handbook.is_handbook(d):
        return kb_handbook.signers(db)
    return kb_audience.member_emails(db, kb_audience.loads(d.audience)) | set(_path_signers(db).get(d.id, {}))


def _path_signers(db: Session) -> dict[str, dict[str, str]]:
    """{policy id: {email: the day their path first asked it of them}} over
    every active learning path, read once per request."""
    def load():
        plans = {}
        for plan in db.query(models.KbTrainingPlan).filter(models.KbTrainingPlan.active.is_(True)).all():
            try:
                items = json.loads(plan.items or "[]")
            except ValueError:
                items = []
            ids = [i.get("id") for i in items if isinstance(i, dict) and i.get("kind") == "policy"]
            if ids:
                plans[plan.id] = ids
        out: dict[str, dict[str, str]] = {}
        rows = db.query(models.KbPlanAssignment.plan_id, models.KbPlanAssignment.user_email, models.KbPlanAssignment.created_at).filter(
            models.KbPlanAssignment.plan_id.in_(list(plans))).all() if plans else []
        for pid, email, at in rows:
            for doc_id in plans[pid]:
                mine, e, day = out.setdefault(doc_id, {}), (email or "").lower(), (at or "")[:10]
                mine[e] = min(mine.get(e) or day, day)
        return out
    return request_memo.get(db, "kb.path_signers", load)


def _person_signs(db: Session, email: str) -> dict:
    """What one person has signed and who they are, read once per request:
    the badge and My Work ask signoff_state about every policy page, and each
    page asked the database four questions about the same person."""
    def load():
        S, A = models.KbSignature, models.KbAcknowledgement
        return {"sigs": db.query(S).filter(S.user_email == email).order_by(S.signed_at.desc()).all(),
                "acks": db.query(A).filter(func.lower(A.user_email) == email).all(),
                "emp": db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == email).first()}
    return request_memo.get(db, f"kb.person_signs:{email}", load)


def preload_signs(db: Session, people: list) -> None:
    """Fill `_person_signs` for a list of People rows in two statements."""
    S, A = models.KbSignature, models.KbAcknowledgement
    emps = {(e.work_email or "").lower(): e for e in people if e.work_email}
    got = {e: {"sigs": [], "acks": [], "emp": emp} for e, emp in emps.items()}
    if not got:
        return
    for s in db.query(S).filter(S.user_email.in_(list(got))).order_by(S.signed_at.desc()).all():
        got[s.user_email]["sigs"].append(s)
    for a in db.query(A).filter(func.lower(A.user_email).in_(list(got))).all():
        got[(a.user_email or "").lower()]["acks"].append(a)
    for e, v in got.items():
        request_memo.get(db, f"kb.person_signs:{e}", lambda v=v: v)


def signature_for(db: Session, d: models.KbDocument, email: str):
    """The signature that counts for the CURRENT major version. Until the
    migration has run, an old acknowledgement of the same version string
    counts too, so nobody is asked to sign twice."""
    email = (email or "").lower()
    mine = _person_signs(db, email)
    sig = next((s for s in mine["sigs"] if s.doc_id == d.id and s.major == (d.major or 0)), None)
    if sig:
        return sig
    ack = next((a for a in mine["acks"] if a.doc_id == d.id and a.version == (d.version or "")), None)
    if ack:
        return SimpleNamespace(id=ack.id, signed_at=ack.signed_at or "", version=ack.version or "", major=d.major or 0,
                               user_name=ack.user_name or "", typed_name="", method="legacy")
    return None


def signed_day(db: Session, sig, email: str) -> str:
    """The signer's own calendar day when they signed: kept on the signature
    since 12/31/2026, worked out in their zone for the older ones."""
    if getattr(sig, "signed_on", ""):
        return sig.signed_on
    try:
        at = datetime.fromisoformat((sig.signed_at or "").replace("Z", "+00:00"))
    except ValueError:
        return ""
    if at.tzinfo is None:
        at = at.replace(tzinfo=timezone.utc)
    return day_in(zone_for(db, email), at)


def _major_since(db: Session) -> dict[tuple[str, int], str]:
    """{(page, major): the day its first version came out}, once per request."""
    def load():
        V = models.KbPageVersion
        return {(i, m or 0): (at or "")[:10] for i, m, at in db.query(V.doc_id, V.major, func.min(V.published_at)).filter(V.published_at != "").group_by(V.doc_id, V.major).all()}
    return request_memo.get(db, "kb.major_since", load)


def signature_due(db: Session, d: models.KbDocument, emp: models.NexusEmployee | None) -> str:
    """Due = (published date, or the person's start date if later) + the
    audience's due window (default 14 days). Someone asked only because a
    learning path lists the policy is asked from the day they were put on the
    path: counted from its publish date, they joined already overdue."""
    due_days, asked_from = 14, ""
    try:
        raw = json.loads(d.audience) if d.audience else {}
        due_days = int(raw.get("due_days") or 14)
        asked_from = str(raw.get("asked_from") or "")[:10]
    except (ValueError, TypeError):
        pass
    import kb_handbook
    base = (d.published_at or d.effective_date or today())[:10]
    if kb_handbook.is_handbook(d):
        base = kb_handbook.asked_on(db, d) or base
    else:
        # the day this MAJOR version came out (a small fix started everyone's clock again), the day it
        # went live if it was scheduled, and the day signing was turned on if the page is older than that
        base = max(_major_since(db).get((d.id, d.major or 0)) or base, (getattr(d, "live_from", "") or "")[:10], asked_from)
    if emp and emp.start_date and emp.start_date[:10] > base:
        base = emp.start_date[:10]
    if emp and not kb_handbook.is_handbook(d):
        asked = _path_signers(db).get(d.id, {}).get((emp.work_email or "").lower(), "")
        if asked > base and not kb_audience.matches(emp, kb_audience.loads(d.audience)):
            base = asked
    return add_days(base, due_days)


def is_live(d: models.KbDocument) -> bool:
    """Approved AND past its Goes Live On date (WP 5.8; '' = live at once)."""
    return d.status == "approved" and (not (getattr(d, "live_from", "") or "") or d.live_from <= today())


def signoff_state(db: Session, d: models.KbDocument, email: str, required: bool | None = None) -> dict:
    """{required, signed, signed_at, due, overdue_days, version_signed}.
    `required`: already worked out by a caller that has the audience in hand."""
    email = (email or "").lower()
    if d.status != "approved" or not d.require_ack or not is_live(d):
        return {"required": False, "signed": False, "signed_at": "", "signed_on": "", "due": "", "overdue_days": 0, "version_signed": ""}
    import kb_handbook
    if required is not None:
        pass
    elif kb_handbook.is_handbook(d):
        required = kb_handbook.must_sign(db, email)
    else:
        required = (kb_audience.is_everyone(kb_audience.loads(d.audience)) and bool(email)) or email in policy_audience_emails(db, d)
    sig = signature_for(db, d, email) if email else None
    older = None
    if not sig and email:
        older = next((s for s in _person_signs(db, email)["sigs"] if s.doc_id == d.id), None)
    emp = _person_signs(db, email)["emp"] if email else None
    due = signature_due(db, d, emp) if required else ""
    return {
        "required": required, "signed": bool(sig), "signed_at": sig.signed_at if sig else "", "signed_on": signed_day(db, sig, email) if sig else "",
        "due": due, "overdue_days": max(0, days_between(due, today_for(db, email))) if required and not sig and due else 0,
        "version_signed": (sig.version if sig else (older.version if older else "")),
        "nexus_sign": _envelope_state(db, d, email) if required and not sig else None,
    }


def _envelope_state(db: Session, d: models.KbDocument, email: str):
    """Where the person's Nexus Sign envelope stands (kb_policy_sign.py), or
    None when the page signs in-page."""
    if not (NEXUS_SIGN_FOR_POLICIES and d.signing == "nexus_sign"):
        return None
    import kb_policy_sign
    return kb_policy_sign.state_for(db, d, email)


# ----------------------------------------------------------------- training

def course_settings(c: models.KbCourse) -> dict:
    try:
        q = json.loads(c.quiz or "{}")
    except ValueError:
        q = {}
    return {
        "pass_pct": int(q.get("passPct") or DEFAULT_PASS_PCT),
        "draw": int(q.get("drawCount") or 0),
        "max_tries": int(q.get("maxTries") or DEFAULT_MAX_TRIES),
        "shuffle": q.get("shuffle", True) is not False,
        "questions": [x for x in (q.get("questions") or []) if isinstance(x, dict)],
    }


def lessons_of(c: models.KbCourse) -> list[dict]:
    try:
        return [x for x in json.loads(c.lessons or "[]") if isinstance(x, dict)]
    except ValueError:
        return []


def progress_of(db: Session, c: models.KbCourse, email: str) -> models.KbCourseProgress | None:
    return db.query(models.KbCourseProgress).filter(models.KbCourseProgress.course_id == c.id,
                                                    models.KbCourseProgress.user_email == (email or "").lower()).first()


def expiry_of(db: Session, c: models.KbCourse, prog: models.KbCourseProgress | None) -> str:
    """When a completion stops counting ("" = never)."""
    if not prog or not prog.completed_at or not c.recert_months:
        return ""
    return add_months(prog.completed_at[:10], int(c.recert_months))


@lru_cache(maxsize=256)
def _shape(lessons: str, quiz: str) -> tuple[tuple, bool]:
    """(lesson ids, has a quiz) of a course's stored JSON. A course is 100 KB
    or more and the team report asks about it once per person."""
    probe = SimpleNamespace(lessons=lessons, quiz=quiz)
    return tuple(L.get("_id") for L in lessons_of(probe)), bool(course_settings(probe)["questions"])


def training_status(db: Session, c: models.KbCourse, prog: models.KbCourseProgress | None, due_date: str = "", email: str = "") -> dict:
    """One rule for every screen: {status: Completed|In Progress|Not Started|Expired|Overdue,
    pct, expires, days_overdue}."""
    lessons, quiz = _shape(c.lessons or "", c.quiz or "")
    done = set()
    if prog:
        try:
            done = set(json.loads(prog.lessons_done or "[]"))
        except ValueError:
            done = set()
    total = len(lessons) + (1 if quiz else 0)
    did = len([x for x in lessons if x in done]) + (1 if (prog and prog.passed) else 0)
    pct = int(round(100 * did / total)) if total else (100 if prog and prog.completed_at else 0)
    expires = expiry_of(db, c, prog)
    day = today_for(db, email or (getattr(prog, "user_email", "") if prog else ""))
    if prog and prog.completed_at and (prog.passed or not quiz):
        if expires and expires < day:
            return {"status": "Expired", "pct": 100, "expires": expires, "days_overdue": days_between(expires, day)}
        return {"status": "Completed", "pct": 100, "expires": expires, "days_overdue": 0}
    overdue = days_between(due_date, day) if due_date else 0
    if overdue > 0:
        return {"status": "Overdue", "pct": pct, "expires": "", "days_overdue": overdue}
    return {"status": "In Progress" if (prog and (done or prog.started_at)) else "Not Started", "pct": pct, "expires": "", "days_overdue": 0}


def tries_allowed(c: models.KbCourse, prog: models.KbCourseProgress | None) -> int:
    base = course_settings(c)["max_tries"]
    return base * (1 + (prog.unlock_rounds if prog else 0))


def attempts_used(db: Session, c: models.KbCourse, email: str) -> int:
    """Graded tries on this version, this time round: a renewal starts the
    course over, so tries from before the last certificate do not count (they
    locked a person out of the renewal - 01/01/2027)."""
    A, X = models.KbQuizAttempt, models.KbCertificate
    email = (email or "").lower()
    q = db.query(A).filter(A.course_id == c.id, A.user_email == email, A.status == "graded", A.course_major == (c.major or 0))
    prog = progress_of(db, c, email)
    if prog is not None and not prog.passed:
        last = db.query(func.max(X.issued_at)).filter(X.course_id == c.id, X.user_email == email).scalar()
        if last:
            q = q.filter(A.created_at > last)
    return q.count()


def issue_certificate(db: Session, c: models.KbCourse, prog: models.KbCourseProgress, *, score: int,
                      user_name: str, assignment_id: str = "", legacy: bool = False, issued_at: str = "") -> models.KbCertificate:
    cert = models.KbCertificate(
        id=new_id("cert"), serial=cert_serial(db), course_id=c.id, course_code=c.course_code or "",
        course_title=c.title, course_major=c.major or 0, user_email=prog.user_email.lower(), user_name=user_name or "",
        score=int(score or 0), issued_at=issued_at or now(), expires_at=expiry_of(db, c, prog) or "",
        assignment_id=assignment_id or "", legacy=legacy)
    db.add(cert)
    prog.certificate_id = cert.id
    return cert


def person_name(db: Session, email: str) -> str:
    from kb_access import display_name
    return display_name(db, email)
