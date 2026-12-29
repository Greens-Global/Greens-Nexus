"""The Decision step after the interview (Neil, Oct 19 2026).

    "It should be interview over and then you take a decision ... anybody who
    is in the interview should be able to give a thumbs up or a thumbs down
    ... it should mandate people to say, hey, do you want this person or not
    ... and then add notes as to why. And then there is a final call that's
    made by the department head."

When the interview is over the candidate moves to Decision and ONE task -
"Decide on <name>" - goes to everyone who interviewed them plus the head of
the role's department. Interviewers and the head never need Hiring access
(Pranshu, Oct 20: feedback through the task): each answers with a comment
that starts with Yes or No and says why. Every comment lands on the
candidate's notes; a Yes / No is counted as that person's vote (their latest
one wins). The department head's Yes / No is the final call: it is recorded
on the candidate, closes the task and tells HR, who then makes the offer or
rejects.
"""
import re
import uuid
from datetime import datetime, timedelta, timezone
from typing import Optional

from sqlalchemy.orm import Session

import models
from hiring_screening import _person, department_head, today_here

# "yes", "Yes - strong", "no.", "hire", "reject", a thumbs emoji...
_YES = re.compile(r"^\s*(?:yes|yep|hire|approve|approved|thumbs up|\U0001F44D)(?![a-z])", re.I)
_NO = re.compile(r"^\s*(?:no|nope|reject|rejected|pass|thumbs down|\U0001F44E)(?![a-z])", re.I)

# "No concerns - hire her" starts with No and means yes: said this way it is
# neither, and they still owe a plain Yes or No (12/28/2026).
_NOT_A_VOTE = re.compile(r"^\s*no\s+(?:real\s+|major\s+|other\s+|further\s+)?(?:concerns?|issues?|problems?|objections?|"
                         r"red\s+flags?|doubts?|reservations?|hesitations?|complaints?|worries|questions?|notes?|"
                         r"comments?|changes?|opinion|preference|idea|brainer)\b", re.I)

# The two asks this step rings, ref_id = the candidate (bell_checks/hiring.py):
# "Decide on <name>" to the interviewers and the decider, settled once their
# Yes / No is in or the decision is made; "Final Call On <name>" to HR, settled
# once the candidate leaves Decision (the offer, the reject, another round).
DECIDE_ASK = "Decide on "
FINAL_CALL = "Final Call On "


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def parse_vote(text: str) -> str:
    """'yes' | 'no' | '' from the start of a comment."""
    if _NOT_A_VOTE.match(text or ""):
        return ""
    if _YES.match(text or ""):
        return "yes"
    if _NO.match(text or ""):
        return "no"
    return ""


def interviewers(db: Session, cand: models.HrCandidate) -> list:
    """Everyone a round (not canceled) was with, in order, active people only."""
    out = []
    for iv in (db.query(models.HrInterview).filter(models.HrInterview.candidate_id == cand.id,
                                                   models.HrInterview.status != "canceled")
               .order_by(models.HrInterview.at).all()):
        for e in iv.interviewer_emails or []:
            e = (e or "").strip().lower()
            if e and e not in out and _person(db, e):
                out.append(e)
    return out


def decider(db: Session, cand: models.HrCandidate) -> str:
    """The department head (else its backup); the company's HR contact when
    the department has nobody; the Global Admins as the stop gap - never
    nobody (Neil, Oct 22 6:52)."""
    import hr_checklists as hc
    head = department_head(db, cand)
    if head:
        return head
    from hiring_screening import hr_contacts_here
    return next(iter(hr_contacts_here(db, cand.company) or hc.global_admins(db)), "")


def _next_workday(db: Session, company: str) -> str:
    import hr_checklists as hc
    hol = hc._holidays(db, company or "")
    d = today_here() + timedelta(days=1)
    guard = 0
    while not hc._workday(d, hol) and guard < 14:
        d += timedelta(days=1)
        guard += 1
    return d.isoformat()


def _task(db: Session, cand: models.HrCandidate) -> Optional[models.Task]:
    tid = (cand.decision_task_id or "").strip()
    return db.query(models.Task).filter(models.Task.id == tid).first() if tid else None


