"""Knowledge Base API (Oct 2026 rebuild): the Library, writing and
publishing, sign-offs, Start as Task, import, Ask Nexus, Manage > Health.
Training is routers/kb_training.py. Rules live in kb_core / kb_access.

Every route is behind the company wall and the draft rule (kb_access). A
page open writes one view row and nothing else. Reminders are the daily
scan's job (kb_daily), never a GET's.
"""
from __future__ import annotations

import json
import re
from typing import Optional

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query
from fastapi.responses import HTMLResponse
from pydantic import BaseModel
from sqlalchemy import func
from sqlalchemy.orm import Session

import auth
import bell_settle
import kb_access
import kb_ai
import kb_audience
import kb_blocks
import kb_core
import kb_filer
import kb_graph
import kb_handbook
import kb_handbook_changes
import kb_media
import kb_search
import models
import person_zone
import request_memo
from auth import get_current_user
from bell_checks import kb as kb_bells
from database import SessionLocal, get_db
from kb_access import require_author, require_keeper, require_manage

router = APIRouter(prefix="/kb", tags=["Knowledge Base"], dependencies=[Depends(get_current_user)])

PAGE_TYPES = kb_core.PAGE_TYPES

# Policies signed through Nexus Sign: the switch is kb_core.NEXUS_SIGN_FOR_POLICIES
# (kb_policy_sign.py sends the envelopes). Off = every page signs in-page and
# the stored `signing` choice is kept untouched.
def _signing(d) -> str:
    """How people sign this page today."""
    if kb_core.NEXUS_SIGN_FOR_POLICIES and d.signing == "nexus_sign":
        return "nexus_sign"
    return "in_page"
_IMG_MARK = re.compile(r"\[\[IMG(\d+)\]\]")


# ----------------------------------------------------------------- payloads

class PageCreate(BaseModel):
    title: str
    page_type: str = "how_to"
    collection_id: str = ""
    summary: str = ""
    blocks: Optional[dict] = None
    tags: Optional[list] = None
    reviewer_email: str = ""
    departments: Optional[list] = None   # Applies To (Neil, 11/02/2026): many departments; None = the collection's
    template: str = ""          # blank | how_to | sop | policy | reference
    original_content: str = ""  # the raw import text, kept forever
    original_title: str = ""


class PageUpdate(BaseModel):
    """Partial: only the fields sent change. `rev` = the updated_at the
    screen read; a stale one is a 409, never an overwrite."""
    rev: Optional[str] = None
    title: Optional[str] = None
    summary: Optional[str] = None
    blocks: Optional[dict] = None
    page_type: Optional[str] = None
    collection_id: Optional[str] = None
    tags: Optional[list] = None
    departments: Optional[list] = None   # Applies To: [] = only its collection's department
    owner_email: Optional[str] = None
    reviewer_email: Optional[str] = None
    review_every_months: Optional[int] = None
    require_ack: Optional[bool] = None
    audience: Optional[dict] = None
    signing: Optional[str] = None
    readers: Optional[dict] = None       # WP 5.3: {} = everyone in the company
    live_from: Optional[str] = None      # WP 5.8: YYYY-MM-DD in the future, or '' = live once approved
    related_ids: Optional[list] = None
    effective_date: Optional[str] = None


class RevisionUpdate(BaseModel):
    rev: Optional[str] = None
    title: Optional[str] = None
    summary: Optional[str] = None
    blocks: Optional[dict] = None
    change_kind: Optional[str] = None
    change_note: Optional[str] = None
    reviewer_email: Optional[str] = None


class ReviewIn(BaseModel):
    decision: str            # approve | request_changes
    note: str = ""
    rev: Optional[str] = None   # updated_at of what the reviewer read: nobody approves words that changed since


class SubmitIn(BaseModel):
    reviewer_email: Optional[str] = None   # "" = nobody named (the collection's owner reviews); not sent = as it was
    change_kind: str = ""
    change_note: str = ""


class CommentIn(BaseModel):
    text: str
    mentions: list = []    # WP 5.9: emails the writer @mentioned


class FlagIn(BaseModel):
    text: str


class ResolveIn(BaseModel):
    resolution: str = ""


class SignIn(BaseModel):
    typed_name: str
    time_zone: str = ""       # the signer's device: their own date goes on the signature
    version: str = ""         # the version they read


class HandbookLoad(BaseModel):
    title: str = "Employee Handbook"
    summary: str = ""
    blocks: dict


class FeedbackIn(BaseModel):
    helpful: bool


class CollectionIn(BaseModel):
    name: Optional[str] = None
    parent_id: Optional[str] = None
    department: Optional[str] = None
    description: Optional[str] = None
    owner_email: Optional[str] = None
    review_every_months: Optional[int] = None
    reading_order: Optional[list] = None
    sort_order: Optional[int] = None
    active: Optional[bool] = None


class StartTaskIn(BaseModel):
    title: str = ""
    assignee_email: str = ""
    due_on: str = ""
    priority: str = "medium"
    project_id: str = ""
    note: str = ""
    recurrence: Optional[dict] = None


class AskIn(BaseModel):
    question: str


class ImportIn(BaseModel):
    text: str
    title: str = ""
    source_name: str = ""
    images: Optional[dict] = None    # {"1": "data:image/png;base64,..."}
    page_type: str = ""


class SuggestIn(BaseModel):
    instruction: str
    blocks: Optional[dict] = None


class TranslateIn(BaseModel):
    lang: str


class RequestIn(BaseModel):
    query: str
    note: str = ""
    collection_id: str = ""


class MediaIn(BaseModel):
    data: str
    folder: str = "pages"


class TagIn(BaseModel):
    name: str


class NudgeIn(BaseModel):
    emails: Optional[list] = None


# ----------------------------------------------------------------- helpers

def _clean_blocks(blocks, styled: bool = False) -> dict:
    return kb_blocks.sanitize(blocks, image_ok=kb_media.is_storage_url, styled=styled)


def _name(db: Session, email: str) -> str:
    return kb_access.display_name(db, email)


def _audience_out(d: models.KbDocument) -> dict:
    """The audience with its signing window: the matcher's shape drops the
    window, and the editor then saved 14 days over whatever was set."""
    if not d.audience:
        return {"everyone": True, "due_days": 14}
    try:
        days = int(json.loads(d.audience).get("due_days") or 14)
    except (ValueError, TypeError, AttributeError):
        days = 14
    return {**kb_audience.loads(d.audience), "due_days": days}


def _store_audience(d: models.KbDocument, body: Optional[dict], asked_from: str = "") -> None:
    """`asked_from`: the day signing was turned on for a page already out."""
    try:
        was = json.loads(d.audience) if d.audience else {}
    except ValueError:
        was = {}
    a = kb_audience.loads(body if body is not None else (was or {"everyone": True}))
    a["due_days"] = int(((body if body is not None else was) or {}).get("due_days") or 14)
    a["asked_from"] = asked_from or was.get("asked_from") or ""
    d.audience = json.dumps(a, separators=(",", ":"))


def _not_their_own(db: Session, user: dict, who: str) -> None:
    """A review sent to the person who wrote it told nobody and could not be
    approved by them: it sat there."""
    if who == (user["email"] or "").lower() and not kb_access.self_approves(user):
        raise HTTPException(422, "Pick someone other than you to review it")


def _audience_text(db: Session, d: models.KbDocument) -> str:
    if kb_handbook.is_handbook(d):
        return kb_handbook.AUDIENCE_TEXT
    return kb_audience.describe(kb_audience.loads(d.audience), db) if d.audience else "Everyone"


def _tags(d: models.KbDocument) -> list[str]:
    return [t.strip() for t in (d.tags or "").split(",") if t.strip()]


def _collection(db: Session, cid: str):
    return request_memo.get(db, "kb.collections", lambda: {c.id: c for c in db.query(models.KbCollection).all()}).get(cid) if cid else None


def _collection_department(db: Session, cid: str) -> str:
    """The department of a collection, walking up to its top (a sub-collection
    carries none of its own)."""
    c = _collection(db, cid) if cid else None
    while c and not c.department and c.parent_id:
        c = _collection(db, c.parent_id)
    return (c.department or "") if c else ""


def _my_department(db: Session, email: str) -> str:
    e = db.query(models.NexusEmployee).filter(func.lower(models.NexusEmployee.work_email) == (email or "").lower()).first()
    return (e.department or "").strip() if e else ""


def _filer_lists(db: Session) -> tuple[list[dict], list[str], list[str]]:
    """What kb_filer needs: collections with their department, the tag
    names, the department names People uses."""
    cols = [{"id": c.id, "name": c.name, "department": c.department or "", "parent_id": c.parent_id or ""}
            for c in db.query(models.KbCollection).filter(models.KbCollection.active.is_(True)).all()]
    tags = [t.name for t in db.query(models.KbTag).all()]
    depts = list(kb_audience.options(db).get("departments") or [])
    return cols, tags, depts


def _collection_path(db: Session, cid: str) -> list[dict]:
    out = []
    c = _collection(db, cid)
    hops = 0
    while c and hops < 4:
        out.insert(0, {"id": c.id, "name": c.name})
        c = _collection(db, c.parent_id) if c.parent_id else None
        hops += 1
    return out


def _open_revision(db: Session, doc_id: str):
    return db.query(models.KbRevision).filter(models.KbRevision.doc_id == doc_id,
                                              models.KbRevision.status.in_(("draft", "in_review", "changes_requested"))).first()


def _open_revisions(db: Session) -> dict:
    """{page id: its open revision}, read once per request for the lists."""
    R = models.KbRevision
    return request_memo.get(db, "kb.open_revisions", lambda: {i: s for i, s in db.query(R.doc_id, R.status).filter(
        R.status.in_(("draft", "in_review", "changes_requested"))).all()})


def _page_card(db: Session, d: models.KbDocument, user: dict, pins: set | None = None) -> dict:
    rs = kb_core.review_state(db, d)
    return {
        "id": d.id, "code": d.doc_code or "", "title": d.title, "summary": d.summary or "",
        "page_type": d.page_type or "how_to", "type_label": kb_core.PAGE_TYPE_LABEL.get(d.page_type or "how_to", "Page"),
        "status": d.status, "version": d.version or "", "collection_id": d.collection_id or "",
        "collection": _collection_path(db, d.collection_id), "owner_email": (d.owner_email or "").lower(),
        "owner_name": d.owner_name or _name(db, d.owner_email), "reviewer_email": (d.reviewer_email or "").lower(),
        "reviewer_name": (d.reviewer_name or _name(db, d.reviewer_email)) if d.reviewer_email else "",
        "verified_by_name": _name(db, d.verified_by) if d.verified_by else "",
        "tags": _tags(d), "departments": kb_core.departments_of(d), "verified_at": d.verified_at or "", "verified_by": d.verified_by or "",
        "updated_at": d.updated_at or "", "published_at": d.published_at or "", "views": int(d.views or 0),
        "require_ack": bool(d.require_ack), "stale": rs["stale"], "next_review": rs["next_review"],
        "pinned": (pins is not None and d.id in pins), "pending_revision": _open_revisions(db).get(d.id, ""),
        "reading_minutes": kb_blocks.reading_minutes(kb_blocks.loads(d.blocks)) if d.blocks else 1,
    }


def _versions(db: Session, d: models.KbDocument) -> list[dict]:
    rows = db.query(models.KbPageVersion).filter(models.KbPageVersion.doc_id == d.id).all()
    rows.sort(key=lambda v: (v.major or 0, v.minor or 0, v.published_at or ""), reverse=True)
    return [{"id": v.id, "version": v.version, "published_at": v.published_at, "change_kind": v.change_kind,
             "change_note": v.change_note or "", "author_email": v.author_email, "author_name": _name(db, v.author_email),
             "approved_by": v.approved_by, "approved_by_name": _name(db, v.approved_by) if v.approved_by else ""} for v in rows]


def _translations_meta(d: models.KbDocument) -> list[dict]:
    try:
        t = json.loads(d.translations or "{}")
    except ValueError:
        t = {}
    out = []
    for lang, v in (t or {}).items():
        if isinstance(v, dict):
            out.append({"lang": lang, "version": v.get("version") or "", "outdated": (v.get("version") or "") != (d.version or ""), "at": v.get("at") or ""})
    return out


def _page_full(db: Session, d: models.KbDocument, user: dict) -> dict:
    me = (user["email"] or "").lower()
    pins = {p.doc_id for p in db.query(models.KbPin).filter(models.KbPin.user_email == me).all()}
    card = _page_card(db, d, user, pins)
    blocks = kb_blocks.loads(d.blocks) if d.blocks else None
    legacy_only = blocks is None
    if legacy_only:
        # not migrated yet: convert on the fly for reading (never written back)
        try:
            body = json.loads(d.body or "{}")
        except ValueError:
            body = {}
        blocks, _n = kb_blocks.from_guided(body, resolve_image=lambda r: kb_media.resolve_legacy(r) if kb_media.configured() else "", title=d.title)
    fb = db.query(models.KbFeedback).filter(models.KbFeedback.doc_id == d.id).all()
    mine = next((f for f in fb if (f.user_email or "").lower() == me), None)
    rev = _open_revision(db, d.id)
    can_edit = kb_access.can_edit_page(d, user, db)
    courses = []
    for c in db.query(models.KbCourse).filter(models.KbCourse.status == "published").all():
        if any(L.get("docId") == d.id for L in kb_core.lessons_of(c)):
            courses.append({"id": c.id, "title": c.title, "code": c.course_code or ""})
    tasks = db.query(models.KbTaskLink).filter(models.KbTaskLink.doc_id == d.id).all()
    related = []
    for rid in [r.strip() for r in (d.related_ids or "").split(",") if r.strip()]:
        r = db.query(models.KbDocument).filter(models.KbDocument.id == rid, models.KbDocument.status == "approved").first()
        if r and kb_access.readable([r], user, db):   # never a title the reader may not see
            related.append({"id": r.id, "title": r.title, "code": r.doc_code or "", "page_type": r.page_type or ""})
    embeds = {}
    for eid in kb_blocks.embedded_page_ids(blocks):
        e = db.query(models.KbDocument).filter(models.KbDocument.id == eid).first()
        if e and e.status == "approved" and kb_access.readable([e], user, db):
            embeds[eid] = {"id": e.id, "title": e.title, "code": e.doc_code or "", "summary": e.summary or ""}
    around = []
    if d.status == "approved":
        pool = _published(db, user)
        manual = {r["id"] for r in related}
        around = [n for n in kb_graph.neighbors(db, [d], pool, limit=8) if n["id"] not in manual][:5]
    card.update({
        "around": around,   # kb_graph: linked, embedded, taught with, same department - not picked by hand
        "blocks": blocks, "headings": kb_blocks.headings(blocks), "legacy_only": legacy_only,
        "effective_date": d.effective_date or "", "review_every_months": kb_core.review_months(db, d),
        "live_from": d.live_from or "", "is_live": kb_core.is_live(d),
        "readers": kb_audience.loads(d.readers) if d.readers else {"everyone": True},
        "readers_text": kb_handbook.AUDIENCE_TEXT if kb_handbook.is_handbook(d) else kb_audience.describe(kb_audience.loads(d.readers), db) if d.readers else "Everyone in the company",
        "review": kb_core.review_state(db, d), "signing": _signing(d), "nexus_sign_available": kb_core.NEXUS_SIGN_FOR_POLICIES,
        "audience": _audience_out(d),
        "audience_text": _audience_text(db, d),
        "signoff": kb_core.signoff_state(db, d, me),
        "feedback": {"helpful": sum(1 for f in fb if f.helpful), "not_helpful": sum(1 for f in fb if not f.helpful),
                     "mine": (None if not mine else bool(mine.helpful))},
        "versions": _versions(db, d), "translations": _translations_meta(d),
        "used_in_courses": courses, "task_runs": len(tasks),
        "related": related, "embeds": embeds, "steps": kb_blocks.step_list(blocks),
        "can_edit": can_edit, "can_review": False, **({"can_print": kb_handbook.may_print(user, db)} if kb_handbook.is_handbook(d) else {}),
        "open_revision": ({"id": rev.id, "status": rev.status, "author_email": rev.author_email, "author_name": _name(db, rev.author_email),
                           "change_kind": rev.change_kind, "updated_at": rev.updated_at, "reviewer_email": rev.reviewer_email} if rev and can_edit else None),
        "has_original": bool(d.original_content), "comments": _comments(db, d),
        "can_start_task": d.page_type == "sop" and d.status == "approved" and bool(kb_blocks.step_list(blocks)),
    })
    if d.status == "in_review":
        ok, _why = kb_access.can_approve(d, d.owner_email, d.reviewer_email, user, db)
        card["can_review"] = ok
    return card


