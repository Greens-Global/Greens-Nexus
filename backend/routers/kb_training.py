"""Training API (Oct 2026 rebuild): courses with versions, the server-graded
quiz, certificates with serials, assignments and rules, Training Plans,
My Training, and Manage > Compliance.

A learner gets the questions (shuffled, options shuffled) when an attempt
opens, never the answers; grading happens on submit. The result teaches
(Neil, 01/01/2027: "it told me I passed but never showed me what I missed"):
every question with what they picked, why, and the lesson to reread. The
right answers come with a pass and on a checkpoint, which is practice; a
person who still has to pass is not shown them. Three tries, then a manager
unlocks another round.
"""
from __future__ import annotations

import json
import random
import re
from typing import Optional

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query
from fastapi.responses import Response
from pydantic import BaseModel
from sqlalchemy import func
from sqlalchemy.orm import Session

import auth
import bell_settle
import kb_access
import kb_ai
import kb_audience
import kb_blocks
import kb_certificate
import kb_core
import kb_handbook
import models
from auth import get_current_user
from bell_checks import kb as kb_bells
from database import SessionLocal, get_db
from kb_access import require_author, require_manage

router = APIRouter(prefix="/kb", tags=["Knowledge Base Training"], dependencies=[Depends(get_current_user)])


# ----------------------------------------------------------------- payloads

class CourseIn(BaseModel):
    title: Optional[str] = None
    description: Optional[str] = None
    overview: Optional[list] = None
    est_minutes: Optional[int] = None
    recert_months: Optional[int] = None
    default_due_days: Optional[int] = None   # a hand assignment with no date picked is due this many days out (11/03/2026)
    departments: Optional[str] = None
    lessons: Optional[list] = None
    quiz: Optional[dict] = None
    rev: Optional[str] = None
    delivery: Optional[str] = None      # online | in_person (WP 5.1)
    level: Optional[str] = None         # foundations | core | advanced | '' (learning paths, 11/07/2026)
    tags: Optional[str] = None          # "storage, cubby"
    teaches: Optional[str] = None       # Nexus modules the course teaches (Keeps Up, 11/07/2026): "Workday, Time Clock"


class PublishIn(BaseModel):
    change_note: str = ""


class LessonDoneIn(BaseModel):
    pass


class QuizSubmitIn(BaseModel):
    answers: dict           # {qid: [shown positions]}


class UnlockIn(BaseModel):
    email: str
    note: str = ""


class AssignIn(BaseModel):
    emails: list
    due_date: str = ""


class RuleIn(BaseModel):
    kind: Optional[str] = None
    target_id: Optional[str] = None
    audience: Optional[dict] = None
    due_days: Optional[int] = None
    renew_months: Optional[int] = None
    active: Optional[bool] = None
    due_date: Optional[str] = None         # YYYY-MM-DD: one date for everyone; '' = within due_days (11/03/2026)
    new_hires_only: Optional[bool] = None  # an onboarding track: people who start on or after the rule
    escalate_days: Optional[int] = None    # days overdue before the supervisor is told; 0 = never


class PlanIn(BaseModel):
    name: Optional[str] = None
    description: Optional[str] = None
    items: Optional[list] = None
    due_days: Optional[int] = None
    due_date: Optional[str] = None         # one date for everyone; '' = within due_days (11/03/2026)
    audience: Optional[dict] = None
    active: Optional[bool] = None
    kind: Optional[str] = None             # onboarding | role | department | custom (learning paths, 11/07/2026)
    stages: Optional[list] = None          # ordered stage names; an item's `stage` is an index into it
    open_enrollment: Optional[bool] = None # anyone may start it from the catalog
    new_hires_only: Optional[bool] = None  # the audience covers people who start from today on (12/15/2026)


class PlanAssignIn(BaseModel):
    emails: list


class GenerateIn(BaseModel):
    doc_ids: list
    title_hint: str = ""
    questions: int = 15


class NudgeIn(BaseModel):
    emails: list


# Learning paths (Neil, 11/07/2026: "missing role based paths and departmental
# trainings"). A training plan IS a path; its kind says what it is for.
PLAN_KINDS = ("onboarding", "role", "department", "custom")
COURSE_LEVELS = ("", "foundations", "core", "advanced")


def _tags(raw) -> list[str]:
    seen: list[str] = []
    for t in str(raw or "").split(","):
        t = t.strip()
        if t and t.lower() not in {x.lower() for x in seen}:
            seen.append(t[:40])
    return seen[:12]


def _stages(raw) -> list[str]:
    if isinstance(raw, str):
        raw = _j(raw, [])
    return [str(x).strip()[:80] for x in (raw or []) if str(x or "").strip()][:12]


def _plan_items_in(items) -> list[dict]:
    """The stored shape of a plan's items: kind, id and the stage index (-1 = none)."""
    out = []
    for i in items or []:
        if not isinstance(i, dict) or i.get("kind") not in ("course", "policy") or not i.get("id"):
            continue
        if i["id"] == kb_handbook.PAGE_ID:   # asked for by its own rule, never through a path others can open
            continue
        try:
            stage = int(i.get("stage", -1))
        except (TypeError, ValueError):
            stage = -1
        out.append({"kind": i["kind"], "id": i["id"], "stage": stage if stage >= 0 else -1})
    return out


# ----------------------------------------------------------------- helpers

def _name(db: Session, email: str) -> str:
    return kb_access.display_name(db, email)


def _j(raw, default):
    try:
        v = json.loads(raw) if raw else default
    except (ValueError, TypeError):
        return default
    return v if isinstance(v, type(default)) else default


def _assignment(db: Session, c: models.KbCourse, email: str):
    return db.query(models.KbCourseAssignment).filter(models.KbCourseAssignment.course_id == c.id,
                                                      models.KbCourseAssignment.user_email == email).first()


def _lesson_blocks(db: Session, L: dict) -> tuple[dict, dict]:
    """(blocks, page meta) for a lesson. A page lesson is pinned to the
    version it was published with; if that version row is gone, the current
    page is used and `newer` says so."""
    if L.get("type") == "page" and L.get("docId"):
        d = db.query(models.KbDocument).filter(models.KbDocument.id == L["docId"]).first()
        if not d:
            return kb_blocks.doc([kb_blocks.paragraph("This page is no longer available.")]), {"missing": True}
        ver = db.query(models.KbPageVersion).filter(models.KbPageVersion.doc_id == d.id, models.KbPageVersion.version == (L.get("docVersion") or "")).first()
        blocks = kb_blocks.loads(ver.blocks if ver else d.blocks)
        return blocks, {"doc_id": d.id, "title": d.title, "code": d.doc_code or "", "version": (L.get("docVersion") or d.version),
                        "current_version": d.version, "newer": bool(L.get("docVersion")) and L.get("docVersion") != d.version, "status": d.status}
    if L.get("type") == "checkpoint":
        return kb_blocks.doc(), {}
    return kb_blocks.loads(L.get("blocks")), {}


def _draft_of(c: models.KbCourse) -> dict:
    d = _j(c.draft, {})
    if d:
        d.setdefault("delivery", c.delivery or "online")
        d.setdefault("level", c.level or "")
        d.setdefault("tags", c.tags or "")
        d.setdefault("teaches", c.teaches or "")
        return d
    return _live_of(c)


def _live_of(c: models.KbCourse) -> dict:
    """The course as it is live, in a draft's shape."""
    return {"title": c.title, "description": c.description or "", "overview": _j(c.overview, []), "est_minutes": c.est_minutes or 15,
            "lessons": kb_core.lessons_of(c), "quiz": _j(c.quiz, {}) or {"passPct": 80, "drawCount": 0, "maxTries": 3, "shuffle": True, "questions": []},
            "recert_months": c.recert_months or 0, "default_due_days": int(c.default_due_days or 0), "departments": c.departments or "", "delivery": c.delivery or "online",
            "level": c.level or "", "tags": c.tags or "", "teaches": c.teaches or ""}


QUESTION_TYPES = ("single", "multi", "tf", "order", "short", "photo")   # WP 5.5 added order, short and photo


def _words(s: str) -> str:
    return " " + " ".join(re.findall(r"[a-z0-9]+", (s or "").lower())) + " "


def _is_correct(q: dict, given, idx) -> tuple[bool, bool]:
    """(correct, answered) for one question, graded on the server.
    `given`: shown positions (choice types and order) or text (short);
    `idx`: shown position -> original option index for this attempt."""
    t = q.get("type") or "single"
    if t == "photo":
        import kb_media
        ok = isinstance(given, str) and kb_media.is_storage_url(given) and not given.startswith("data:")
        return ok, ok
    if t == "short":
        text = given if isinstance(given, str) else ""
        if not text.strip():
            return False, False
        have = _words(text)
        return all(any(_words(alt).strip() and _words(alt) in have for alt in kw.split("|")) for kw in q.get("keywords") or []), True
    idx = idx or list(range(len(q["options"])))
    if isinstance(given, int):
        given = [given]
    mapped = []
    for p in given or []:
        try:
            p = int(p)
        except (TypeError, ValueError):
            continue
        if 0 <= p < len(idx):
            mapped.append(idx[p])
    if t == "order":   # the learner's order, mapped back, must be the original order
        return mapped == list(range(len(q["options"]))), bool(mapped)
    return set(mapped) == set(q["answer"]), bool(mapped)


def _norm_quiz(q: dict, draft: bool = False) -> dict:
    """The quiz in its stored shape. An incomplete question is dropped - no
    text, no answer marked, a blank option - the rule the builder's warning
    counts by. A `draft` keeps it: an autosave used to delete the question
    somebody was still writing."""
    qs = []
    for x in q.get("questions") or []:
        if not isinstance(x, dict) or not (draft or str(x.get("q") or "").strip()):
            continue
        t = x.get("type") if x.get("type") in QUESTION_TYPES else "single"
        keywords: list[str] = []
        if t == "order":
            # Put in order (WP 5.5): `options` are the items in their RIGHT order;
            # the learner sees them shuffled and arranges them.
            opts = [str(o)[:300] for o in (x.get("options") or []) if draft or str(o).strip()][:8]
            if len(opts) < 2 and not draft:
                continue
            ans = []
        elif t == "photo":
            # Photo proof (WP 5.5): the learner uploads a photo; a person judges it.
            opts, ans = [], []
        elif t == "short":
            # Short answer (WP 5.5): correct when every keyword appears in the
            # answer; "a|b" accepts either. Keywords never leave the server.
            raw_kw = x.get("keywords") or []
            if isinstance(raw_kw, str):
                raw_kw = raw_kw.split(",")
            keywords = [str(k).strip().lower()[:60] for k in raw_kw if str(k).strip()][:8]
            if not keywords and not draft:
                continue
            opts, ans = [], []
        else:
            opts = [str(o)[:300] for o in (x.get("options") or [])][:6]
            if t == "tf":
                opts = ["True", "False"]
            ans = x.get("answer")
            if isinstance(ans, int):
                ans = [ans]
            ans = sorted({int(a) for a in (ans or []) if isinstance(a, int) and 0 <= a < len(opts)})
            if t != "multi":
                ans = ans[:1]
            if not draft and (not ans or any(not o.strip() for o in opts)):
                continue
        item = {"_id": str(x.get("_id") or kb_core.new_id("q")), "type": t, "q": str(x.get("q") or "").strip()[:600], "options": opts, "answer": ans,
                "explanation": str(x.get("explanation") or "")[:400], "lessonId": str(x.get("lessonId") or "")}
        if keywords:
            item["keywords"] = keywords
        qs.append(item)
    return {"passPct": max(1, min(100, int(q.get("passPct") or 80))), "drawCount": max(0, int(q.get("drawCount") or 0)),
            "maxTries": max(1, min(10, int(q.get("maxTries") or 3))), "shuffle": q.get("shuffle", True) is not False, "questions": qs[:200]}


def _page_for_lesson(db: Session, did: str, user: Optional[dict]):
    """A page an author may build training from: one they can open (company
    wall, drafts only for their own people - kb_access.get_page), else None."""
    if not did or did == kb_handbook.PAGE_ID:   # the handbook is signed on its own page, never copied into a course
        return None
    if user is None:
        return db.query(models.KbDocument).filter(models.KbDocument.id == did).first()
    try:
        return kb_access.get_page(db, did, user)
    except HTTPException:
        return None


_DOC_ID = re.compile(r"^[a-z0-9][a-z0-9-]{0,39}$")   # a Documentation page id (frontend/src/support/docsContent.js)


def _norm_lessons(db: Session, lessons: list, user: Optional[dict] = None, draft: bool = False) -> list[dict]:
    out = []
    for L in lessons or []:
        if not isinstance(L, dict):
            continue
        t = L.get("type") if L.get("type") in ("text", "page", "checkpoint") else "text"
        lid = str(L.get("_id") or kb_core.new_id("l"))
        item = {"_id": lid, "type": t, "title": str(L.get("title") or "Lesson")[:200], "summary": str(L.get("summary") or "")[:600]}
        teaches = [str(x).strip()[:60] for x in (L.get("teaches") or []) if str(x).strip()][:10] if isinstance(L.get("teaches"), list) else []
        if teaches:
            item["teaches"] = teaches
        part = str(L.get("part") or "").strip()[:60]   # the part of the course this lesson sits in (12/24/2026)
        if part:
            item["part"] = part
        docs = [str(d).strip() for d in (L.get("docs") or []) if _DOC_ID.match(str(d).strip())][:6] if isinstance(L.get("docs"), list) else []
        if docs:
            item["docs"] = docs   # the Documentation pages this lesson teaches from (12/24/2026)
        if t == "page":
            did = str(L.get("docId") or "")
            d = _page_for_lesson(db, did, user)
            if not d:
                continue
            item.update({"docId": d.id, "docVersion": str(L.get("docVersion") or d.version or ""), "blocks": None})
            if not item["title"] or item["title"] == "Lesson":
                item["title"] = d.title
        elif t == "checkpoint":
            item.update({"docId": "", "docVersion": "", "blocks": None,
                         "questions": _norm_quiz({"questions": L.get("questions") or []}, draft)["questions"][:10]})
        else:
            item.update({"docId": "", "docVersion": "", "blocks": kb_blocks.sanitize(L.get("blocks") or kb_blocks.doc(), image_ok=lambda u: not u.startswith("data:"))})
        out.append(item)
    return out[:60]


def _quiz_public(s: dict) -> dict:
    """The quiz as learners see it, from kb_core.course_settings (snake_case keys -
    reading the stored camelCase here showed every final as 'all N questions')."""
    return {"pass_pct": s["pass_pct"], "draw": min(s["draw"], len(s["questions"])), "max_tries": s["max_tries"],
            "question_count": len(s["questions"])}