def enter(db: Session, cand: models.HrCandidate, by: str, note: str = "") -> Optional[models.Task]:
    """Move the candidate to Decision and open the "Decide on" task. Returns
    the new task (the caller commits, then queues notify_task_event)."""
    now = _now()
    if cand.stage != "decision":
        db.add(models.HrStageEvent(id=str(uuid.uuid4()), candidate_id=cand.id, from_stage=cand.stage,
                                   to_stage="decision", note=note or "Interview over - waiting on the decision",
                                   by_email=(by or "").lower(), created_at=now))
        cand.stage = "decision"
    # A fresh decision every time they come back to this step.
    cand.decision, cand.decision_by, cand.decision_at, cand.decision_note = "", "", "", ""
    cand.updated_at = now
    close(db, cand)
    head = decider(db, cand)
    who = interviewers(db, cand)
    if head and head not in who:
        who.append(head)
    if not who:
        return None
    from routers.task_util import set_task_assignees
    from routers.tasks import _next_code
    name = f"{cand.first_name} {cand.last_name}".strip()
    role = cand.role_title or cand.department or "the role"
    task = models.Task(
        id=str(uuid.uuid4()), code=_next_code(db), company_id=cand.company or "",
        title=f"Decide on {name} - {role}",
        description=_describe(db, cand, head),
        type="task", status="not_started", priority="high", position=datetime.now().timestamp(),
        assignee_email="", assignee_emails=[], owner_email=(by or "").lower(), follower_emails=[],
        liked_by_emails=[], access_level="restricted", project_id="", project_ids=[], section_id="", team_id="",
        parent_task_id="", subtask_ids=[], blocked_by_ids=[], blocking_ids=[], dependency_types={}, tags=[],
        custom_field_values={}, start_on="", due_on=_next_workday(db, cand.company),
        approval_status="none", completed=False, completed_at="", comment_ids=[], attachment_ids=[],
        activity_ids=[], created_at=now, modified_at=now, created_by=(by or "").lower())
    set_task_assignees(task, who)
    db.add(task)
    cand.decision_task_id = task.id
    from routers.hr import _hr_notify
    for email in who:
        final = email == head
        _hr_notify(db, email, f"{DECIDE_ASK}{name} - {role}",
                   (f"You make the final call on {name}. Answer Yes or No and why on the task." if final
                    else f"Do you want to hire {name}? Answer Yes or No and why on the task."),
                   ref_id=cand.id, requested_by=by, action={"view": "tasks", "sub": "mine", "taskId": task.id})
    return task


def _name(db: Session, email: str) -> str:
    p = _person(db, email)
    return (f"{p.first_name or ''} {p.last_name or ''}".strip() or email) if p else email


def _describe(db: Session, cand: models.HrCandidate, head: str) -> str:
    """The "Decide on" task's words - they name who makes the final call."""
    name = f"{cand.first_name} {cand.last_name}".strip()
    role = cand.role_title or cand.department or "the role"
    head_name = _name(db, head) if head else "the department head"
    return (f"The interview with {name} for {role} is over. Do you want to hire them? Answer with a comment "
            f"that starts with Yes or No, then say why - for example \"Yes - strong on Intacct\". "
            f"Everyone who interviewed them answers. {head_name} makes the final call: their Yes or No "
            f"decides, and HR takes it from there. Your comments go onto the candidate's notes in Hiring.")


def follow(db: Session, cand: models.HrCandidate, by: str) -> str:
    """Keep an open "Decide on" task with whoever makes the final call NOW
    (Neil, 12/08/2026: Ops got its department head after Denise's task
    opened - the head was never on it and the old final call still showed).
    The decider (decider() - unchanged) is added and belled, an assignee who
    is neither an interviewer nor the decider - the old decider - comes off,
    and the task's words name the new one. Returns the newly added decider
    ('' = nothing changed). Idempotent; the caller commits."""
    if cand.stage != "decision" or cand.decision:
        return ""
    t = _task(db, cand)
    if t is None or t.completed:
        return ""
    head = decider(db, cand)
    keep = list(dict.fromkeys(interviewers(db, cand) + ([head] if head else [])))
    now_on = [(e or "").lower() for e in (t.assignee_emails or [])]
    wanted = [e for e in now_on if e in keep] + [e for e in keep if e not in now_on]
    if not wanted or wanted == now_on:
        return ""
    from routers.task_util import set_task_assignees
    set_task_assignees(t, wanted)
    t.description, t.modified_at = _describe(db, cand, head), _now()
    gone = [e for e in now_on if e not in wanted]
    if gone:
        settle_asks(db, cand.id, recipients=gone)        # off the task: nothing left to decide
    added = head if head and head not in now_on else ""
    if added:
        # The bell (and its push) - not the task's "assigned" email, which
        # would go to every interviewer again.
        from routers.hr import _hr_notify
        name = f"{cand.first_name} {cand.last_name}".strip()
        role = cand.role_title or cand.department or "the role"
        _hr_notify(db, added, f"{DECIDE_ASK}{name} - {role}",
                   f"You make the final call on {name}. Answer Yes or No and why on the task.",
                   ref_id=cand.id, requested_by=by, action={"view": "tasks", "sub": "mine", "taskId": t.id})
    return added