def _comments(db: Session, d: models.KbDocument) -> list[dict]:
    rows = db.query(models.KbComment).filter(models.KbComment.doc_id == d.id).order_by(models.KbComment.created_at).all()
    return [{"id": c.id, "author_email": c.author_email, "author_name": c.author_name or _name(db, c.author_email),
             "text": c.text, "created_at": c.created_at} for c in rows]


def _record_view(db: Session, d: models.KbDocument, email: str) -> None:
    day = kb_core.today()
    row = db.query(models.KbView).filter(models.KbView.doc_id == d.id, models.KbView.user_email == email, models.KbView.day == day).first()
    if row:
        row.count = (row.count or 0) + 1
    else:
        db.add(models.KbView(id=kb_core.new_id("vw"), doc_id=d.id, user_email=email, day=day, count=1))
    d.views = (d.views or 0) + 1
    db.commit()


def _published(db: Session, user: dict) -> list[models.KbDocument]:
    """Every published page the caller may read: search, Ask Nexus, Home,
    collections, Health and the Help Center all start here."""
    rows = db.query(models.KbDocument).filter(models.KbDocument.status == "approved").all()
    return kb_access.readable(rows, user, db)   # the company wall, then each page's readers (WP 5.3)


def _check_rev(row, rev: Optional[str]) -> None:
    if rev is not None and rev != "" and (row.updated_at or "") != rev:
        raise HTTPException(409, "Someone else saved this page since you opened it. Reload to see their changes.")


def _set_reviewer(db: Session, d: models.KbDocument, email: str) -> None:
    d.reviewer_email = (email or "").lower()
    d.reviewer_name = _name(db, d.reviewer_email) if d.reviewer_email else ""


def _me_info(db: Session, user: dict) -> dict:
    me = (user["email"] or "").lower()
    owned = [c.id for c in db.query(models.KbCollection).filter(models.KbCollection.owner_email == me).all()]
    author = kb_access.is_author(user, db)
    return {"email": me, "name": _name(db, me), "can_author": author,
            "can_manage": kb_access.is_manage(user, db), "self_approve": kb_access.self_approves(user), "has_team": bool(kb_access.direct_reports(db, me)), "owned_collections": owned, "ai": kb_ai.available(),
            "storage": kb_media.configured(), "review_count": len(_review_queue(db, user)) if author else 0}


# ----------------------------------------------------------------- me / home

