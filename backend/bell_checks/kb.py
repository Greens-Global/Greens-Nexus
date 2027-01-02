"""Knowledge Base asks settle once their record moves on (Neil, 12/10/2026,
plan https://claude.ai/artifact/9jMyb2Anwm4GsbekLNvpjt).

The asks, what each `ref_id` names and when nobody owes a move any more:

  kb_review_request "A Page Is Waiting for Your Review"      the page (kb_...)
      the page left review (published, changes requested, withdrawn,
      archived, gone) or was sent to someone else - the same "sent to me"
      rule as Approvals' Page Reviews (approvals_inbox._kb_reviews)
  kb_review_request "A Revision Is Waiting for Your Review"  the page; the
      revision is the action's `revision:<id>` - merged, sent back,
      discarded, or sent to someone else
  kb_review_request "Course May Need a Review"               the course (crs_...)
      the flag was cleared (published again, Mark Reviewed, nothing new) or
      the course archived or gone
  kb_changes_requested "Changes Requested on Your Page"      the page - it was
      sent back in, published, archived or gone
  kb_changes_requested "Changes Requested on Your Revision"  the page - its
      open revision is no longer waiting on changes
  kb_flag "A Reader Reported a Problem"                      the page - no
      report on it is open any more, or the page was archived or is gone
  kb_page_request "Someone Needs a Page" / "A Page Request For You"
      the request (req_...) - closed (answered or not), or handed to a writer
      (the first ask, for everyone but that writer) / to another writer
  kb_photo_review "Photo to Review"                          the course - no
      photo answer on it is waiting
  kb_quiz_locked "Out of Quiz Tries"                         the learner's
      progress (prg_...) - unlocked, passed, or the course is gone
  kb_team_training "Training Escalated to You"               the assignment
      (asn_...) - done, taken off, or the course is gone
  kb_owner_digest "Pages That Need You"                      "health" - the
      person no longer has a page due for review, an open report or an open
      request (kb_daily.owner_asks, the digest's own rule)

Policies to sign and training reminders are bell_reconcile's own (kb_sign,
kb_training). Every id here carries its own prefix (kb_, crs_, req_), so
none collides with another module's. News (approved, fixed, request done,
comments) is not an ask and is left alone.
"""
from __future__ import annotations

import bell_settle
from bell_reconcile import _action, _memo, check

REVIEW = "kb_review_request"
CHANGES = "kb_changes_requested"
FLAG = "kb_flag"
REQUEST = "kb_page_request"
PHOTO = "kb_photo_review"
DIGEST = "kb_owner_digest"

PAGE_REVIEW = "A Page Is Waiting for Your Review"
REV_REVIEW = "A Revision Is Waiting for Your Review"
COURSE_REVIEW = "Course May Need a Review"
PAGE_CHANGES = "Changes Requested on Your Page"
REV_CHANGES = "Changes Requested on Your Revision"
REQ_ANY = "Someone Needs a Page"
REQ_YOU = "A Page Request For You"


def _low(s) -> str:
    return (s or "").strip().lower()


def _sent_to(db, reviewer: str, collection_id: str, me: str) -> bool:
    """Who a review was sent to: the named reviewer, else the collection's
    owner - approvals_inbox._kb_reviews' sent_to_me, so the bell and the
    badge agree."""
    import kb_access
    reviewer = _low(reviewer)
    if reviewer:
        return reviewer == me
    return bool(collection_id) and _low(kb_access.collection_owner(db, collection_id)) == me


def open_flags(db, doc_id: str) -> list:
    """The reports still open on a page. Read by id and judged here, so a
    report resolved in this request (not flushed yet) already counts as done."""
    import models
    return [f for f in db.query(models.KbFlag).filter(models.KbFlag.doc_id == doc_id).all() if (f.status or "") == "open"]


def pending_photos(db, course_id: str) -> list:
    import models
    return [p for p in db.query(models.KbPhotoReview).filter(models.KbPhotoReview.course_id == course_id).all()
            if (p.status or "") == "pending"]


# ── The asks, one rule each ──────────────────────────────────────────────────