def _open(db: Session, company: Optional[str] = None) -> list:
    q = db.query(models.HrCandidate).filter(models.HrCandidate.stage == "decision",
                                            models.HrCandidate.decision_task_id != "")
    if company is not None:
        q = q.filter(models.HrCandidate.company == company)
    return [c for c in q.all() if not c.decision]


def resync_company(db: Session, company: str, by: str) -> int:
    """A department's head, backup or name changed: every open decision in
    that company follows. The caller commits."""
    return sum(1 for c in _open(db, company) if follow(db, c, by))


def run_daily() -> int:
    """The morning pass (reminders_loop - it also runs right after a deploy):
    a decider that changed any other way - a head who left, a role moved, a
    task opened before follow() existed - is caught here. Own session."""
    from database import SessionLocal
    db = SessionLocal()
    try:
        moved = sum(1 for c in _open(db) if follow(db, c, ""))
        db.commit()
        if moved:
            print(f"[hiring-decider] {moved} decision task(s) now with their final call")
        return moved
    except Exception as e:   # noqa: BLE001 - never stops the morning loop
        db.rollback()
        print(f"[hiring-decider] pass failed: {e}")
        return 0
    finally:
        db.close()


def vote_from_comment(db: Session, task_id: str, author: str, body: str) -> bool:
    """A comment on a "Decide on" task: a note on the candidate's timeline, a
    vote when it starts with Yes / No, and the final call when it is the
    department head's. The caller commits."""
    from task_mail_actions import _plain
    text = _plain(body, 4000)
    if not task_id or not text:
        return False
    cand = db.query(models.HrCandidate).filter(models.HrCandidate.decision_task_id == task_id).first()
    if cand is None:
        return False
    who = (author or "").lower()
    vote = parse_vote(text)
    now = _now()
    db.add(models.HrStageEvent(id=str(uuid.uuid4()), candidate_id=cand.id, from_stage=cand.stage,
                               to_stage=cand.stage, note=text[:4000], by_email=who, created_at=now,
                               kind="vote" if vote else "note"))
    cand.updated_at = now
    if vote and cand.stage == "decision" and not cand.decision:
        settle_asks(db, cand.id, recipients=[who])       # their Yes / No is in
    if vote and cand.stage == "decision" and not cand.decision and who == decider(db, cand):
        cand.decision, cand.decision_by, cand.decision_at, cand.decision_note = \
            ("hire" if vote == "yes" else "reject"), who, now, text[:4000]
        t = _task(db, cand)
        if t is not None and not t.completed:
            t.completed, t.completed_at, t.status, t.modified_at = True, now, "completed", now
        settle_asks(db, cand.id)                         # the final call is made
        _tell_hr(db, cand, who)
    return True


def _tell_hr(db: Session, cand: models.HrCandidate, by: str) -> None:
    from routers.hr import _hr_notify, hiring_bell_action
    name = f"{cand.first_name} {cand.last_name}".strip()
    verdict = "Hire" if cand.decision == "hire" else "Reject"
    nxt = "make the offer" if cand.decision == "hire" else "reject them on their card"
    from hiring_screening import hr_contacts_here
    contacts = set(hr_contacts_here(db, cand.company or ""))      # the field may hold several emails
    owner = (cand.created_by or "").strip().lower()
    left = _person(db, owner) is None and db.query(models.NexusEmployee.id).filter(
        models.NexusEmployee.work_email == owner).first() is not None
    to = contacts | ({owner} if owner and not left else set())
    if not to:
        # Someone from the careers page at a company with no HR contact: never nobody.
        import hr_checklists as hc
        to = set(hc.global_admins(db))
    for email in sorted(to - {"", by}):
        _hr_notify(db, email, f"{FINAL_CALL}{name}: {verdict}",
                   f"{_name(db, by)} decided: {verdict}. Open {name} in Hiring and {nxt}.",
                   ref_id=cand.id, requested_by=by, action=hiring_bell_action(db, email, cand))