@router.get("/me")
def me(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    return _me_info(db, user)


@router.get("/home")
def home(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    me_ = (user["email"] or "").lower()
    pub = _published(db, user)
    pins = {p.doc_id for p in db.query(models.KbPin).filter(models.KbPin.user_email == me_).all()}
    by_id = {d.id: d for d in pub}
    # waiting on you: policies to sign, training due
    policies = []
    for d in pub:
        if d.require_ack:
            st = kb_core.signoff_state(db, d, me_)
            if st["required"] and not st["signed"]:
                policies.append({**_page_card(db, d, user, pins), "due": st["due"], "overdue_days": st["overdue_days"]})
    from routers import kb_training
    training = kb_training.my_training_summary(db, me_)
    # collections with counts and health
    cols = db.query(models.KbCollection).filter(models.KbCollection.active.is_(True)).order_by(models.KbCollection.sort_order, models.KbCollection.name).all()
    counts: dict[str, int] = {}
    stale: dict[str, int] = {}
    for d in pub:
        counts[d.collection_id] = counts.get(d.collection_id, 0) + 1
        if kb_core.review_state(db, d)["stale"]:
            stale[d.collection_id] = stale.get(d.collection_id, 0) + 1
    parent_of = {c.id: c.parent_id for c in cols}

    def rollup(cid: str, m: dict) -> int:
        n = m.get(cid, 0)
        for c in cols:
            if c.parent_id == cid:
                n += rollup(c.id, m)
        return n
    collections = [{"id": c.id, "name": c.name, "parent_id": c.parent_id, "department": c.department,
                    "owner_email": c.owner_email, "owner_name": c.owner_name or _name(db, c.owner_email),
                    "description": c.description or "", "pages": rollup(c.id, counts), "stale": rollup(c.id, stale),
                    "review_every_months": c.review_every_months} for c in cols if c.id not in parent_of or True]
    recent = sorted(pub, key=lambda d: d.published_at or d.updated_at or "", reverse=True)[:8]
    mine = [d for d in kb_access.visible_pages(db.query(models.KbDocument).filter(models.KbDocument.status.in_(kb_access.DRAFT_STATES)).all(), user, db)
            if (d.owner_email or "").lower() == me_ or (d.reviewer_email or "").lower() == me_]
    my_revs = db.query(models.KbRevision).filter(models.KbRevision.author_email == me_, models.KbRevision.status.in_(("draft", "changes_requested"))).all()
    waiting_reviews = _review_queue(db, user)
    return {
        "me": _me_info(db, user),
        "waiting": {"policies": policies, "training": training["due"], "reviews": waiting_reviews[:6]},
        "collections": collections,
        "handbook": get_handbook(user, db),
        "pinned": [_page_card(db, by_id[i], user, pins) for i in pins if i in by_id],
        "recent": [_page_card(db, d, user, pins) for d in recent],
        "my_drafts": [_page_card(db, d, user, pins) for d in mine] + [
            {"id": r.doc_id, "revision_id": r.id, "title": r.title or (by_id[r.doc_id].title if r.doc_id in by_id else "Revision"),
             "status": r.status, "page_type": by_id[r.doc_id].page_type if r.doc_id in by_id else "", "is_revision": True,
             "updated_at": r.updated_at} for r in my_revs],
        "counts": {"published": len(pub), "collections": len(cols)},
    }


def _review_queue(db: Session, user: dict) -> list[dict]:
    """Pages and revisions waiting for THIS person's approval."""
    me_ = (user["email"] or "").lower()
    out = []
    for d in kb_access.visible_pages(db.query(models.KbDocument).filter(models.KbDocument.status == "in_review").all(), user, db):
        ok, _w = kb_access.can_approve(d, d.owner_email, d.reviewer_email, user, db)
        if ok:
            out.append({**_page_card(db, d, user), "kind": "page", "author_email": d.owner_email, "author_name": d.owner_name or _name(db, d.owner_email),
                        "submitted_at": d.updated_at, "mine": (d.reviewer_email or "").lower() == me_})
    for r in db.query(models.KbRevision).filter(models.KbRevision.status == "in_review").all():
        d = db.query(models.KbDocument).filter(models.KbDocument.id == r.doc_id).first()
        if not d:
            continue
        try:
            kb_access.assert_wall(d, user, db)
        except HTTPException:
            continue
        ok, _w = kb_access.can_approve(d, r.author_email, r.reviewer_email, user, db)
        if ok:
            out.append({**_page_card(db, d, user), "kind": "revision", "revision_id": r.id, "author_email": r.author_email,
                        "author_name": r.author_name or _name(db, r.author_email), "submitted_at": r.submitted_at,
                        "change_kind": r.change_kind, "change_note": r.change_note, "mine": (r.reviewer_email or "").lower() == me_})
    out.sort(key=lambda x: (not x["mine"], x.get("submitted_at") or ""))
    return out


# ----------------------------------------------------------------- search / ask

@router.get("/search")
def search(q: str = "", type: str = "", collection: str = "", department: str = "", limit: int = 30, log: bool = True,
           user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    # log=false: the header search bar asks on every pause while typing, so its
    # half-typed words ("pr", "pra") must not land on Health as misses (Oct 29 2026).
    q = (q or "").strip()
    pub = _published(db, user)
    if collection:
        ids = {collection} | {c.id for c in db.query(models.KbCollection).filter(models.KbCollection.parent_id == collection).all()}
        pub = [d for d in pub if d.collection_id in ids]
    if type and type in PAGE_TYPES:
        pub = [d for d in pub if (d.page_type or "how_to") == type]
    if department:
        # Applies To: the page names the department, or its collection is that department's
        dl = department.strip().lower()
        pub = [d for d in pub if dl in {x.lower() for x in kb_core.departments_of(d)} or _collection_department(db, d.collection_id).lower() == dl]
    if not q:
        pub.sort(key=lambda d: d.published_at or "", reverse=True)
        return {"results": [_page_card(db, d, user) for d in pub[:limit]], "also_matched": [], "did_you_mean": "", "total": len(pub), "linked": []}
    cands = kb_search.pg_candidates(db, q)
    if cands is not None and cands:
        cset = set(cands)
        ranked_pool = [d for d in pub if d.id in cset] or pub
    else:
        ranked_pool = pub
    res = kb_search.search(db, ranked_pool, q, limit=limit)
    by_id = {d.id: d for d in pub}
    pins = {p.doc_id for p in db.query(models.KbPin).filter(models.KbPin.user_email == user["email"].lower()).all()}
    results = []
    for r in res["results"]:
        d = by_id.get(r["id"])
        if d:
            results.append({**_page_card(db, d, user, pins), "snippet": r["snippet"], "score": r["score"]})
    if log:
        kb_search.log_miss(db, q, len(results), user["email"].lower())
    db.commit()
    # one hop out from the best matches: the pages they link to, embed, are
    # taught with or sit beside (kb_graph) - shown as "Linked to these results"
    seeds = [by_id[r["id"]] for r in results[:3] if r["id"] in by_id]
    hit_ids = {r["id"] for r in results}
    linked = [n for n in kb_graph.neighbors(db, seeds, pub, limit=8) if n["id"] not in hit_ids][:5]
    return {"results": results, "also_matched": res["also_matched"], "did_you_mean": res["did_you_mean"], "total": len(results), "linked": linked}


@router.post("/ask")
def ask(body: AskIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    q = (body.question or "").strip()
    if not q:
        raise HTTPException(422, "Ask something")
    # Crisis support (11/02/2026): a message that expresses suicidal intent or
    # self-harm gets the crisis resources and NO generated answer. Nothing is
    # logged, stored or counted for it (crisis_support.py).
    import crisis_support
    if crisis_support.detect(q):
        return {"answer": "", "sources": [], "grounded": False, "offline": False, "crisis": crisis_support.payload(crisis_support.country_of(db, user["email"]))}
    pub = _published(db, user)
    res = kb_search.search(db, pub, q, limit=5)
    by_id = {d.id: d for d in pub}
    pages = []

    def _src(d: models.KbDocument, why: str = "") -> dict:
        return {"id": d.id, "code": d.doc_code or "", "title": d.title, "version": d.version or "", "verified_at": d.verified_at or "",
                "text": d.content_text or kb_blocks.plain_text(kb_blocks.loads(d.blocks)), "why": why}
    for r in res["results"][:5]:
        pages.append(_src(by_id[r["id"]]))
    # Graph step (kb_graph): the pages the matches link to, embed, are taught
    # with or share a department with join the context, up to three, each
    # saying why - so an answer that spans a policy and its SOPs sees both.
    seeds = [by_id[p["id"]] for p in pages[:3]]
    for n in kb_graph.neighbors(db, seeds, pub, limit=3):
        if n["id"] in by_id and all(p["id"] != n["id"] for p in pages):
            pages.append(_src(by_id[n["id"]], n["why"]))
    sources = [{"id": p["id"], "code": p["code"], "title": p["title"], "version": p["version"], "verified_at": p["verified_at"], "why": p.get("why", "")} for p in pages]
    # with no answer, the reader gets the three best matches and the pages
    # they link to - the graph step is what makes "start with" worth reading
    start_with = (sources[:3] + [x for x in sources[3:] if x["why"]])[:6]
    if not kb_ai.available():
        return {"answer": "", "sources": start_with, "grounded": False, "offline": True}
    try:
        out = kb_ai.answer(q, pages)
    except kb_ai.AiError as e:
        return {"answer": "", "sources": start_with, "grounded": False, "offline": True, "error": str(e)}
    used = [s for s in sources if s["id"] in out["sources"]] or sources[:3]
    return {"answer": out["answer"], "sources": used, "grounded": out["grounded"], "offline": False}


# ----------------------------------------------------------------- collections

@router.get("/collections")
def list_collections(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    cols = db.query(models.KbCollection).order_by(models.KbCollection.sort_order, models.KbCollection.name).all()
    pub = _published(db, user)
    counts: dict[str, int] = {}
    for d in pub:
        counts[d.collection_id] = counts.get(d.collection_id, 0) + 1
    return [{"id": c.id, "name": c.name, "parent_id": c.parent_id, "department": c.department, "description": c.description or "",
             "owner_email": c.owner_email, "owner_name": c.owner_name or _name(db, c.owner_email), "review_every_months": c.review_every_months,
             "reading_order": json.loads(c.reading_order or "[]"), "sort_order": c.sort_order, "active": bool(c.active),
             "pages": counts.get(c.id, 0)} for c in cols]


@router.get("/collections/{cid}")
def get_collection(cid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    c = _collection(db, cid)
    if not c:
        raise HTTPException(404, "Collection not found")
    pub = _published(db, user)
    children = db.query(models.KbCollection).filter(models.KbCollection.parent_id == cid, models.KbCollection.active.is_(True)).order_by(models.KbCollection.sort_order, models.KbCollection.name).all()
    child_ids = {x.id for x in children}
    pins = {p.doc_id for p in db.query(models.KbPin).filter(models.KbPin.user_email == user["email"].lower()).all()}
    pages = [d for d in pub if d.collection_id == cid]
    order = json.loads(c.reading_order or "[]")
    rank = {pid: i for i, pid in enumerate(order)}
    pages.sort(key=lambda d: (rank.get(d.id, 10**6), (d.title or "").lower()))
    drafts = [d for d in kb_access.visible_pages(db.query(models.KbDocument).filter(models.KbDocument.collection_id == cid, models.KbDocument.status != "approved").all(), user, db)]
    return {
        "id": c.id, "name": c.name, "parent": _collection_path(db, c.parent_id) if c.parent_id else [], "department": c.department,
        "description": c.description or "", "owner_email": c.owner_email, "owner_name": c.owner_name or _name(db, c.owner_email),
        "review_every_months": c.review_every_months, "reading_order": order, "can_edit": kb_access.is_manage(user, db) or kb_access.owns_collection(user, db, cid),
        "children": [{"id": x.id, "name": x.name, "pages": sum(1 for d in pub if d.collection_id == x.id), "owner_name": x.owner_name or _name(db, x.owner_email)} for x in children],
        "pages": [_page_card(db, d, user, pins) for d in pages],
        "drafts": [_page_card(db, d, user, pins) for d in drafts],
        "child_pages": sum(1 for d in pub if d.collection_id in child_ids),
        # Applies To (Neil, 11/02/2026): pages shelved elsewhere that name
        # this collection's department - one SOP, many departments.
        "also_applies": [_page_card(db, d, user, pins) for d in sorted(
            (d for d in pub if d.collection_id != cid and d.collection_id not in child_ids and c.department
             and c.department.lower() in {x.lower() for x in kb_core.departments_of(d)}),
            key=lambda d: (d.title or "").lower())],
    }


@router.post("/collections", status_code=201)
def create_collection(body: CollectionIn, user: dict = Depends(require_manage), db: Session = Depends(get_db)):
    if not (body.name or "").strip():
        raise HTTPException(422, "A collection needs a name")
    c = models.KbCollection(id=kb_core.new_id("col"), name=body.name.strip()[:120], parent_id=body.parent_id or "",
                            department=(body.department or "") if not body.parent_id else "", description=(body.description or "")[:500],
                            owner_email=(body.owner_email or "").lower(), owner_name=_name(db, body.owner_email) if body.owner_email else "",
                            review_every_months=int(body.review_every_months or 12), reading_order="[]",
                            sort_order=int(body.sort_order or 0), active=True, created_by=user["email"].lower(),
                            created_at=kb_core.now(), updated_at=kb_core.now())
    db.add(c)
    db.commit()
    return get_collection(c.id, user, db)


@router.patch("/collections/{cid}")
def update_collection(cid: str, body: CollectionIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    c = _collection(db, cid)
    if not c:
        raise HTTPException(404, "Collection not found")
    kb_access.assert_wall(c, user, db)   # owned by another company: theirs to change (no owner = shared)
    if not (kb_access.is_manage(user, db) or kb_access.owns_collection(user, db, cid)):
        raise HTTPException(403, "Only the collection owner or a Knowledge Base manager can change this")
    if body.name is not None and body.name.strip():
        c.name = body.name.strip()[:120]
    if body.description is not None:
        c.description = body.description[:500]
    if body.owner_email is not None:
        c.owner_email = body.owner_email.lower()
        c.owner_name = _name(db, c.owner_email) if c.owner_email else ""
    if body.review_every_months is not None:
        c.review_every_months = max(1, int(body.review_every_months))
    if body.reading_order is not None:
        c.reading_order = json.dumps([str(x) for x in body.reading_order][:500])
    if body.sort_order is not None:
        c.sort_order = int(body.sort_order)
    if body.active is not None and kb_access.is_manage(user, db):
        c.active = bool(body.active)
    if body.parent_id is not None and kb_access.is_manage(user, db):
        c.parent_id = body.parent_id
    if body.department is not None and kb_access.is_manage(user, db):
        c.department = body.department
    c.updated_at = kb_core.now()
    db.commit()
    return get_collection(c.id, user, db)


@router.get("/tags")
def list_tags(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    rows = db.query(models.KbTag).filter(models.KbTag.active.is_(True)).order_by(models.KbTag.sort_order, models.KbTag.name).all()
    used: dict[str, int] = {}
    for d in db.query(models.KbDocument).filter(models.KbDocument.status == "approved").all():
        for t in _tags(d):
            used[t.lower()] = used.get(t.lower(), 0) + 1
    names = {r.name for r in rows}
    out = [{"id": r.id, "name": r.name, "pages": used.get(r.name.lower(), 0)} for r in rows]
    for t, n in used.items():
        if t not in {x.lower() for x in names}:
            out.append({"id": "", "name": t, "pages": n})
    return sorted(out, key=lambda x: (-x["pages"], x["name"]))


@router.post("/tags", status_code=201)
def create_tag(body: TagIn, user: dict = Depends(require_author), db: Session = Depends(get_db)):
    name = (body.name or "").strip().lower()[:40]
    if not name:
        raise HTTPException(422, "A tag needs a name")
    if db.query(models.KbTag).filter(func.lower(models.KbTag.name) == name).first():
        return list_tags(user, db)
    db.add(models.KbTag(id=kb_core.new_id("tag"), name=name, active=True, sort_order=0, created_by=user["email"].lower(), created_at=kb_core.now()))
    db.commit()
    return list_tags(user, db)


# ----------------------------------------------------------------- pages

@router.get("/pages")
def list_pages(status: str = "", type: str = "", collection: str = "", department: str = "", mine: bool = False, q: str = "",
               user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    rows = db.query(models.KbDocument).all()
    rows = kb_access.visible_pages(rows, user, db)
    me_ = user["email"].lower()
    if status:
        rows = [d for d in rows if d.status == status]
    if type in PAGE_TYPES:
        rows = [d for d in rows if (d.page_type or "how_to") == type]
    if collection:
        rows = [d for d in rows if d.collection_id == collection]
    if department:
        dl = department.strip().lower()
        rows = [d for d in rows if dl in {x.lower() for x in kb_core.departments_of(d)} or _collection_department(db, d.collection_id).lower() == dl]
    if mine:
        rows = [d for d in rows if (d.owner_email or "").lower() == me_]
    if q:
        ql = q.lower()
        rows = [d for d in rows if ql in (d.title or "").lower() or ql in (d.doc_code or "").lower()]
    rows.sort(key=lambda d: d.updated_at or "", reverse=True)
    pins = {p.doc_id for p in db.query(models.KbPin).filter(models.KbPin.user_email == me_).all()}
    return [_page_card(db, d, user, pins) for d in rows[:500]]


@router.get("/pages/{doc_id}")
def get_page(doc_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    d = kb_access.get_page(db, doc_id, user)
    if d.status == "approved":
        _record_view(db, d, user["email"].lower())
    return _page_full(db, d, user)


@router.get("/pages/{doc_id}/versions/{vid}")
def get_version(doc_id: str, vid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    d = kb_access.get_page(db, doc_id, user)
    v = db.query(models.KbPageVersion).filter(models.KbPageVersion.id == vid, models.KbPageVersion.doc_id == d.id).first()
    if not v:
        raise HTTPException(404, "Version not found")
    blocks = kb_blocks.loads(v.blocks)
    return {"id": v.id, "version": v.version, "title": v.title, "summary": v.summary, "blocks": blocks, "published_at": v.published_at,
            "change_kind": v.change_kind, "change_note": v.change_note, "author_name": _name(db, v.author_email),
            "diff": kb_blocks.diff_summary(blocks, kb_blocks.loads(d.blocks))}


@router.get("/pages/{doc_id}/original")
def get_original(doc_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    d = kb_access.get_page(db, doc_id, user)
    legacy = None
    if d.body and d.body != "{}":
        try:
            legacy = json.loads(d.body)
        except ValueError:
            legacy = None
    return {"original_title": d.original_title or "", "original_content": d.original_content or "", "legacy_body": legacy,
            "legacy_type": d.doc_type or ""}


def _template_blocks(kind: str, title: str) -> dict:
    if kind == "sop":
        return kb_blocks.doc([
            kb_blocks.heading("Purpose"), kb_blocks.paragraph(""),
            kb_blocks.heading("Before You Start"), kb_blocks.bullet_list(["What you need"]),
            kb_blocks.heading("Steps"), kb_blocks.steps([kb_blocks.step("First step"), kb_blocks.step("Second step")]),
            kb_blocks.heading("Safety"), kb_blocks.callout("safety", [kb_blocks.paragraph("What must never happen.")]),
        ])
    if kind == "policy":
        return kb_blocks.doc([
            kb_blocks.heading("1. Purpose"), kb_blocks.paragraph(""),
            kb_blocks.heading("2. Who It Applies To"), kb_blocks.paragraph(""),
            kb_blocks.heading("3. The Rules"), kb_blocks.bullet_list(["Rule one"]),
            kb_blocks.heading("4. What Happens If"), kb_blocks.paragraph(""),
        ])
    if kind == "reference":
        return kb_blocks.doc([kb_blocks.paragraph("A short line on what this list is for."), kb_blocks.table(["Item", "Value"], [["", ""]])])
    if kind == "how_to":
        return kb_blocks.doc([kb_blocks.paragraph("The short answer in one or two sentences."), kb_blocks.steps([kb_blocks.step("First step")])])
    return kb_blocks.doc()


@router.post("/pages", status_code=201)
def create_page(body: PageCreate, user: dict = Depends(require_author), db: Session = Depends(get_db)):
    title = (body.title or "").strip()
    if not title:
        raise HTTPException(422, "A page needs a title")
    pt = body.page_type if body.page_type in PAGE_TYPES else "how_to"
    blocks = _clean_blocks(body.blocks) if body.blocks else _template_blocks(body.template or pt, title)
    me_ = user["email"].lower()
    d = models.KbDocument(id=kb_core.new_id("kb"), doc_code="", title=title[:300], doc_type={"sop": "SOP", "policy": "SOP", "reference": "Guide", "how_to": "Guide"}[pt],
                          departments="", service="", status="draft", owner_email=me_, owner_name=_name(db, me_),
                          reviewer_email=(body.reviewer_email or "").lower(), reviewer_name=_name(db, body.reviewer_email) if body.reviewer_email else "",
                          version="0.1", effective_date="", body="{}", review_note="", revision_history="[]", require_ack=(pt == "policy"),
                          views=0, review_every_months=0, verified_at="", verified_by="", stale_notified_at="", retention_months=84,
                          tags=",".join(str(t).strip().lower() for t in (body.tags or []) if str(t).strip())[:500], related_ids="", content_text="",
                          created_by=me_, created_at=kb_core.now(), updated_at=kb_core.now(), original_title=(body.original_title or "")[:300],
                          original_content=body.original_content or "", page_type=pt, collection_id=body.collection_id or "",
                          summary=(body.summary or "")[:300], major=0, minor=1, published_at="", audience="", signing="in_page",
                          translations="", migrated_at=kb_core.now())
    kb_core.set_content(d, blocks)
    # Applies To: what the author sent, else the collection's own department
    if body.departments is not None:
        kb_core.set_departments(d, body.departments)
    else:
        kb_core.set_departments(d, [x for x in [_collection_department(db, d.collection_id)] if x])
    db.add(d)
    kb_core.event(db, kind="created", actor=me_, doc_id=d.id, version="0.1", actor_name=d.owner_name)
    db.commit()
    return _page_full(db, d, user)


@router.patch("/pages/{doc_id}")
def update_page(doc_id: str, body: PageUpdate, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    d = kb_access.get_page(db, doc_id, user)
    kb_access.assert_edit(d, user, db)
    kb_handbook.refuse_direct_change(d)
    _check_rev(d, body.rev)
    editing_content = body.blocks is not None or body.title is not None or body.summary is not None
    if editing_content and d.status == "approved":
        raise HTTPException(409, "This page is published. Open a revision to change what it says; readers keep the current version until it is approved.")
    if editing_content and d.status == "in_review":
        raise HTTPException(409, "This page is in review. Ask the reviewer to request changes, or withdraw it.")
    me_ = user["email"].lower()
    if body.title is not None and body.title.strip():
        d.title = body.title.strip()[:300]
    if body.summary is not None:
        d.summary = body.summary.strip()[:300]
    if body.blocks is not None:
        kb_core.set_content(d, _clean_blocks(body.blocks, kb_handbook.is_handbook(d)))
    if body.page_type in PAGE_TYPES and d.status != "approved":
        d.page_type = body.page_type
    if body.collection_id is not None:
        d.collection_id = body.collection_id
    if body.tags is not None:
        d.tags = ",".join(dict.fromkeys(str(t).strip().lower() for t in body.tags if str(t).strip()))[:500]
    if body.departments is not None:
        kb_core.set_departments(d, body.departments)
    if body.owner_email is not None and (kb_access.is_manage(user, db) or kb_access.owns_collection(user, db, d.collection_id) or (d.owner_email or "").lower() == me_):
        d.owner_email = body.owner_email.lower()
        d.owner_name = _name(db, d.owner_email) if d.owner_email else ""
    if body.reviewer_email is not None:
        _set_reviewer(db, d, body.reviewer_email)
    if body.review_every_months is not None:
        d.review_every_months = max(0, int(body.review_every_months))
    signed_in_sign = bool(d.require_ack) and d.signing == "nexus_sign"
    if body.require_ack is not None:
        if body.require_ack and not d.require_ack and d.status == "approved":
            _store_audience(d, None, asked_from=kb_core.today())
        d.require_ack = bool(body.require_ack)
    if body.live_from is not None:   # WP 5.8
        v = body.live_from.strip()[:10]
        if v and (not re.match(r"^\d{4}-\d{2}-\d{2}$", v) or v <= kb_core.today()):
            raise HTTPException(422, "Pick a day after today, or clear it to go live once approved")
        d.live_from = v
        if v and d.status == "approved":
            d.effective_date = v
    if body.readers is not None:   # WP 5.3
        d.readers = "" if kb_audience.is_everyone(kb_audience.loads(body.readers)) else kb_audience.dumps(body.readers)
    if body.audience is not None:
        _store_audience(d, body.audience or {"everyone": True})
    if kb_core.NEXUS_SIGN_FOR_POLICIES and body.signing in ("in_page", "nexus_sign"):
        d.signing = body.signing   # while it is off, the stored choice stays untouched
    if signed_in_sign and not (d.require_ack and d.signing == "nexus_sign"):
        import kb_policy_sign
        kb_policy_sign.void_open(db, d, actor=me_, why="is no longer signed through Nexus Sign")
    if body.related_ids is not None:
        d.related_ids = ",".join(str(x) for x in body.related_ids if str(x) and str(x) != d.id)[:2000]
    if body.effective_date is not None:
        d.effective_date = body.effective_date[:10]
    d.updated_at = kb_core.now()
    db.commit()
    return _page_full(db, d, user)


@router.post("/pages/{doc_id}/submit")
def submit_page(doc_id: str, body: SubmitIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """A new page (never published) goes to review."""
    d = kb_access.get_page(db, doc_id, user)
    kb_access.assert_edit(d, user, db)
    kb_handbook.refuse_direct_change(d)
    if d.status not in ("draft", "changes_requested"):
        raise HTTPException(409, "Only a draft can be submitted")
    if body.reviewer_email is not None:
        _set_reviewer(db, d, body.reviewer_email)
    if kb_blocks.is_blank(kb_blocks.loads(d.blocks)):
        raise HTTPException(422, "The page is empty")
    if not d.reviewer_email and not kb_access.collection_owner(db, d.collection_id) and not kb_access.self_approves(user):
        raise HTTPException(422, "Pick a reviewer, or file the page in a collection that has an owner")
    _not_their_own(db, user, d.reviewer_email or kb_access.collection_owner(db, d.collection_id))
    d.status = "in_review"
    d.updated_at = kb_core.now()
    kb_bells.page_changes_done(db, d.id)
    me_ = user["email"].lower()
    kb_core.event(db, kind="submitted", actor=me_, doc_id=d.id, version=d.version, note=body.change_note or "", actor_name=_name(db, me_))
    who = d.reviewer_email or kb_access.collection_owner(db, d.collection_id)
    kb_core.notify(db, recipient=who, ntype="kb_review_request", title="A Page Is Waiting for Your Review",
                   body=f"{d.title} ({kb_core.PAGE_TYPE_LABEL.get(d.page_type, 'Page')}) from {_name(db, me_)}", ref_id=d.id,
                   item_name=d.title, sub=f"review:{d.id}", requested_by=me_)
    db.commit()
    return _page_full(db, d, user)


@router.post("/pages/{doc_id}/withdraw")
def withdraw_page(doc_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    d = kb_access.get_page(db, doc_id, user)
    kb_access.assert_edit(d, user, db)
    if d.status != "in_review":
        raise HTTPException(409, "Not in review")
    d.status = "draft"
    d.updated_at = kb_core.now()
    kb_bells.page_left_review(db, d.id)
    kb_core.event(db, kind="withdrawn", actor=user["email"], doc_id=d.id, version=d.version)
    db.commit()
    return _page_full(db, d, user)


@router.post("/pages/{doc_id}/publish")
def publish_page(doc_id: str, body: SubmitIn, user: dict = Depends(require_author), db: Session = Depends(get_db)):
    """How-Tos and References go live directly from their author (or any
    manager for any type). SOPs and Policies need /submit + /review."""
    d = kb_access.get_page(db, doc_id, user)
    kb_access.assert_edit(d, user, db)
    kb_handbook.refuse_direct_change(d)
    if d.status == "approved":
        raise HTTPException(409, "Already published. Open a revision to change it.")
    if not (kb_access.publishes_directly(d.page_type or "how_to") or kb_access.is_manage(user, db)):
        raise HTTPException(403, f"A {kb_core.PAGE_TYPE_LABEL.get(d.page_type, 'page')} needs a second person: submit it for review")
    blocks = kb_blocks.loads(d.blocks)
    if kb_blocks.is_blank(blocks):
        raise HTTPException(422, "The page is empty")
    me_ = user["email"].lower()
    kb_core.publish(db, d, blocks=blocks, title=d.title, summary=d.summary or "", change_kind="major",
                    change_note=body.change_note or "First version", author=me_, approved_by=me_)
    kb_bells.page_left_review(db, d.id)
    kb_bells.page_changes_done(db, d.id)
    kb_core.event(db, kind="published", actor=me_, doc_id=d.id, version=d.version, note=body.change_note or "", actor_name=_name(db, me_))
    db.commit()
    return _page_full(db, d, user)


@router.post("/pages/{doc_id}/review")
def review_page(doc_id: str, body: ReviewIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    d = kb_access.get_page(db, doc_id, user)
    db.refresh(d, with_for_update=True)   # two approvals at once made two 1.0s
    if d.status != "in_review":
        raise HTTPException(409, "This page is not in review")
    _check_rev(d, body.rev)
    ok, why = kb_access.can_approve(d, d.owner_email, d.reviewer_email, user, db)
    if not ok:
        raise HTTPException(403, why)
    me_ = user["email"].lower()
    kb_bells.page_left_review(db, d.id)   # a refused decision commits nothing
    if body.decision == "approve":
        kb_core.publish(db, d, blocks=kb_blocks.loads(d.blocks), title=d.title, summary=d.summary or "", change_kind="major",
                        change_note=body.note or "First version", author=d.owner_email, approved_by=me_)
        d.review_note = body.note or ""
        kb_core.event(db, kind="published", actor=me_, doc_id=d.id, version=d.version, note=body.note or "", actor_name=_name(db, me_))
        kb_core.notify(db, recipient=d.owner_email, ntype="kb_approved", title="Your Page Was Approved and Published",
                       body=f"{d.title} is live as v{d.version}" + (f". Note: {body.note[:120]}" if body.note else ""), ref_id=d.id,
                       item_name=d.title, sub=f"page:{d.id}", requested_by=me_)
    elif body.decision == "request_changes":
        if not (body.note or "").strip():
            raise HTTPException(422, "Say what needs to change")
        d.status = "changes_requested"
        d.review_note = body.note
        d.updated_at = kb_core.now()
        kb_core.event(db, kind="changes_requested", actor=me_, doc_id=d.id, version=d.version, note=body.note, actor_name=_name(db, me_))
        kb_core.notify(db, recipient=d.owner_email, ntype="kb_changes_requested", title="Changes Requested on Your Page",
                       body=f"{d.title}: {body.note[:200]}", ref_id=d.id, item_name=d.title, sub=f"editor:{d.id}", requested_by=me_)
    else:
        raise HTTPException(422, "decision must be approve or request_changes")
    db.commit()
    return _page_full(db, d, user)


@router.post("/pages/{doc_id}/archive")
def archive_page(doc_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    d = kb_access.get_page(db, doc_id, user)
    if not (kb_access.is_manage(user, db) or kb_access.owns_collection(user, db, d.collection_id)):
        raise HTTPException(403, "Only the collection owner or a Knowledge Base manager can archive a page")
    kb_handbook.refuse_direct_change(d)
    if d.status == "archived":
        return _page_full(db, d, user)
    d.status = "archived"
    d.updated_at = kb_core.now()
    rev = _open_revision(db, d.id)
    if rev:
        rev.status = "discarded"
        rev.updated_at = kb_core.now()
    import kb_policy_sign
    kb_policy_sign.void_open(db, d, actor=user["email"].lower(), why="was archived")
    kb_bells.page_archived(db, d.id)
    kb_core.event(db, kind="archived", actor=user["email"], doc_id=d.id, version=d.version)
    db.commit()
    return _page_full(db, d, user)


@router.post("/pages/{doc_id}/restore")
def restore_page(doc_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Back as a DRAFT, never straight to published."""
    d = kb_access.get_page(db, doc_id, user)
    if not (kb_access.is_manage(user, db) or kb_access.owns_collection(user, db, d.collection_id)):
        raise HTTPException(403, "Only the collection owner or a Knowledge Base manager can restore a page")
    kb_handbook.refuse_direct_change(d)
    if d.status != "archived":
        raise HTTPException(409, "Not archived")
    d.status = "draft"
    d.updated_at = kb_core.now()
    kb_core.event(db, kind="restored", actor=user["email"], doc_id=d.id, version=d.version)
    db.commit()
    return _page_full(db, d, user)


@router.post("/pages/{doc_id}/verify")
def verify_page(doc_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    d = kb_access.get_page(db, doc_id, user)
    kb_access.assert_edit(d, user, db)
    if d.status != "approved":
        raise HTTPException(409, "Only a published page can be verified")
    me_ = user["email"].lower()
    d.verified_at = kb_core.today()
    d.verified_by = me_
    d.updated_at = kb_core.now()
    kb_core.event(db, kind="verified", actor=me_, doc_id=d.id, version=d.version, note="Still accurate", actor_name=_name(db, me_))
    db.commit()
    return _page_full(db, d, user)


@router.post("/pages/{doc_id}/pin")
def pin_page(doc_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    d = kb_access.get_page(db, doc_id, user)
    me_ = user["email"].lower()
    p = db.query(models.KbPin).filter(models.KbPin.doc_id == d.id, models.KbPin.user_email == me_).first()
    if p:
        db.delete(p)
        pinned = False
    else:
        db.add(models.KbPin(id=kb_core.new_id("pin"), user_email=me_, doc_id=d.id, created_at=kb_core.now()))
        pinned = True
    db.commit()
    return {"pinned": pinned}


@router.post("/pages/{doc_id}/feedback")
def feedback(doc_id: str, body: FeedbackIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    d = kb_access.get_page(db, doc_id, user)
    me_ = user["email"].lower()
    f = db.query(models.KbFeedback).filter(models.KbFeedback.doc_id == d.id, func.lower(models.KbFeedback.user_email) == me_).first()
    if f:
        f.helpful = bool(body.helpful)
        f.created_at = kb_core.now()
    else:
        db.add(models.KbFeedback(id=kb_core.new_id("fb"), doc_id=d.id, user_email=me_, helpful=bool(body.helpful), created_at=kb_core.now()))
    db.commit()
    fb = db.query(models.KbFeedback).filter(models.KbFeedback.doc_id == d.id).all()
    return {"helpful": sum(1 for x in fb if x.helpful), "not_helpful": sum(1 for x in fb if not x.helpful), "mine": bool(body.helpful)}


@router.post("/pages/{doc_id}/flag", status_code=201)
def flag_page(doc_id: str, body: FlagIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    d = kb_access.get_page(db, doc_id, user)
    text = (body.text or "").strip()
    if not text:
        raise HTTPException(422, "Say what is wrong")
    me_ = user["email"].lower()
    f = models.KbFlag(id=kb_core.new_id("flg"), doc_id=d.id, version=d.version or "", user_email=me_, user_name=_name(db, me_),
                      text=text[:2000], status="open", created_at=kb_core.now())
    db.add(f)
    kb_core.event(db, kind="flagged", actor=me_, doc_id=d.id, version=d.version, note=text[:300], actor_name=f.user_name)
    who = d.owner_email or kb_access.collection_owner(db, d.collection_id)
    for r in (kb_handbook.keepers(db) if kb_handbook.is_handbook(d) else [who] if who else kb_access.kb_managers(db)):
        kb_core.notify(db, recipient=r, ntype="kb_flag", title="A Reader Reported a Problem", body=f"{d.title}: {text[:200]}",
                       ref_id=d.id, item_name=d.title, sub=f"page:{d.id}", requested_by=me_, dedupe_today=True)
    db.commit()
    return {"id": f.id, "status": "open"}


@router.get("/pages/{doc_id}/comments")
def list_comments(doc_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    d = kb_access.get_page(db, doc_id, user)
    return _comments(db, d)


@router.post("/pages/{doc_id}/comments", status_code=201)
def add_comment(doc_id: str, body: CommentIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    d = kb_access.get_page(db, doc_id, user)
    text = (body.text or "").strip()
    if not text:
        raise HTTPException(422, "Empty comment")
    me_ = user["email"].lower()
    db.add(models.KbComment(id=kb_core.new_id("cmt"), doc_id=d.id, author_email=me_, author_name=_name(db, me_), text=text[:4000], created_at=kb_core.now()))
    n = db.query(models.KbComment).filter(models.KbComment.doc_id == d.id).count() + 1
    for r in {(d.owner_email or "").lower(), (d.reviewer_email or "").lower()} - {me_, ""}:
        # one bell per page that updates in place: same type + ref today is replaced, not stacked
        prev = db.query(models.NexusNotification).filter(models.NexusNotification.type == "kb_comment", models.NexusNotification.recipient == r,
                                                        models.NexusNotification.ref_id == d.id, models.NexusNotification.actioned.is_(False)).first()
        if prev:
            prev.body = f"{n} comments. Latest from {_name(db, me_)}: {text[:160]}"
            prev.created_at = kb_core.now()
            prev.read_by = ""
        else:
            kb_core.notify(db, recipient=r, ntype="kb_comment", title="New Comment on a Page", body=f"{d.title}: {text[:160]}",
                           ref_id=d.id, item_name=d.title, sub=f"page:{d.id}", requested_by=me_)
    # @mentions (WP 5.9): a bell to each person named - only people in the
    # writer's company who may read this page, so a mention never leaks a page.
    sc = kb_access.scope(user, db)
    for e in list(dict.fromkeys(str(x).lower().strip() for x in (body.mentions or []) if str(x).strip()))[:10]:
        if e == me_ or not kb_access.in_scope(db, e, sc):
            continue
        if not db.query(models.NexusEmployee).filter(func.lower(models.NexusEmployee.work_email) == e).first():
            continue
        if not kb_access.may_read(d, {"email": e, "level": auth.level_for(e, db)}, db):
            continue
        kb_core.notify(db, recipient=e, ntype="kb_comment", title="You Were Mentioned", body=f"{_name(db, me_)} on {d.title}: {text[:160]}",
                       ref_id=d.id, item_name=d.title, sub=f"page:{d.id}", requested_by=me_)
    db.commit()
    return _comments(db, d)


# ----------------------------------------------------------------- revisions

def _rev_or_404(db: Session, rid: str) -> models.KbRevision:
    r = db.query(models.KbRevision).filter(models.KbRevision.id == rid).first()
    if not r:
        raise HTTPException(404, "Revision not found")
    return r


def _may_fix(r: models.KbRevision, d: models.KbDocument, user: dict) -> bool:
    """A revision in review is closed to its author and to editors. A Super
    Administrator, who may approve it whoever wrote it, may also correct it
    there (Neil, 01/01/2027: a change typed over someone else's revision in
    review was refused, and lost). The handbook keeps its own rule."""
    return r.status == "in_review" and not kb_handbook.is_handbook(d) and kb_access.self_approves(user)


def _rev_out(db: Session, r: models.KbRevision, d: models.KbDocument, user: dict) -> dict:
    blocks = kb_blocks.loads(r.blocks)
    live = kb_blocks.loads(d.blocks)
    ok, why = kb_access.can_approve(d, r.author_email, r.reviewer_email, user, db)
    me_ = user["email"].lower()
    return {"id": r.id, "doc_id": d.id, "page": _page_card(db, d, user), "base_version": r.base_version, "title": r.title or d.title,
            "summary": r.summary if r.summary is not None else d.summary, "blocks": blocks, "live_blocks": live, "live_title": d.title,
            "change_kind": r.change_kind, "change_note": r.change_note or "", "status": r.status, "author_email": r.author_email,
            "author_name": r.author_name or _name(db, r.author_email), "reviewer_email": r.reviewer_email,
            "reviewer_name": _name(db, r.reviewer_email) if r.reviewer_email else "", "review_note": r.review_note or "",
            "created_at": r.created_at, "updated_at": r.updated_at, "submitted_at": r.submitted_at,
            "next_version": kb_core.version_str(*kb_core.bump(d.major or 0, d.minor or 0, r.change_kind)),
            "diff": kb_blocks.diff_summary(live, blocks), "can_review": ok and r.status == "in_review", "why_not": "" if ok else why,
            "can_edit": (r.author_email or "").lower() == me_ or kb_access.can_edit_page(d, user, db), "can_fix": _may_fix(r, d, user),
            "mine": (r.author_email or "").lower() == me_,
            "requires_review": not kb_access.publishes_directly(d.page_type or "how_to"),
            "resign": (bool(d.require_ack) or kb_handbook.is_handbook(d)) and r.change_kind == "major", "comments": _comments(db, d),
            "headings": kb_blocks.headings(blocks)}


@router.post("/pages/{doc_id}/revisions", status_code=201)
def open_revision(doc_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    d = kb_access.get_page(db, doc_id, user)
    kb_access.assert_edit(d, user, db)
    kb_handbook.refuse_acting(d, user)
    handbook = kb_handbook.is_handbook(d)   # HR edits it with no Knowledge Base grant, and its first version is a revision too
    if not handbook and not kb_access.is_author(user, db):
        raise HTTPException(403, "You can't edit this page")
    if d.status != "approved" and not handbook:
        raise HTTPException(409, "Only a published page takes a revision; edit the draft directly")
    r = _open_revision(db, d.id)
    if r:
        return _rev_out(db, r, d, user)
    me_ = user["email"].lower()
    r = models.KbRevision(id=kb_core.new_id("rev"), doc_id=d.id, base_version=d.version or "", title=d.title, summary=d.summary or "",
                          blocks=d.blocks or kb_blocks.dumps(kb_blocks.loads(d.blocks)), change_kind="minor", change_note="", status="draft",
                          author_email=me_, author_name=_name(db, me_), reviewer_email="" if (d.reviewer_email or "").lower() == me_ else (d.reviewer_email or "").lower(),
                          created_at=kb_core.now(), updated_at=kb_core.now())
    db.add(r)
    kb_core.event(db, kind="revision_opened", actor=me_, doc_id=d.id, version=d.version, actor_name=r.author_name)
    db.commit()
    return _rev_out(db, r, d, user)


@router.get("/revisions/{rid}")
def get_revision(rid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    r = _rev_or_404(db, rid)
    d = kb_access.get_page(db, r.doc_id, user)
    me_ = user["email"].lower()
    if not (kb_access.can_edit_page(d, user, db) or (r.author_email or "").lower() == me_ or (r.reviewer_email or "").lower() == me_):
        raise HTTPException(404, "Revision not found")
    out = _rev_out(db, r, d, user)
    if kb_handbook.is_handbook(d):   # what the person approving it reads: the same list employees get afterwards
        out["changes"] = (kb_handbook_changes.heading_changes(d.title, out["title"], d.summary, out["summary"])
                          + kb_handbook_changes.changes(out["live_blocks"], out["blocks"]))
    return out


@router.patch("/revisions/{rid}")
def update_revision(rid: str, body: RevisionUpdate, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    r = _rev_or_404(db, rid)
    d = kb_access.get_page(db, r.doc_id, user)
    me_ = user["email"].lower()
    if not ((r.author_email or "").lower() == me_ or kb_access.can_edit_page(d, user, db)):
        raise HTTPException(403, "You can't edit this revision")
    kb_handbook.refuse_acting(d, user)
    if r.status not in ("draft", "changes_requested"):
        if not _may_fix(r, d, user):
            raise HTTPException(409, "This revision is in review, so it can't be changed until its reviewer answers")
        if me_ != (r.author_email or "").lower() and not db.query(models.KbEvent.id).filter(
                models.KbEvent.doc_id == d.id, models.KbEvent.kind == "revision_corrected", models.KbEvent.actor_email == me_,
                models.KbEvent.created_at >= (r.submitted_at or "")).first():
            # once a review, not once an autosave: the page's history says whose hand was in it
            kb_core.event(db, kind="revision_corrected", actor=me_, doc_id=d.id, version=d.version, actor_name=_name(db, me_))
    _check_rev(r, body.rev)
    if body.title is not None and body.title.strip():
        r.title = body.title.strip()[:300]
    if body.summary is not None:
        r.summary = body.summary.strip()[:300]
    if body.blocks is not None:
        r.blocks = kb_blocks.dumps(_clean_blocks(body.blocks, kb_handbook.is_handbook(d)))
    if body.change_kind in ("minor", "major"):
        r.change_kind = body.change_kind
    if body.change_note is not None:
        r.change_note = body.change_note[:1000]
    if body.reviewer_email is not None:
        r.reviewer_email = body.reviewer_email.lower()
    r.updated_at = kb_core.now()
    db.commit()
    return _rev_out(db, r, d, user)


@router.post("/revisions/{rid}/submit")
def submit_revision(rid: str, body: SubmitIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    r = _rev_or_404(db, rid)
    d = kb_access.get_page(db, r.doc_id, user)
    me_ = user["email"].lower()
    if not ((r.author_email or "").lower() == me_ or kb_access.can_edit_page(d, user, db)):
        raise HTTPException(403, "You can't submit this revision")
    kb_handbook.refuse_acting(d, user)
    if r.status not in ("draft", "changes_requested"):
        raise HTTPException(409, "Already in review")
    if body.reviewer_email is not None:
        r.reviewer_email = body.reviewer_email.strip().lower()
    if body.change_kind in ("minor", "major"):
        r.change_kind = body.change_kind
    if body.change_note:
        r.change_note = body.change_note[:1000]
    if kb_blocks.is_blank(kb_blocks.loads(r.blocks)):
        raise HTTPException(422, "The revision is empty")
    handbook = kb_handbook.is_handbook(d)
    if handbook and d.status == "approved" and not (r.change_note or "").strip():
        raise HTTPException(422, "Say what changed. Employees see it in the handbook's revision history.")
    # whoever sends it is its author: someone who rewrote another person's revision could approve their own words
    r.author_email, r.author_name = me_, _name(db, me_)
    if handbook:
        r.reviewer_email = ""
    elif kb_access.publishes_directly(d.page_type or "how_to") and kb_access.can_edit_page(d, user, db):
        return _merge_revision(db, r, d, user, note=r.change_note, approved_by=me_)
    if not handbook and not r.reviewer_email and not kb_access.collection_owner(db, d.collection_id) and not kb_access.self_approves(user):
        raise HTTPException(422, "Pick a reviewer")
    if not handbook:
        _not_their_own(db, user, r.reviewer_email or kb_access.collection_owner(db, d.collection_id))
    r.status = "in_review"
    r.submitted_at = kb_core.now()
    r.updated_at = kb_core.now()
    kb_bells.revision_changes_done(db, d.id)
    kb_core.event(db, kind="revision_submitted", actor=me_, doc_id=d.id, version=d.version, note=r.change_note, actor_name=_name(db, me_))
    what = f"{r.change_kind} change"
    if handbook:
        what = "to be signed again by everyone, a change" if r.change_kind == "major" else "a change"
    # a Super Administrator who sent it is taken to the review screen instead of a bell
    to = [e for e in kb_handbook.approvers(db) if e != me_] if handbook else [r.reviewer_email or kb_access.collection_owner(db, d.collection_id)]
    for who in to:
        kb_core.notify(db, recipient=who, ntype="kb_review_request", title="A Revision Is Waiting for Your Review",
                       body=f"{d.title}: {what} from {_name(db, me_)}" + (f" - {r.change_note[:120]}" if r.change_note else ""),
                       ref_id=d.id, item_name=d.title, sub=f"revision:{r.id}", requested_by=me_)
    db.commit()
    return _rev_out(db, r, d, user)


def _merge_revision(db: Session, r: models.KbRevision, d: models.KbDocument, user: dict, *, note: str, approved_by: str) -> dict:
    me_ = user["email"].lower()
    old_major = d.major or 0
    handbook = kb_handbook.is_handbook(d)
    if handbook:
        kb_handbook.shelve(db, d)   # one loaded before HR had a collection
    if handbook and r.change_kind == "major":
        d.require_ack = True   # Save and Get Acknowledged: from here on everyone it is for signs it
    kb_core.publish(db, d, blocks=kb_blocks.loads(r.blocks), title=r.title or d.title, summary=r.summary if r.summary is not None else d.summary,
                    change_kind=r.change_kind, change_note=r.change_note or note or "", author=r.author_email, approved_by=approved_by)
    r.status = "merged"
    r.decided_at = kb_core.now()
    r.decided_by = me_
    r.review_note = note or ""
    r.updated_at = kb_core.now()
    kb_bells.revision_left_review(db, d.id)
    kb_bells.revision_changes_done(db, d.id)
    kb_core.event(db, kind="published", actor=me_, doc_id=d.id, version=d.version, note=r.change_note or note or "", actor_name=_name(db, me_))
    if (r.author_email or "").lower() != me_:
        kb_core.notify(db, recipient=r.author_email, ntype="kb_approved", title="Your Revision Was Approved and Published",
                       body=f"{d.title} is now v{d.version}", ref_id=d.id, item_name=d.title, sub=f"page:{d.id}", requested_by=me_)
    # a new MAJOR version of a signed policy asks everyone again
    if handbook and r.change_kind == "major":   # kb_handbook.ask rings and emails everyone once this is saved
        bell_settle.settle(db, ref_id=d.id, types=(kb_handbook.SIGN_BELL,))
    elif d.require_ack and (d.major or 0) != old_major and not handbook:
        for e in kb_core.policy_audience_emails(db, d):
            kb_core.notify(db, recipient=e, ntype="kb_sign_required", title="A Policy Needs Your Signature Again",
                           body=f"{d.title} changed to v{d.version}" + (f": {r.change_note[:140]}" if r.change_note else ""), ref_id=d.id,
                           item_name=d.title, sub=f"page:{d.id}", requested_by=me_, dedupe_today=True)
    # translations fall out of date automatically (version != current)
    db.commit()
    return _rev_out(db, r, d, user)


@router.post("/revisions/{rid}/review")
def review_revision(rid: str, body: ReviewIn, background_tasks: BackgroundTasks,
                    user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    r = _rev_or_404(db, rid)
    d = kb_access.get_page(db, r.doc_id, user)
    db.refresh(r, with_for_update=True)   # two approvals at once published it twice
    if r.status != "in_review":
        raise HTTPException(409, "This revision is not in review")
    _check_rev(r, body.rev)
    kb_handbook.refuse_acting(d, user)
    ok, why = kb_access.can_approve(d, r.author_email, r.reviewer_email, user, db)
    if not ok:
        raise HTTPException(403, why)
    me_ = user["email"].lower()
    if body.decision == "approve":
        out = _merge_revision(db, r, d, user, note=body.note, approved_by=me_)
        if kb_handbook.is_handbook(d) and r.change_kind == "major":
            background_tasks.add_task(kb_handbook.ask_in_background)
        return out
    if body.decision == "request_changes":
        if not (body.note or "").strip():
            raise HTTPException(422, "Say what needs to change")
        r.status = "changes_requested"
        r.review_note = body.note
        r.decided_at = kb_core.now()
        r.decided_by = me_
        r.updated_at = kb_core.now()
        kb_bells.revision_left_review(db, d.id)
        kb_core.event(db, kind="changes_requested", actor=me_, doc_id=d.id, version=d.version, note=body.note, actor_name=_name(db, me_))
        kb_core.notify(db, recipient=r.author_email, ntype="kb_changes_requested", title="Changes Requested on Your Revision",
                       body=f"{d.title}: {body.note[:200]}", ref_id=d.id, item_name=d.title, sub=f"editor:{d.id}", requested_by=me_)
        db.commit()
        return _rev_out(db, r, d, user)
    raise HTTPException(422, "decision must be approve or request_changes")


@router.post("/revisions/{rid}/withdraw")
def withdraw_revision(rid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Back to a draft, by its author or the page's editors: with its reviewer
    away, a revision in review kept the page closed to everyone."""
    r = _rev_or_404(db, rid)
    d = kb_access.get_page(db, r.doc_id, user)
    me_ = user["email"].lower()
    if not ((r.author_email or "").lower() == me_ or kb_access.can_edit_page(d, user, db)):
        raise HTTPException(403, "You can't take back this revision")
    kb_handbook.refuse_acting(d, user)
    db.refresh(r, with_for_update=True)
    if r.status != "in_review":
        raise HTTPException(409, "This revision is not in review")
    r.status, r.updated_at = "draft", kb_core.now()
    kb_bells.revision_left_review(db, d.id)
    kb_core.event(db, kind="withdrawn", actor=me_, doc_id=d.id, version=d.version, actor_name=_name(db, me_))
    db.commit()
    return _rev_out(db, r, d, user)


@router.post("/revisions/{rid}/discard")
def discard_revision(rid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    r = _rev_or_404(db, rid)
    d = kb_access.get_page(db, r.doc_id, user)
    me_ = user["email"].lower()
    if not ((r.author_email or "").lower() == me_ or kb_access.can_edit_page(d, user, db)):
        raise HTTPException(403, "You can't discard this revision")
    kb_handbook.refuse_acting(d, user)
    if r.status == "merged":
        raise HTTPException(409, "Already published")
    r.status = "discarded"
    r.updated_at = kb_core.now()
    kb_bells.revision_left_review(db, d.id)
    kb_bells.revision_changes_done(db, d.id)
    kb_core.event(db, kind="revision_discarded", actor=me_, doc_id=d.id, version=d.version)
    db.commit()
    return {"ok": True}


# ----------------------------------------------------------------- sign-offs

def _names_match(typed: str, real: str) -> bool:
    norm = lambda s: re.sub(r"[^a-z]", "", (s or "").lower())  # noqa: E731
    t, r = norm(typed), norm(real)
    if not r or "@" in (real or ""):
        return len(t) >= 3
    return t == r or (len(t) >= 3 and (t in r or r in t))


@router.post("/pages/{doc_id}/sign")
def sign_page(doc_id: str, body: SignIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    d = kb_access.get_page(db, doc_id, user)
    if d.status != "approved" or not d.require_ack:
        raise HTTPException(409, "This page does not take signatures")
    if _signing(d) == "nexus_sign":
        raise HTTPException(409, "This policy is signed through Nexus Sign")
    me_ = user["email"].lower()
    if kb_handbook.is_handbook(d):
        if user.get("acting_as"):
            raise HTTPException(403, "Nobody signs the Employee Handbook for someone else. End Act As first.")
        if not kb_handbook.must_sign(db, me_):
            raise HTTPException(403, "The Employee Handbook is signed by California employees")
    if not body.version:   # a signature is for the version that was read, never whichever is live by now
        raise HTTPException(422, "Reload the page, then sign.")
    if body.version != (d.version or ""):
        raise HTTPException(409, "This page changed while you were reading it. Reload it, read the change, then sign.")
    real = _name(db, me_)
    typed = (body.typed_name or "").strip()
    if not _names_match(typed, real):
        raise HTTPException(422, f"Type your full name as it appears in Nexus: {real}")
    if kb_core.signature_for(db, d, me_):
        return kb_core.signoff_state(db, d, me_)
    text = d.content_text or kb_blocks.plain_text(kb_blocks.loads(d.blocks))
    zone = body.time_zone.strip() if person_zone.valid_zone(body.time_zone) else kb_core.zone_for(db, me_)
    s = models.KbSignature(id=kb_core.new_id("sig"), doc_id=d.id, version=d.version or "", major=d.major or 0, user_email=me_,
                           user_name=real, typed_name=typed[:200], signed_at=kb_core.now(), content_text=text,
                           content_hash=kb_core.content_hash(text), method="in_page", time_zone=zone,
                           signed_on=kb_core.day_in(zone))
    db.add(s)
    kb_core.event(db, kind="signed", actor=me_, doc_id=d.id, version=d.version, actor_name=real)
    from routers.kb_training import complete_plans
    complete_plans(db, me_)   # a path that ends on a policy
    db.commit()
    return kb_core.signoff_state(db, d, me_)


@router.get("/pages/{doc_id}/signatures")
def list_signatures(doc_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    d = kb_access.get_page(db, doc_id, user)
    if not kb_access.can_edit_page(d, user, db):
        raise HTTPException(403, "Only the page's editors see who signed")
    audience = kb_core.policy_audience_emails(db, d)
    kb_core.preload_signs(db, db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email.in_(list(audience))).all())
    sigs = db.query(models.KbSignature).filter(models.KbSignature.doc_id == d.id).all()
    current = {s.user_email: s for s in sigs if s.major == (d.major or 0)}
    older = {}
    for s in sigs:
        if s.major != (d.major or 0):
            older.setdefault(s.user_email, s)
    emps = {(e.work_email or "").lower(): e for e in db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email != "").all()}
    unsigned = []
    via_sign = _signing(d) == "nexus_sign"
    import kb_policy_sign
    for e in sorted(audience):
        if e in current:
            continue
        emp = emps.get(e)
        due = kb_core.signature_due(db, d, emp)
        env = kb_policy_sign.state_for(db, d, e) if via_sign else {"status": "", "reason": ""}
        unsigned.append({"email": e, "name": _name(db, e), "due": due, "overdue_days": max(0, kb_core.days_between(due, kb_core.today_for(db, e))),
                         "signed_older": older[e].version if e in older else "", "department": emp.department if emp else "",
                         "manager_email": (emp.manager_email or "").lower() if emp else "",
                         "envelope": env["status"], "declined_reason": env["reason"]})
    unsigned.sort(key=lambda x: (-x["overdue_days"], x["name"]))
    return {"version": d.version, "major": d.major, "signing": _signing(d), "audience_count": len(audience), "audience_text": _audience_text(db, d),
            "signed": [{"email": s.user_email, "name": s.user_name or _name(db, s.user_email), "typed_name": s.typed_name, "signed_at": s.signed_at,
                        "signed_on": kb_core.signed_day(db, s, s.user_email), "time_zone": s.time_zone or "", "version": s.version, "method": s.method} for s in sorted(current.values(), key=lambda s: s.signed_at or "", reverse=True)],
            "unsigned": unsigned, "signed_count": len([e for e in audience if e in current]),
            "extra_signers": [{"email": e, "name": s.user_name, "signed_at": s.signed_at} for e, s in current.items() if e not in audience]}


@router.post("/pages/{doc_id}/nudge")
def nudge_signers(doc_id: str, body: NudgeIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    d = kb_access.get_page(db, doc_id, user)
    if not kb_access.can_edit_page(d, user, db):
        raise HTTPException(403, "Only the page's editors can nudge")
    me_ = user["email"].lower()
    audience = kb_core.policy_audience_emails(db, d)
    named = {e.lower() for e in (body.emails or [])}
    targets = (named & audience) if named else audience   # never anyone outside the page's audience
    if _signing(d) == "nexus_sign" and d.status == "approved":
        # Resend: a fresh envelope to everyone named who has none open,
        # declined, expired and voided ones included (kb_policy_sign.py).
        import kb_policy_sign
        return {"nudged": kb_policy_sign.resend(db, d, targets, actor=me_), "resent": True}
    n = 0
    for e in targets:
        if kb_core.signature_for(db, d, e):
            continue
        if kb_core.notify(db, recipient=e, ntype="kb_sign_required", title="Please Sign the Employee Handbook" if kb_handbook.is_handbook(d) else "Please Sign a Policy", body=f"{d.title} v{d.version} is waiting for your signature",
                          ref_id=d.id, item_name=d.title, sub=f"page:{d.id}", requested_by=me_, dedupe_today=True, priority=1):
            n += 1
    db.commit()
    return {"nudged": n}


# ----------------------------------------------------------------- the Employee Handbook (kb_handbook.py)

@router.get("/handbook")
def get_handbook(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Where the handbook stands for the caller: Workday's row and Settings."""
    d = db.get(models.KbDocument, kb_handbook.PAGE_ID)
    can_edit = kb_handbook.is_editor(user, db)
    out = {"id": kb_handbook.PAGE_ID, "exists": d is not None and can_edit, "can_edit": can_edit, "available": False}
    if d is None:
        return out
    if kb_core.is_live(d) and kb_handbook.may_read(user, db):
        out.update({"available": True, "title": d.title, "version": d.version, **kb_core.signoff_state(db, d, user["email"])})
    if can_edit:
        rev = _open_revision(db, d.id)
        out.update({"title": d.title, "version": d.version, "status": d.status, "revision_status": rev.status if rev else "",
                    "revision_id": rev.id if rev and rev.status == "in_review" and kb_handbook.may_approve(user)[0] else ""})   # theirs to approve
    return out


@router.get("/handbook/history")
def handbook_history(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """What changed in each published version, for everyone who may read it."""
    kb_access.get_page(db, kb_handbook.PAGE_ID, user)
    rows = kb_handbook.history(db)
    for v in rows:
        v["author_name"] = _name(db, v.pop("author_email"))
        by = v.pop("approved_by")
        v["approved_by_name"] = _name(db, by) if by else ""
    return rows


@router.post("/handbook", status_code=201)
def load_handbook(body: HandbookLoad, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """HR's file becomes the first draft. Everything after that is edited here."""
    if not kb_handbook.is_editor(user, db):
        raise HTTPException(403, "Only HR for every company can load the Employee Handbook")
    blocks = _clean_blocks(body.blocks, True)
    if kb_blocks.is_blank(blocks):
        raise HTTPException(422, "That file has no handbook in it")
    if _open_revision(db, kb_handbook.PAGE_ID):
        raise HTTPException(409, "The Employee Handbook is already being edited. Finish or discard that draft first.")
    me_ = user["email"].lower()
    d = kb_handbook.load_page(db, title=body.title.strip()[:300] or "Employee Handbook", summary=body.summary.strip()[:300], blocks=blocks)
    kb_core.event(db, kind="created", actor=me_, doc_id=d.id, version=d.version, actor_name=_name(db, me_))
    db.commit()
    return {"id": d.id}


# ----------------------------------------------------------------- start as task

@router.post("/pages/{doc_id}/start-task", status_code=201)
def start_task(doc_id: str, body: StartTaskIn, background_tasks: BackgroundTasks,
               user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    d = kb_access.get_page(db, doc_id, user)
    if d.status != "approved":
        raise HTTPException(409, "Only a published page can be started as a task")
    steps_ = kb_blocks.step_list(kb_blocks.loads(d.blocks))
    if not steps_:
        raise HTTPException(422, "This page has no steps")
    from routers import tasks as tasks_router
    me_ = user["email"].lower()
    assignee = (body.assignee_email or me_).lower()
    desc = f"From the Knowledge Base: {d.title} ({d.doc_code or 'no code'}, v{d.version}).\n{(body.note or '').strip()}".strip()
    payload = tasks_router.TaskCreate(title=(body.title or d.title).strip()[:300], description=desc, priority=body.priority if body.priority in ("low", "medium", "high", "urgent") else "medium",
                                      assignee_emails=[assignee], project_id=body.project_id or "", due_on=(body.due_on or "")[:10],
                                      recurrence=body.recurrence or None, tags=["sop", d.doc_code.lower()] if d.doc_code else ["sop"])

    def before_commit(t):
        now = kb_core.now()
        for i, s in enumerate(steps_, start=1):
            title = s["title"][:480]
            if s["photoRequired"]:
                title = f"{title} (photo required)"
            db.add(models.TaskChecklistItem(id=tasks_router.gen_id(), task_id=t.id, title=title, done=False, assignee_email="",
                                            position=float(i), created_at=now, created_by=me_))
        t.checklist_total, t.checklist_done = len(steps_), 0
        t.origin_ref = f"kb:{d.id}"          # the task's From line (One Record Reference, 12/05/2026)
        db.add(models.KbTaskLink(id=kb_core.new_id("tl"), doc_id=d.id, version=d.version or "", task_id=t.id,
                                 recurring=bool(body.recurrence), created_by=me_, created_at=now))
        kb_core.event(db, kind="task_started", actor=me_, doc_id=d.id, version=d.version, note=f"task {t.id}", actor_name=_name(db, me_))

    out = tasks_router._create_task(payload, background_tasks, user, db, before_commit=before_commit)
    tid = out.get("id") if isinstance(out, dict) else getattr(out, "id", "")
    return {"task_id": tid, "code": out.get("code", "") if isinstance(out, dict) else "", "steps": len(steps_)}


@router.get("/pages/{doc_id}/tasks")
def page_tasks(doc_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    from routers.task_util import task_visible_to
    d = kb_access.get_page(db, doc_id, user)
    links = db.query(models.KbTaskLink).filter(models.KbTaskLink.doc_id == d.id).order_by(models.KbTaskLink.created_at.desc()).limit(50).all()
    out = []
    for L in links:
        t = db.query(models.Task).filter(models.Task.id == L.task_id).first()
        if not t or t.deleted_at or not task_visible_to(db, user, t):
            continue
        out.append({"task_id": t.id, "code": t.code, "title": t.title, "status": t.status, "completed": bool(t.completed), "assignee_email": t.assignee_email,
                    "assignee_name": _name(db, t.assignee_email), "due_on": t.due_on, "created_at": L.created_at, "version": L.version,
                    "checklist_done": t.checklist_done or 0, "checklist_total": t.checklist_total or 0, "recurring": bool(L.recurring)})
    runs = db.query(models.KbRun).filter(models.KbRun.doc_id == d.id).order_by(models.KbRun.started_at.desc()).limit(30).all()
    return {"tasks": out, "legacy_runs": [{"id": r.id, "user_name": r.user_name or _name(db, r.user_email), "status": r.status, "started_at": r.started_at,
                                           "completed_at": r.completed_at, "steps_done": len(json.loads(r.steps_done or "[]")), "step_count": r.step_count} for r in runs]}


# ----------------------------------------------------------------- media

@router.post("/media", status_code=201)
def upload_media(body: MediaIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    if not (kb_access.is_author(user, db) or kb_handbook.is_editor(user, db)):   # HR adds the handbook's pictures with no Knowledge Base grant
        raise HTTPException(403, "Only Knowledge Base editors can add files")
    try:
        url = kb_media.upload_data_url(body.data, folder=re.sub(r"[^a-z0-9-]", "", (body.folder or "pages").lower()) or "pages")
    except ValueError as e:
        raise HTTPException(400, str(e))
    except RuntimeError as e:
        raise HTTPException(503, str(e))
    return {"url": url}


class VideoUploadIn(BaseModel):
    content_type: str
    size: int


@router.post("/media/video-upload")
def video_upload_link(body: VideoUploadIn, user: dict = Depends(require_author)):
    """A one-time signed link to upload a training video straight to the
    private kb-media bucket (WP 5.10); the page keeps the returned URL."""
    try:
        return kb_media.signed_video_upload(body.content_type, int(body.size or 0))
    except ValueError as e:
        raise HTTPException(422, str(e))
    except RuntimeError as e:
        raise HTTPException(503, str(e))


# ----------------------------------------------------------------- import / jobs

def _job_out(j: models.KbJob) -> dict:
    try:
        result = json.loads(j.result) if j.result else None
    except ValueError:
        result = None
    return {"id": j.id, "kind": j.kind, "status": j.status, "progress": j.progress, "total": j.total, "error": j.error or "",
            "result": result, "doc_id": j.doc_id, "created_at": j.created_at, "updated_at": j.updated_at}


def _update_job(job_id: str, **fields) -> None:
    db = SessionLocal()
    try:
        j = db.query(models.KbJob).filter(models.KbJob.id == job_id).first()
        if j:
            for k, v in fields.items():
                setattr(j, k, v)
            j.updated_at = kb_core.now()
            db.commit()
    finally:
        db.close()


def _run_import(job_id: str) -> None:
    db = SessionLocal()
    try:
        j = db.query(models.KbJob).filter(models.KbJob.id == job_id).first()
        if not j:
            return
        inp = json.loads(j.input or "{}")
        collections, tags, dept_names = _filer_lists(db)
        my_dept = _my_department(db, j.created_by or "")
        pages = [(d.id, d.title, d.doc_code) for d in db.query(models.KbDocument).filter(models.KbDocument.status != "archived").all()]
    finally:
        db.close()
    text = inp.get("text") or ""
    images = inp.get("images") or {}
    sections = kb_ai.split_sections(text)
    _update_job(job_id, status="running", total=len(sections) + 1, progress=0)
    # images first, so markers can be swapped for real URLs
    img_urls: dict[str, str] = {}
    for k, data in images.items():
        try:
            img_urls[str(k)] = kb_media.upload_data_url(data, folder="imports")
        except Exception:  # noqa: BLE001
            img_urls[str(k)] = ""
    content: list[dict] = []
    warnings: list[str] = []
    failed: list[dict] = []
    for i, sec in enumerate(sections, start=1):
        pos = f"section {i} of {len(sections)}" if len(sections) > 1 else "the whole"
        if not kb_ai.available():
            # AI off (the default): plain structure from the text, no per-section
            # "not available" warning - nothing failed, it just was not asked.
            blocks = kb_blocks.from_plain_text(sec["text"])
            if sec["title"]:
                blocks["content"].insert(0, kb_blocks.heading(sec["title"], 2))
            content.extend(blocks.get("content") or [])
            _update_job(job_id, progress=i)
            continue
        try:
            shots =[v for v in images.values()] if (i == 1 and len(text) < 400 and images) else []
            blocks = kb_ai.format_text(sec["text"], title=inp.get("title") or "", page_type=inp.get("page_type") or "", position=pos, images=shots)
            blocks = kb_blocks.sanitize(blocks, image_ok=lambda u: True)
        except kb_ai.AiError as e:
            warnings.append(f"Section {i} ({sec['title'] or 'untitled'}): {e}. Its text is kept as plain paragraphs.")
            failed.append({"index": i, "title": sec["title"], "reason": str(e)})
            blocks = kb_blocks.from_plain_text(sec["text"])
            if sec["title"]:
                blocks["content"].insert(0, kb_blocks.heading(sec["title"], 2))
        content.extend(blocks.get("content") or [])
        _update_job(job_id, progress=i)
    # swap [[IMG#]] markers
    def fix_images(node: dict) -> None:
        if node.get("type") == "image":
            src = str((node.get("attrs") or {}).get("src") or "")
            m = _IMG_MARK.match(src)
            if m:
                node["attrs"]["src"] = img_urls.get(m.group(1), "")
        if node.get("type") == "step":
            ph = []
            for p in (node.get("attrs") or {}).get("photos") or []:
                m = _IMG_MARK.match(str(p))
                ph.append(img_urls.get(m.group(1), "") if m else p)
            node["attrs"]["photos"] = [p for p in ph if p]
        if node.get("type") == "text" and _IMG_MARK.search(node.get("text") or ""):
            node["text"] = _IMG_MARK.sub("", node["text"])
        for c in node.get("content") or []:
            if isinstance(c, dict):
                fix_images(c)
    docd = {"type": "doc", "content": content}
    fix_images(docd)
    # images the model never placed: appended so none is lost
    placed = set(kb_blocks.image_urls(docd))
    for k, u in img_urls.items():
        if u and u not in placed:
            content.append(kb_blocks.image(u, f"Image {k}"))
    docd = kb_blocks.sanitize(docd, image_ok=kb_media.is_storage_url)
    # Filing: the rules filer always runs (type from the shape, departments
    # and collection from names in the text); with AI on, its picks win
    # where it gave one, the rules fill the rest.
    meta = kb_filer.suggest(title=inp.get("title") or "", text=text, blocks=docd, collections=collections,
                            departments=dept_names, tags=tags, my_department=my_dept)
    try:
        if kb_ai.available():
            ai_meta = kb_ai.suggest_meta(text, collections=collections, tags=tags)
            meta = {**meta, **{k: v for k, v in (ai_meta or {}).items() if v}, "by": "nexus"}
    except kb_ai.AiError as e:
        warnings.append(f"Filing suggestions: {e}")
    # a possible existing page with the same title
    title = (meta.get("title") or inp.get("title") or "").strip().lower()
    match = None
    norm = lambda s: re.sub(r"[^a-z0-9]+", " ", (s or "").lower()).strip()  # noqa: E731
    if title:
        for pid, ptitle, pcode in pages:
            if norm(ptitle) == norm(title) or (len(norm(title)) > 12 and norm(title) in norm(ptitle)):
                match = {"id": pid, "title": ptitle, "code": pcode or ""}
                break
    _update_job(job_id, status="done", progress=len(sections) + 1,
                result=json.dumps({"blocks": docd, "warnings": warnings, "failed_sections": failed, "sections": len(sections),
                                   "suggested": meta, "possible_match": match, "images": len([u for u in img_urls.values() if u])}))


class ConvertIn(BaseModel):
    body: dict                       # the browser's reading of the Word / PDF file (TipTap JSON)
    title: str = ""
    original: Optional[dict] = None  # {"url", "name", "size", "mime"}: the file itself, kept on the page


@router.post("/import/convert")
def convert_import(body: ConvertIn, user: dict = Depends(require_author), db: Session = Depends(get_db)):
    """Import As Is (Oct 29 2026): a Word or PDF file becomes page blocks with
    no AI. The browser reads the file (lib/docxToTiptap.js for Word, the PDF
    text reader for PDF) and uploads its pictures to kb-media; this turns
    that into the page's own block shape. Headings, lists, tables, bold and
    pictures keep their place; fonts, colors and page layout do not. The
    original file is attached at the end so nothing is lost. Nothing is
    saved here - the result opens in the editor as a draft."""
    raw = json.dumps(body.body)
    if len(raw) > 3_000_000:
        raise HTTPException(413, "That file is too long to import in one page. Split it into smaller files.")
    blocks, _ = kb_blocks.from_tiptap_document({"body": body.body}, image_ok=kb_media.is_storage_url)
    content = [n for n in blocks.get("content") or [] if not (n.get("type") == "paragraph" and not n.get("content"))]
    title = (body.title or "").strip()
    # a Word file that opens with its own title: that line becomes the page title
    if content and content[0].get("type") == "heading" and (content[0].get("attrs") or {}).get("level") == 1:
        first = kb_blocks.node_text(content[0]).strip()
        if first and len(first) <= 120:
            title, content = first, content[1:]
    o = body.original or {}
    url = str(o.get("url") or "")
    if url and kb_media.is_storage_url(url) and url.startswith(kb_media.storage_prefix() or "\0"):
        content.append(kb_blocks.heading("Original File", 2))
        content.append(kb_blocks.file_block(url, str(o.get("name") or "Original file")[:200], int(o.get("size") or 0), str(o.get("mime") or "")[:100]))
    out = kb_blocks.sanitize(kb_blocks.doc(content or None), image_ok=kb_media.is_storage_url)
    words = kb_blocks.word_count(out)
    # Filing by rules (kb_filer): type, departments, collection and tags
    # prefilled from the text, each with its reason; the author adjusts.
    collections, tags, dept_names = _filer_lists(db)
    suggested = kb_filer.suggest(title=title, text=kb_blocks.plain_text(out), blocks=out, collections=collections,
                                 departments=dept_names, tags=tags, my_department=_my_department(db, user["email"]))
    return {"blocks": out, "title": title[:300], "words": words, "images": len(kb_blocks.image_urls(out)),
            "tables": sum(1 for n in out.get("content") or [] if n.get("type") == "table"), "suggested": suggested}


@router.post("/import", status_code=202)
def start_import(body: ImportIn, background_tasks: BackgroundTasks, user: dict = Depends(require_author), db: Session = Depends(get_db)):
    text = (body.text or "").strip()
    if not text:
        raise HTTPException(422, "Nothing to import")
    if len(text) > 600000:
        raise HTTPException(413, "That is more than 600,000 characters. Split the file.")
    images = {str(k): v for k, v in (body.images or {}).items() if isinstance(v, str) and v.startswith("data:image")}
    if len(images) > 60:
        raise HTTPException(413, "At most 60 images per import")
    j = models.KbJob(id=kb_core.new_id("job"), kind="import", status="queued", progress=0, total=0,
                     input=json.dumps({"text": text, "title": body.title or "", "source_name": body.source_name or "", "images": images, "page_type": body.page_type or ""}),
                     result="", error="", created_by=user["email"].lower(), created_at=kb_core.now(), updated_at=kb_core.now())
    db.add(j)
    db.commit()
    background_tasks.add_task(_run_import, j.id)
    return _job_out(j)


@router.get("/jobs/{job_id}")
def get_job(job_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    j = db.query(models.KbJob).filter(models.KbJob.id == job_id).first()
    if not j or (j.created_by != user["email"].lower() and not kb_access.is_manage(user, db)):
        raise HTTPException(404, "Job not found")
    kb_access.assert_wall(j, user, db, owner_attr="created_by")
    return _job_out(j)


@router.post("/pages/{doc_id}/suggest")
def suggest(doc_id: str, body: SuggestIn, user: dict = Depends(require_author), db: Session = Depends(get_db)):
    d = kb_access.get_page(db, doc_id, user)
    kb_access.assert_edit(d, user, db)
    if not kb_ai.available():
        raise HTTPException(503, "Nexus is not available on this server")
    blocks = _clean_blocks(body.blocks) if body.blocks else kb_blocks.loads(d.blocks)
    try:
        out = kb_ai.suggestions(blocks, body.instruction or "", title=d.title)
    except kb_ai.AiError as e:
        raise HTTPException(502, str(e))
    return {"suggestions": out}


def _run_translate(job_id: str) -> None:
    db = SessionLocal()
    try:
        j = db.query(models.KbJob).filter(models.KbJob.id == job_id).first()
        if not j:
            return
        inp = json.loads(j.input or "{}")
        d = db.query(models.KbDocument).filter(models.KbDocument.id == j.doc_id).first()
        if not d:
            j.status, j.error = "failed", "Page not found"
            db.commit()
            return
        j.status = "running"
        db.commit()
        try:
            out = kb_ai.translate(kb_blocks.loads(d.blocks), d.title, inp.get("lang") or "")
        except kb_ai.AiError as e:
            j.status, j.error, j.updated_at = "failed", str(e), kb_core.now()
            db.commit()
            return
        try:
            t = json.loads(d.translations or "{}")
        except ValueError:
            t = {}
        t[inp["lang"]] = {"title": out["title"], "blocks": out["blocks"], "version": d.version or "", "at": kb_core.now(), "by": j.created_by}
        d.translations = json.dumps(t, ensure_ascii=False)
        kb_core.event(db, kind="translated", actor=j.created_by, doc_id=d.id, version=d.version, note=kb_ai.LANGS[inp["lang"]])
        j.status, j.progress, j.total, j.updated_at = "done", 1, 1, kb_core.now()
        j.result = json.dumps({"lang": inp["lang"]})
        db.commit()
    finally:
        db.close()


@router.post("/pages/{doc_id}/translate", status_code=202)
def translate_page(doc_id: str, body: TranslateIn, background_tasks: BackgroundTasks, user: dict = Depends(require_author), db: Session = Depends(get_db)):
    d = kb_access.get_page(db, doc_id, user)
    kb_access.assert_edit(d, user, db)
    if body.lang not in kb_ai.LANGS:
        raise HTTPException(422, "Spanish (es) or Hindi (hi)")
    if not kb_ai.available():
        raise HTTPException(503, "Nexus is not available on this server")
    j = models.KbJob(id=kb_core.new_id("job"), kind="translate", status="queued", doc_id=d.id, input=json.dumps({"lang": body.lang}),
                     created_by=user["email"].lower(), created_at=kb_core.now(), updated_at=kb_core.now())
    db.add(j)
    db.commit()
    background_tasks.add_task(_run_translate, j.id)
    return _job_out(j)


@router.get("/pages/{doc_id}/translations/{lang}")
def get_translation(doc_id: str, lang: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    d = kb_access.get_page(db, doc_id, user)
    try:
        t = json.loads(d.translations or "{}")
    except ValueError:
        t = {}
    v = t.get(lang)
    if not isinstance(v, dict):
        raise HTTPException(404, "No translation yet")
    return {"lang": lang, "title": v.get("title") or d.title, "blocks": kb_blocks.loads(v.get("blocks")), "version": v.get("version") or "",
            "outdated": (v.get("version") or "") != (d.version or ""), "at": v.get("at") or "", "headings": kb_blocks.headings(kb_blocks.loads(v.get("blocks")))}


# ----------------------------------------------------------------- requests

@router.post("/requests", status_code=201)
def request_page(body: RequestIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    q = (body.query or "").strip()
    if not q:
        raise HTTPException(422, "Say what you were looking for")
    me_ = user["email"].lower()
    r = models.KbPageRequest(id=kb_core.new_id("req"), query=q[:300], note=(body.note or "")[:1000], collection_id=body.collection_id or "",
                             user_email=me_, user_name=_name(db, me_), status="open", created_at=kb_core.now())
    db.add(r)
    who = kb_access.collection_owner(db, body.collection_id) if body.collection_id else ""
    for m in ([who] if who else kb_access.kb_managers(db)):
        kb_core.notify(db, recipient=m, ntype="kb_page_request", title="Someone Needs a Page", body=f"\"{q[:160]}\" from {r.user_name}",
                       ref_id=r.id, item_name=q[:100], sub="health", requested_by=me_, dedupe_today=True)
    db.commit()
    return {"id": r.id, "status": "open"}


# ----------------------------------------------------------------- manage: health, activity, migration

# What the Health screen lists as searches with no good answer: the
# Knowledge Base's own search only. What people type into the Help search
# and Ask Nexus, and ticket titles from the ticket form, reach administrators
# only, in Help Signals - collection owners at any company read this list,
# and free text typed for help is not theirs to read.
_HEALTH_MISS_SOURCES = ("kb",)


@router.get("/export")
def export_kb(format: str = Query("pdf"), collection: str = "", user: dict = Depends(require_author), db: Session = Depends(get_db)):
    """Export the Knowledge Base for audit or backup (WP 5.11, Oct 29 2026):
    every published page the caller may read, or one collection, as a PDF or
    a Word file. Manage exports anything; a collection owner their collection."""
    import io
    from fastapi.responses import StreamingResponse
    me_ = user["email"].lower()
    manage = kb_access.is_manage(user, db)
    if collection:
        col = _collection(db, collection)
        if not col:
            raise HTTPException(404, "Collection not found")
        if not (manage or kb_access.owns_collection(user, db, collection)):
            raise HTTPException(403, "The collection owner or a Knowledge Base manager exports it")
        kids = {c.id for c in db.query(models.KbCollection).filter(models.KbCollection.parent_id == collection).all()}
        pages = [d for d in _published(db, user) if d.collection_id in kids | {collection}]
        label = col.name
    else:
        if not manage:
            raise HTTPException(403, "A Knowledge Base manager exports everything")
        pages = _published(db, user)
        label = "All Pages"
    if format not in ("pdf", "docx"):
        raise HTTPException(422, "PDF or Word")
    pages.sort(key=lambda d: ((d.doc_code or "~"), (d.title or "").lower()))
    today = kb_core.today()
    us = f"{today[5:7]}/{today[8:10]}/{today[:4]}"

    def meta(d) -> str:
        v = d.verified_at or ""
        return " · ".join(x for x in (d.doc_code or "", f"Version {d.version}", f"Verified {v[5:7]}/{v[8:10]}/{v[:4]}" if len(v) >= 10 else "") if x)

    def text_of(d) -> str:
        return d.content_text or kb_blocks.plain_text(kb_blocks.loads(d.blocks))
    buf = io.BytesIO()
    if format == "docx":
        import docx
        doc = docx.Document()
        doc.add_heading(f"Greens Global Knowledge Base - {label}", 0)
        doc.add_paragraph(f"Exported {us} by {_name(db, me_)} · {len(pages)} pages")
        for d in pages:
            doc.add_page_break()
            doc.add_heading(d.title or "Untitled", 1)
            doc.add_paragraph(meta(d)).italic = True
            for para in text_of(d).splitlines():
                if para.strip():
                    doc.add_paragraph(para.strip())
        doc.save(buf)
        mime, ext = "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "docx"
    else:
        from reportlab.lib.pagesizes import letter
        from reportlab.lib.utils import simpleSplit
        from reportlab.pdfgen import canvas as rl_canvas
        W, H = letter
        m = 0.08 * W
        cv = rl_canvas.Canvas(buf, pagesize=letter)
        cv.setTitle(f"Knowledge Base - {label}")
        y = [H - m]

        def line(s: str, font="Helvetica", size=10.0, gap=13.0):
            for part in simpleSplit(s, font, size, W - 2 * m) or [""]:
                if y[0] - gap < m:
                    cv.showPage()
                    y[0] = H - m
                cv.setFont(font, size)
                cv.drawString(m, y[0], part)
                y[0] -= gap
        line(f"Greens Global Knowledge Base - {label}", "Helvetica-Bold", 18, 24)
        line(f"Exported {us} by {_name(db, me_)} · {len(pages)} pages", size=10)
        for d in pages:
            cv.showPage()
            y[0] = H - m
            line(d.title or "Untitled", "Helvetica-Bold", 15, 20)
            line(meta(d), "Helvetica-Oblique", 9, 14)
            y[0] -= 6
            for para in text_of(d).splitlines():
                line(para.strip())
        cv.save()
        mime, ext = "application/pdf", "pdf"
    kb_core.event(db, kind="exported", actor=me_, note=f"{label}: {len(pages)} pages ({ext})", actor_name=_name(db, me_))
    db.commit()
    name = re.sub(r"[^A-Za-z0-9 -]", "", f"Knowledge Base - {label} - {today[5:7]}-{today[8:10]}-{today[:4]}")
    buf.seek(0)
    return StreamingResponse(buf, media_type=mime, headers={"Content-Disposition": f'attachment; filename="{name}.{ext}"'})


@router.get("/reports/reading")
def reading_report(days: int = Query(30, ge=7, le=365), user: dict = Depends(require_author), db: Session = Depends(get_db)):
    """Page view report (WP 5.4, Oct 29 2026): most read, never opened and
    reading by team, over the pages the caller looks after (Manage: every page
    they may read; an owner: their pages and collections - Health's rule).
    Counts and department names only - never who read what."""
    from datetime import datetime, timedelta, timezone
    me_ = user["email"].lower()
    manage = kb_access.is_manage(user, db)
    owned = {c.id for c in db.query(models.KbCollection).filter(models.KbCollection.owner_email == me_).all()}
    pages = [d for d in _published(db, user) if manage or (d.owner_email or "").lower() == me_ or d.collection_id in owned]
    ids = {d.id for d in pages}
    since = (datetime.now(timezone.utc) - timedelta(days=days)).date().isoformat()
    rows = [v for v in db.query(models.KbView).filter(models.KbView.day >= since).all() if v.doc_id in ids] if ids else []
    sc = kb_access.scope(user, db)
    emps = {(e.work_email or "").lower(): e for e in db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email != "").all()}
    per: dict[str, dict] = {}
    teams: dict[str, dict] = {}
    for v in rows:
        p = per.setdefault(v.doc_id, {"views": 0, "readers": set(), "last_day": ""})
        p["views"] += v.count or 0
        p["readers"].add((v.user_email or "").lower())
        p["last_day"] = max(p["last_day"], v.day or "")
        emp = emps.get((v.user_email or "").lower())
        if emp is None or (sc is not None and not auth.company_ok(emp.company or "", sc, shared_when_blank=True)):
            continue
        t = teams.setdefault(emp.department or "No Department", {"views": 0, "readers": set()})
        t["views"] += v.count or 0
        t["readers"].add((v.user_email or "").lower())
    by_id = {d.id: d for d in pages}

    def card(did: str, p: dict) -> dict:
        d = by_id[did]
        return {"id": d.id, "title": d.title, "code": d.doc_code or "", "page_type": d.page_type or "", "views": p["views"],
                "readers": len(p["readers"]), "last_day": p["last_day"]}
    top = sorted(per.items(), key=lambda kv: (-kv[1]["views"], by_id[kv[0]].title.lower()))[:20]
    never = sorted((d for d in pages if d.id not in per), key=lambda d: (d.published_at or ""))
    return {
        "days": days,
        "totals": {"pages": len(pages), "views": sum(p["views"] for p in per.values()),
                   "readers": len({r for p in per.values() for r in p["readers"]}), "never_opened": len(never)},
        "most_read": [card(did, p) for did, p in top],
        "never_opened": [{"id": d.id, "title": d.title, "code": d.doc_code or "", "page_type": d.page_type or "",
                          "published_at": d.published_at or ""} for d in never[:40]],
        "by_team": sorted(({"department": k, "views": t["views"], "readers": len(t["readers"])} for k, t in teams.items()),
                          key=lambda x: -x["views"]),
    }


@router.get("/health")
def health(user: dict = Depends(require_keeper), db: Session = Depends(get_db)):
    me_ = user["email"].lower()
    manage = kb_access.is_manage(user, db)
    owned = {c.id for c in db.query(models.KbCollection).filter(models.KbCollection.owner_email == me_).all()}
    pub = _published(db, user)
    pub_ids = {d.id for d in pub}

    def mine(d: models.KbDocument) -> bool:
        return manage or (d.owner_email or "").lower() == me_ or d.collection_id in owned
    stale = []
    for d in pub:
        rs = kb_core.review_state(db, d)
        if rs["stale"] and mine(d):
            stale.append({**_page_card(db, d, user), "days_overdue": rs["days_overdue"], "next_review": rs["next_review"]})
    stale.sort(key=lambda x: -x["days_overdue"])
    flags = []
    for f in db.query(models.KbFlag).filter(models.KbFlag.status == "open").order_by(models.KbFlag.created_at.desc()).all():
        d = db.query(models.KbDocument).filter(models.KbDocument.id == f.doc_id).first()
        if d and d.id in pub_ids and mine(d):   # pub is walled: never another company's page
            flags.append({"id": f.id, "doc_id": d.id, "title": d.title, "code": d.doc_code or "", "text": f.text, "user_name": f.user_name or _name(db, f.user_email),
                          "created_at": f.created_at, "version": f.version})
    reqs = [{"id": r.id, "query": r.query, "note": r.note, "user_name": r.user_name, "created_at": r.created_at, "collection_id": r.collection_id,
             "assigned_to": r.assigned_to or "", "assigned_name": _name(db, r.assigned_to) if r.assigned_to else ""}
            for r in kb_access.wall_rows(db.query(models.KbPageRequest).filter(models.KbPageRequest.status == "open").order_by(models.KbPageRequest.created_at.desc()).all(),
                                         user, db, owner_attr="user_email")
            if manage or (r.collection_id in owned)]
    drafts = [_page_card(db, d, user) for d in kb_access.visible_pages(db.query(models.KbDocument).filter(models.KbDocument.status.in_(("draft", "changes_requested"))).all(), user, db) if mine(d)]
    in_review = [_page_card(db, d, user) for d in kb_access.visible_pages(db.query(models.KbDocument).filter(models.KbDocument.status == "in_review").all(), user, db) if mine(d)]
    unmigrated = db.query(models.KbDocument).filter(models.KbDocument.migrated_at == "").count()
    return {
        "stats": {"published": len(pub), "stale": len(stale), "flags": len(flags), "drafts": len(drafts), "in_review": len(in_review),
                  "requests": len(reqs), "unmigrated": unmigrated,
                  "signatures_outstanding": sum(1 for d in pub if d.require_ack for e in kb_core.policy_audience_emails(db, d) if not kb_core.signature_for(db, d, e)) if manage else 0},
        "review_queue": _review_queue(db, user), "stale": stale[:60], "flags": flags[:60], "requests": reqs[:60],
        "misses": kb_search.misses(db, sources=_HEALTH_MISS_SOURCES, scope=kb_access.scope(user, db)) if manage or owned else [],
        "synonyms": kb_search.custom_groups(db) if manage else [], "drafts": drafts[:60], "in_review": in_review[:60],
        "activity": activity(limit=40, user=user, db=db),
    }


@router.get("/activity")
def activity(limit: int = Query(60, ge=1, le=300), doc_id: str = "", user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    q = db.query(models.KbEvent)
    if doc_id:
        kb_access.get_page(db, doc_id, user)
        q = q.filter(models.KbEvent.doc_id == doc_id)
    rows = q.order_by(models.KbEvent.created_at.desc()).limit(limit * 3).all()
    visible = {d.id: d for d in kb_access.visible_pages(db.query(models.KbDocument).all(), user, db)}
    courses = {c.id: c for c in db.query(models.KbCourse).filter(models.KbCourse.id.in_({e.course_id for e in rows if e.course_id})).all()}
    sc = kb_access.scope(user, db)
    out = []
    for e in rows:
        if e.doc_id and e.doc_id not in visible:
            continue
        d = visible.get(e.doc_id) if e.doc_id else None
        c = courses.get(e.course_id) if e.course_id else None
        # who signed, declined (and why) or reported what is for the page's editors, as its signature list is
        if d is not None and (e.kind == "flagged" or e.kind.startswith("sign")) and (e.actor_email or "").lower() != user["email"].lower() and not kb_access.can_edit_page(d, user, db):
            continue
        # A course event follows the course's wall; one about neither a page
        # nor a course follows the person who did it (Oct 29 2026).
        if e.course_id and not e.doc_id and (not c or not kb_access.wall_rows([c], user, db) or not kb_access.can_see_course(c, user, db)):
            continue
        if not e.doc_id and not e.course_id and not kb_access.in_scope(db, e.actor_email or "", sc):
            continue
        out.append({"id": e.id, "kind": e.kind, "version": e.version, "actor_email": e.actor_email, "actor_name": e.actor_name or _name(db, e.actor_email),
                    "note": e.note, "created_at": e.created_at, "doc_id": e.doc_id, "course_id": e.course_id,
                    "title": (d.title if d else (c.title if c else "")), "code": (d.doc_code if d else (c.course_code if c else "")) or ""})
        if len(out) >= limit:
            break
    return out


@router.post("/flags/{fid}/resolve")
def resolve_flag(fid: str, body: ResolveIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    f = db.query(models.KbFlag).filter(models.KbFlag.id == fid).first()
    if not f:
        raise HTTPException(404, "Not found")
    d = kb_access.get_page(db, f.doc_id, user)
    kb_access.assert_edit(d, user, db)
    me_ = user["email"].lower()
    f.status, f.resolved_at, f.resolved_by, f.resolution = "resolved", kb_core.now(), me_, (body.resolution or "")[:500]
    kb_bells.flag_resolved(db, d.id)
    kb_core.event(db, kind="flag_resolved", actor=me_, doc_id=d.id, version=d.version, note=body.resolution or "", actor_name=_name(db, me_))
    if f.user_email and f.user_email != me_:
        kb_core.notify(db, recipient=f.user_email, ntype="kb_flag_resolved", title="Thanks, That Page Was Fixed",
                       body=f"{d.title}" + (f": {body.resolution[:160]}" if body.resolution else ""), ref_id=d.id, item_name=d.title, sub=f"page:{d.id}", requested_by=me_)
    db.commit()
    return {"ok": True}


@router.post("/requests/{rid}/close")
def close_request(rid: str, body: ResolveIn, user: dict = Depends(require_keeper), db: Session = Depends(get_db)):
    r = db.query(models.KbPageRequest).filter(models.KbPageRequest.id == rid).first()
    if not r:
        raise HTTPException(404, "Not found")
    kb_access.assert_wall(r, user, db, owner_attr="user_email")   # the asker's company
    me_ = user["email"].lower()
    r.status, r.closed_at, r.closed_by = "done", kb_core.now(), me_
    kb_bells.request_closed(db, r.id)
    note = (body.resolution or "").strip()
    if note.startswith("kb_"):
        r.doc_id = note
        note = ""
    r.close_note = note[:500]   # the word back to the asker (WP 4.3) - it used to be dropped
    if r.user_email and r.user_email != me_:
        d = db.query(models.KbDocument).filter(models.KbDocument.id == r.doc_id).first() if r.doc_id else None
        kb_core.notify(db, recipient=r.user_email, ntype="kb_request_done", title="The Page You Asked For Is Ready" if d else "About the Page You Asked For",
                       body=(d.title if d else r.query) + (f": {note[:300]}" if note else ""), ref_id=d.id if d else r.id,
                       item_name=d.title if d else r.query, sub=f"page:{d.id}" if d else "index", requested_by=me_)
    kb_core.event(db, kind="request_closed", actor=me_, note=f"{r.query}" + (f" - {note}" if note else ""), actor_name=_name(db, me_))
    db.commit()
    return {"ok": True}


class AssignIn(BaseModel):
    email: str


class SynonymsIn(BaseModel):
    groups: list


@router.get("/synonyms")
def get_synonyms(user: dict = Depends(require_author), db: Session = Depends(get_db)):
    """The synonym groups Manage added from real misses (WP 4.4)."""
    return {"groups": kb_search.custom_groups(db)}


@router.put("/synonyms")
def put_synonyms(body: SynonymsIn, user: dict = Depends(require_manage), db: Session = Depends(get_db)):
    """Replace the custom synonym groups (organization-wide: search words are
    not company data). Each group 2-12 words; 60 groups at most."""
    import cache
    groups = kb_search.clean_groups(body.groups)
    row = db.query(models.NexusSetting).filter(models.NexusSetting.key == kb_search.SYN_KEY).first()
    if not row:
        row = models.NexusSetting(key=kb_search.SYN_KEY)
        db.add(row)
    row.value = json.dumps(groups)
    row.updated_by = user["email"].lower()
    row.updated_at = kb_core.now()
    kb_core.event(db, kind="synonyms_changed", actor=user["email"], note="; ".join(", ".join(g) for g in groups)[:900],
                  actor_name=_name(db, user["email"].lower()))
    db.commit()
    cache.settings_config.invalidate(kb_search.SYN_KEY)
    return {"groups": groups}


@router.post("/requests/{rid}/assign")
def assign_request(rid: str, body: AssignIn, user: dict = Depends(require_keeper), db: Session = Depends(get_db)):
    """Manage > Health (WP 4.3): give a page request to someone to write.
    They must be a Knowledge Base author inside the asker's company wall."""
    r = db.query(models.KbPageRequest).filter(models.KbPageRequest.id == rid, models.KbPageRequest.status == "open").first()
    if not r:
        raise HTTPException(404, "Not found")
    kb_access.assert_wall(r, user, db, owner_attr="user_email")
    who = (body.email or "").strip().lower()
    emp = db.query(models.NexusEmployee).filter(func.lower(models.NexusEmployee.work_email) == who).first() if who else None
    if not emp or not kb_access.in_scope(db, who, kb_access.scope_of_email(db, r.user_email)) or not kb_access.in_scope(db, who, kb_access.scope(user, db)):
        raise HTTPException(422, "Pick someone from People in the asker's company")
    if not kb_access.is_author({"email": who, "level": auth.level_for(who, db)}, db):
        raise HTTPException(422, "That person cannot write Knowledge Base pages")
    me_ = user["email"].lower()
    kb_bells.request_assigned(db, r.id, writer=who, before=r.assigned_to or "")
    r.assigned_to = who
    if who != me_:
        kb_core.notify(db, recipient=who, ntype="kb_page_request", title="A Page Request For You",
                       body=f"\"{r.query}\"" + (f": {r.note[:200]}" if r.note else ""), ref_id=r.id, item_name=r.query, sub="health", requested_by=me_)
    kb_core.event(db, kind="request_assigned", actor=me_, note=f"{r.query} - {_name(db, who)}", actor_name=_name(db, me_))
    db.commit()
    return {"ok": True, "assigned_to": who, "assigned_name": _name(db, who)}


@router.get("/migrate")
def migration_report(user: dict = Depends(require_manage), db: Session = Depends(get_db)):
    """Dry run: what every old record becomes. Changes nothing."""
    import kb_migrate
    return kb_migrate.plan(db)


@router.post("/migrate")
def migration_apply(user: dict = Depends(require_manage), db: Session = Depends(get_db)):
    import kb_migrate
    rep = kb_migrate.apply(db, actor=user["email"].lower())
    kb_core.event(db, kind="migrated", actor=user["email"], note=json.dumps(rep["summary"]))
    db.commit()
    return rep


@router.get("/audience/options")
def audience_options(user: dict = Depends(require_author), db: Session = Depends(get_db)):
    return kb_audience.options(db)


class AudienceIn(BaseModel):
    audience: dict


@router.post("/audience/preview")
def audience_preview(body: AudienceIn, user: dict = Depends(require_author), db: Session = Depends(get_db)):
    return kb_audience.preview(db, body.audience or {}, scope=kb_access.scope(user, db))


@router.get("/people")
def people(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Reviewer / owner pickers: the curated People list (manager+ roles are
    flagged so a reviewer picker can prefer them)."""
    roles = {r.email.lower(): r.role for r in db.query(models.NexusRole).all()}
    sc = kb_access.scope(user, db)   # the same company wall as the People directory (/myhr/directory)
    out = []
    for e in db.query(models.NexusEmployee).filter(models.NexusEmployee.status.in_(("onboarding", "active")), models.NexusEmployee.deleted_at == "",
                                                   models.NexusEmployee.work_email != "", models.NexusEmployee.identity_type != "guest").all():
        em = (e.work_email or "").lower()
        if sc is not None and not auth.company_ok(e.company or "", sc, shared_when_blank=True):
            continue
        out.append({"email": em, "name": (e.display_name or f"{e.first_name or ''} {e.last_name or ''}").strip() or em,
                    "department": e.department or "", "job_title": e.job_title or "", "role": roles.get(em, "employee")})
    out.sort(key=lambda p: p["name"].lower())
    return out


@router.get("/print/{doc_id}", response_class=HTMLResponse)
def print_page(doc_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """A clean printable copy (Share > Print)."""
    import html as _html
    import kb_daily
    d = kb_access.get_page(db, doc_id, user)
    if kb_handbook.is_handbook(d) and not kb_handbook.may_print(user, db):
        raise HTTPException(403, "Only HR and the principals can print the Employee Handbook.")
    blocks = kb_blocks.loads(d.blocks)
    text = _html.escape(kb_blocks.plain_text(blocks))
    paras = "".join(f"<p>{ln}</p>" for ln in text.split("\n") if ln.strip())
    title = _html.escape(d.title or "")
    day = kb_daily._us(d.verified_at or "")
    meta = _html.escape(f"{d.doc_code or ''} · v{d.version} · verified {day} · Greens Global Knowledge Base")
    sub = ""
    if kb_handbook.is_handbook(d):   # its headings, lists and tables, not flattened lines
        from urllib.parse import quote

        from routers.files import parse_public_url
        paras = kb_blocks.to_html(blocks, lambda u: f"../../files/view?u={quote(u, safe='')}" if parse_public_url(u) else u)
        meta = _html.escape(" · ".join(x for x in (d.summary or "", f"Version {d.version}") if x))
        sub = f'<div class="sub">{kb_handbook.FOR}</div>'   # no company's logo: it is the State's handbook (Neil, 12/31/2026)
    return f"""<!doctype html><html><head><meta charset="utf-8"><title>{title}</title>
<style>body{{font-family:Inter,Segoe UI,Arial,sans-serif;max-width:760px;margin:40px auto;color:#0f172a;line-height:1.5}}h1{{font-size:24px;margin-bottom:0}}.sub{{font-size:16px;margin:2px 0 6px}}.meta{{color:#64748b;font-size:13px}}table{{border-collapse:collapse;width:100%}}th,td{{border-bottom:1px solid #cbd5e1;padding:6px 10px 6px 0;text-align:left;vertical-align:top}}td p,th p,li p{{margin:0}}h2,h3{{break-after:avoid}}img{{max-width:100%}}</style></head>
<body><h1>{title}</h1>{sub}<div class="meta">{meta}</div>{paras}</body></html>"""