def review_owed(db, row, memo=None):
    import models
    title = row.title or ""
    me = _low(row.recipient)
    if title.startswith(COURSE_REVIEW):
        c = db.get(models.KbCourse, row.ref_id) if row.ref_id else None
        if c is None:
            return False if row.ref_id else None
        if (c.status or "") != "published" or not (c.review_flag or "").strip():
            return False
        return True if me == _low(c.owner_email) else None
    if title.startswith(REV_REVIEW):
        sub = str(_action(row).get("sub") or "")
        if not sub.startswith("revision:"):
            return None
        r = db.get(models.KbRevision, sub.split(":", 1)[1])
        if r is None:
            return False
        if (r.status or "") != "in_review":
            return False
        d = db.get(models.KbDocument, r.doc_id)
        if d is None:
            return False
        import kb_handbook
        if kb_handbook.is_handbook(d):
            return me in kb_handbook.approvers(db)
        return _sent_to(db, r.reviewer_email, d.collection_id, me)
    if title.startswith(PAGE_REVIEW):
        d = db.get(models.KbDocument, row.ref_id) if row.ref_id else None
        if d is None:
            return False if row.ref_id else None
        if (d.status or "") != "in_review":
            return False
        return _sent_to(db, d.reviewer_email, d.collection_id, me)
    return None


def changes_owed(db, row, memo=None):
    import models
    title = row.title or ""
    d = db.get(models.KbDocument, row.ref_id) if row.ref_id else None
    if d is None:
        return False if row.ref_id else None
    if title.startswith(PAGE_CHANGES):
        return (d.status or "") == "changes_requested"
    if title.startswith(REV_CHANGES):
        if (d.status or "") == "archived":
            return False
        revs = [r for r in db.query(models.KbRevision).filter(models.KbRevision.doc_id == d.id).all()
                if (r.status or "") in ("draft", "in_review", "changes_requested")]
        waiting = [r for r in revs if r.status == "changes_requested"]
        if not waiting:
            return False
        return True if any(_low(r.author_email) == _low(row.recipient) for r in waiting) else None
    return None


def flag_owed(db, row, memo=None):
    import models
    d = db.get(models.KbDocument, row.ref_id) if row.ref_id else None
    if d is None:
        return False if row.ref_id else None
    if (d.status or "") == "archived":
        return False
    return bool(open_flags(db, d.id))


def request_owed(db, row, memo=None):
    import models
    r = db.get(models.KbPageRequest, row.ref_id) if row.ref_id else None
    if r is None:
        return False if row.ref_id else None
    if (r.status or "") != "open":
        return False
    me, writer = _low(row.recipient), _low(r.assigned_to)
    title = row.title or ""
    if title.startswith(REQ_YOU):
        return writer == me
    if title.startswith(REQ_ANY):
        return not writer or writer == me     # handed to a writer: theirs now
    return None


def photo_owed(db, row, memo=None):
    import kb_access
    import models
    c = db.get(models.KbCourse, row.ref_id) if row.ref_id else None
    if c is None:
        return False if row.ref_id else None
    waiting = pending_photos(db, c.id)
    if not waiting:
        return False
    me = _low(row.recipient)
    if me == _low(c.owner_email) or any(_low(kb_access.manager_of(db, p.user_email)) == me for p in waiting):
        return True
    return None                                       # an editor of the course, or a manager who changed


def digest_owed(db, row, memo=None):
    import kb_daily
    owes = _memo(memo if memo is not None else {}, "kb_owner_asks", lambda: {_low(k) for k in kb_daily.owner_asks(db)})
    if _low(row.recipient) in owes:
        return True
    if "with no good answer" in (row.body or ""):
        return None                                   # searches are not a record anyone closes
    return False


check("kb_review", lambda N: N.type == REVIEW)(review_owed)
check("kb_changes", lambda N: N.type == CHANGES)(changes_owed)
check("kb_flag", lambda N: N.type == FLAG)(flag_owed)
check("kb_page_request", lambda N: N.type == REQUEST)(request_owed)
check("kb_photo_review", lambda N: N.type == PHOTO)(photo_owed)
check("kb_owner_digest", lambda N: N.type == DIGEST)(digest_owed)