def _course_card(db: Session, c: models.KbCourse, email: str) -> dict:
    prog = kb_core.progress_of(db, c, email)
    asn = _assignment(db, c, email)
    st = kb_core.training_status(db, c, prog, asn.due_date if asn else "", email)
    cert = db.query(models.KbCertificate).filter(models.KbCertificate.id == prog.certificate_id).first() if prog and prog.certificate_id else None
    return {"id": c.id, "code": c.course_code or "", "title": c.title, "description": c.description or "", "status": c.status,
            "major": c.major or 0, "est_minutes": c.est_minutes or 15, "lesson_count": len(kb_core.lessons_of(c)),
            "question_count": len(kb_core.course_settings(c)["questions"]), "recert_months": c.recert_months or 0,
            "delivery": c.delivery or "online", "sessions": _my_sessions(db, c, email),
            "my_feedback": _my_feedback(db, c, email),
            "owner_email": (c.owner_email or "").lower(), "owner_name": c.owner_name or _name(db, c.owner_email),
            "departments": c.departments or "", "department_list": kb_core.departments_of(c),
            "level": (c.level or "") if (c.level or "") in COURSE_LEVELS else "", "tags": _tags(c.tags),
            "teaches": _tags(c.teaches), "reviewed_at": c.reviewed_at or c.published_at or "",
            "review_flag": (_j(c.review_flag, {}) or None) if c.review_flag else None,
            "published_at": c.published_at or "", "updated_at": c.updated_at or "",
            "assigned": bool(asn), "due_date": asn.due_date if asn else "", "source": asn.source if asn else "",
            "plan_id": asn.plan_id if asn else "", "my_status": st["status"], "my_pct": st["pct"], "expires": st["expires"],
            "days_overdue": st["days_overdue"], "completed_at": (prog.completed_at if prog else ""),
            "certificate": ({"id": cert.id, "serial": cert.serial, "issued_at": cert.issued_at, "issued_on": kb_certificate.issued_day(db, cert), "expires_at": cert.expires_at,
                             "user_name": cert.user_name, "course_title": cert.course_title, "score": cert.score} if cert else None),
            "has_draft": bool(c.draft)}


def _course_learner(db: Session, c: models.KbCourse, user: dict) -> dict:
    email = user["email"].lower()
    card = _course_card(db, c, email)
    prog = kb_core.progress_of(db, c, email)
    done = set(_j(prog.lessons_done, []) if prog else [])
    lessons = []
    for i, L in enumerate(kb_core.lessons_of(c)):
        blocks, meta = _lesson_blocks(db, L)
        lessons.append({"_id": L["_id"], "type": L.get("type"), "title": L.get("title"), "summary": L.get("summary") or "", "part": L.get("part") or "", "docs": L.get("docs") or [], "index": i,
                        "done": L["_id"] in done, "blocks": blocks if L.get("type") != "checkpoint" else None, "page": meta,
                        "headings": kb_blocks.headings(blocks) if L.get("type") != "checkpoint" else [],
                        "reading_minutes": kb_blocks.reading_minutes(blocks) if L.get("type") != "checkpoint" else 3,
                        "question_count": len(L.get("questions") or []) if L.get("type") == "checkpoint" else 0})
    settings = kb_core.course_settings(c)
    all_done = all(L["done"] for L in lessons) if lessons else True
    used = kb_core.attempts_used(db, c, email)
    allowed = kb_core.tries_allowed(c, prog)
    open_attempt = _finals(db, c, email, "open").first()
    last = _finals(db, c, email, "graded").first()
    card.update({
        "overview": _j(c.overview, []), "lessons": lessons,
        "quiz": {**_quiz_public(settings), "locked": not all_done, "tries_used": used, "tries_allowed": allowed,
                 "tries_left": max(0, allowed - used), "open_attempt_id": open_attempt.id if open_attempt else "",
                 "in_review": _finals(db, c, email, "review").first() is not None,
                 "passed": bool(prog and prog.passed), "score": (prog.quiz_score if prog else None),
                 "last": ({"score": last.score, "passed": last.passed, "at": last.created_at, "missed": _j(last.missed, [])} if last else None)},
        "trains": bool((c.delivery or "") == "in_person" and db.query(models.KbSession.id).filter(
            models.KbSession.course_id == c.id, models.KbSession.trainer_email == email, models.KbSession.status != "canceled").first()),
        "started_at": prog.started_at if prog else "", "can_edit": kb_access.can_edit_course(c, user, db),
    })
    return card


# ----------------------------------------------------------------- attempts (review, 01/01/2027)
# One table holds the final quiz's attempts and the checkpoints' (course_major
# -1). Everything about the FINAL reads through `_finals`: an open checkpoint a
# person walked away from was handed back as their final quiz - an empty one,
# graded 0% (Neil, 01/01/2027).

CHECKPOINT = -1


def _finals(db: Session, c: models.KbCourse, email: str, status: str):
    return (db.query(models.KbQuizAttempt)
            .filter(models.KbQuizAttempt.course_id == c.id, models.KbQuizAttempt.user_email == email,
                    models.KbQuizAttempt.status == status, func.coalesce(models.KbQuizAttempt.course_major, 0) != CHECKPOINT)
            .order_by(models.KbQuizAttempt.created_at.desc()))


def _attempt_questions(db: Session, c: models.KbCourse, a: models.KbQuizAttempt) -> dict[str, dict]:
    """The questions as this attempt asked them, by id: those of the version
    it was opened on. A course published again in between may have reworded an
    option or moved the right one, and the answers are positions."""
    if (a.course_major or 0) != (c.major or 0):
        v = db.query(models.KbCourseVersion).filter(models.KbCourseVersion.course_id == c.id, models.KbCourseVersion.major == a.course_major).first()
        if v is not None:
            return {q["_id"]: q for q in _j(v.quiz, {}).get("questions") or [] if isinstance(q, dict) and q.get("_id")}
    return {q["_id"]: q for q in kb_core.course_settings(c)["questions"]}


def _fits(a: models.KbQuizAttempt, by_id: dict) -> bool:
    """Every question the attempt drew is still there, with the options it showed."""
    qids, order = _j(a.question_ids, []), _j(a.option_order, {})
    return bool(qids) and all(q in by_id and sorted(order.get(q) or []) == list(range(len(by_id[q].get("options") or []))) for q in qids)


def _shown(a: models.KbQuizAttempt, by_id: dict) -> list[dict]:
    order = _j(a.option_order, {})
    return [{"_id": qid, "type": by_id[qid].get("type") or "single", "q": by_id[qid]["q"],
             "options": [by_id[qid]["options"][i] for i in order.get(qid) or []]} for qid in _j(a.question_ids, [])]


def _question_review(q: dict, given, idx, ok: bool, lessons: dict, reveal: bool) -> dict:
    """One answered question, for the learner to learn from (Neil, 01/01/2027:
    "it told me I passed but never showed me what I missed"): the question with
    what they picked, why, and the lesson to reread. The right answer goes out
    only with `reveal`: after a pass and on a checkpoint, never to someone who
    still has to pass this quiz."""
    t = q.get("type") or "single"
    opts = q.get("options") or []
    idx = [i for i in (idx or range(len(opts))) if 0 <= i < len(opts)]
    L = lessons.get(q.get("lessonId") or "") or {}
    out = {"id": q["_id"], "type": t, "q": q["q"], "correct": ok, "explanation": q.get("explanation") or "",
           "lesson_id": L.get("_id") or "", "lesson_title": L.get("title") or "", "options": [], "yours": []}
    if t in ("short", "photo"):
        out["text"] = given[:1000] if isinstance(given, str) else ""
        out["unanswered"] = not out["text"].strip()
        return out
    picked = [int(p) for p in (given if isinstance(given, list) else [given]) if isinstance(p, int) and not isinstance(p, bool) and 0 <= p < len(idx)]
    out["unanswered"] = not picked
    if t == "order":
        out["yours"] = [opts[idx[p]] for p in picked]
        if reveal:
            out["right_order"] = list(opts)
        return out
    right = set(q.get("answer") or [])
    out["options"] = [{"text": opts[i], "picked": pos in picked, **({"right": i in right} if reveal else {})} for pos, i in enumerate(idx)]
    return out


def _attempt_review(db: Session, c: models.KbCourse, a: models.KbQuizAttempt, reveal: bool) -> list[dict]:
    """Every question of a graded final, in the order it was asked."""
    by_id, order, given = _attempt_questions(db, c, a), _j(a.option_order, {}), _j(a.answers, {})
    lessons = {L["_id"]: L for L in kb_core.lessons_of(c)}
    missed = {m.get("id"): m for m in _j(a.missed, []) if isinstance(m, dict)}
    out = []
    for qid in _j(a.question_ids, []):
        q = by_id.get(qid)
        if q is None:
            continue
        r = _question_review(q, given.get(qid), order.get(qid), qid not in missed, lessons, reveal)
        if qid in missed and missed[qid].get("explanation"):   # a photo sent back carries its reviewer's note
            r["explanation"] = missed[qid]["explanation"]
        out.append(r)
    return out


def _touch_progress(db: Session, c: models.KbCourse, email: str) -> models.KbCourseProgress:
    prog = kb_core.progress_of(db, c, email)
    if not prog:
        prog = models.KbCourseProgress(id=kb_core.new_id("prg"), course_id=c.id, user_email=email, lessons_done="[]", quiz_score=None,
                                       passed=False, started_at=kb_core.now(), completed_at="", course_major=c.major or 0, unlock_rounds=0, certificate_id="")
        db.add(prog)
    elif not prog.started_at:
        prog.started_at = kb_core.now()
    return prog


def _complete_if_done(db: Session, c: models.KbCourse, prog: models.KbCourseProgress, email: str) -> bool:
    if (c.delivery or "online") == "in_person":
        return False   # completed only when someone signs the person off (WP 5.1)
    lessons = kb_core.lessons_of(c)
    done = set(_j(prog.lessons_done, []))
    settings = kb_core.course_settings(c)
    if not all(L["_id"] in done for L in lessons):
        return False
    if settings["questions"] and not prog.passed:
        return False
    if prog.completed_at:
        return False
    _finish(db, c, prog, email, with_score=bool(settings["questions"]))
    return True


def _finish(db: Session, c: models.KbCourse, prog: models.KbCourseProgress, email: str, *, with_score: bool,
            signed_off_by: str = "") -> None:
    """A completion: certificate, event, the manager's bell, plans. One path for
    a passed quiz and an in-person sign-off (WP 5.1)."""
    prog.completed_at = kb_core.now()
    asn = _assignment(db, c, email)
    kb_core.issue_certificate(db, c, prog, score=prog.quiz_score or 0, user_name=_name(db, email), assignment_id=asn.id if asn else "")
    kb_core.event(db, kind="course_completed", actor=signed_off_by or email, course_id=c.id, version=str(c.major or 0),
                  actor_name=_name(db, signed_off_by or email), note=f"signed off in person: {email}" if signed_off_by else "")
    import workflows
    workflows.emit(db, "course.completed", subject=prog, actor=signed_off_by or email,
                   extra={"signed_off_by": signed_off_by or ""})
    mgr = kb_access.manager_of(db, email)
    if mgr and mgr != signed_off_by:
        kb_core.notify(db, recipient=mgr, ntype="kb_course_complete", title="Course Completed",
                       body=f"{_name(db, email)} completed {c.title}" + (f" with {prog.quiz_score}%" if with_score else "")
                       + (f", signed off by {_name(db, signed_off_by)}" if signed_off_by else ""),
                       ref_id=c.id, item_name=c.title, sub="compliance", requested_by=email)
    complete_plans(db, email)
    # their onboarding checklist's step for this course ticks now, not at the nightly pass
    emp = db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == email).first()
    if emp is not None:
        import hr_checklists
        hr_checklists.refresh_person(db, emp.id, email)


def _plan_items(db: Session, plan: models.KbTrainingPlan, email: str) -> list[dict]:
    out = []
    for it in _plan_items_in(_j(plan.items, [])):
        if it.get("kind") == "course":
            c = db.query(models.KbCourse).filter(models.KbCourse.id == it.get("id")).first()
            if not c or c.status == "archived":   # nobody can open it any more: it never holds a path open
                continue
            st = kb_core.training_status(db, c, kb_core.progress_of(db, c, email), "", email)
            out.append({"kind": "course", "id": c.id, "title": c.title, "code": c.course_code or "", "done": st["status"] == "Completed", "status": st["status"],
                        "pct": st["pct"], "est_minutes": c.est_minutes or 15, "level": c.level or "", "delivery": c.delivery or "online",
                        "description": c.description or "", "published": c.status == "published", "stage": it["stage"]})
        elif it.get("kind") == "policy":
            d = db.query(models.KbDocument).filter(models.KbDocument.id == it.get("id")).first()
            if not d or d.status == "archived":
                continue
            signed = bool(kb_core.signature_for(db, d, email)) if d.status == "approved" else False
            out.append({"kind": "policy", "id": d.id, "title": d.title, "code": d.doc_code or "", "done": signed, "status": "Signed" if signed else "To Sign",
                        "summary": d.summary or "", "stage": it["stage"]})
    return out


def _plan_progress(db: Session, plan: models.KbTrainingPlan, email: str, pa: Optional[models.KbPlanAssignment] = None) -> dict:
    """One path as the learner sees it: its stages, items with their state,
    the count done, the person's enrollment (a plan assignment) if any."""
    items = _plan_items(db, plan, email)
    stages = _stages(plan.stages)
    day = kb_core.today_for(db, email)
    return {"id": plan.id, "name": plan.name, "description": plan.description or "", "kind": plan.kind if plan.kind in PLAN_KINDS else "custom",
            "stages": stages, "items": items, "done": sum(1 for i in items if i["done"]), "total": len(_counted(items)),
            "est_minutes": sum(int(i.get("est_minutes") or 0) for i in items if i["kind"] == "course"),
            "open_enrollment": plan.open_enrollment is not False, "active": bool(plan.active),
            "audience_text": kb_audience.describe(kb_audience.loads(plan.audience), db) if plan.audience else "",
            "enrolled": bool(pa), "source": pa.source if pa else "", "due_date": pa.due_date if pa else "",
            "completed_at": pa.completed_at if pa else "",
            "days_overdue": max(0, kb_core.days_between(pa.due_date, day)) if pa and pa.due_date and not pa.completed_at else 0}


def _plan_done(db: Session, pa: models.KbPlanAssignment, email: str) -> bool:
    plan = db.query(models.KbTrainingPlan).filter(models.KbTrainingPlan.id == pa.plan_id).first()
    if not plan:
        return False
    items = _plan_items(db, plan, email)
    return bool(_counted(items)) and all(i["done"] for i in _counted(items))


def _counted(items: list[dict]) -> list[dict]:
    """The steps a path is measured by: one still being written is shown, not
    owed (published later, it opens the path again - kb_daily._late_courses)."""
    return [i for i in items if i["done"] or i.get("published", True)]


def complete_plans(db: Session, email: str) -> None:
    """Close every path this person has finished - after a course, a sign-off
    or a signature. The caller commits."""
    db.flush()   # autoflush is off: what was just finished must be seen
    for pa in db.query(models.KbPlanAssignment).filter(models.KbPlanAssignment.user_email == email, models.KbPlanAssignment.completed_at == "").all():
        if _plan_done(db, pa, email):
            pa.completed_at = kb_core.now()