def waiting_counts(db: Session, cands: list) -> dict:
    """{candidate id: how many still owe a Yes or No} for the board - what
    `summary` counts for each, read together: the board asked a dozen
    questions of the database for every card in Decision (12/28/2026)."""
    if not cands:
        return {}
    ids = [c.id for c in cands]
    rounds, moved, votes = {}, {}, {}
    for iv in (db.query(models.HrInterview.candidate_id, models.HrInterview.interviewer_emails)
               .filter(models.HrInterview.candidate_id.in_(ids), models.HrInterview.status != "canceled").all()):
        rounds.setdefault(iv.candidate_id, []).extend((e or "").strip().lower() for e in iv.interviewer_emails or [])
    for ev in (db.query(models.HrStageEvent).filter(models.HrStageEvent.candidate_id.in_(ids),
                                                    models.HrStageEvent.to_stage == "decision",
                                                    models.HrStageEvent.kind.in_(("", "vote")))
               .order_by(models.HrStageEvent.created_at).all()):
        if ev.kind == "vote":
            votes.setdefault(ev.candidate_id, []).append(ev)
        elif ev.from_stage != "decision":
            moved[ev.candidate_id] = ev.created_at or ""
    named = {e for es in rounds.values() for e in es} - {""}
    here = {e for (e,) in db.query(models.NexusEmployee.work_email).filter(
        models.NexusEmployee.work_email.in_(named), models.NexusEmployee.status.in_(("active", "onboarding")))} if named else set()
    deciders, out = {}, {}
    for c in cands:
        key = (c.company or "", c.role_id or "", (c.department or "").strip().lower())
        if key not in deciders:
            deciders[key] = decider(db, c)
        people = {e for e in rounds.get(c.id, []) if e in here} | ({deciders[key]} - {""})
        said = {(ev.by_email or "").lower(): parse_vote(ev.note) for ev in votes.get(c.id, [])
                if (ev.created_at or "") >= moved.get(c.id, "")}
        out[c.id] = sum(1 for e in people | set(said) if not said.get(e))
    return out


def summary(db: Session, cand: models.HrCandidate) -> dict:
    """Who said what for the candidate card: each interviewer's latest vote,
    who has not answered, and the final call."""
    head = decider(db, cand)
    people = interviewers(db, cand)
    if head and head not in people:
        people.append(head)
    since = ""
    entered = (db.query(models.HrStageEvent).filter(models.HrStageEvent.candidate_id == cand.id,
                                                    models.HrStageEvent.to_stage == "decision",
                                                    # the move in, never a line written while there ("Interview
                                                    # canceled"): that one hid every vote from before it
                                                    models.HrStageEvent.from_stage != "decision",
                                                    models.HrStageEvent.kind == "")
               .order_by(models.HrStageEvent.created_at.desc()).first())
    if entered is not None:
        since = entered.created_at or ""
    latest = {}
    for ev in (db.query(models.HrStageEvent).filter(models.HrStageEvent.candidate_id == cand.id,
                                                    models.HrStageEvent.kind == "vote",
                                                    models.HrStageEvent.created_at >= since)
               .order_by(models.HrStageEvent.created_at).all()):
        latest[(ev.by_email or "").lower()] = ev
    rows = []
    for e in people + [e for e in latest if e not in people]:
        ev = latest.get(e)
        rows.append({"email": e, "name": _name(db, e), "final": e == head,
                     "vote": parse_vote(ev.note) if ev else "", "note": ev.note if ev else "",
                     "at": ev.created_at if ev else ""})
    t = _task(db, cand)
    # Not set up (Neil, 12/08/2026: "built properly, but not yet set up"):
    # the role's department has no head, so the final call fell back to HR /
    # the Super Administrators - the card says so and links to the setting.
    role = db.query(models.NexusGroup).filter(models.NexusGroup.id == cand.role_id).first() if cand.role_id else None
    return {"decider": head, "deciderName": _name(db, head) if head else "", "votes": rows,
            "noHead": not department_head(db, cand), "companyId": cand.company or "",
            "department": ((role.department if role is not None else "") or cand.department or "").strip(),
            "decision": cand.decision or "", "decisionBy": cand.decision_by or "",
            "decisionByName": _name(db, cand.decision_by) if cand.decision_by else "",
            "decisionAt": cand.decision_at or "", "decisionNote": cand.decision_note or "",
            "taskId": t.id if t is not None else "", "taskCode": t.code if t is not None else ""}


def settle_asks(db: Session, cand_id: str, recipients=None, titles=(DECIDE_ASK,)) -> int:
    """This step's bells for the candidate are settled (bell_settle:
    actioned, into the Closed list, never deleted). Only the titles given -
    the next step's bell, rung in the same save, is never one of them."""
    import bell_settle
    return bell_settle.settle(db, ref_id=cand_id, recipients=recipients, types=("custom_alert",),
                              title_prefixes=titles)


def close(db: Session, cand: models.HrCandidate) -> None:
    """Left Decision (offer, rejected, another round...): nothing left to
    decide on the old task. The caller commits."""
    settle_asks(db, cand.id, titles=(DECIDE_ASK, FINAL_CALL))
    t = _task(db, cand)
    if t is None or t.completed:
        return
    now = _now()
    t.completed, t.completed_at, t.status, t.modified_at = True, now, "completed", now