@check("kb_quiz_locked", lambda N: N.type == "kb_quiz_locked")
def quiz_locked(db, row, memo=None):
    """ref_id = the learner's progress (prg_...): owed while they still have no try."""
    import kb_core
    import models
    prog = db.get(models.KbCourseProgress, row.ref_id)
    c = db.get(models.KbCourse, prog.course_id) if prog is not None else None
    if c is None or c.status != "published" or prog.passed:
        return False
    return kb_core.attempts_used(db, c, prog.user_email) >= kb_core.tries_allowed(c, prog)


@check("kb_escalated", lambda N: (N.type == "kb_team_training") & N.title.like("Training Escalated to You%"))
def escalated(db, row, memo=None):
    """ref_id = the assignment: owed until the course is done or nobody asks for it."""
    import kb_core
    import models
    asn = db.get(models.KbCourseAssignment, row.ref_id)
    c = db.get(models.KbCourse, asn.course_id) if asn is not None else None
    if c is None or c.status != "published":
        return False
    return kb_core.training_status(db, c, kb_core.progress_of(db, c, asn.user_email), asn.due_date, asn.user_email)["status"] != "Completed"


# ── The routes' choke points ─────────────────────────────────────────────────
# Each settles only the asks its step ended - never the next step's notice
# rung in the same save (narrowed by type and title).

def page_left_review(db, doc_id: str) -> int:
    """A new page is out of review (published, sent back, withdrawn)."""
    return bell_settle.settle(db, ref_id=doc_id, types=(REVIEW,), title_prefixes=(PAGE_REVIEW,))


def page_changes_done(db, doc_id: str) -> int:
    """A page sent back for changes went in again or was published."""
    return bell_settle.settle(db, ref_id=doc_id, types=(CHANGES,), title_prefixes=(PAGE_CHANGES,))


def revision_left_review(db, doc_id: str) -> int:
    return bell_settle.settle(db, ref_id=doc_id, types=(REVIEW,), title_prefixes=(REV_REVIEW,))


def revision_changes_done(db, doc_id: str) -> int:
    return bell_settle.settle(db, ref_id=doc_id, types=(CHANGES,), title_prefixes=(REV_CHANGES,))


def page_archived(db, doc_id: str) -> int:
    """Nothing about an archived page is owed: its reviews, changes and
    reports. (A policy's signatures are kb_sign's own.)"""
    return bell_settle.settle(db, ref_id=doc_id, types=(REVIEW, CHANGES, FLAG))


def flag_resolved(db, doc_id: str) -> int:
    """The last open report on the page was resolved."""
    if open_flags(db, doc_id):
        return 0
    return bell_settle.settle(db, ref_id=doc_id, types=(FLAG,))


def request_closed(db, request_id: str) -> int:
    return bell_settle.settle(db, ref_id=request_id, types=(REQUEST,))


def request_assigned(db, request_id: str, *, writer: str, before: str) -> int:
    """Handed to a writer: everyone else's "Someone Needs a Page" and the
    writer it had before's "A Page Request For You"."""
    from models import NexusNotification as N
    writer, before = _low(writer), _low(before)
    try:
        others = {_low(e) for (e,) in db.query(N.recipient).filter(
            N.ref_id == request_id, N.type == REQUEST, N.title.like(f"{REQ_ANY}%")).all()} - {writer, ""}
    except Exception as e:   # noqa: BLE001 - a notice never costs the save
        print(f"[bell-kb] {request_id}: {type(e).__name__}")
        others = set()
    n = bell_settle.settle(db, ref_id=request_id, recipients=sorted(others), types=(REQUEST,),
                           title_prefixes=(REQ_ANY,)) if others else 0
    if before and before != writer:
        n += bell_settle.settle(db, ref_id=request_id, recipients=[before], types=(REQUEST,), title_prefixes=(REQ_YOU,))
    return n


def course_reviewed(db, course_id: str) -> int:
    """The course's flag was cleared (published, Mark Reviewed, nothing new)
    or the course archived."""
    return bell_settle.settle(db, ref_id=course_id, types=(REVIEW,), title_prefixes=(COURSE_REVIEW,))


def photos_judged(db, course_id: str) -> int:
    """No photo answer on the course is waiting any more."""
    if pending_photos(db, course_id):
        return 0
    return bell_settle.settle(db, ref_id=course_id, types=(PHOTO,))