def my_training_summary(db: Session, email: str) -> dict:
    """Used by /kb/home and /kb/training/me."""
    due, completed = [], []
    seen = set()
    for a in db.query(models.KbCourseAssignment).filter(models.KbCourseAssignment.user_email == email).all():
        if a.course_id in seen:   # two assignment rows for one course (an old double insert) show once
            continue
        c = db.query(models.KbCourse).filter(models.KbCourse.id == a.course_id, models.KbCourse.status == "published").first()
        if not c:
            continue
        seen.add(c.id)
        card = _course_card(db, c, email)
        (completed if card["my_status"] == "Completed" else due).append(card)
    for p in db.query(models.KbCourseProgress).filter(models.KbCourseProgress.user_email == email).all():
        if p.course_id in seen:
            continue
        c = db.query(models.KbCourse).filter(models.KbCourse.id == p.course_id, models.KbCourse.status == "published").first()
        if not c:
            continue
        seen.add(c.id)
        card = _course_card(db, c, email)
        (completed if card["my_status"] == "Completed" else due).append(card)
    due.sort(key=lambda x: (x["due_date"] or "9999", x["title"]))
    completed.sort(key=lambda x: x["completed_at"] or "", reverse=True)
    plans = []
    for pa in db.query(models.KbPlanAssignment).filter(models.KbPlanAssignment.user_email == email).all():
        plan = db.query(models.KbTrainingPlan).filter(models.KbTrainingPlan.id == pa.plan_id).first()
        if not plan:
            continue
        plans.append(_plan_progress(db, plan, email, pa))
    # the plan with the most still to do first, a finished one last
    plans.sort(key=lambda p: (bool(p["completed_at"]), -p["days_overdue"], p["due_date"] or "9999", p["name"]))
    certs = [{"id": x.id, "course_id": x.course_id, "serial": x.serial, "issued_on": kb_certificate.issued_day(db, x), "course_title": x.course_title, "course_code": x.course_code, "score": x.score, "issued_at": x.issued_at,
              "expires_at": x.expires_at, "course_major": x.course_major, "expired": bool(x.expires_at and x.expires_at < kb_core.today_for(db, email))}
             for x in db.query(models.KbCertificate).filter(models.KbCertificate.user_email == email, models.KbCertificate.revoked_at == "").order_by(models.KbCertificate.issued_at.desc()).all()]
    return {"due": due, "completed": completed, "plans": plans, "certificates": certs}


# ----------------------------------------------------------------- my training

