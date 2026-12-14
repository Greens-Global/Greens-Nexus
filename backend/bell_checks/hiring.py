"""Hiring's asks, checked by bell_reconcile (Neil, 12/10/2026 - a notice that
asks someone to act is settled once its record moves on).

Every one is a custom_alert from routers/hr._hr_notify whose ref_id is the
candidate (the opening for New Applicants), so each check reads that record
and answers as the module's own lists do - the Approvals sources in
approvals_inbox (hiring_screen, hiring_vote, interview) - so the bell, the
badge and My Work never disagree:

  Screen <name>        - the screening task is open, names them, and the
                         candidate is neither rejected nor hired;
  Decide on <name>     - the candidate is in Decision with no final call, the
                         task is open, names them, and their Yes / No is not in;
  Final Call On <name> - HR's next move (the offer or the reject) while the
                         candidate still sits in Decision with the call made;
  Interview - <name>   - a round of the candidate still to give names them;
  New Applicants - ... - someone still waits in Applied on an opening that is
                         neither filled nor closed.

A notice whose candidate (or opening) cannot be found answers None: these
titles are plain words, and a record we cannot read is never proof that
nothing is owed. The candidate's delete settles its own bells (routers/hr).
"""
from __future__ import annotations

from bell_reconcile import _memo, check

_ALERT = "custom_alert"
_DONE = ("rejected", "hired")


def _cand(db, row, memo):
    import models
    if not row.ref_id:
        return None
    return _memo(memo, ("cand", row.ref_id),
                 lambda: db.query(models.HrCandidate).filter(models.HrCandidate.id == row.ref_id).first())


def _task(db, memo, tid):
    import models
    tid = (tid or "").strip()
    if not tid:
        return None
    return _memo(memo, ("task", tid), lambda: db.query(models.Task).filter(models.Task.id == tid).first())


def _assigned(t, email) -> bool:
    who = {(e or "").strip().lower() for e in (t.assignee_emails or [])} | {(t.assignee_email or "").strip().lower()}
    return email in who


def _like(prefix):
    return lambda N: (N.type == _ALERT) & N.title.like(f"{prefix}%")


# ── Screen <name> (hiring_screening.start) ───────────────────────────────────

def _screen_where(N):
    from hiring_screening import SCREEN_ASK
    return _like(SCREEN_ASK)(N)


@check("hiring_screen", _screen_where)
def _screen(db, row, memo):
    c = _cand(db, row, memo)
    if c is None:
        return None
    if (c.stage or "") in _DONE:
        return False
    t = _task(db, memo, c.screen_task_id)
    if t is None:
        return None
    if t.completed:
        return False
    return _assigned(t, row.recipient)


# ── Decide on <name> (hiring_decision.enter / follow) ────────────────────────

def _decide_where(N):
    from hiring_decision import DECIDE_ASK
    return _like(DECIDE_ASK)(N)


@check("hiring_decide", _decide_where)
def _decide(db, row, memo):
    import hiring_decision
    c = _cand(db, row, memo)
    if c is None:
        return None
    if (c.stage or "") != "decision" or c.decision:
        return False
    t = _task(db, memo, c.decision_task_id)
    if t is None:
        return None
    if t.completed or not _assigned(t, row.recipient):
        return False
    s = _memo(memo, ("summary", c.id), lambda: hiring_decision.summary(db, c))
    mine = next((v for v in s["votes"] if v["email"] == row.recipient), None)
    return not (mine is not None and mine["vote"])


# ── Final Call On <name> (hiring_decision._tell_hr) ──────────────────────────

def _final_where(N):
    from hiring_decision import FINAL_CALL
    return _like(FINAL_CALL)(N)


@check("hiring_final_call", _final_where)
def _final_call(db, row, memo):
    c = _cand(db, row, memo)
    if c is None:
        return None
    return (c.stage or "") == "decision" and bool(c.decision)


# ── Interview - <name> (routers/hr_interviews.schedule_interview) ────────────

def _interview_where(N):
    from routers.hr_interviews import INTERVIEW_ASK
    return _like(INTERVIEW_ASK)(N)


@check("hiring_interview", _interview_where)
def _interview(db, row, memo):
    import models
    from routers.hr_interviews import OPEN_ROUND
    c = _cand(db, row, memo)
    if c is None:
        return None
    if (c.stage or "") in _DONE:
        return False
    rounds = _memo(memo, ("rounds", c.id), lambda: db.query(models.HrInterview).filter(
        models.HrInterview.candidate_id == c.id, models.HrInterview.status.in_(OPEN_ROUND)).all())
    # The "Interviews To Give" source's own reach: named on the round, or its
    # organizer when nobody is.
    for iv in rounds:
        named = {(e or "").strip().lower() for e in (iv.interviewer_emails or [])}
        if row.recipient in named or (not named and (iv.organizer_email or "").strip().lower() == row.recipient):
            return True
    return False


# ── New Applicants - <opening> (hiring_openings.notify_new_applicant) ────────

def _applicants_where(N):
    from hiring_openings import NEW_APPLICANTS, OPENING_REF
    return (N.type == _ALERT) & N.ref_id.like(f"{OPENING_REF}%") & N.title.like(f"{NEW_APPLICANTS}%")


@check("hiring_new_applicants", _applicants_where)
def _new_applicants(db, row, memo):
    import models
    from hiring_openings import OPENING_REF
    op = db.get(models.HrJobOpening, (row.ref_id or "")[len(OPENING_REF):])
    if op is None:
        return None
    if (op.status or "") in ("filled", "closed"):
        return False
    waiting = (db.query(models.HrCandidate).filter(models.HrCandidate.opening_id == op.id,
                                                   models.HrCandidate.stage == "applied").all())
    return any(not (c.inactive_at or "").strip() for c in waiting)
