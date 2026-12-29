"""A candidate who is already in People (Neil, 12/28/2026).

Denise Guerra was added in People by hand and started work, while her
candidate card stayed in Decision for weeks: nothing joined the two, and Mark
Hired By Hand refused because she was already there. So:

  * adding someone in People whose email is an open candidate's OFFERS to mark
    that candidate hired (routers/hr.create_employee, `openCandidate`);
  * the candidate's card and the board say "already in People", with the same
    offer - it also covers people who arrived any other way (Microsoft 365).

Nexus only offers; a person of HR for the company confirms (hr._may_skip). It
never makes a second person: the card is joined to the record that exists, and
what adding them in People already started (checklist, probation, Egnyte
folder) is left alone.
"""
import uuid
from datetime import datetime, timezone
from typing import Optional

from sqlalchemy import func, or_
from sqlalchemy.orm import Session

import models

OPEN_STAGES = ("applied", "screening", "interview", "decision", "offer")
HERE = ("active", "onboarding", "staged")


def _low(v) -> str:
    return (v or "").strip().lower()


def people_for(db: Session, cands: list, scope=None) -> dict:
    """{candidate id: the People record with their email} for the open ones,
    in one read. `scope` = hr_scope: a person outside it is not named."""
    want = {_low(c.email) for c in cands if c.stage in OPEN_STAGES} - {""}
    if not want:
        return {}
    E = models.NexusEmployee
    by_email = {}
    for e in (db.query(E).filter(or_(func.lower(E.personal_email).in_(want), func.lower(E.work_email).in_(want)),
                                 E.status.in_(HERE)).order_by(E.created_at).all()):
        if scope is not None and (e.company or "") not in scope:
            continue
        for x in (_low(e.personal_email), _low(e.work_email)):
            if x in want:
                by_email[x] = e
    return {c.id: by_email[_low(c.email)] for c in cands if c.stage in OPEN_STAGES and _low(c.email) in by_email}


def ser_person(emp: models.NexusEmployee) -> dict:
    return {"id": emp.id, "name": f"{emp.first_name} {emp.last_name or ''}".strip(),
            "employeeCode": emp.employee_code or "", "startDate": emp.start_date or ""}


def candidate_for(db: Session, emp: models.NexusEmployee, scope=None) -> Optional[models.HrCandidate]:
    """The open candidate this person was, newest first - None when there is none."""
    mails = {_low(emp.personal_email), _low(emp.work_email)} - {""}
    if not mails or (emp.status or "") not in HERE:
        return None
    q = db.query(models.HrCandidate).filter(func.lower(models.HrCandidate.email).in_(mails),
                                            models.HrCandidate.stage.in_(OPEN_STAGES))
    if scope is not None:
        q = q.filter(models.HrCandidate.company.in_(scope))
    return q.order_by(models.HrCandidate.created_at.desc()).first()


def mark_hired(db: Session, cand: models.HrCandidate, emp: models.NexusEmployee, by: str) -> None:
    """Close the card as Hired onto the record that exists: what Mark Hired By
    Hand closes, without making a person. The caller holds the row lock, has
    checked who may, and commits."""
    import bell_settle
    import hiring_decision
    import hiring_openings
    import hiring_screening
    import workflows
    from hr_life_events import us_date
    from routers.hr_interviews import INTERVIEW_ASK, _cancel_round, attach_interview_files
    now = datetime.now(timezone.utc).isoformat()
    was = cand.stage
    started = f", start date {us_date(emp.start_date)}" if emp.start_date else ""
    db.add(models.HrStageEvent(id=str(uuid.uuid4()), candidate_id=cand.id, from_stage=was, to_stage="hired",
                               note=f"Already in People ({emp.employee_code or 'no code'}{started}) - marked hired",
                               by_email=by, created_at=now))
    hiring_openings.seat_filled(db, cand, by)        # counts them by hand: before the stage is set
    cand.stage, cand.employee_id, cand.interview_at, cand.updated_at = "hired", emp.id, "", now
    hiring_decision.close(db, cand)
    hiring_screening.close(db, cand)
    bell_settle.settle(db, ref_id=cand.id, types=("custom_alert",), title_prefixes=(INTERVIEW_ASK,))
    db.flush()                                       # the files below look the candidate up
    attach_interview_files(db, cand)
    workflows.emit(db, "candidate.stage_changed", subject=cand, actor=by, changes={"stage": (was, "hired")},
                   extra={"note": ""})
    workflows.emit(db, "candidate.hired", subject=cand, actor=by, changes={"stage": (was, "hired")},
                   extra={"employeeId": emp.id})
    # Last: withdrawing a Teams invite cannot be taken back.
    for iv in (db.query(models.HrInterview).filter(models.HrInterview.candidate_id == cand.id,
                                                   models.HrInterview.status == "scheduled").all()):
        _cancel_round(db, iv, cand, by, "Interview canceled - Marked hired")