@router.get("/training/me")
def training_me(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    email = user["email"].lower()
    s = my_training_summary(db, email)
    policies = []
    for d in kb_access.wall_rows(db.query(models.KbDocument).filter(models.KbDocument.status == "approved", models.KbDocument.require_ack.is_(True)).all(), user, db):
        st = kb_core.signoff_state(db, d, email)
        if st["required"]:
            policies.append({"id": d.id, "title": d.title, "code": d.doc_code or "", "version": d.version, "signed": st["signed"], "signed_at": st["signed_at"],
                             "due": st["due"], "overdue_days": st["overdue_days"], "version_signed": st["version_signed"]})
    policies.sort(key=lambda p: (p["signed"], p["due"] or "9999"))
    s["policies"] = policies
    s["stats"] = {"due": len(s["due"]), "overdue": sum(1 for x in s["due"] if x["days_overdue"]), "completed": len(s["completed"]),
                  "certificates": len(s["certificates"]), "to_sign": sum(1 for p in policies if not p["signed"])}
    s["can_author"] = kb_access.is_author(user, db)
    return s


# ----------------------------------------------------------------- courses

@router.get("/courses")
def list_courses(all: bool = False, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    email = user["email"].lower()
    rows = db.query(models.KbCourse).filter(models.KbCourse.status != "archived").all()
    rows = kb_access.wall_rows(rows, user, db)
    if not kb_access.is_author(user, db):
        rows = [c for c in rows if c.status == "published"]
    cards = [_course_card(db, c, email) for c in rows]
    for card, c in zip(cards, rows):
        card["learners"] = db.query(models.KbCourseAssignment).filter(models.KbCourseAssignment.course_id == c.id).count()
        card["completions"] = db.query(models.KbCourseProgress).filter(models.KbCourseProgress.course_id == c.id, models.KbCourseProgress.completed_at != "").count()
    cards.sort(key=lambda x: (x["status"] != "published", x["title"].lower()))
    return cards


@router.get("/courses/{cid}")
def get_course(cid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    c = kb_access.get_course(db, cid, user)
    return _course_learner(db, c, user)


@router.post("/courses", status_code=201)
def create_course(body: CourseIn, user: dict = Depends(require_author), db: Session = Depends(get_db)):
    title = (body.title or "").strip()
    if not title:
        raise HTTPException(422, "A course needs a title")
    me = user["email"].lower()
    c = models.KbCourse(id=kb_core.new_id("crs"), course_code="", title=title[:200], description=(body.description or "")[:400], overview=json.dumps(body.overview or []),
                        recert_months=int(body.recert_months or 0), default_due_days=max(0, int(body.default_due_days or 0)), departments=body.departments or "", status="draft", owner_email=me, owner_name=_name(db, me),
                        est_minutes=int(body.est_minutes or 15), lessons="[]", quiz=json.dumps({"passPct": 80, "drawCount": 0, "maxTries": 3, "shuffle": True, "questions": []}),
                        created_at=kb_core.now(), updated_at=kb_core.now(), major=0, draft="", published_at="", published_by="")
    kb_core.assign_course_code(db, c)
    if body.delivery in ("online", "in_person"):   # WP 5.1: chosen at creation too (QA, Oct 29 2026)
        c.delivery = body.delivery
    draft = _draft_of(c)
    if body.lessons is not None:
        draft["lessons"] = _norm_lessons(db, body.lessons, user, draft=True)
    if body.quiz is not None:
        draft["quiz"] = _norm_quiz(body.quiz, draft=True)
    c.draft = json.dumps(draft)
    db.add(c)
    kb_core.event(db, kind="course_created", actor=me, course_id=c.id, actor_name=c.owner_name)
    db.commit()
    return builder(c.id, user, db)


@router.get("/courses/{cid}/builder")
def builder(cid: str, user: dict = Depends(require_author), db: Session = Depends(get_db)):
    c = kb_access.get_course(db, cid, user)
    kb_access.assert_edit_course(c, user, db)
    draft = _draft_of(c)
    lessons = []
    for L in draft.get("lessons") or []:
        item = dict(L)
        if L.get("type") == "page":
            d = db.query(models.KbDocument).filter(models.KbDocument.id == L.get("docId")).first()
            item["page"] = ({"id": d.id, "title": d.title, "code": d.doc_code or "", "current_version": d.version, "status": d.status,
                             "newer": bool(L.get("docVersion")) and L.get("docVersion") != d.version} if d else {"missing": True})
        lessons.append(item)
    versions = [{"id": v.id, "major": v.major, "published_at": v.published_at, "published_by": _name(db, v.published_by), "change_note": v.change_note,
                 "lessons": len(_j(v.lessons, [])), "questions": len((_j(v.quiz, {}) or {}).get("questions") or [])}
                for v in db.query(models.KbCourseVersion).filter(models.KbCourseVersion.course_id == c.id).order_by(models.KbCourseVersion.major.desc()).all()]
    rules = [_rule_out(db, r) for r in db.query(models.KbAssignmentRule).filter(models.KbAssignmentRule.kind == "course", models.KbAssignmentRule.target_id == c.id).all()]
    assignments = db.query(models.KbCourseAssignment).filter(models.KbCourseAssignment.course_id == c.id).count()
    return {"course": _course_card(db, c, user["email"].lower()), "draft": {**draft, "lessons": lessons}, "versions": versions, "rules": rules,
            "assignments": assignments, "dirty": bool(c.draft) and c.status == "published", "rev": c.updated_at,
            "live_summary": {"lessons": len(kb_core.lessons_of(c)), "questions": len(kb_core.course_settings(c)["questions"]), "major": c.major or 0}}


@router.patch("/courses/{cid}")
def update_course(cid: str, body: CourseIn, user: dict = Depends(require_author), db: Session = Depends(get_db)):
    """Edits the DRAFT. The live course keeps running until Publish."""
    c = kb_access.get_course(db, cid, user)
    kb_access.assert_edit_course(c, user, db)
    if body.rev and body.rev != (c.updated_at or ""):
        raise HTTPException(409, "Someone else saved this course since you opened it. Reload to see their changes.")
    draft = _draft_of(c)
    if body.title is not None and body.title.strip():
        draft["title"] = body.title.strip()[:200]
    if body.description is not None:
        draft["description"] = body.description[:400]
    if body.overview is not None:
        draft["overview"] = [str(o)[:200] for o in body.overview][:8]
    if body.est_minutes is not None:
        draft["est_minutes"] = max(1, int(body.est_minutes))
    if body.recert_months is not None:
        draft["recert_months"] = max(0, int(body.recert_months))
    if body.default_due_days is not None:
        draft["default_due_days"] = max(0, int(body.default_due_days))
        c.default_due_days = draft["default_due_days"]   # not part of what learners see: takes effect at once
    if body.departments is not None:
        draft["departments"] = body.departments[:200]
    if body.delivery in ("online", "in_person"):
        draft["delivery"] = body.delivery
    if body.level is not None:
        draft["level"] = body.level if body.level in COURSE_LEVELS else ""
    if body.tags is not None:
        draft["tags"] = ", ".join(_tags(body.tags))
    if body.teaches is not None:
        draft["teaches"] = ", ".join(_tags(body.teaches))
    if body.lessons is not None:
        draft["lessons"] = _norm_lessons(db, body.lessons, user, draft=True)
    if body.quiz is not None:
        draft["quiz"] = _norm_quiz(body.quiz, draft=True)
    c.draft = json.dumps(draft)
    if c.status == "draft":   # a never-published course shows its draft title in lists
        c.title, c.description, c.est_minutes, c.recert_months, c.departments = draft["title"], draft["description"], draft["est_minutes"], draft["recert_months"], draft["departments"]
        c.overview = json.dumps(draft["overview"])
        c.delivery = draft.get("delivery") or c.delivery or "online"
        c.level, c.tags = draft.get("level") or "", draft.get("tags") or ""
        c.teaches = draft.get("teaches") or ""
    c.updated_at = kb_core.now()
    db.commit()
    return builder(c.id, user, db)


@router.post("/courses/{cid}/publish")
def publish_course(cid: str, body: PublishIn, user: dict = Depends(require_author), db: Session = Depends(get_db)):
    c = kb_access.get_course(db, cid, user)
    kb_access.assert_edit_course(c, user, db)
    draft = _draft_of(c)
    lessons = _norm_lessons(db, draft.get("lessons") or [], user)
    if not lessons:
        raise HTTPException(422, "Add at least one lesson")
    for L in lessons:
        if L["type"] == "page":
            d = db.query(models.KbDocument).filter(models.KbDocument.id == L["docId"]).first()
            if not d or d.status != "approved":
                raise HTTPException(422, f"Lesson \"{L['title']}\" points at a page that is not published")
            if not L.get("docVersion"):
                L["docVersion"] = d.version
    quiz = _norm_quiz(draft.get("quiz") or {})
    if quiz["drawCount"] and quiz["drawCount"] > len(quiz["questions"]):
        raise HTTPException(422, "The quiz draws more questions than the pool has")
    _publish_draft(db, c, draft, lessons, quiz, user["email"].lower(), body.change_note or "")
    db.commit()
    return builder(c.id, user, db)


def _publish_draft(db: Session, c: models.KbCourse, draft: dict, lessons: list, quiz: dict, me: str, note: str):
    """The publish itself: the checked draft becomes the live version, a new
    major, with its version row and event. No commit - the caller's. An
    author's Publish (above) and a release that changes a course nobody
    edited by hand (`kb_academy_seed`, 12/24/2026) both publish through here,
    so there is one way a course goes live."""
    c.title, c.description, c.est_minutes = draft["title"], draft.get("description") or "", int(draft.get("est_minutes") or 15)
    c.recert_months, c.departments = int(draft.get("recert_months") or 0), draft.get("departments") or ""
    c.overview = json.dumps(draft.get("overview") or [])
    c.delivery = draft.get("delivery") or c.delivery or "online"
    c.level = draft.get("level") if draft.get("level") in COURSE_LEVELS else ""
    c.tags = ", ".join(_tags(draft.get("tags")))
    c.teaches = ", ".join(_tags(draft.get("teaches")))
    c.reviewed_at, c.review_flag = kb_core.now(), ""   # a publish is a review (Keeps Up, 11/07/2026)
    kb_bells.course_reviewed(db, c.id)
    c.lessons, c.quiz = json.dumps(lessons), json.dumps(quiz)
    c.major = (c.major or 0) + 1
    c.status = "published"
    c.published_at, c.published_by = kb_core.now(), me
    c.draft = ""
    c.updated_at = kb_core.now()
    db.add(models.KbCourseVersion(id=kb_core.new_id("cv"), course_id=c.id, major=c.major, title=c.title, description=c.description, overview=c.overview,
                                  est_minutes=c.est_minutes, lessons=c.lessons, quiz=c.quiz, published_at=c.published_at, published_by=me, change_note=note[:500]))
    kb_core.event(db, kind="course_published", actor=me, course_id=c.id, version=str(c.major), note=note, actor_name=_name(db, me))


@router.post("/courses/{cid}/archive")
def archive_course(cid: str, user: dict = Depends(require_manage), db: Session = Depends(get_db)):
    c = kb_access.get_course(db, cid, user)
    c.status = "archived"
    c.updated_at = kb_core.now()
    kb_bells.course_reviewed(db, c.id)
    kb_core.event(db, kind="course_archived", actor=user["email"], course_id=c.id)
    db.commit()
    return {"ok": True}


@router.post("/courses/{cid}/discard-draft")
def discard_course_draft(cid: str, user: dict = Depends(require_author), db: Session = Depends(get_db)):
    c = kb_access.get_course(db, cid, user)
    kb_access.assert_edit_course(c, user, db)
    if c.status != "published":
        raise HTTPException(409, "Only a published course has a separate draft")
    c.draft = ""
    c.updated_at = kb_core.now()
    db.commit()
    return builder(c.id, user, db)


@router.get("/courses/{cid}/versions")
def course_versions(cid: str, user: dict = Depends(require_author), db: Session = Depends(get_db)):
    c = kb_access.get_course(db, cid, user)
    return [{"id": v.id, "major": v.major, "title": v.title, "published_at": v.published_at, "published_by": _name(db, v.published_by), "change_note": v.change_note,
             "lessons": _j(v.lessons, []), "questions": len((_j(v.quiz, {}) or {}).get("questions") or [])}
            for v in db.query(models.KbCourseVersion).filter(models.KbCourseVersion.course_id == c.id).order_by(models.KbCourseVersion.major.desc()).all()]


# ----------------------------------------------------------------- learning

@router.post("/courses/{cid}/lessons/{lid}/done")
def lesson_done(cid: str, lid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    c = kb_access.get_course(db, cid, user)
    if c.status != "published":
        raise HTTPException(409, "This course is not published")
    email = user["email"].lower()
    lessons = kb_core.lessons_of(c)
    L = next((x for x in lessons if x.get("_id") == lid), None)
    if not L:
        raise HTTPException(404, "Lesson not found")
    if L.get("type") == "checkpoint":
        raise HTTPException(409, "A checkpoint is passed by answering it")
    prog = _touch_progress(db, c, email)
    done = _j(prog.lessons_done, [])
    if lid not in done:
        done.append(lid)
        prog.lessons_done = json.dumps(done)
    _complete_if_done(db, c, prog, email)
    db.commit()
    return _course_learner(db, c, user)


def _draw(c: models.KbCourse, questions: list[dict], shuffle: bool, draw: int) -> tuple[list[dict], dict]:
    rng = random.SystemRandom()
    pool = list(questions)
    if shuffle:
        rng.shuffle(pool)
    if draw and draw < len(pool):
        pool = pool[:draw]
    order: dict[str, list[int]] = {}
    shown = []
    for q in pool:
        idx = list(range(len(q["options"])))
        if q.get("type") == "order":
            # always shuffled, never shown already in the right order
            for _ in range(6):
                rng.shuffle(idx)
                if idx != sorted(idx) or len(idx) < 2:
                    break
        elif shuffle and q.get("type") != "tf":
            rng.shuffle(idx)
        order[q["_id"]] = idx
        shown.append({"_id": q["_id"], "type": q.get("type") or "single", "q": q["q"], "options": [q["options"][i] for i in idx]})
    return shown, order


@router.post("/courses/{cid}/quiz/start", status_code=201)
def quiz_start(cid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    c = kb_access.get_course(db, cid, user)
    if c.status != "published":
        raise HTTPException(409, "This course is not published")
    email = user["email"].lower()
    settings = kb_core.course_settings(c)
    if not settings["questions"]:
        raise HTTPException(409, "This course has no quiz")
    prog = _touch_progress(db, c, email)
    db.flush()
    db.query(models.KbCourseProgress.id).filter(models.KbCourseProgress.id == prog.id).with_for_update().first()   # two taps open one attempt
    done = set(_j(prog.lessons_done, []))
    if not all(L["_id"] in done for L in kb_core.lessons_of(c)):
        raise HTTPException(409, "Finish every lesson first")
    if prog.passed:
        raise HTTPException(409, "You already passed this quiz")
    if _finals(db, c, email, "review").first():
        raise HTTPException(409, "Your answers are waiting for a photo review")
    existing = _finals(db, c, email, "open").first()
    if existing:
        by_id = _attempt_questions(db, c, existing)
        if _fits(existing, by_id):
            used = kb_core.attempts_used(db, c, email)
            return {"attempt_id": existing.id, "questions": _shown(existing, by_id), "pass_pct": settings["pass_pct"],
                    "tries_left": max(0, kb_core.tries_allowed(c, prog) - used), "try_number": used + 1}
        existing.status = "expired"   # its questions are gone: a fresh one, and no try used
    used = kb_core.attempts_used(db, c, email)
    allowed = kb_core.tries_allowed(c, prog)
    if used >= allowed:
        raise HTTPException(423, "No tries left. Ask your manager to unlock another round.")
    shown, order = _draw(c, settings["questions"], settings["shuffle"], settings["draw"])
    a = models.KbQuizAttempt(id=kb_core.new_id("qa"), course_id=c.id, course_code=c.course_code or "", course_title=c.title, user_email=email,
                             user_name=_name(db, email), score=0, passed=False, missed="[]", created_at=kb_core.now(), status="open",
                             course_major=c.major or 0, question_ids=json.dumps([q["_id"] for q in shown]), option_order=json.dumps(order), answers="")
    db.add(a)
    db.commit()
    return {"attempt_id": a.id, "questions": shown, "pass_pct": settings["pass_pct"], "tries_left": max(0, allowed - used - 1), "try_number": used + 1}


@router.post("/quiz/{aid}/submit")
def quiz_submit(aid: str, body: QuizSubmitIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    email = user["email"].lower()
    # locked: two sends of one attempt graded it twice and issued two certificates
    a = db.query(models.KbQuizAttempt).filter(models.KbQuizAttempt.id == aid, models.KbQuizAttempt.user_email == email,
                                              func.coalesce(models.KbQuizAttempt.course_major, 0) != CHECKPOINT).with_for_update().first()
    if not a:
        raise HTTPException(404, "Attempt not found")
    if a.status != "open":
        raise HTTPException(409, "Already graded")
    c = kb_access.get_course(db, a.course_id, user)
    settings = kb_core.course_settings(c)
    by_id = _attempt_questions(db, c, a)
    if not _fits(a, by_id):
        a.status = "expired"
        db.commit()
        raise HTTPException(409, "This quiz changed while it was open. Start it again - this did not use a try.")
    order = _j(a.option_order, {})
    qids = _j(a.question_ids, [])
    lessons = {L["_id"]: L for L in kb_core.lessons_of(c)}
    correct = 0
    missed = []
    answers_in = body.answers or {}
    photos = []   # (qid, url) waiting for a person (WP 5.5)
    for qid in qids:
        q = by_id[qid]
        ok, answered = _is_correct(q, answers_in.get(qid), order.get(qid))
        if ok and q.get("type") == "photo":
            photos.append((qid, answers_in.get(qid)))
            continue
        if ok:
            correct += 1
        else:
            L = lessons.get(q.get("lessonId") or "")
            missed.append({"id": qid, "q": q["q"], "lesson_id": q.get("lessonId") or "", "lesson_title": (L or {}).get("title") or "",
                           "explanation": q.get("explanation") or "", "unanswered": not answered})
    a.answers = json.dumps({k: v for k, v in answers_in.items() if k in by_id})
    a.missed = json.dumps(missed)
    if photos:
        # Graded later, when every photo is judged (decide_photo); not a used try until then.
        a.status = "review"
        for qid, url in photos:
            db.add(models.KbPhotoReview(id=kb_core.new_id("phr"), attempt_id=a.id, course_id=c.id, question_id=qid, user_email=email,
                                        photo_url=url[:1000], status="pending", created_at=kb_core.now()))
        for who in {(c.owner_email or "").lower(), kb_access.manager_of(db, email) or ""} - {"", email}:
            kb_core.notify(db, recipient=who, ntype="kb_photo_review", title="Photo to Review",
                           body=f"{_name(db, email)} sent a photo answer in {c.title}", ref_id=c.id, item_name=c.title,
                           sub="health", requested_by=email, dedupe_today=True)
        db.commit()
        return {"pending_review": True, "photos": len(photos), "score": None, "passed": False, "pass_pct": settings["pass_pct"],
                "correct": correct, "total": len(qids), "missed": missed}
    return _grade_attempt(db, c, a, email, correct, len(qids), missed)


def _grade_attempt(db: Session, c: models.KbCourse, a: models.KbQuizAttempt, email: str, correct: int, total: int, missed: list) -> dict:
    """Score an attempt and, on a pass, complete the course. One path for a
    quiz graded at once and one graded after its photo review (WP 5.5)."""
    settings = kb_core.course_settings(c)
    score = 100 * correct // total if total else 0   # rounded down: 79.5% is not the 80% it takes to pass
    passed = bool(total) and score >= settings["pass_pct"]
    a.score, a.passed, a.status, a.graded_at = score, passed, "graded", kb_core.now()
    a.missed = json.dumps(missed)
    prog = _touch_progress(db, c, email)
    prog.quiz_score = max(score, prog.quiz_score or 0) if not passed else score
    if passed:
        prog.passed = True
        prog.quiz_score = score
        _complete_if_done(db, c, prog, email)
    db.flush()
    used = kb_core.attempts_used(db, c, email)
    allowed = kb_core.tries_allowed(c, prog)
    if not passed and used >= allowed:
        mgr = kb_access.manager_of(db, email) or (c.owner_email or "").lower()
        kb_core.notify(db, recipient=mgr, ntype="kb_quiz_locked", title="Out of Quiz Tries",
                       body=f"{_name(db, email)} used every try on {c.title}. Unlock another round in Training, My Team.",
                       ref_id=prog.id, item_name=c.title, sub="training-team", requested_by=email)
    db.commit()
    return {"score": score, "passed": passed, "pass_pct": settings["pass_pct"], "correct": correct, "total": total, "missed": missed,
            "review": _attempt_review(db, c, a, reveal=passed), "tries_used": used, "tries_left": max(0, allowed - used), "locked": (not passed) and used >= allowed,
            "completed": bool(prog.completed_at), "certificate_id": prog.certificate_id or ""}


@router.get("/courses/{cid}/quiz/review")
def quiz_review(cid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The caller's own last final quiz, question by question: the try they
    passed with (right answers shown), else their last try (never shown)."""
    c = kb_access.get_course(db, cid, user)
    email = user["email"].lower()
    prog = kb_core.progress_of(db, c, email)
    passed = bool(prog and prog.passed)
    graded = _finals(db, c, email, "graded")
    a = (graded.filter(models.KbQuizAttempt.passed == True).first() if passed else None) or graded.first()  # noqa: E712
    if a is None:
        return {"found": False, "review": []}
    rows = _attempt_review(db, c, a, reveal=passed)
    if not rows:   # an attempt from before the quiz was graded on the server kept no questions
        return {"found": False, "review": []}
    return {"found": True, "score": a.score, "passed": bool(a.passed), "pass_pct": kb_core.course_settings(c)["pass_pct"],
            "correct": sum(1 for r in rows if r["correct"]), "total": len(rows), "at": a.graded_at or a.created_at, "review": rows}


@router.post("/courses/{cid}/lessons/{lid}/checkpoint/start", status_code=201)
def checkpoint_start(cid: str, lid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    c = kb_access.get_course(db, cid, user)
    L = next((x for x in kb_core.lessons_of(c) if x.get("_id") == lid and x.get("type") == "checkpoint"), None)
    if not L:
        raise HTTPException(404, "Checkpoint not found")
    email = user["email"].lower()
    here = json.dumps({"lesson": lid})
    by_id = {q["_id"]: q for q in L.get("questions") or []}
    for old in db.query(models.KbQuizAttempt).filter(models.KbQuizAttempt.course_id == c.id, models.KbQuizAttempt.user_email == email, models.KbQuizAttempt.status == "open",
                                                     models.KbQuizAttempt.course_major == CHECKPOINT, models.KbQuizAttempt.answers == here).all():
        if _fits(old, by_id) and set(_j(old.question_ids, [])) == set(by_id):
            return {"attempt_id": old.id, "questions": _shown(old, by_id)}   # opened before and left: the same one, not another row
        old.status = "expired"
    shown, order = _draw(c, L.get("questions") or [], True, 0)
    a = models.KbQuizAttempt(id=kb_core.new_id("cp"), course_id=c.id, course_code=c.course_code or "", course_title=f"{c.title} - {L.get('title')}",
                             user_email=email, user_name=_name(db, email), score=0, passed=False, missed="[]", created_at=kb_core.now(), status="open",
                             course_major=CHECKPOINT, question_ids=json.dumps([q["_id"] for q in shown]), option_order=json.dumps(order), answers=here)
    db.add(a)
    db.commit()
    return {"attempt_id": a.id, "questions": shown}


@router.post("/checkpoint/{aid}/submit")
def checkpoint_submit(aid: str, body: QuizSubmitIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """A checkpoint is practice: graded, shows every question with the right
    answer and why, and marks the lesson done either way. It never counts as
    a quiz try."""
    email = user["email"].lower()
    a = db.query(models.KbQuizAttempt).filter(models.KbQuizAttempt.id == aid, models.KbQuizAttempt.user_email == email, models.KbQuizAttempt.course_major == CHECKPOINT).with_for_update().first()
    if not a or a.status != "open":
        raise HTTPException(404, "Checkpoint not found")
    c = kb_access.get_course(db, a.course_id, user)
    lid = (_j(a.answers, {}) or {}).get("lesson")
    L = next((x for x in kb_core.lessons_of(c) if x.get("_id") == lid), None)
    if not L:
        raise HTTPException(404, "Lesson not found")
    by_id = {q["_id"]: q for q in (L.get("questions") or [])}
    order = _j(a.option_order, {})
    lessons = {x["_id"]: x for x in kb_core.lessons_of(c)}
    correct, missed, review = 0, [], []
    for qid in _j(a.question_ids, []):
        q = by_id.get(qid)
        if not q:
            continue
        given = (body.answers or {}).get(qid)
        ok, _answered = _is_correct(q, given, order.get(qid))
        review.append(_question_review(q, given, order.get(qid), ok, lessons, reveal=True))
        if ok:
            correct += 1
        else:
            missed.append({"id": qid, "q": q["q"], "explanation": q.get("explanation") or ""})
    a.score, a.status, a.graded_at, a.missed = 100 * correct // max(1, len(review)), "graded", kb_core.now(), json.dumps(missed)
    a.passed = not missed
    prog = _touch_progress(db, c, email)
    done = _j(prog.lessons_done, [])
    if lid not in done:
        done.append(lid)
        prog.lessons_done = json.dumps(done)
    _complete_if_done(db, c, prog, email)
    db.commit()
    return {"score": a.score, "correct": correct, "total": len(review), "missed": missed, "review": review}


@router.post("/courses/{cid}/unlock")
def unlock(cid: str, body: UnlockIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    c = kb_access.get_course(db, cid, user)
    target = (body.email or "").lower()
    me = user["email"].lower()
    allowed = kb_access.can_edit_course(c, user, db) or kb_access.manager_of(db, target) == me or kb_access.is_manage(user, db)
    if not allowed:
        raise HTTPException(403, "Only the person's manager, the course owner or a Knowledge Base manager can unlock")
    prog = kb_core.progress_of(db, c, target)
    if not prog:
        raise HTTPException(404, "That person has not started this course")
    prog.unlock_rounds = (prog.unlock_rounds or 0) + 1
    bell_settle.settle(db, ref_id=prog.id, types=("kb_quiz_locked",))
    kb_core.event(db, kind="quiz_unlocked", actor=me, course_id=c.id, note=f"{target} {body.note or ''}".strip(), actor_name=_name(db, me))
    kb_core.notify(db, recipient=target, ntype="kb_quiz_unlocked", title="You Can Try the Quiz Again", body=f"{c.title}: {_name(db, me)} unlocked another round",
                   ref_id=c.id, item_name=c.title, sub=f"course:{c.id}", requested_by=me)
    db.commit()
    return {"tries_allowed": kb_core.tries_allowed(c, prog), "tries_used": kb_core.attempts_used(db, c, target)}


def _without_leavers(db: Session, people: dict) -> dict:
    """Someone who left owes nothing and drags no rate down. An address with no
    People row (a guest) is kept."""
    E = models.NexusEmployee
    status: dict[str, set] = {}
    for e, s in db.query(func.lower(E.work_email), E.status).filter(func.lower(E.work_email).in_(list(people))).all():
        status.setdefault(e, set()).add(s)
    return {e: v for e, v in people.items() if not status.get(e) or status[e] & {"onboarding", "active"}}


@router.get("/courses/{cid}/report")
def course_report(cid: str, user: dict = Depends(require_author), db: Session = Depends(get_db)):
    c = kb_access.get_course(db, cid, user)
    if not (kb_access.can_edit_course(c, user, db) or kb_access.is_manage(user, db)):
        raise HTTPException(403, "Only the course owner or a Knowledge Base manager sees the report")
    people = {}
    for a in db.query(models.KbCourseAssignment).filter(models.KbCourseAssignment.course_id == c.id).all():
        people[a.user_email] = {"email": a.user_email, "name": a.user_name or _name(db, a.user_email), "due_date": a.due_date, "source": a.source, "assignment_id": a.id}
    for p in db.query(models.KbCourseProgress).filter(models.KbCourseProgress.course_id == c.id).all():
        people.setdefault(p.user_email, {"email": p.user_email, "name": _name(db, p.user_email), "due_date": "", "source": "", "assignment_id": ""})
    people = _without_leavers(db, people)
    rows = []
    settings = kb_core.course_settings(c)
    for email, row in people.items():
        prog = kb_core.progress_of(db, c, email)
        st = kb_core.training_status(db, c, prog, row["due_date"], email)
        attempts = db.query(models.KbQuizAttempt).filter(models.KbQuizAttempt.course_id == c.id, models.KbQuizAttempt.user_email == email,
                                                        models.KbQuizAttempt.status == "graded", models.KbQuizAttempt.course_major == (c.major or 0)).order_by(models.KbQuizAttempt.created_at).all()
        used = kb_core.attempts_used(db, c, email)
        rows.append({**row, **st, "score": prog.quiz_score if prog else None, "tries_used": used, "tries_allowed": kb_core.tries_allowed(c, prog),
                     "locked": bool(prog) and not (prog.passed) and used >= kb_core.tries_allowed(c, prog),
                     "completed_at": prog.completed_at if prog else "", "started_at": prog.started_at if prog else "",
                     "last_missed": _j(attempts[-1].missed, []) if attempts else []})
    rows.sort(key=lambda r: ({"Overdue": 0, "Expired": 1, "In Progress": 2, "Not Started": 3, "Completed": 4}.get(r["status"], 5), r["name"]))
    # which questions are missed most
    miss_count: dict[str, int] = {}
    for a in db.query(models.KbQuizAttempt).filter(models.KbQuizAttempt.course_id == c.id, models.KbQuizAttempt.status == "graded", models.KbQuizAttempt.course_major == (c.major or 0)).all():
        for m in _j(a.missed, []):
            if isinstance(m, dict) and m.get("id"):
                miss_count[m["id"]] = miss_count.get(m["id"], 0) + 1
    hardest = sorted(({"id": q["_id"], "q": q["q"], "missed": miss_count.get(q["_id"], 0)} for q in settings["questions"]), key=lambda x: -x["missed"])[:8]
    return {"course": _course_card(db, c, user["email"].lower()), "people": rows, "hardest": hardest,
            "stats": {"assigned": len(rows), "completed": sum(1 for r in rows if r["status"] == "Completed"), "overdue": sum(1 for r in rows if r["status"] == "Overdue"),
                      "locked": sum(1 for r in rows if r["locked"]), "avg_score": (int(sum(r["score"] for r in rows if r["score"] is not None) / max(1, len([r for r in rows if r["score"] is not None]))))},
            "feedback": _feedback_summary(db, c)}


# ----------------------------------------------------------------- assignments

@router.post("/courses/{cid}/assign")
def assign_course(cid: str, body: AssignIn, user: dict = Depends(require_author), db: Session = Depends(get_db)):
    c = kb_access.get_course(db, cid, user)
    if c.status != "published":
        raise HTTPException(409, "Publish the course first")
    me = user["email"].lower()
    made = 0
    sc = kb_access.scope(user, db)
    for e in {str(x).lower().strip() for x in body.emails if str(x).strip()}:
        if not kb_access.in_scope(db, e, sc):
            continue   # another company's person: never assigned across the wall
        have = _assignment(db, c, e)
        if have:
            if body.due_date and have.due_date != body.due_date[:10]:
                have.due_date = body.due_date[:10]
            continue
        # no date picked: the course's own default, counted from this person's day (11/03/2026)
        due = (body.due_date or "")[:10] or (kb_core.add_days(kb_core.today_for(db, e), int(c.default_due_days)) if c.default_due_days else "")
        db.add(models.KbCourseAssignment(id=kb_core.new_id("asn"), course_id=c.id, user_email=e, user_name=_name(db, e), due_date=due,
                                         assigned_by=me, created_at=kb_core.now(), source="manual"))
        kb_core.notify(db, recipient=e, ntype="kb_course_assigned", title="Training Assigned", body=f"{c.title}" + (f" - due {kb_daily_us(due)}" if due else ""),
                       ref_id=c.id, item_name=c.title, sub=f"course:{c.id}", requested_by=me)
        made += 1
    db.commit()
    return {"assigned": made, "assignments": course_assignments(cid, user, db)}


@router.get("/courses/{cid}/assignments")
def course_assignments(cid: str, user: dict = Depends(require_author), db: Session = Depends(get_db)):
    c = kb_access.get_course(db, cid, user)
    out = []
    rows = _without_leavers(db, {a.user_email: a for a in db.query(models.KbCourseAssignment).filter(models.KbCourseAssignment.course_id == c.id).all()})
    for a in rows.values():
        st = kb_core.training_status(db, c, kb_core.progress_of(db, c, a.user_email), a.due_date, a.user_email)
        out.append({"id": a.id, "email": a.user_email, "name": a.user_name or _name(db, a.user_email), "due_date": a.due_date, "source": a.source,
                    "assigned_by": a.assigned_by, "created_at": a.created_at, **st})
    out.sort(key=lambda r: r["name"].lower())
    return out


@router.delete("/assignments/{aid}")
def remove_assignment(aid: str, user: dict = Depends(require_author), db: Session = Depends(get_db)):
    a = db.query(models.KbCourseAssignment).filter(models.KbCourseAssignment.id == aid).first()
    if not a:
        raise HTTPException(404, "Not found")
    c = kb_access.get_course(db, a.course_id, user)
    kb_access.assert_edit_course(c, user, db)
    db.delete(a)
    kb_core.event(db, kind="assignment_removed", actor=user["email"], course_id=c.id, note=a.user_email)
    db.commit()
    return {"ok": True}


def kb_daily_us(iso: str) -> str:
    from kb_daily import _us
    return _us(iso)


def _day_or_422(v) -> str:
    v = (v or "").strip()[:10]
    if v and not re.match(r"^\d{4}-\d{2}-\d{2}$", v):
        raise HTTPException(422, "The due date must be a calendar day")
    return v


def _rule_out(db: Session, r: models.KbAssignmentRule) -> dict:
    target = ""
    if r.kind == "course":
        c = db.query(models.KbCourse).filter(models.KbCourse.id == r.target_id).first()
        target = c.title if c else ""
    else:
        p = db.query(models.KbTrainingPlan).filter(models.KbTrainingPlan.id == r.target_id).first()
        target = p.name if p else ""
    a = kb_audience.loads(r.audience)
    return {"id": r.id, "kind": r.kind, "target_id": r.target_id, "target": target, "audience": a, "audience_text": kb_audience.describe(a, db),
            "due_days": r.due_days, "renew_months": r.renew_months, "active": bool(r.active), "created_by": r.created_by, "last_run_at": r.last_run_at,
            "due_date": r.due_date or "", "new_hires_only": bool(r.new_hires_only), "escalate_days": int(r.escalate_days or 0),
            "matches": len(kb_audience.members(db, a, kb_access.scope_of_email(db, r.created_by)))}


@router.get("/rules")
def list_rules(user: dict = Depends(require_author), db: Session = Depends(get_db)):
    rows = db.query(models.KbAssignmentRule).order_by(models.KbAssignmentRule.created_at.desc()).all()
    return [_rule_out(db, r) for r in kb_access.wall_rows(rows, user, db, owner_attr="created_by")]


@router.post("/rules", status_code=201)
def create_rule(body: RuleIn, user: dict = Depends(require_author), db: Session = Depends(get_db)):
    if body.kind not in ("course", "plan") or not body.target_id:
        raise HTTPException(422, "A rule needs a course or plan")
    if body.kind == "course":
        kb_access.get_course(db, body.target_id, user)
    else:
        _get_plan(db, body.target_id, user)
    r = models.KbAssignmentRule(id=kb_core.new_id("rule"), kind=body.kind, target_id=body.target_id, audience=kb_audience.dumps(body.audience or {}),
                                due_days=int(body.due_days if body.due_days is not None else 14), renew_months=int(body.renew_months or 0), active=True,
                                due_date=_day_or_422(body.due_date), new_hires_only=bool(body.new_hires_only), escalate_days=max(0, int(body.escalate_days or 0)),
                                created_by=user["email"].lower(), created_at=kb_core.now(), updated_at=kb_core.now())
    db.add(r)
    db.commit()
    import kb_daily
    kb_daily.run_rules(db)
    return _rule_out(db, r)


@router.patch("/rules/{rid}")
def update_rule(rid: str, body: RuleIn, user: dict = Depends(require_author), db: Session = Depends(get_db)):
    r = db.query(models.KbAssignmentRule).filter(models.KbAssignmentRule.id == rid).first()
    if not r:
        raise HTTPException(404, "Not found")
    kb_access.assert_wall(r, user, db, owner_attr="created_by")
    if body.audience is not None:
        r.audience = kb_audience.dumps(body.audience)
    if body.due_days is not None:
        r.due_days = int(body.due_days)
    if body.renew_months is not None:
        r.renew_months = int(body.renew_months)
    if body.due_date is not None:
        r.due_date = _day_or_422(body.due_date)
    if body.new_hires_only is not None:
        r.new_hires_only = bool(body.new_hires_only)
    if body.escalate_days is not None:
        r.escalate_days = max(0, int(body.escalate_days))
    if body.active is not None:
        r.active = bool(body.active)
    r.updated_at = kb_core.now()
    db.commit()
    if r.active:
        import kb_daily
        kb_daily.run_rules(db)
    return _rule_out(db, r)


@router.delete("/rules/{rid}")
def delete_rule(rid: str, user: dict = Depends(require_author), db: Session = Depends(get_db)):
    r = db.query(models.KbAssignmentRule).filter(models.KbAssignmentRule.id == rid).first()
    if r:
        kb_access.assert_wall(r, user, db, owner_attr="created_by")
        r.active = False
        r.updated_at = kb_core.now()
        db.commit()
    return {"ok": True}


# ----------------------------------------------------------------- plans

def _plan_out(db: Session, p: models.KbTrainingPlan, email: str = "") -> dict:
    items = []
    for it in _plan_items_in(_j(p.items, [])):
        if it.get("kind") == "course":
            c = db.query(models.KbCourse).filter(models.KbCourse.id == it.get("id")).first()
            if c:
                items.append({"kind": "course", "id": c.id, "title": c.title, "code": c.course_code or "", "status": c.status, "est_minutes": c.est_minutes or 15,
                              "level": c.level or "", "stage": it["stage"]})
        elif it.get("kind") == "policy":
            d = db.query(models.KbDocument).filter(models.KbDocument.id == it.get("id")).first()
            if d:
                items.append({"kind": "policy", "id": d.id, "title": d.title, "code": d.doc_code or "", "status": d.status, "stage": it["stage"]})
    a = kb_audience.loads(p.audience) if p.audience else {}
    assigned = db.query(models.KbPlanAssignment).filter(models.KbPlanAssignment.plan_id == p.id).all()
    return {"id": p.id, "name": p.name, "description": p.description or "", "items": items, "due_days": p.due_days, "due_date": p.due_date or "", "audience": a,
            "audience_text": kb_audience.describe(a, db) if p.audience else "Assigned by name", "active": bool(p.active),
            "assigned": len(assigned), "completed": sum(1 for x in assigned if x.completed_at), "created_by": p.created_by,
            "kind": p.kind if p.kind in PLAN_KINDS else "custom", "stages": _stages(p.stages), "open_enrollment": p.open_enrollment is not False,
            "est_minutes": sum(int(i.get("est_minutes") or 0) for i in items if i["kind"] == "course"),
            "new_hires_only": bool(p.new_hires_from), "new_hires_from": p.new_hires_from or ""}


def _new_hires_from(p: models.KbTrainingPlan, on: Optional[bool], db: Session, email: str) -> None:
    """Ticking New Hires Only keeps the day it was first ticked (a later save
    never moves it, so nobody who started in between drops out); unticking
    clears it and the whole audience is covered again."""
    if on is None:
        return
    p.new_hires_from = (p.new_hires_from or kb_core.today_for(db, email)) if on else ""


def _get_plan(db: Session, pid: str, user: dict) -> models.KbTrainingPlan:
    """A plan the caller's company may see (its maker's company, or shared), else 404."""
    p = db.query(models.KbTrainingPlan).filter(models.KbTrainingPlan.id == pid).first()
    if not p:
        raise HTTPException(404, "Not found")
    kb_access.assert_wall(p, user, db, owner_attr="created_by")
    return p


@router.get("/plans")
def list_plans(user: dict = Depends(require_author), db: Session = Depends(get_db)):
    rows = db.query(models.KbTrainingPlan).order_by(models.KbTrainingPlan.name).all()
    return [_plan_out(db, p) for p in kb_access.wall_rows(rows, user, db, owner_attr="created_by")]


@router.post("/plans", status_code=201)
def create_plan(body: PlanIn, user: dict = Depends(require_author), db: Session = Depends(get_db)):
    if not (body.name or "").strip():
        raise HTTPException(422, "A plan needs a name")
    p = models.KbTrainingPlan(id=kb_core.new_id("plan"), name=body.name.strip()[:200], description=(body.description or "")[:500],
                              items=json.dumps(_plan_items_in(body.items)),
                              due_days=int(body.due_days or 30), due_date=_day_or_422(body.due_date), audience=kb_audience.dumps(body.audience) if body.audience else "", active=True,
                              created_by=user["email"].lower(), created_at=kb_core.now(), updated_at=kb_core.now(),
                              kind=body.kind if body.kind in PLAN_KINDS else "custom", stages=json.dumps(_stages(body.stages)),
                              open_enrollment=body.open_enrollment is not False)
    _new_hires_from(p, body.new_hires_only, db, user["email"])
    db.add(p)
    db.commit()
    return _plan_out(db, p)


@router.patch("/plans/{pid}")
def update_plan(pid: str, body: PlanIn, user: dict = Depends(require_author), db: Session = Depends(get_db)):
    p = _get_plan(db, pid, user)
    if body.name is not None and body.name.strip():
        p.name = body.name.strip()[:200]
    if body.description is not None:
        p.description = body.description[:500]
    if body.items is not None:
        p.items = json.dumps(_plan_items_in(body.items))
    if body.kind is not None:
        p.kind = body.kind if body.kind in PLAN_KINDS else "custom"
    if body.stages is not None:
        p.stages = json.dumps(_stages(body.stages))
    if body.open_enrollment is not None:
        p.open_enrollment = bool(body.open_enrollment)
    if body.due_days is not None:
        p.due_days = int(body.due_days)
    if body.due_date is not None:
        p.due_date = _day_or_422(body.due_date)
    if body.audience is not None:
        p.audience = kb_audience.dumps(body.audience) if body.audience else ""
    if body.active is not None:
        p.active = bool(body.active)
    _new_hires_from(p, body.new_hires_only, db, user["email"])
    p.updated_at = kb_core.now()
    db.commit()
    return _plan_out(db, p)


@router.post("/plans/{pid}/assign")
def assign_plan(pid: str, body: PlanAssignIn, user: dict = Depends(require_author), db: Session = Depends(get_db)):
    p = _get_plan(db, pid, user)
    import kb_daily
    made = 0
    sc = kb_access.scope(user, db)
    for e in {str(x).lower().strip() for x in body.emails if str(x).strip()}:
        emp = db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == e).first()
        if not emp or not kb_access.in_scope(db, e, sc):
            continue
        if kb_daily.assign_plan(db, p, emp, due_days=p.due_days, source="manual", by=user["email"].lower(), due_date=p.due_date or ""):
            made += 1
        complete_plans(db, e)   # they may have done all of it already
    db.commit()
    return {"assigned": made, "plan": _plan_out(db, p)}


# ----------------------------------------------------------------- catalog and paths (Neil, 11/07/2026)

def _visible_plans(db: Session, user: dict) -> list[models.KbTrainingPlan]:
    rows = db.query(models.KbTrainingPlan).filter(models.KbTrainingPlan.active.is_(True)).order_by(models.KbTrainingPlan.name).all()
    return kb_access.wall_rows(rows, user, db, owner_attr="created_by")


def _my_plan_assignment(db: Session, pid: str, email: str):
    return db.query(models.KbPlanAssignment).filter(models.KbPlanAssignment.plan_id == pid, models.KbPlanAssignment.user_email == email).first()


def _for_me(db: Session, plan: models.KbTrainingPlan, emp) -> bool:
    """A path is "for you" when its audience names your role, department,
    site or you (named people count); a plan with no audience is for nobody
    in particular."""
    if not plan.audience or emp is None:
        return False
    a = kb_audience.loads(plan.audience)
    if kb_audience.is_everyone(a):
        return False
    return kb_audience.matches(emp, a)


@router.get("/catalog")
def catalog(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Everything a person may learn, for the Training > Catalog screen: the
    published courses they may see, every active path, and which of those
    are for their role or department (`for_me`) or already theirs
    (`enrolled`). Grouping by department, role and level happens on the
    screen; this is the one list."""
    email = user["email"].lower()
    emp = db.query(models.NexusEmployee).filter(func.lower(models.NexusEmployee.work_email) == email).first()
    rows = kb_access.wall_rows(db.query(models.KbCourse).filter(models.KbCourse.status == "published").all(), user, db)
    courses = [_course_card(db, c, email) for c in rows]
    courses.sort(key=lambda x: (x["my_status"] == "Completed", x["title"].lower()))
    paths = []
    for p in _visible_plans(db, user):
        out = _plan_progress(db, p, email, _my_plan_assignment(db, p.id, email))
        out["for_me"] = _for_me(db, p, emp)
        paths.append(out)
    paths.sort(key=lambda x: (not x["enrolled"], not x["for_me"], {"onboarding": 0, "role": 1, "department": 2, "custom": 3}[x["kind"]], x["name"].lower()))
    depts = sorted({d for c in courses for d in c["department_list"]} | {d for p in paths for d in kb_audience.loads(db.get(models.KbTrainingPlan, p["id"]).audience)["departments"]}, key=str.lower)
    return {"me": {"department": (emp.department or "") if emp else "", "job_title": (emp.job_title or "") if emp else "",
                   "location": (emp.location or "") if emp else ""},
            "courses": courses, "paths": paths, "departments": depts, "can_author": kb_access.is_author(user, db)}


@router.get("/plans/{pid}")
def get_plan(pid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """One path as the caller sees it (anyone signed in; the manager's full
    shape rides along for authors)."""
    p = _get_plan(db, pid, user)
    email = user["email"].lower()
    emp = db.query(models.NexusEmployee).filter(func.lower(models.NexusEmployee.work_email) == email).first()
    out = _plan_progress(db, p, email, _my_plan_assignment(db, p.id, email))
    out["for_me"] = _for_me(db, p, emp)
    out["can_edit"] = kb_access.is_author(user, db)
    if not p.active and not out["can_edit"]:
        raise HTTPException(404, "Not found")
    return out


@router.post("/plans/{pid}/enroll")
def enroll_plan(pid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Start a path from the catalog on your own: the plan is assigned to you
    with no due date (a rule or a manager's assignment keeps setting one),
    and its published courses with it. Already on it = nothing changes."""
    p = _get_plan(db, pid, user)
    if not p.active or p.open_enrollment is False:
        raise HTTPException(409, "This path is not open to start on your own")
    email = user["email"].lower()
    emp = db.query(models.NexusEmployee).filter(func.lower(models.NexusEmployee.work_email) == email).first()
    if not emp:
        raise HTTPException(409, "Only people in Nexus People can start a path")
    import kb_daily
    kb_daily.assign_plan(db, p, emp, due_days=0, source="self", by=email, due_date="")
    db.commit()
    return get_plan(pid, user, db)


# ----------------------------------------------------------------- generate

def _run_generate(job_id: str) -> None:
    db = SessionLocal()
    try:
        j = db.query(models.KbJob).filter(models.KbJob.id == job_id).first()
        if not j:
            return
        inp = json.loads(j.input or "{}")
        c = db.query(models.KbCourse).filter(models.KbCourse.id == j.course_id).first()
        pages = []
        for did in inp.get("doc_ids") or []:
            d = db.query(models.KbDocument).filter(models.KbDocument.id == did, models.KbDocument.status == "approved").first()
            if d:
                pages.append({"id": d.id, "title": d.title, "version": d.version or "", "text": d.content_text or kb_blocks.plain_text(kb_blocks.loads(d.blocks))})
        if not c or not pages:
            j.status, j.error = "failed", "No published pages to build from"
            db.commit()
            return
        j.status, j.total, j.progress = "running", 2, 0
        db.commit()
        try:
            out = kb_ai.course(pages, title_hint=inp.get("title_hint") or c.title, questions=int(inp.get("questions") or 15))
        except kb_ai.AiError as e:
            j.status, j.error, j.updated_at = "failed", str(e), kb_core.now()
            db.commit()
            return
        draft = _draft_of(c)
        by_id = {p["id"]: p for p in pages}
        lessons = []
        for L in out["lessons"]:
            if L["docId"] and L["docId"] in by_id:
                d = db.query(models.KbDocument).filter(models.KbDocument.id == L["docId"]).first()
                lessons.append({"_id": kb_core.new_id("l"), "type": "page", "title": L["title"], "docId": d.id, "docVersion": d.version, "blocks": None, "summary": L["summary"]})
            else:
                lessons.append({"_id": kb_core.new_id("l"), "type": "text", "title": L["title"], "docId": "", "docVersion": "",
                                "blocks": kb_blocks.from_plain_text(L["summary"]), "summary": ""})
        lesson_for_doc = {L["docId"]: L["_id"] for L in lessons if L.get("docId")}
        questions = [{"_id": kb_core.new_id("q"), "type": q["type"], "q": q["q"], "options": q["options"], "answer": q["answer"], "explanation": q["explanation"],
                      "lessonId": lesson_for_doc.get(q["docId"], "")} for q in out["questions"]]
        if not draft.get("title") or draft["title"] == c.title and not c.lessons:
            draft["title"] = out["title"]
        draft["description"] = draft.get("description") or out["description"]
        draft["overview"] = draft.get("overview") or out["overview"]
        draft["est_minutes"] = out["est_minutes"]
        draft["lessons"] = (draft.get("lessons") or []) + lessons
        q = draft.get("quiz") or {"passPct": 80, "drawCount": 0, "maxTries": 3, "shuffle": True, "questions": []}
        q["questions"] = (q.get("questions") or []) + questions
        draft["quiz"] = q
        c.draft = json.dumps(draft)
        c.updated_at = kb_core.now()
        j.status, j.progress, j.updated_at = "done", 2, kb_core.now()
        j.result = json.dumps({"lessons": len(lessons), "questions": len(questions)})
        db.commit()
    finally:
        db.close()


@router.post("/courses/{cid}/generate", status_code=202)
def generate(cid: str, body: GenerateIn, background_tasks: BackgroundTasks, user: dict = Depends(require_author), db: Session = Depends(get_db)):
    c = kb_access.get_course(db, cid, user)
    kb_access.assert_edit_course(c, user, db)
    if not kb_ai.available():
        raise HTTPException(503, "Nexus is not available on this server")
    # Only pages the author may open (Oct 29 2026: the ids came straight from the body).
    ids = [str(x) for x in body.doc_ids if _page_for_lesson(db, str(x), user)][:8]
    if not ids:
        raise HTTPException(422, "Pick at least one page")
    j = models.KbJob(id=kb_core.new_id("job"), kind="course", status="queued", course_id=c.id, input=json.dumps({"doc_ids": ids, "title_hint": body.title_hint, "questions": body.questions}),
                     created_by=user["email"].lower(), created_at=kb_core.now(), updated_at=kb_core.now())
    db.add(j)
    db.commit()
    background_tasks.add_task(_run_generate, j.id)
    return {"id": j.id, "status": "queued"}


# ----------------------------------------------------------------- certificates

@router.get("/certificates/lookup")
def certificate_lookup(serial: str = Query(...), user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    x = db.query(models.KbCertificate).filter(models.KbCertificate.serial == serial.strip().upper()).first()
    if not x:
        return {"found": False}
    return {"found": True, **kb_certificate.out(db, x)}


@router.get("/certificates/{cert_id}")
def get_certificate(cert_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    x = db.query(models.KbCertificate).filter(models.KbCertificate.id == cert_id).first()
    if not x:
        raise HTTPException(404, "Certificate not found")
    me = user["email"].lower()
    if kb_certificate.may_see(db, user, x.user_email):
        return kb_certificate.out(db, x)
    if not kb_access.is_author(user, db):
        raise HTTPException(404, "Certificate not found")
    if x.user_email != me:
        kb_access.assert_wall(x, user, db, owner_attr="user_email")   # an author never opens another company's
    return kb_certificate.out(db, x)


@router.get("/certificates/{cert_id}/pdf")
def certificate_pdf(cert_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    out = get_certificate(cert_id, user, db)
    return Response(kb_certificate.pdf(out), media_type="application/pdf", headers={"Content-Disposition": f'attachment; filename="{out["serial"]}.pdf"'})


@router.get("/people/{employee_id}/training")
def person_training(employee_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """One person's training for HR and their managers (Neil, 01/01/2027): each
    course with where it stands, and their certificates. Their own My Learning
    reads the same summary, so the two never disagree."""
    emp = db.query(models.NexusEmployee).filter(models.NexusEmployee.id == employee_id).first()
    email = (emp.work_email or "").lower() if emp else ""
    if not email or not kb_certificate.may_see(db, user, email):
        raise HTTPException(404, "Not found")
    s = my_training_summary(db, email)
    filed = dict(db.query(models.KbCertificate.id, models.KbCertificate.filing_status).filter(models.KbCertificate.user_email == email).all())
    courses = [{"id": c["id"], "title": c["title"], "status": c["my_status"], "pct": c["my_pct"], "due_date": c["due_date"], "days_overdue": c["days_overdue"],
                "completed_at": c["completed_at"], "expires": c["expires"]} for c in s["due"] + s["completed"]]
    return {"courses": courses, "certificates": [{**x, "filed": filed.get(x["id"]) == "filed"} for x in s["certificates"]]}


# ----------------------------------------------------------------- compliance

def _out_of_tries(db: Session, c: models.KbCourse, prog, email: str) -> bool:
    """No quiz tries left: their manager unlocks another round from here."""
    if prog is None or prog.passed or prog.quiz_score is None:   # never graded: nothing to count
        return False
    return kb_core.attempts_used(db, c, email) >= kb_core.tries_allowed(c, prog)


@router.get("/compliance")
def compliance(scope: str = "direct", company: str = "", department: str = "", manager: str = "",
               user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    me = user["email"].lower()
    manage = kb_access.is_manage(user, db)
    if scope == "company" and not manage:
        scope = "team"
    if scope == "me":
        # Training > Compliance (Oct 30 2026): the caller's own requirements,
        # by the same rule as the team report - Manage > Compliance is the team.
        people = db.query(models.NexusEmployee).filter(func.lower(models.NexusEmployee.work_email) == me).limit(1).all()
        company = department = ""
    elif scope == "direct":
        people = kb_access.direct_reports(db, manager or me) if (manage or not manager or manager == me) else kb_access.direct_reports(db, me)
    elif scope == "team":
        people = kb_access.reporting_line(db, manager if (manage and manager) else me)
    else:
        people = db.query(models.NexusEmployee).filter(models.NexusEmployee.status.in_(("onboarding", "active")), models.NexusEmployee.deleted_at == "",
                                                       models.NexusEmployee.work_email != "", models.NexusEmployee.identity_type != "guest").all()
        if manager:
            people = [p for p in people if (p.manager_email or "").lower() == manager.lower()]
    if company:
        people = [p for p in people if (p.company or "") == company]
    if department:
        people = [p for p in people if (p.department or "").lower() == department.lower()]
    sc = kb_access.scope(user, db)
    if sc is not None and scope != "me":   # your own record is never walled off
        people = [p for p in people if (p.company or "") in sc or not p.company]
    courses = [c for c in db.query(models.KbCourse).filter(models.KbCourse.status == "published").all()]
    policies = [d for d in db.query(models.KbDocument).filter(models.KbDocument.status == "approved", models.KbDocument.require_ack.is_(True)).all()
                if not kb_handbook.is_handbook(d) or kb_handbook.may_read(user, db)]
    policy_aud = {d.id: kb_core.policy_audience_emails(db, d) for d in policies}
    # everyone's rows in one read each: one question per person per course was 11 seconds for 33 people (01/01/2027)
    listed = [(p.work_email or "").lower() for p in people]
    A, G = models.KbCourseAssignment, models.KbCourseProgress
    asns = {(a.course_id, a.user_email): a for a in db.query(A).filter(A.user_email.in_(listed)).order_by(A.created_at.desc()).all()}
    progs = {(g.course_id, g.user_email): g for g in db.query(G).filter(G.user_email.in_(listed)).all()}
    kb_core.preload_signs(db, people)
    cols: list[dict] = []
    used_course, used_policy = set(), set()
    rows = []
    for p in sorted(people, key=lambda e: ((e.last_name or ""), (e.first_name or ""))):
        email = (p.work_email or "").lower()
        cells = {}
        counts = {"green": 0, "amber": 0, "red": 0}
        for c in courses:
            a, prog = asns.get((c.id, email)), progs.get((c.id, email))
            if not a and not prog:
                continue
            used_course.add(c.id)
            st = kb_core.training_status(db, c, prog, a.due_date if a else "", email)
            day = kb_core.today_for(db, email)
            due_soon = bool(st["status"] != "Completed" and a and a.due_date and 0 <= kb_core.days_between(day, a.due_date) <= 14) or bool(st["expires"] and 0 <= kb_core.days_between(day, st["expires"]) <= 30)
            color = "green" if st["status"] == "Completed" and not due_soon else "red" if st["status"] in ("Overdue", "Expired") else "amber"
            counts[color] += 1
            cells[f"course:{c.id}"] = {"status": st["status"], "color": color, "pct": st["pct"], "due": a.due_date if a else "", "expires": st["expires"], "days_overdue": st["days_overdue"],
                                       "escalated": bool(a and a.escalated_at), "locked": _out_of_tries(db, c, prog, email)}
        for d in policies:
            if email not in policy_aud[d.id]:
                continue
            used_policy.add(d.id)
            st = kb_core.signoff_state(db, d, email, required=True)
            env = (st.get("nexus_sign") or {}).get("status", "")   # a Nexus Sign envelope (kb_policy_sign.py)
            declined = env == "declined"
            color = "green" if st["signed"] else ("red" if st["overdue_days"] > 0 or declined else "amber")
            counts[color] += 1
            status = "Signed" if st["signed"] else "Declined" if declined else "Overdue" if st["overdue_days"] else "Sent" if env == "pending" else "To Sign"
            cells[f"policy:{d.id}"] = {"status": status, "color": color, "due": st["due"],
                                      "days_overdue": st["overdue_days"], "signed_at": st["signed_at"],
                                      "method": "nexus_sign" if st.get("nexus_sign") is not None else "in_page"}
        rows.append({"email": email, "name": (p.display_name or f"{p.first_name or ''} {p.last_name or ''}").strip(), "department": p.department or "",
                     "job_title": p.job_title or "", "company": p.company or "", "manager_email": (p.manager_email or "").lower(), "cells": cells,
                     "counts": counts, "compliant": counts["red"] == 0 and counts["amber"] == 0 and bool(cells)})
    for c in courses:
        if c.id in used_course:
            cols.append({"key": f"course:{c.id}", "kind": "course", "id": c.id, "title": c.title, "code": c.course_code or ""})
    for d in policies:
        if d.id in used_policy:
            cols.append({"key": f"policy:{d.id}", "kind": "policy", "id": d.id, "title": d.title, "code": d.doc_code or ""})
    total_cells = sum(len(r["cells"]) for r in rows)
    green = sum(r["counts"]["green"] for r in rows)
    return {"scope": scope, "people": rows, "columns": cols,
            "stats": {"people": len(rows), "compliant_pct": int(round(100 * green / total_cells)) if total_cells else 100,
                      "overdue": sum(r["counts"]["red"] for r in rows), "due_soon": sum(r["counts"]["amber"] for r in rows),
                      "compliant_people": sum(1 for r in rows if r["compliant"])},
            "filters": {"companies": [{"id": e.id, "name": e.name} for e in db.query(models.HrEntity).all()],
                        "departments": sorted({(p.department or "") for p in people if p.department}),
                        "can_company": manage}}


@router.post("/compliance/nudge")
def compliance_nudge(body: NudgeIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    me = user["email"].lower()
    import kb_daily
    n = 0
    sc = kb_access.scope(user, db)
    for e in {str(x).lower() for x in body.emails}:
        if not kb_access.in_scope(db, e, sc):
            continue   # another company's person: never nudged across the wall
        if not (kb_access.is_manage(user, db) or kb_access.manager_of(db, e) == me or e in {(x.work_email or "").lower() for x in kb_access.reporting_line(db, me)}):
            continue
        items = [i for i in kb_daily.learner_items(db, e) if i["status"] in ("Overdue", "To Sign", "Not Started", "In Progress", "Expired")]
        if not items:
            continue
        lines = [f"{i['title']}" + (f" ({i['days_overdue']} days overdue)" if i["days_overdue"] else "") for i in items]
        if kb_core.notify(db, recipient=e, ntype="kb_training_reminder", title="A Nudge From Your Manager", body="; ".join(lines)[:900], ref_id="training",
                          item_name="Training", sub="training", requested_by=me, dedupe_today=True, priority=1):
            kb_daily._mail(db, e, f"{_name(db, me)} asked you to finish your training", lines)
            n += 1
    db.commit()
    return {"nudged": n}


# ----------------------------------------------------------------- in-person training (WP 5.1)
# A course with delivery "in_person" is completed only when someone signs the
# person off: a trainer marks them Attended at a session, or the course's
# editors / the person's own manager sign off a hands-on check with no session.
# Either way _finish() issues the certificate like a passed quiz.

class SessionIn(BaseModel):
    starts_at: Optional[str] = None      # "YYYY-MM-DDTHH:MM"
    ends_at: Optional[str] = None
    location: Optional[str] = None
    trainer_email: Optional[str] = None
    capacity: Optional[int] = None
    notes: Optional[str] = None
    emails: Optional[list] = None        # invitees
    status: Optional[str] = None         # canceled


class AttendanceIn(BaseModel):
    email: str
    status: str                          # attended | no_show | invited
    note: str = ""


class SignOffIn(BaseModel):
    email: str
    note: str = ""


_WHEN = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$")


def _us_when(v: str) -> str:
    """'2026-11-03T09:30' -> '11/03/2026 9:30 AM' for bells and screens."""
    if not v or not _WHEN.match(v):
        return v or ""
    d, t = v.split("T")
    y, m, dd = d.split("-")
    h, mi = int(t[:2]), t[3:]
    return f"{m}/{dd}/{y} {h % 12 or 12}:{mi} {'AM' if h < 12 else 'PM'}"


def _session_out(db: Session, s: models.KbSession) -> dict:
    rows = db.query(models.KbSessionAttendee).filter(models.KbSessionAttendee.session_id == s.id).all()
    return {"id": s.id, "course_id": s.course_id, "starts_at": s.starts_at, "ends_at": s.ends_at, "when": _us_when(s.starts_at),
            "location": s.location or "", "trainer_email": s.trainer_email or "", "trainer_name": _name(db, s.trainer_email) if s.trainer_email else "",
            "capacity": s.capacity or 0, "notes": s.notes or "", "status": s.status,
            "attendees": sorted([{"email": a.user_email, "name": a.user_name or _name(db, a.user_email), "status": a.status,
                                  "signed_off_at": a.signed_off_at, "note": a.note or ""} for a in rows], key=lambda a: a["name"].lower())}


def _my_sessions(db: Session, c: models.KbCourse, email: str) -> list[dict]:
    """The learner's own upcoming sessions for this course (course card / player)."""
    if (c.delivery or "online") != "in_person" or not email:
        return []
    ids = [a.session_id for a in db.query(models.KbSessionAttendee).filter(models.KbSessionAttendee.course_id == c.id,
                                                                           models.KbSessionAttendee.user_email == email,
                                                                           models.KbSessionAttendee.session_id != "").all()]
    rows = db.query(models.KbSession).filter(models.KbSession.id.in_(ids), models.KbSession.status == "scheduled").all() if ids else []
    return [{"id": s.id, "when": _us_when(s.starts_at), "starts_at": s.starts_at, "location": s.location or "",
             "trainer_name": _name(db, s.trainer_email) if s.trainer_email else ""} for s in sorted(rows, key=lambda s: s.starts_at)]


def _get_session(db: Session, sid: str, user: dict) -> tuple[models.KbSession, models.KbCourse]:
    s = db.query(models.KbSession).filter(models.KbSession.id == sid).first()
    if not s:
        raise HTTPException(404, "Session not found")
    return s, kb_access.get_course(db, s.course_id, user)   # the course's company wall


def _may_run(db: Session, s: models.KbSession, c: models.KbCourse, user: dict) -> bool:
    """The session's trainer or the course's editors run it."""
    return (s.trainer_email or "").lower() == user["email"].lower() or kb_access.can_edit_course(c, user, db)


def _invite(db: Session, s: models.KbSession, c: models.KbCourse, emails, me: str) -> int:
    sc = kb_access.scope({"email": me, "level": auth.level_for(me, db)}, db)
    have = {a.user_email for a in db.query(models.KbSessionAttendee).filter(models.KbSessionAttendee.session_id == s.id).all()}
    n = 0
    for e in {str(x).lower().strip() for x in emails or [] if str(x).strip()}:
        if e in have or not kb_access.in_scope(db, e, sc):
            continue
        if not db.query(models.NexusEmployee).filter(func.lower(models.NexusEmployee.work_email) == e).first():
            continue
        if s.capacity and len(have) + n >= s.capacity:
            raise HTTPException(409, f"This session holds {s.capacity} people")
        db.add(models.KbSessionAttendee(id=kb_core.new_id("att"), session_id=s.id, course_id=c.id, user_email=e, user_name=_name(db, e),
                                        status="invited", created_at=kb_core.now()))
        kb_core.notify(db, recipient=e, ntype="kb_session_invite", title="Training Session Scheduled",
                       body=f"{c.title}: {_us_when(s.starts_at)}" + (f" at {s.location}" if s.location else ""),
                       ref_id=c.id, item_name=c.title, sub=f"course:{c.id}", requested_by=me)
        n += 1
    return n


def _sign_off(db: Session, c: models.KbCourse, email: str, by: str, note: str) -> bool:
    """Complete an in-person course for one person. False if already done."""
    prog = _touch_progress(db, c, email)
    if prog.completed_at:
        return False
    prog.passed = True
    _finish(db, c, prog, email, with_score=False, signed_off_by=by)
    if email != by:
        kb_core.notify(db, recipient=email, ntype="kb_course_complete", title="Course Completed",
                       body=f"{_name(db, by)} signed you off on {c.title}" + (f": {note[:160]}" if note else ""),
                       ref_id=c.id, item_name=c.title, sub="training", requested_by=by)
    return True


@router.get("/courses/{cid}/sessions")
def list_sessions(cid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The course's sessions for its editors; a trainer's own for the trainer."""
    c = kb_access.get_course(db, cid, user)
    rows = db.query(models.KbSession).filter(models.KbSession.course_id == c.id).order_by(models.KbSession.starts_at.desc()).all()
    if not kb_access.can_edit_course(c, user, db):
        mine = [s for s in rows if (s.trainer_email or "").lower() == user["email"].lower()]
        if not mine:
            raise HTTPException(403, "Only the trainer or the course's editors see its sessions")
        return {"sessions": [_session_out(db, s) for s in mine], "sign_offs": []}
    hands_on = db.query(models.KbSessionAttendee).filter(models.KbSessionAttendee.course_id == c.id, models.KbSessionAttendee.session_id == "").all()
    return {"sessions": [_session_out(db, s) for s in rows],
            "sign_offs": [{"email": a.user_email, "name": a.user_name or _name(db, a.user_email), "by": a.signed_off_by,
                           "by_name": _name(db, a.signed_off_by), "at": a.signed_off_at, "note": a.note or ""} for a in hands_on]}


@router.post("/courses/{cid}/sessions", status_code=201)
def create_session(cid: str, body: SessionIn, user: dict = Depends(require_author), db: Session = Depends(get_db)):
    c = kb_access.get_course(db, cid, user)
    kb_access.assert_edit_course(c, user, db)
    if (c.delivery or "online") != "in_person":
        raise HTTPException(409, "Set the course to In Person and publish it before scheduling sessions")
    if c.status != "published":
        raise HTTPException(409, "Publish the course first")
    if not body.starts_at or not _WHEN.match(body.starts_at):
        raise HTTPException(422, "Pick a date and a start time")
    if body.ends_at and (not _WHEN.match(body.ends_at) or body.ends_at <= body.starts_at):
        raise HTTPException(422, "The end time must be after the start")
    me = user["email"].lower()
    trainer = (body.trainer_email or me).lower().strip()
    if not kb_access.in_scope(db, trainer, kb_access.scope(user, db)):
        raise HTTPException(422, "Pick a trainer from People in your company")
    s = models.KbSession(id=kb_core.new_id("ses"), course_id=c.id, starts_at=body.starts_at, ends_at=body.ends_at or "",
                         location=(body.location or "")[:200], trainer_email=trainer, capacity=max(0, int(body.capacity or 0)),
                         notes=(body.notes or "")[:2000], status="scheduled", created_by=me, created_at=kb_core.now(), updated_at=kb_core.now())
    db.add(s)
    db.flush()
    _invite(db, s, c, body.emails, me)
    if trainer != me:
        kb_core.notify(db, recipient=trainer, ntype="kb_session_invite", title="You Are Training a Session",
                       body=f"{c.title}: {_us_when(s.starts_at)}" + (f" at {s.location}" if s.location else ""),
                       ref_id=c.id, item_name=c.title, sub=f"course:{c.id}", requested_by=me)
    kb_core.event(db, kind="session_scheduled", actor=me, course_id=c.id, note=_us_when(s.starts_at), actor_name=_name(db, me))
    db.commit()
    return _session_out(db, s)


@router.patch("/sessions/{sid}")
def update_session(sid: str, body: SessionIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    s, c = _get_session(db, sid, user)
    if not _may_run(db, s, c, user):
        raise HTTPException(403, "Only the trainer or the course's editors change a session")
    me = user["email"].lower()
    was = (s.starts_at, s.location or "")
    if body.starts_at is not None:
        if not _WHEN.match(body.starts_at):
            raise HTTPException(422, "Pick a date and a start time")
        s.starts_at = body.starts_at
    if body.ends_at is not None:
        s.ends_at = body.ends_at
    if body.location is not None:
        s.location = body.location[:200]
    if body.notes is not None:
        s.notes = body.notes[:2000]
    if body.capacity is not None:
        s.capacity = max(0, int(body.capacity))
    if was != (s.starts_at, s.location or "") and body.status != "canceled":
        for a in db.query(models.KbSessionAttendee).filter(models.KbSessionAttendee.session_id == s.id, models.KbSessionAttendee.status == "invited").all():
            kb_core.notify(db, recipient=a.user_email, ntype="kb_session_invite", title="Training Session Changed",
                           body=f"{c.title}: now {_us_when(s.starts_at)}" + (f" at {s.location}" if s.location else ""), ref_id=c.id, item_name=c.title,
                           sub=f"course:{c.id}", requested_by=me)
    if body.emails:
        _invite(db, s, c, body.emails, me)
    if body.status in ("canceled", "done", "scheduled") and body.status != s.status:
        s.status = body.status
        if body.status == "canceled":
            for a in db.query(models.KbSessionAttendee).filter(models.KbSessionAttendee.session_id == s.id,
                                                              models.KbSessionAttendee.status == "invited").all():
                kb_core.notify(db, recipient=a.user_email, ntype="kb_session_invite", title="Training Session Canceled",
                               body=f"{c.title}: {_us_when(s.starts_at)}", ref_id=c.id, item_name=c.title, sub=f"course:{c.id}", requested_by=me)
    s.updated_at = kb_core.now()
    db.commit()
    return _session_out(db, s)


@router.post("/sessions/{sid}/attendance")
def mark_attendance(sid: str, body: AttendanceIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The trainer marks one person. Attended signs them off: the course is
    completed and the certificate issued."""
    s, c = _get_session(db, sid, user)
    if not _may_run(db, s, c, user):
        raise HTTPException(403, "Only the trainer or the course's editors take attendance")
    if body.status not in ("attended", "no_show", "invited"):
        raise HTTPException(422, "Attended, No-Show or Invited")
    e = body.email.lower().strip()
    a = db.query(models.KbSessionAttendee).filter(models.KbSessionAttendee.session_id == s.id, models.KbSessionAttendee.user_email == e).first()
    if not a:
        raise HTTPException(404, "That person is not on this session")
    me = user["email"].lower()
    if a.status == "attended" and body.status != "attended":
        raise HTTPException(409, "They were already signed off; the certificate stands")
    a.status, a.note = body.status, (body.note or "")[:500]
    if body.status == "attended":
        a.signed_off_by, a.signed_off_at = me, kb_core.now()
        _sign_off(db, c, e, me, body.note)
    db.commit()
    return _session_out(db, s)


@router.post("/courses/{cid}/sign-off")
def sign_off(cid: str, body: SignOffIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """A hands-on check with no session (forklift, ladder): the course's
    editors or the person's own manager sign them off."""
    c = kb_access.get_course(db, cid, user)
    if (c.delivery or "online") != "in_person" or c.status != "published":
        raise HTTPException(409, "Only a published In Person course is signed off")
    me = user["email"].lower()
    e = body.email.lower().strip()
    if e == me:
        raise HTTPException(403, "Someone else signs you off")
    if not kb_access.in_scope(db, e, kb_access.scope(user, db)) or not db.query(models.NexusEmployee).filter(func.lower(models.NexusEmployee.work_email) == e).first():
        raise HTTPException(404, "Pick someone from People in your company")
    if not (kb_access.can_edit_course(c, user, db) or kb_access.manager_of(db, e) == me):
        raise HTTPException(403, "The course's editors or the person's manager sign them off")
    if not _sign_off(db, c, e, me, body.note):
        raise HTTPException(409, "They have already completed this course")
    db.add(models.KbSessionAttendee(id=kb_core.new_id("att"), session_id="", course_id=c.id, user_email=e, user_name=_name(db, e),
                                    status="attended", signed_off_by=me, signed_off_at=kb_core.now(), note=(body.note or "")[:500],
                                    created_at=kb_core.now()))
    db.commit()
    return {"ok": True}


# ----------------------------------------------------------------- course feedback (WP 5.7)

class FeedbackIn(BaseModel):
    rating: int
    comment: str = ""


def _my_feedback(db: Session, c: models.KbCourse, email: str):
    if not email:
        return None
    f = db.query(models.KbCourseFeedback).filter(models.KbCourseFeedback.course_id == c.id, models.KbCourseFeedback.user_email == email,
                                                 models.KbCourseFeedback.course_major == (c.major or 0)).first()
    return {"rating": f.rating, "comment": f.comment or ""} if f else None


def _feedback_summary(db: Session, c: models.KbCourse) -> dict:
    """Average and comments for the owner - no names, so people say what they think."""
    rows = db.query(models.KbCourseFeedback).filter(models.KbCourseFeedback.course_id == c.id).order_by(models.KbCourseFeedback.created_at.desc()).all()
    counts = {n: sum(1 for f in rows if f.rating == n) for n in range(1, 6)}
    return {"count": len(rows), "average": round(sum(f.rating for f in rows) / len(rows), 1) if rows else None, "counts": counts,
            "comments": [{"rating": f.rating, "comment": f.comment, "at": f.created_at, "version": f.course_major} for f in rows if (f.comment or "").strip()][:50]}


@router.post("/courses/{cid}/feedback")
def course_feedback(cid: str, body: FeedbackIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Rate a course you completed, once per version."""
    c = kb_access.get_course(db, cid, user)
    me = user["email"].lower()
    prog = kb_core.progress_of(db, c, me)
    if not prog or not prog.completed_at:
        raise HTTPException(409, "Finish the course first")
    if not 1 <= int(body.rating or 0) <= 5:
        raise HTTPException(422, "Pick 1 to 5 stars")
    if _my_feedback(db, c, me):
        raise HTTPException(409, "You already rated this version")
    db.add(models.KbCourseFeedback(id=kb_core.new_id("cfb"), course_id=c.id, course_major=c.major or 0, user_email=me,
                                   rating=int(body.rating), comment=(body.comment or "").strip()[:1000], created_at=kb_core.now()))
    db.commit()
    return {"rating": int(body.rating), "comment": (body.comment or "").strip()[:1000]}


# ----------------------------------------------------------------- training reports (WP 5.6)

@router.get("/reports/training")
def training_report(months: int = Query(6, ge=1, le=24), user: dict = Depends(require_manage), db: Session = Depends(get_db)):
    """Across every course the caller's company may see: completions by month,
    each course's completion rate, average score and rating, and each team's
    assigned vs completed - people inside the caller's company only."""
    from datetime import datetime, timezone
    sc = kb_access.scope(user, db)
    courses = kb_access.wall_rows(db.query(models.KbCourse).filter(models.KbCourse.status == "published").all(), user, db)
    ids = {c.id for c in courses}
    emps = {(e.work_email or "").lower(): e for e in db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email != "").all()}

    def inside(email: str) -> bool:
        e = emps.get((email or "").lower())
        return e is not None and (sc is None or auth.company_ok(e.company or "", sc, shared_when_blank=True))
    here = {e for e, x in emps.items() if x.status in ("onboarding", "active") and not x.deleted_at}   # a leaver owes nothing
    asg = [a for a in db.query(models.KbCourseAssignment).all() if a.course_id in ids and inside(a.user_email) and a.user_email.lower() in here]
    prog = [p for p in db.query(models.KbCourseProgress).all() if p.course_id in ids and inside(p.user_email)]
    done = {(p.course_id, p.user_email.lower()): p for p in prog if p.completed_at}
    now = datetime.now(timezone.utc)
    keys = []
    y, m = now.year, now.month
    for _ in range(months):
        keys.append(f"{y:04d}-{m:02d}")
        y, m = (y, m - 1) if m > 1 else (y - 1, 12)
    keys.reverse()
    by_month = {k: 0 for k in keys}
    # by certificate, not progress: a renewal clears the progress, and the month it was earned lost it
    for x in db.query(models.KbCertificate).filter(models.KbCertificate.revoked_at == "").all():
        k = (x.issued_at or "")[:7]
        if k in by_month and x.course_id in ids and inside(x.user_email):
            by_month[k] += 1
    fb = {}
    for f in db.query(models.KbCourseFeedback).all():
        if f.course_id in ids:
            fb.setdefault(f.course_id, []).append(f.rating)
    rows = []
    for c in courses:
        a_emails = {a.user_email.lower() for a in asg if a.course_id == c.id}
        completed = sum(1 for e in a_emails if (c.id, e) in done)
        scores = [p.quiz_score for (cid, _e), p in done.items() if cid == c.id and p.quiz_score is not None]
        ratings = fb.get(c.id, [])
        rows.append({"id": c.id, "title": c.title, "code": c.course_code or "", "delivery": c.delivery or "online",
                     "assigned": len(a_emails), "completed": completed, "rate": int(round(100 * completed / len(a_emails))) if a_emails else None,
                     "avg_score": int(round(sum(scores) / len(scores))) if scores else None,
                     "avg_rating": round(sum(ratings) / len(ratings), 1) if ratings else None})
    teams: dict[str, dict] = {}
    for a in asg:
        e = emps[a.user_email.lower()]
        t = teams.setdefault(e.department or "No Department", {"assigned": 0, "completed": 0})
        t["assigned"] += 1
        t["completed"] += 1 if (a.course_id, a.user_email.lower()) in done else 0
    return {
        "months": [{"month": f"{k[5:]}/{k[:4]}", "completed": by_month[k]} for k in keys],
        "courses": sorted(rows, key=lambda r: (r["rate"] is None, r["rate"] if r["rate"] is not None else 0, r["title"].lower())),
        "teams": sorted(({"department": k, **v, "rate": int(round(100 * v["completed"] / v["assigned"]))} for k, v in teams.items()),
                        key=lambda t: t["rate"]),
    }


# ----------------------------------------------------------------- photo reviews (WP 5.5)
# A photo answer is judged by the course's editors or the learner's own
# manager - never the learner. When every photo on an attempt is decided, the
# attempt is graded: approved photos count as right, a sent-back photo is a miss
# with the reviewer's note.

class PhotoDecideIn(BaseModel):
    decision: str          # approve | reject
    note: str = ""


def _may_judge(db: Session, c: models.KbCourse, learner: str, user: dict) -> bool:
    me = user["email"].lower()
    return learner != me and (kb_access.can_edit_course(c, user, db) or kb_access.manager_of(db, learner) == me)


@router.get("/photo-reviews")
def list_photo_reviews(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The photo answers waiting on the caller."""
    sc = kb_access.scope(user, db)
    out = []
    for r in db.query(models.KbPhotoReview).filter(models.KbPhotoReview.status == "pending").order_by(models.KbPhotoReview.created_at).all():
        c = db.query(models.KbCourse).filter(models.KbCourse.id == r.course_id).first()
        if not c or not kb_access.in_scope(db, r.user_email, sc) or not kb_access.wall_rows([c], user, db) or not _may_judge(db, c, r.user_email, user):
            continue
        q = next((x for x in kb_core.course_settings(c)["questions"] if x["_id"] == r.question_id), {})
        out.append({"id": r.id, "course_id": c.id, "course_title": c.title, "question": q.get("q") or "", "photo_url": r.photo_url,
                    "user_email": r.user_email, "user_name": _name(db, r.user_email), "created_at": r.created_at})
    return out


@router.post("/photo-reviews/{rid}/decide")
def decide_photo(rid: str, body: PhotoDecideIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    r = db.query(models.KbPhotoReview).filter(models.KbPhotoReview.id == rid).first()
    if not r:
        raise HTTPException(404, "Not found")
    c = kb_access.get_course(db, r.course_id, user)
    if not kb_access.in_scope(db, r.user_email, kb_access.scope(user, db)):
        raise HTTPException(404, "Not found")
    if not _may_judge(db, c, r.user_email, user):
        raise HTTPException(403, "The course's editors or the learner's manager review photos")
    if r.status != "pending":
        raise HTTPException(409, "Already decided")
    if body.decision not in ("approve", "reject"):
        raise HTTPException(422, "Approve or send back")
    if body.decision == "reject" and not body.note.strip():
        raise HTTPException(422, "Say what to fix")
    me = user["email"].lower()
    r.status = "approved" if body.decision == "approve" else "rejected"
    r.decided_by, r.decided_at, r.note = me, kb_core.now(), body.note.strip()[:500]
    db.flush()
    kb_bells.photos_judged(db, c.id)
    a = db.query(models.KbQuizAttempt).filter(models.KbQuizAttempt.id == r.attempt_id).with_for_update().first()   # first: two people judging the last two photos each saw the other's as waiting
    rows = db.query(models.KbPhotoReview).filter(models.KbPhotoReview.attempt_id == r.attempt_id).all()
    if any(x.status == "pending" for x in rows):
        db.commit()
        return {"status": r.status, "graded": False}
    if not a or a.status != "review":
        db.commit()
        return {"status": r.status, "graded": False}
    by_id = _attempt_questions(db, c, a)
    qids = [q for q in _j(a.question_ids, []) if q in by_id]
    titles = {L["_id"]: L.get("title") or "" for L in kb_core.lessons_of(c)}
    missed = _j(a.missed, [])
    for x in rows:
        if x.status == "rejected":
            q = by_id.get(x.question_id, {})
            missed.append({"id": x.question_id, "q": q.get("q") or "", "lesson_id": q.get("lessonId") or "", "lesson_title": titles.get(q.get("lessonId") or "", ""),
                           "explanation": f"Photo sent back: {x.note}", "unanswered": False})
    out = _grade_attempt(db, c, a, r.user_email, len(qids) - len(missed), len(qids), missed)
    kb_core.notify(db, recipient=r.user_email, ntype="kb_quiz_unlocked", title="Quiz Result Ready",
                   body=f"{c.title}: {'passed' if out['passed'] else 'not passed'} with {out['score']}%", ref_id=c.id,
                   item_name=c.title, sub=f"course:{c.id}", requested_by=me)
    db.commit()
    return {"status": r.status, "graded": True, "score": out["score"], "passed": out["passed"]}


# ----------------------------------------------------------------- Keeps Up (Neil, 11/07/2026)

@router.post("/courses/{cid}/reviewed")
def mark_course_reviewed(cid: str, user: dict = Depends(require_author), db: Session = Depends(get_db)):
    """The author looked at the course against what changed in Nexus and
    says it is still right: stamps reviewed_at and clears the flag."""
    c = kb_access.get_course(db, cid, user)
    kb_access.assert_edit_course(c, user, db)
    c.reviewed_at, c.review_flag = kb_core.now(), ""
    kb_bells.course_reviewed(db, c.id)
    db.commit()
    return {"ok": True, "reviewed_at": c.reviewed_at}


@router.get("/learn")
def learn_this_screen(module: str = "", doc: str = "", user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The published courses (and the lessons in them) that teach a Nexus
    module, for the Help panel's Learn This Screen card - or, with `doc`, the
    lessons that teach from one Documentation page (a lesson's `docs`), for
    that page's own Lessons line (12/24/2026)."""
    import kb_currency
    email = user["email"].lower()
    doc = doc.strip() if _DOC_ID.match(doc.strip()) else ""
    def from_doc(c):
        return [{"id": L["_id"], "title": L["title"]} for L in kb_core.lessons_of(c) if L.get("type") == "text" and doc in (L.get("docs") or [])]
    rows = [c for c in kb_access.wall_rows(db.query(models.KbCourse).filter(models.KbCourse.status == "published").all(), user, db)
            if (from_doc(c) if doc else kb_currency.teaches(c, module))]
    out = []
    for c in rows:
        lessons = from_doc(c)[:8] if doc else [{"id": L["_id"], "title": L["title"]} for L in kb_core.lessons_of(c)
                   if L.get("type") == "text" and any(kb_currency.same_module(t, module) for t in L.get("teaches") or [])]
        prog = kb_core.progress_of(db, c, email)
        done, started = bool(prog and prog.passed), bool(prog and prog.started_at)
        n_teaches = len([t for t in (c.teaches or "").split(",") if t.strip()])
        # The right course first (11/08/2026): one whose lessons teach this screen, then
        # yours (assigned or started), then the more basic, then the more focused one.
        rank = (done, not lessons, not (started or _assignment(db, c, email)),
                COURSE_LEVELS.index(c.level) if (c.level or "") in COURSE_LEVELS[1:] else 9, n_teaches)
        out.append((rank, {"id": c.id, "title": c.title, "code": c.course_code or "", "est_minutes": c.est_minutes or 15,
                           "done": done, "started": started, "lessons": lessons if doc else lessons[:4]}))
    out.sort(key=lambda r: r[0])
    return {"module": module, "doc": doc, "courses": [r[1] for r in out[:4]]}


# ----------------------------------------------------------------- Refresher (Neil, 11/07/2026)

class RefresherAnswerIn(BaseModel):
    item_id: str
    answer: Optional[object] = None


@router.get("/refresher/today")
def refresher_today(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    import kb_refresher
    return kb_refresher.today(db, user["email"].lower())


@router.post("/refresher/answer")
def refresher_answer(body: RefresherAnswerIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    import kb_refresher
    return kb_refresher.answer(db, user["email"].lower(), body.item_id, body.answer)
