"""Hiring: the candidates, their stages, notes and resumes.

Split out of routers/hr.py on 12/30/2026, moved as it was. It adds its routes to
that file's router, and hr.py loads it and keeps every name: import from
`routers.hr`, never from here. A name read as `hr.x` lives there, or is one a
test replaces there.
"""
import json
import re
import uuid
import workflows
from database import get_db
from datetime import datetime, timedelta, timezone
from fastapi import BackgroundTasks, Depends, File, HTTPException, UploadFile
from models import (
    HrCandidate, HrCompanyWorkSite, HrDepartment, HrEntity, HrStageEvent, HrWorkSite, NexusEmployee,
    NexusNotification)
from notify_company import notification_company
from phone_format import standard as standard_phone
from pydantic import BaseModel
from sqlalchemy import or_
from sqlalchemy.orm import Session
from typing import Optional
from routers import hr
from routers.hr import router

# ── Hiring pipeline (Phase 2) ─────────────────────────────────────────────────


_STAGES = ("applied", "screening", "interview", "decision", "offer", "hired", "rejected")
# Moves HR makes by hand (Neil, Oct 8: each stage has its own action). Into
# Interview only by SCHEDULING one (hr_interviews.schedule_interview) - "the
# action should not be moved to interview. It should be schedule an interview"
# - which is also how an Offer goes back for another round. The signed hiring
# packet hires by itself; Hired by hand is the exception (see 12/15/2026 below).
# Neil, Oct 14: "you should be able to go backwards to different stages" -
# any earlier stage, by hand or by dragging the card. Hired is final.
# Neil, Oct 19: "it should be interview over and then you take a decision" -
# Decision sits between Interview and Offer (hiring_decision.py); the offer
# itself starts from the offer flow (hr_life_events.start_offer).
# Neil, 12/15/2026: "certain people interview in different ways ... I need
# freedom so I can close this off and say that she's hired" - Mark Hired By
# Hand from ANY open stage, still with the reason (Pranshu: any open stage).
_STAGE_MOVES = {
    "applied":   {"screening", "rejected", "hired"},
    "screening": {"applied", "rejected", "hired"},
    "interview": {"decision", "screening", "applied", "rejected", "hired"},
    "decision":  {"offer", "interview", "screening", "applied", "rejected", "hired"},
    "offer":     {"hired", "decision", "interview", "screening", "applied", "rejected"},
    "rejected":  {"applied", "screening"},     # reopen
    "hired":     set(),
}
# A rejected candidate leaves the board after this long (Neil, Oct 14).
INACTIVE_AFTER_DAYS = 90
_STAGE_HINTS = {
    "interview": "Schedule the interview - that moves them to Interview.",
}
# A candidate's details are editable up to Offer (Neil, 12/08/2026: "edit and
# update at any stage of that process"; Pranshu: until the offer goes out).
# From Offer on only the email changes - the offer letter printed the rest.
OFFER_LOCKED = ("offer", "hired")
# The details a Details Changed line names, in the words the card uses.
_DETAIL_WORDS = {"first_name": "First name", "last_name": "Last name", "phone": "Phone",
                 "role_title": "Role", "department": "Department", "expected_start": "Expected start",
                 "source": "Source", "company": "Company", "email": "Email"}
_LOCKED_DETAILS = ("first_name", "last_name", "phone", "role_title", "department",
                   "expected_start", "source", "company", "role_id", "opening_id")


def _details_changed(db: Session, changed: list) -> str:
    """One line for the timeline: "Role changed from A to B. Phone changed." -
    dates in US format, companies by name, nothing printed that was blank."""
    def word(key, v):
        if not v:
            return ""
        if key == "company":
            from models import HrEntity
            ent = db.query(HrEntity).filter(HrEntity.id == v).first()
            return ent.name if ent else v
        if key == "expected_start":
            from hr_probation import us_date
            return us_date(v)
        return v
    parts = []
    for key, old, new in changed:
        a, b = word(key, old), word(key, new)
        label = _DETAIL_WORDS[key]
        if key in ("phone", "email"):    # contact details are not repeated in the record
            parts.append(f"{label} changed.")
        elif a and b:
            parts.append(f"{label} changed from {a} to {b}.")
        elif b:
            parts.append(f"{label} set to {b}.")
        else:
            parts.append(f"{label} cleared.")
    return " ".join(parts)[:1000]


def _hr_notify(db: Session, recipient: str, title: str, body: str, ref_id: str = "", requested_by: str = "",
               action: Optional[dict] = None, priority: int = 0) -> None:
    """Server-side bell notification (items.py pattern). Empty recipient = noop -
    HR events must always target a person, never broadcast to all managers.
    `action` = {"view": ..., "sub": ...} makes the bell/toast click navigate there.
    `priority=1` puts it in the bar across the top of the recipient's screen
    until they act (Neil, call of 09/29: timecards due, timesheet adjustments)."""
    if not (recipient or "").strip():
        return
    db.add(NexusNotification(
        id=str(uuid.uuid4()), type="custom_alert", recipient=recipient.strip().lower(),
        title=title, body=body, ref_id=ref_id, item_name="", requested_by=requested_by,
        action=json.dumps(action) if action else "", actioned=False, read_by="",
        company=notification_company(db, recipient),
        created_at=datetime.now(timezone.utc).isoformat(), priority=1 if priority else 0,
    ))


class CandidateIn(BaseModel):
    first_name:     str
    last_name:      Optional[str] = ""
    email:          Optional[str] = ""
    phone:          Optional[str] = ""
    expected_interview_on: Optional[str] = ""   # ISO date the interview is expected by
    role_title:     Optional[str] = ""
    department:     Optional[str] = ""
    expected_start: Optional[str] = ""
    source:         Optional[str] = ""
    company:        Optional[str] = ""
    notes:          Optional[str] = ""
    role_id:        Optional[str] = ""     # job role applied for; '' = Other (role_title + department typed)
    opening_id:     Optional[str] = ""     # the job opening they applied for (hiring_openings.py, Oct 27 2026)
    allow_duplicate: Optional[bool] = False  # HR saw "already in Screening for ..." and added them anyway


class CandidateUpdate(BaseModel):
    first_name:     Optional[str] = None
    last_name:      Optional[str] = None
    email:          Optional[str] = None
    phone:          Optional[str] = None
    role_title:     Optional[str] = None
    department:     Optional[str] = None
    expected_start: Optional[str] = None
    source:         Optional[str] = None
    company:        Optional[str] = None
    notes:          Optional[str] = None
    stage:          Optional[str] = None
    stage_note:     Optional[str] = None
    interview_at:   Optional[str] = None   # ISO datetime; '' clears
    role_id:        Optional[str] = None
    expected_interview_on: Optional[str] = None
    inactive:       Optional[bool] = None  # Remove a rejected candidate from the board (True)
    skip_interview: Optional[bool] = None  # with stage="decision": Skip Interview (Neil, Oct 22)
    skip_to:        Optional[bool] = None  # HR++ moves them to any open stage (12/16/2026)
    opening_id:     Optional[str] = None   # the job opening they are linked to; '' unlinks
    # Mark Hired By Hand: "employee" | "contractor" - it decides their Egnyte
    # folder, Employees or Contractors (12/18/2026).
    worker_type:    Optional[str] = None


def _is_inactive(c: HrCandidate) -> bool:
    """Off the board: removed by hand, or rejected 90+ days ago."""
    if (c.inactive_at or "").strip():
        return True
    if c.stage != "rejected":
        return False
    since = (c.rejected_at or c.updated_at or "")[:10]
    cutoff = (datetime.now(timezone.utc) - timedelta(days=INACTIVE_AFTER_DAYS)).strftime("%Y-%m-%d")
    return bool(since) and since < cutoff


# Skip To (Pranshu, 12/16/2026: "HR++ can just skip the step to any step they
# want"): HR for the candidate's company moves them to any of these straight
# away. Offer is still made with Make Offer and Hired with Mark Hired By Hand,
# each with what it needs; Reject keeps its own button.
SKIP_TO_STAGES = ("applied", "screening", "interview", "decision")


def _may_skip(db: Session, user: dict, company: str) -> bool:
    """HR or HR++ (Pranshu, 12/16/2026): the company's HR contact, an
    administrator, or People write access - never the manager tier, which
    reaches Hiring only for its own hires (`hiring_reach`), nor a stand-in.
    The company itself is checked by the route's own scope (_cand_in_scope)."""
    import auth
    import hr_access
    if hr_access.is_hr_for_company(db, user, company or ""):
        return True
    plain = {**user, "hiring_reach": False}
    if auth.hr_team_limited(plain):
        return False
    return user.get("level", 0) >= auth._LEVELS["administrator"] or auth.people_level(plain, db) >= auth._MODULE_LEVEL_RANK["editor"]


def _may_edit_hiring(db: Session, user: dict) -> bool:
    """Whether require_hr_write lets this caller through: the screens hide what
    a People viewer (or an administrator's stand-in) would only be refused."""
    import auth
    return user.get("level", 0) >= auth._LEVELS["administrator"] or auth.people_level(user, db) >= auth._MODULE_LEVEL_RANK["editor"]


def _ser_candidate(c: HrCandidate) -> dict:
    return {
        "expectedInterviewOn": c.expected_interview_on or "", "rejectedAt": c.rejected_at or "",
        "inactive": _is_inactive(c),
        "id": c.id, "firstName": c.first_name, "lastName": c.last_name,
        "email": c.email, "phone": c.phone, "roleTitle": c.role_title,
        "department": c.department, "stage": c.stage,
        "expectedStart": c.expected_start, "source": c.source,
        "company": c.company or "", "roleId": c.role_id or "",
        "interviewAt": c.interview_at or "",
        "decision": c.decision or "", "decisionBy": c.decision_by or "", "decisionAt": c.decision_at or "",
        "interviewSkippedBy": c.interview_skipped_by or "",
        "resumeUrl": c.resume_url, "notes": c.notes, "employeeId": c.employee_id,
        "createdAt": c.created_at, "updatedAt": c.updated_at,
        # The careers page (Oct 27 2026).
        "openingId": getattr(c, "opening_id", "") or "", "location": getattr(c, "location", "") or "",
        "linkedinUrl": getattr(c, "linkedin_url", "") or "", "appliedAt": getattr(c, "applied_at", "") or "",
    }


# Where candidates come from (Neil, Oct 8: "Source should be a drop-down ...
# referral, LinkedIn, Indeed"). A typed "Other - ..." is kept as written.
HIRING_SOURCES = ("Referral", "LinkedIn", "Indeed", "Company Website", "Job Fair",
                  "Recruiter / Agency", "Walk-In", "Careers Page", "Other")
_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


def _job_role_for(db: Session, role_id: str, company: str):
    """The job role a candidate applies for - a real role of the hiring company
    (or a shared one). The role decides the title and the department, so they
    can never disagree with what Settings > Access says the role is."""
    from models import NexusGroup
    role = db.query(NexusGroup).filter(NexusGroup.id == role_id, NexusGroup.is_job_role == 1).first()
    if not role:
        raise HTTPException(400, "That role no longer exists - pick another or choose Other.")
    if (role.company_id or "") and (role.company_id or "") != (company or ""):
        raise HTTPException(400, "That role belongs to a different company.")
    return role


def _opening_for(db: Session, opening_id: Optional[str], company: str):
    """The job opening a candidate is linked to - one of the hiring company's,
    still taking candidates. None for ''."""
    oid = (opening_id or "").strip()
    if not oid:
        return None
    from models import HrJobOpening
    op = db.query(HrJobOpening).filter(HrJobOpening.id == oid).first()
    if op is None or (op.company or "") != (company or ""):
        raise HTTPException(400, "That job opening is not one of the hiring company's.")
    if op.status == "closed":
        raise HTTPException(400, "That job opening is closed.")
    return op


def _check_candidate_email(email: str) -> str:
    email = (email or "").strip().lower()
    if email and not _EMAIL_RE.match(email):
        raise HTTPException(400, "That email address doesn't look right.")
    return email


@router.get("/hiring/setup-check")
def hiring_setup_check(user: dict = Depends(hr.require_hr_read), db: Session = Depends(get_db)):
    """What hiring needs and does not have yet (Neil, 12/08/2026), inside the
    caller's People reach - hiring_readiness.check. Read only."""
    import hiring_readiness
    return {"items": hiring_readiness.check(db, hr.hr_scope(user, db))}


@router.get("/hiring/options")
def hiring_options(company_id: str = "", all_roles: bool = False,
                   user: dict = Depends(hr.require_hr_read), db: Session = Depends(get_db)):
    """What the Add Candidate form offers for a company: its job roles (and the
    shared ones) with their departments, its departments, and the sources.
    /jobroles is administrator-only; HR picks a role without that grant."""
    from models import NexusGroup
    scope = hr.hr_scope(user, db)
    company_id = (company_id or "").strip()
    if company_id and scope is not None and company_id not in scope:
        raise HTTPException(404, "Company not found")
    q = db.query(NexusGroup).filter(NexusGroup.is_job_role == 1)
    roles = [r for r in q.order_by(NexusGroup.name).all()
             if all_roles or not (r.company_id or "") or (r.company_id or "") == company_id]
    if all_roles and scope is not None:        # questionnaire links: every role HR can see
        roles = [r for r in roles if not (r.company_id or "") or r.company_id in scope]
    depts, leads, entity = [], {}, None
    if company_id:
        entity = db.query(HrEntity).filter(HrEntity.id == company_id).first()
        if entity:
            hr._ensure_departments(db, entity)
            rows = (db.query(HrDepartment).filter(HrDepartment.company_id == company_id)
                    .order_by(HrDepartment.sort_order, HrDepartment.name).all())
            depts = [d.name for d in rows]
            # The interviewer picker puts the department's lead first (Neil, Oct 19).
            leads = {d.name: [e.lower() for e in (d.lead_email, d.backup_email) if e] for d in rows}
    for r in roles:          # a role's department is always offered, even if the list lacks it
        if r.department and r.department not in depts:
            depts.append(r.department)
    names = {e.id: e.name for e in db.query(HrEntity).all()} if all_roles else {}
    by_key = {hr._dept_key(k): v for k, v in leads.items()}   # "accounting " still finds Accounting's head
    # The company's job openings that still take candidates (Oct 27 2026).
    from models import HrJobOpening
    openings = ([{"id": o.id, "title": o.title or "", "status": o.status, "roleId": o.role_id or "",
                  "department": o.department or ""}
                 for o in db.query(HrJobOpening).filter(HrJobOpening.company == company_id,
                                                        HrJobOpening.status.in_(("draft", "open", "paused")))
                 .order_by(HrJobOpening.title).all()] if company_id else [])
    return {"openings": openings,
            # Their pay is in this company's own currency (Neil, 12/23/2026).
            "country": ((entity.country if entity else "") or "").strip().upper()[:2],
            "roles": [{"id": r.id, "name": r.name, "department": r.department or "",
                       "companyId": r.company_id or "", "companyName": names.get(r.company_id or "", ""),
                       # No default manager on the role: its department's head (Neil, Oct 22 -
                       # "supervisor should be the department head").
                       "defaultManagerEmail": ((r.default_manager_email or "").lower()
                                               or next(iter(by_key.get(hr._dept_key(r.department)) or []), "")),
                       # What goes after the offer letter (Neil, 11/03/2026): the role's file, else its duties.
                       "jdFile": ((r.jd_file or {}).get("name") or "") if (r.jd_file or {}).get("path") else "",
                       # Or a Documents template, live (11/04/2026).
                       "jdTemplateId": r.jd_template_id or "",
                       # What goes with the offer letter, in order (11/04/2026) - its names for the offer form.
                       "offerDocs": _offer_docs_of(db, r),
                       # False when the role took the job description off its offer (12/06/2026).
                       "jdInOffer": _offer_has_jd(r),
                       "hasDuties": bool((r.job_description or r.description or "").strip())}
                      for r in roles],
            "departments": depts, "departmentLeads": leads, "sources": list(HIRING_SOURCES),
            "addresses": _interview_addresses(db, company_id),
            "locations": _work_locations(db, company_id),
            # Interview scoring, the Leaderboard and Final Round show only while AI is on (11/14/2026).
            "aiEnabled": _hiring_ai_on()}


def _work_locations(db: Session, company_id: str) -> list:
    """Where a new hire can be placed, for Make Offer's Work Location (Neil,
    12/09/2026: "the location options should be remote, all of our offices,
    and then multiple"): the locations the company picked from the library,
    by name - or the whole library while the company has picked none."""
    if not company_id:
        return []
    mine = (db.query(HrWorkSite).join(HrCompanyWorkSite, HrCompanyWorkSite.site_id == HrWorkSite.id)
            .filter(HrCompanyWorkSite.company_id == company_id).order_by(HrWorkSite.name).all())
    rows = mine or db.query(HrWorkSite).order_by(HrWorkSite.name).all()
    return [{"id": s.id, "name": s.name or "", "address": " ".join((s.address or "").split())}
            for s in rows if (s.name or "").strip()]


def _interview_addresses(db: Session, company_id: str) -> list:
    """Where an in-person interview can be (12/08/2026: "we should have an
    option of select address"): the company's own address, then its work
    sites. HR may still type another."""
    if not company_id:
        return []
    out, seen = [], set()
    ent = db.query(HrEntity).filter(HrEntity.id == company_id).first()
    sites = (db.query(HrWorkSite).join(HrCompanyWorkSite, HrCompanyWorkSite.site_id == HrWorkSite.id)
             .filter(HrCompanyWorkSite.company_id == company_id).order_by(HrWorkSite.name).all())
    pairs = ([(ent.name, ent.physical_address or ent.registered_address)] if ent else []) \
        + [(s.name, s.address) for s in sites]
    for label, addr in pairs:
        addr = " ".join((addr or "").split())
        if addr and addr.lower() not in seen:
            seen.add(addr.lower())
            out.append({"label": label or "", "address": addr})
    return out


def _hiring_ai_on() -> bool:
    from routers.hr_interviews import ai_on
    return ai_on()


def _offer_docs_of(db: Session, role) -> list:
    """[{kind, templateId, name}] the role sends with its offer, in order (11/04/2026)."""
    from routers.jobroles import _ser_offer_docs
    return _ser_offer_docs(db, getattr(role, "offer_docs", None) or [])


def _offer_has_jd(role) -> bool:
    import hr_packet_docs as hpd
    return hpd.offer_has_jd({"role_offer_docs": getattr(role, "offer_docs", None) or []})


def _cand_in_scope(c: Optional[HrCandidate], scope) -> HrCandidate:
    if c is not None and scope is not None and (c.company or "") not in scope:
        raise HTTPException(404, "Candidate not found")
    return c


@router.get("/candidates")
def list_candidates(user: dict = Depends(hr.require_hr_read), db: Session = Depends(get_db)):
    scope = hr.hr_scope(user, db)
    q = db.query(HrCandidate)
    if scope is not None:
        q = q.filter(HrCandidate.company.in_(scope))
    rows = q.order_by(HrCandidate.created_at.desc()).all()
    # Best calibrated interview score per candidate (chip on the kanban card)
    from models import HrInterview
    best: dict = {}
    for iv in db.query(HrInterview).filter(HrInterview.status == "scored").all():
        if (iv.total_score or 0) >= best.get(iv.candidate_id, -1):
            best[iv.candidate_id] = iv.total_score or 0
    # The round that matters on the card: the next one coming up (scheduled or
    # live), else the latest - with who it is with (Neil, Oct 8: the Interview
    # column is "the candidates that are up for interview. Here's date and time").
    ids = [c.id for c in rows]
    rounds: dict = {}
    if ids:
        for iv in (db.query(HrInterview).filter(HrInterview.candidate_id.in_(ids),
                                                HrInterview.status != "canceled")
                   .order_by(HrInterview.at).all()):
            cur = rounds.get(iv.candidate_id)
            cur_upcoming = cur is not None and cur.status in ("scheduled", "live")
            if iv.status in ("scheduled", "live"):
                if not cur_upcoming:          # rows are oldest first: the soonest upcoming wins
                    rounds[iv.candidate_id] = iv
            elif not cur_upcoming:            # no upcoming round: the latest one
                rounds[iv.candidate_id] = iv
    people = {}
    emails = {e for iv in rounds.values() for e in (iv.interviewer_emails or [])}
    if emails:
        people = {r.work_email: (r.display_name or f"{r.first_name} {r.last_name}").strip()
                  for r in db.query(NexusEmployee).filter(NexusEmployee.work_email.in_(emails)).all()}
    # The board card's one next step (11/14/2026): when they entered the stage
    # they are in, where their offer letter stands, and whose decision vote is
    # still owed.
    entered: dict = {}
    offers: dict = {}
    if ids:
        stage_of = {c.id: c.stage for c in rows}
        # The move into the stage, never a line written while there ("Offer letter
        # created"), which made a card that sat for weeks look fresh.
        for ev in (db.query(HrStageEvent.candidate_id, HrStageEvent.from_stage, HrStageEvent.to_stage, HrStageEvent.created_at)
                   .filter(HrStageEvent.candidate_id.in_(ids), or_(HrStageEvent.kind == "", HrStageEvent.kind.is_(None)))
                   .order_by(HrStageEvent.created_at).all()):
            if ev.from_stage != ev.to_stage and ev.to_stage == stage_of.get(ev.candidate_id) and (ev.created_at or "") > entered.get(ev.candidate_id, ""):
                entered[ev.candidate_id] = ev.created_at or ""
        offer_ids = [c.id for c in rows if c.stage == "offer"]
        if offer_ids:
            from hr_life_events import OPEN
            from models import HrLifeEvent
            for cid, status in (db.query(HrLifeEvent.candidate_id, HrLifeEvent.status)
                                .filter(HrLifeEvent.candidate_id.in_(offer_ids), HrLifeEvent.kind == "offer")
                                .order_by(HrLifeEvent.created_at).all()):
                # The latest one says where it stands: expired, declined or voided is not "none set up".
                st = "signed" if status == "completed" else "out" if status in OPEN else status
                if offers.get(cid) != "signed":
                    offers[cid] = st
    out = []
    skip_by_company: dict = {}
    import hiring_decision
    import hiring_in_people
    try:
        owed = hiring_decision.waiting_counts(db, [c for c in rows if c.stage == "decision"])
    except Exception:   # noqa: BLE001 - a card chip never breaks the board
        owed = {}
    in_people = hiring_in_people.people_for(db, rows, scope)
    can_edit = _may_edit_hiring(db, user)
    for c in rows:
        d = _ser_candidate(c)
        d["inPeople"] = hiring_in_people.ser_person(in_people[c.id]) if c.id in in_people else None
        if c.company not in skip_by_company:
            skip_by_company[c.company] = hr._may_skip(db, user, c.company)
        d["canSkip"], d["canEdit"] = skip_by_company[c.company], can_edit
        d["stageSince"] = entered.get(c.id) or c.created_at or ""
        if c.stage == "offer":
            d["offerState"] = offers.get(c.id, "none")
        if c.stage == "decision":
            d["decisionWaiting"] = owed.get(c.id)
        d["interviewScore"] = round(best[c.id]) if c.id in best else None
        iv = rounds.get(c.id)
        d["interview"] = None if not iv else {
            "id": iv.id, "at": iv.at, "status": iv.status, "templateName": iv.template_name or "",
            "interviewers": [people.get(e, e) for e in (iv.interviewer_emails or [])]}
        out.append(d)
    return out


@router.get("/candidates/{cid}/decision")
def candidate_decision(cid: str, user: dict = Depends(hr.require_hr_read), db: Session = Depends(get_db)):
    """The Decision step on the card (Neil, Oct 19): each interviewer's Yes /
    No and why, who has not answered, and the department head's final call."""
    cand = _cand_in_scope(db.query(HrCandidate).filter(HrCandidate.id == cid).first(), hr.hr_scope(user, db))
    if cand is None:
        raise HTTPException(404, "Candidate not found")
    import hiring_decision
    return hiring_decision.summary(db, cand)


@router.get("/candidates/{cid}/history")
def candidate_history(cid: str, user: dict = Depends(hr.require_hr_read), db: Session = Depends(get_db)):
    """The candidate's ONE timeline (Neil, Oct 14: "consolidate all of that and
    just make it a notes section ... with time and date and person who put it
    in"): every note, every stage move with its note, and every interview
    that finished with its verdict - oldest first, each with who and when."""
    cand = _cand_in_scope(db.query(HrCandidate).filter(HrCandidate.id == cid).first(), hr.hr_scope(user, db))
    if cand is None:
        raise HTTPException(404, "Candidate not found")
    rows = (db.query(HrStageEvent).filter(HrStageEvent.candidate_id == cid)
            .order_by(HrStageEvent.created_at).all())
    out = [{"kind": e.kind or "move", "fromStage": e.from_stage, "toStage": e.to_stage, "note": e.note,
            "byEmail": e.by_email, "createdAt": e.created_at} for e in rows]
    # The single notes box from before the timeline - kept, shown as a note.
    if (cand.notes or "").strip():
        out.append({"kind": "note", "fromStage": "", "toStage": "", "note": cand.notes.strip(),
                    "byEmail": cand.created_by or "", "createdAt": cand.created_at or "", "legacy": True})
    from models import HrInterview
    for iv in (db.query(HrInterview).filter(HrInterview.candidate_id == cid,
                                            HrInterview.status.in_(("completed", "scored"))).all()):
        score = f"Scored {round(iv.total_score)}/100. " if iv.status == "scored" and iv.total_score is not None else ""
        out.append({"kind": "interview", "fromStage": "", "toStage": "interview",
                    "note": (score + (iv.summary or "")).strip() or "Interview finished.",
                    "byEmail": (iv.interviewer_emails or [iv.organizer_email or ""])[0] if (iv.interviewer_emails or iv.organizer_email) else "",
                    "createdAt": iv.completed_at or iv.at or ""})
    names = {}
    emails = {x["byEmail"].lower() for x in out if x["byEmail"]}
    if emails:
        names = {r.work_email: (r.display_name or f"{r.first_name} {r.last_name}").strip()
                 for r in db.query(NexusEmployee).filter(NexusEmployee.work_email.in_(emails)).all()}
    for x in out:
        x["byName"] = names.get((x["byEmail"] or "").lower(), "") or (
            "The candidate" if x["byEmail"] == "candidate" else (x["byEmail"] or "").split("@")[0].replace(".", " ").title())
    out.sort(key=lambda x: x["createdAt"] or "")
    return out


class CandidateNoteIn(BaseModel):
    note: str


@router.post("/candidates/{cid}/notes")
def add_candidate_note(cid: str, body: CandidateNoteIn, user: dict = Depends(hr.require_hr_read),
                       db: Session = Depends(get_db)):
    """A note on the candidate's timeline - anyone who can see the candidate
    can add one (Neil: "whoever is looking at the candidate should be able to
    put their notes in"). Notes are never edited or deleted - the timeline is
    the record."""
    cand = _cand_in_scope(db.query(HrCandidate).filter(HrCandidate.id == cid).first(), hr.hr_scope(user, db))
    if cand is None:
        raise HTTPException(404, "Candidate not found")
    text = re.sub(r"[\x00-\x08\x0b-\x1f\x7f]", "", body.note or "").strip()[:4000]
    if not text:
        raise HTTPException(400, "Write the note first.")
    now = datetime.now(timezone.utc).isoformat()
    db.add(HrStageEvent(id=str(uuid.uuid4()), candidate_id=cand.id, from_stage=cand.stage, to_stage=cand.stage,
                        note=text, by_email=user["email"], created_at=now, kind="note"))
    cand.updated_at = now
    db.commit()
    return {"ok": True}


_STAGE_WORDS = {"applied": "Applied", "screening": "Screening", "interview": "Interview", "decision": "Decision",
                "offer": "Offer", "hired": "Hired", "rejected": "Rejected"}


def _duplicate_candidate(db: Session, email: str, scope) -> Optional[HrCandidate]:
    """Another candidate still on the board with this email (any case), inside
    the caller's reach - the one Add Candidate warns about."""
    e = (email or "").strip().lower()
    if not e:
        return None
    from sqlalchemy import func
    q = db.query(HrCandidate).filter(func.lower(HrCandidate.email) == e)
    if scope is not None:
        q = q.filter(HrCandidate.company.in_(scope))
    return next((c for c in q.order_by(HrCandidate.created_at.desc()).all() if not _is_inactive(c)), None)


def hiring_bell_action(db: Session, email: str, cand: HrCandidate) -> dict:
    """Where a hiring bell lands for this person (11/14/2026): the candidate's
    own card for anyone who can open Hiring; an interviewer without Hiring
    access goes to their own open task on the candidate (Decide on, Screen),
    else the card all the same."""
    from auth import _LEVELS, _MODULE_LEVEL_RANK, _module_level, level_for
    from models import Task
    e = (email or "").strip().lower()
    card = {"view": "hr", "sub": f"hr-hiring-{cand.id}"}
    try:
        if level_for(e, db) >= _LEVELS["administrator"] or _module_level(e, "hr", db) >= _MODULE_LEVEL_RANK["viewer"]:
            return card
    except Exception:   # noqa: BLE001 - a bell never fails over where it points
        return card
    for tid in (getattr(cand, "decision_task_id", "") or "", getattr(cand, "screen_task_id", "") or ""):
        if not tid.strip():
            continue
        t = db.query(Task).filter(Task.id == tid).first()
        if t is not None and not t.completed and e in {(x or "").lower() for x in (t.assignee_emails or [])}:
            return {"view": "tasks", "sub": "mine", "taskId": t.id}
    return card


def _check_date(value: str, label: str) -> str:
    v = (value or "").strip()[:10]
    if v:
        try:
            datetime.strptime(v, "%Y-%m-%d")
        except ValueError:
            raise HTTPException(400, f"{label} is not a valid date.")
    return v


@router.post("/candidates")
def create_candidate(body: CandidateIn, background: BackgroundTasks = None, user: dict = Depends(hr.require_hr_write),
                     db: Session = Depends(get_db)):
    if not body.first_name.strip():
        raise HTTPException(400, "first_name is required")
    scope = hr.hr_scope(user, db)
    if scope is not None and (body.company or "").strip() not in scope:
        raise HTTPException(403, "Pick one of your companies - your People access is limited to specific companies")
    # Neil, Oct 14: "last name is mandatory ... e-mail and phone number needs
    # to be mandatory" - the invites and the offer go there.
    for value, label in ((body.last_name, "Last name"), (body.email, "Email"), (body.phone, "Phone")):
        if not (value or "").strip():
            raise HTTPException(400, f"{label} is required.")
    if not body.allow_duplicate:
        # The same person applying twice (11/14/2026): HR is asked first, and
        # adds them anyway on purpose (allow_duplicate) - never refused outright.
        dup = _duplicate_candidate(db, body.email, scope)
        if dup is not None:
            dup_name = f"{dup.first_name} {dup.last_name}".strip()
            where = _STAGE_WORDS.get(dup.stage, dup.stage.title())
            role = f" for {dup.role_title}" if (dup.role_title or "").strip() else ""
            raise HTTPException(409, {"code": "duplicate_candidate",
                                      "message": f"{dup_name} is already in {where}{role} - add anyway?",
                                      "candidateId": dup.id, "name": dup_name, "stage": dup.stage,
                                      "roleTitle": dup.role_title or ""})
    now = datetime.now(timezone.utc).isoformat()
    role_title, department = (body.role_title or "").strip(), (body.department or "").strip()
    role_id = (body.role_id or "").strip()
    opening = _opening_for(db, body.opening_id, (body.company or "").strip())
    if opening is not None and not role_id and not role_title:
        # Applying for an opening: its role (or title) and department.
        role_id, role_title, department = opening.role_id or "", opening.title or "", opening.department or department
    role_created = ""
    if role_id:
        role = _job_role_for(db, role_id, (body.company or "").strip())
        role_title, department = role.name, (role.department or department)
    elif role_title and (body.company or "").strip():
        # "Other" (Neil, Oct 12): the typed role becomes a real job role of the
        # hiring company - no duplicate if one of that name exists - so the
        # candidate, the packets and Settings > Access all point at one thing.
        import hr_life_events
        from models import NexusGroup
        cand_name = f"{body.first_name.strip()} {(body.last_name or '').strip()}".strip()
        before = {g.id for g in db.query(NexusGroup).filter(NexusGroup.is_job_role == 1).all()}
        role = hr_life_events.create_company_role(db, (body.company or "").strip(), role_title, department,
                                                  user["email"], cand_name)
        role_id, role_title, department = role.id, role.name, (role.department or department)
        if role.id not in before:
            role_created = role.name
    row = HrCandidate(
        id=str(uuid.uuid4()), role_id=role_id,
        first_name=body.first_name.strip(), last_name=(body.last_name or "").strip(),
        email=_check_candidate_email(body.email),
        phone=standard_phone(body.phone or "", hr._phone_country(db, "", body.company)),
        role_title=role_title, department=department,
        expected_start=(body.expected_start or "").strip(), source=(body.source or "").strip(),
        expected_interview_on=_check_date(body.expected_interview_on, "Expected interview date"),
        company=(body.company or "").strip(), opening_id=opening.id if opening is not None else "",
        notes="", created_by=user["email"], created_at=now, updated_at=now,
    )
    db.add(row)
    db.add(HrStageEvent(id=str(uuid.uuid4()), candidate_id=row.id, from_stage="",
                        to_stage="applied", note="Candidate added", by_email=user["email"], created_at=now))
    if (body.notes or "").strip():
        # What HR wrote on Add Candidate is the timeline's first note (Oct 14).
        db.add(HrStageEvent(id=str(uuid.uuid4()), candidate_id=row.id, from_stage="applied", to_stage="applied",
                            note=body.notes.strip()[:4000], by_email=user["email"], created_at=now, kind="note"))
    # Screening (Neil, Oct 14): one task for the department head and up, due
    # the business day before the interview - never in the way of the add.
    import hiring_screening
    task = None
    try:
        sp = db.begin_nested()
        task = hiring_screening.start(db, row, user["email"])
        sp.commit()
    except Exception as e:   # noqa: BLE001 - the candidate is added either way
        sp.rollback()
        print(f"[hiring] screening task not created for {row.id}: {type(e).__name__}: {e}")
    db.commit()
    db.refresh(row)
    if task is not None and background is not None:
        from task_notify import notify_task_event
        background.add_task(notify_task_event, task.id, "assigned", user["email"])
    out = _ser_candidate(row)
    out["canSkip"] = hr._may_skip(db, user, row.company)
    out["roleCreated"] = role_created     # the new role's name, '' when an existing one was used
    return out


def create_employee_from_candidate(db: Session, cand: HrCandidate, actor: str,
                                   details: Optional[dict] = None, worker_type: str = "") -> NexusEmployee:
    """The ONE place a hired candidate becomes an employee master record
    (status onboarding) and their onboarding checklist starts. Mark Hired in
    the pipeline and a signed hiring packet (hr_life_events.py) both come
    here, so the two paths can never build a different employee.

    `details` (from the hiring packet's offer) wins over what the candidate
    card says: job_title, department, start_date, manager_email,
    employment_type. The caller sets the candidate's stage and commits."""
    d = details or {}
    now = datetime.now(timezone.utc).isoformat()
    # A former employee coming back (same email) lands on their OLD record -
    # one person, one record, the history intact (Pranshu, Oct 8). Someone
    # who is still active with that email is not a hire at all.
    import hr_life_events as hle
    former = hle.rehire_record(db, cand)
    if former is not None and former.status in ("active", "onboarding", "staged"):
        raise HTTPException(409, f"{former.first_name} {former.last_name} ({former.employee_code}) is already in "
                                 f"People as {former.status} with this email - edit their record instead of hiring.")
    # Mark Hired By Hand says Employee or Contractor (12/18/2026); an employee
    # coming back keeps their part time / full time, else full time.
    if worker_type == "contractor":
        d = {**d, "employment_type": "contractor"}
    elif worker_type == "employee" and (d.get("employment_type") or "contractor") == "contractor":
        back = (former.employment_type or "") if former is not None else ""
        d = {**d, "employment_type": back if back not in ("", "contractor") else "full_time"}
    if former is not None:
        emp = former
        log = list(emp.status_log or [])
        log.insert(0, {"from": emp.status, "to": "onboarding", "reason": "Rehired", "effectiveDate": "",
                       "by": actor, "at": now})
        emp.status_log = log
        emp.first_name, emp.last_name = cand.first_name or emp.first_name, cand.last_name or emp.last_name
        emp.personal_email, emp.phone = cand.email or emp.personal_email, cand.phone or emp.phone
        emp.job_title = d.get("job_title") or cand.role_title or emp.job_title
        emp.department = d.get("department") or cand.department or emp.department
        emp.company = (cand.company or "").strip() or emp.company
        emp.start_date = d.get("start_date") or cand.expected_start or emp.start_date
        emp.manager_email = (d.get("manager_email") or "").strip().lower() or emp.manager_email
        emp.backup_manager_email = (d.get("backup_manager_email") or "").strip().lower() or emp.backup_manager_email
        emp.employment_type = d.get("employment_type") or emp.employment_type or "full_time"
        emp.status, emp.updated_at = "onboarding", now
        # Leaving closed Nexus to them, blocked their Microsoft 365 sign-in and
        # renamed the account. Once the hire is saved - a signing request
        # commits after its sealed copies go - all three are undone.
        import after_saved
        eid = emp.id
        after_saved.run_when_saved(
            db, lambda s: s.query(NexusEmployee.id).filter(NexusEmployee.id == eid,
                                                           NexusEmployee.status == "onboarding").first() is not None,
            lambda: hr.open_account_again(eid), tries=300, label="rehire's account")
    else:
        # A hiring packet built from Documents may have printed a number
        # already (Oct 14): use it while it is still free.
        code = (d.get("employee_code") or "").strip()
        if not code or db.query(NexusEmployee.id).filter(NexusEmployee.employee_code == code)                 .execution_options(include_deleted=True).first():
            code = hr._next_code(db)
        emp = NexusEmployee(
            id=str(uuid.uuid4()), employee_code=code,
            first_name=cand.first_name, last_name=cand.last_name,
            personal_email=cand.email, phone=cand.phone,
            job_title=d.get("job_title") or cand.role_title,
            department=d.get("department") or cand.department,
            company=(cand.company or "").strip(),
            start_date=d.get("start_date") or cand.expected_start,
            manager_email=(d.get("manager_email") or "").strip().lower(),
            backup_manager_email=(d.get("backup_manager_email") or "").strip().lower(),
            employment_type=d.get("employment_type") or "full_time",
            status="onboarding",
            created_by=actor, created_at=now, updated_at=now,
        )
        db.add(emp)
    if d.get("work_mode") in hr._WORK_MODES:       # picked on the offer: theirs alone, on Time & Scheduling
        emp.work_remote = hr._WORK_MODES[d["work_mode"]]
        hr._set_allowed_sites(emp, d.get("work_site_ids") or [])
    cand.employee_id = emp.id
    # Their job opening's seat is taken - the last one marks it Filled (Oct 27 2026).
    if (getattr(cand, "opening_id", "") or "").strip():
        try:
            sp = db.begin_nested()
            import hiring_openings
            hiring_openings.seat_filled(db, cand, actor)
            sp.commit()
        except Exception as e:   # noqa: BLE001 - never block the hire
            sp.rollback()
            print(f"[hr] opening seat not counted for {cand.id}: {type(e).__name__}: {e}")
    # Their onboarding checklist starts with the hire (hr_checklists.py).
    import hr_checklists
    # The role they were hired into adds its own steps - passed in, because
    # cand.employee_id is not flushed yet (autoflush is off).
    hr_checklists.start_on_hire(db, emp, actor, role_id=cand.role_id or "")
    # And their probation, from the start date (Oct 27 2026, hr_probation.py).
    import hr_probation
    hr_probation.start_for_new_hire(db, emp, actor, "Hired")
    # Their interview recordings and transcripts come with them onto the
    # profile's Documents (routers/hr_interviews.py).
    try:
        from routers.hr_interviews import attach_interview_files
        attach_interview_files(db, cand)
    except Exception as e:   # noqa: BLE001 - never block the hire
        print(f"[hr] interview files not attached for {emp.id}: {type(e).__name__}: {e}")
    # Their Egnyte folder - <Company>/Human Resources/<Employees or
    # Contractors>/<Name> with its six subfolders - once the hire is saved
    # (Pranshu, 12/09/2026). A hire by hand has no signed offer to file, so
    # when the folder cannot be made HR is told here.
    import egnyte_wiring
    egnyte_wiring.folder_after_hire(db, emp, tell_hr=details is None)
    workflows.emit(db, "employee.hired", subject=emp, actor=actor,
                   extra={"how": "candidate", "candidateId": cand.id})
    # The pipeline sets the stage before coming here; a signed packet leaves it on Offer.
    workflows.emit(db, "candidate.hired", subject=cand, actor=actor,
                   changes={"stage": ("offer" if cand.stage == "hired" else cand.stage, "hired")},
                   extra={"employeeId": emp.id})
    return emp


@router.patch("/candidates/{cid}")
def update_candidate(cid: str, body: CandidateUpdate, background: BackgroundTasks = None,
                     user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
    # Locked: a stage move, a reroute and the rounds it cancels must not race another save.
    row = db.query(HrCandidate).filter(HrCandidate.id == cid).with_for_update().first()
    if not row:
        raise HTTPException(404, "Candidate not found")
    scope = hr.hr_scope(user, db)
    _cand_in_scope(row, scope)
    if scope is not None and body.company is not None and body.company.strip() not in scope:
        raise HTTPException(403, "You can't move a candidate to a company outside your People access")
    if row.stage in OFFER_LOCKED and any(
            getattr(body, k) is not None and getattr(body, k).strip() != (getattr(row, k) or "")
            for k in _LOCKED_DETAILS):
        raise HTTPException(409, "Once the offer is out only the email can change. Move them back to "
                                 "Decision to change the rest.")
    now = datetime.now(timezone.utc).isoformat()
    created_employee = None
    decision_task = None

    old_stage = row.stage
    if body.stage is not None and body.stage != row.stage:
        if body.stage not in _STAGES:
            raise HTTPException(400, f"stage must be one of {_STAGES}")
        skip_to = bool(body.skip_to)
        # Skipping and hiring by hand are HR's (Neil, 12/16/2026: "override, override,
        # skip, and she gets added in" - HR++ only).
        if (skip_to or body.stage == "hired") and not hr._may_skip(db, user, row.company):
            raise HTTPException(403, "Only HR can skip steps or mark someone hired by hand.")
        if skip_to and (row.stage == "hired" or body.stage not in SKIP_TO_STAGES):
            raise HTTPException(409, "Skip To moves them to Applied, Screening, Interview or Decision - "
                                     "make the offer with Make Offer, and mark them hired with Mark Hired By Hand.")
        # Skip Interview (Neil, Oct 22: "it could be the interview has already
        # happened") - straight to Decision from before Interview, on purpose only.
        # Skip To Decision from before Interview is the same thing.
        skip = bool(body.skip_interview) or (skip_to and body.stage == "decision" and row.stage in ("applied", "screening"))
        if skip and not (body.stage == "decision" and row.stage in ("applied", "screening")):
            raise HTTPException(409, "Only a candidate who has not reached Interview can skip it.")
        if not (skip or skip_to) and body.stage not in _STAGE_MOVES.get(row.stage, set()):
            raise HTTPException(409, _STAGE_HINTS.get(body.stage)
                                or f"A candidate in {row.stage} can't move to {body.stage}.")
        if row.stage == "offer" and body.stage != "hired" or body.stage == "rejected":
            # A hiring packet still out would hire them the moment they sign -
            # never under a candidate moved back or rejected.
            import hr_life_events as hle
            if hle.active_hire_event(db, row.id):
                raise HTTPException(409, "Their offer letter or hiring packet is still open - void it first "
                                         "(on its card), then move them.")
        if body.stage == "hired":
            # A signature would hire them a second time.
            import hr_life_events as hle
            if hle.active_hire_event(db, row.id):
                raise HTTPException(409, "Their offer letter or hiring packet is still open - void it first "
                                         "(on its card), then mark them hired.")
            if not (body.stage_note or "").strip():
                raise HTTPException(400, "Say why they are marked hired by hand.")
            if (body.worker_type or "").strip().lower() not in ("employee", "contractor"):
                raise HTTPException(400, "Choose whether they are hired as an Employee or a Contractor - "
                                         "it decides their folder in Egnyte.")
        import hiring_decision
        if body.stage == "decision":
            note = (body.stage_note or "").strip()
            if skip:
                note = "Interview skipped" + (f" - {note}" if note else "")
                row.interview_skipped_by = user["email"]
                import hiring_screening
                hiring_screening.close(db, row)      # nothing left to screen before an interview
            # The "Decide on" task for the interviewers and the department head.
            decision_task = hiring_decision.enter(db, row, user["email"], note)
        else:
            if body.stage in ("applied", "screening", "interview"):
                row.interview_skipped_by = ""        # back before the interview: it is owed again
            db.add(HrStageEvent(id=str(uuid.uuid4()), candidate_id=row.id, from_stage=row.stage,
                                to_stage=body.stage, note=(body.stage_note or "").strip(),
                                by_email=user["email"], created_at=now))
            row.stage = body.stage
            hiring_decision.close(db, row)           # left Decision - nothing left to decide
            if body.stage in ("applied", "screening") and old_stage not in ("applied", "screening"):
                import hiring_screening
                hiring_screening.reopen(db, row, user["email"])       # owed again, unless someone did it
        if body.stage in ("rejected", "hired"):
            import hiring_screening
            hiring_screening.close(db, row)          # nothing left to screen
            # ...nor to interview: a round still live, or a bell missed, is done too.
            import bell_settle
            from routers.hr_interviews import INTERVIEW_ASK
            bell_settle.settle(db, ref_id=row.id, types=("custom_alert",), title_prefixes=(INTERVIEW_ASK,))
        if body.stage == "rejected":
            row.rejected_at = now
        elif row.rejected_at or row.inactive_at:
            row.rejected_at, row.inactive_at = "", ""     # reopened: back on the board
        # Hired -> the candidate becomes an employee master record (onboarding).
        # Before any invite is withdrawn: this may refuse (they are in People
        # already), and a Teams cancellation cannot be taken back.
        if body.stage == "hired" and not row.employee_id:
            created_employee = create_employee_from_candidate(db, row, user["email"],
                                                              worker_type=(body.worker_type or "").strip().lower())
        if body.stage in ("rejected", "applied", "screening", "hired"):
            # Rejected, hired by hand, or back before the interview: the rounds still
            # booked are withdrawn (the Teams invite too) - nobody turns up to a dead interview.
            from models import HrInterview
            from routers.hr_interviews import _cancel_round
            why = {"rejected": "Candidate rejected", "hired": "Marked hired"}.get(
                body.stage, f"Moved back to {_STAGE_WORDS[body.stage]}")
            for iv in (db.query(HrInterview).filter(HrInterview.candidate_id == row.id,
                                                     HrInterview.status == "scheduled").all()):
                _cancel_round(db, iv, row, user["email"], f"Interview canceled - {why}")
            row.interview_at = ""
        workflows.emit(db, "candidate.stage_changed", subject=row, actor=user["email"],
                       changes={"stage": (old_stage, row.stage)}, extra={"note": (body.stage_note or "").strip()})

        # One notification per stage move, to the candidate's owner (unless
        # they made the move themselves) - mirrors the items.py convention
        if row.created_by and row.created_by.lower() != user["email"].lower():
            cand_name = f"{row.first_name} {row.last_name}".strip()
            _hr_notify(db, row.created_by,
                       f"Candidate {('Hired' if body.stage == 'hired' else ('Rejected' if body.stage == 'rejected' else 'Moved'))}: {cand_name}",
                       f"{cand_name} ({row.role_title or row.department or 'candidate'}) is now in {body.stage.replace('_', ' ')}."
                       + (f"\nNote: {body.stage_note.strip()}" if (body.stage_note or '').strip() else ''),
                       ref_id=row.id, requested_by=user["email"],
                       action=hiring_bell_action(db, row.created_by, row))
        # The company's HR contact hears of every move to Offer (Neil, 12/09/2026) -
        # once: not again when they are the owner just told above.
        if body.stage == "offer":
            import hr_life_events as hle
            told = (row.created_by or "").lower() if (row.created_by or "").lower() != user["email"].lower() else ""
            hle.tell_hr_offer(db, row, user["email"], "without an offer letter", told=told)

    # Interview scheduling: record + notify the candidate owner (the daily
    # reminder job pings again on the day itself).
    if body.interview_at is not None and body.interview_at != (row.interview_at or ""):
        row.interview_at = body.interview_at.strip()
        if row.interview_at and row.created_by:
            cand_name = f"{row.first_name} {row.last_name}".strip()
            try:
                _iv = datetime.fromisoformat(row.interview_at)
                pretty = f"{_iv.strftime('%a')}, {_iv.strftime('%m/%d/%Y')} at {_iv.strftime('%I:%M %p').lstrip('0')}"
            except ValueError:
                pretty = row.interview_at
            _hr_notify(db, row.created_by, f"Interview Scheduled - {cand_name}",
                       f"{cand_name} ({row.role_title or 'candidate'}) is booked for {pretty}.",
                       ref_id=row.id, requested_by=user["email"],
                       action=hiring_bell_action(db, row.created_by, row))

    if body.email is not None:
        body.email = _check_candidate_email(body.email)
        if body.email and body.email != (row.email or "").lower():
            # The packet out for signature follows the corrected address.
            import hr_life_events as hle
            hle.reroute_hire_packet(db, row, body.email, user["email"])
    if body.first_name is not None and not body.first_name.strip():
        raise HTTPException(400, "First name can't be empty.")
    if body.expected_interview_on is not None:
        row.expected_interview_on = _check_date(body.expected_interview_on, "Expected interview date")
        import hiring_screening
        hiring_screening.follow_interview(db, row)
    if body.inactive is not None:
        if body.inactive and row.stage != "rejected":
            raise HTTPException(409, "Only a rejected candidate can be removed from the board.")
        row.inactive_at = now if body.inactive else ""
    if body.role_id is not None:
        rid = body.role_id.strip()
        if rid:
            role = _job_role_for(db, rid, (body.company if body.company is not None else row.company) or "")
            body.role_title, body.department = role.name, (role.department or body.department or row.department)
        row.role_id = rid
    if body.opening_id is not None and body.opening_id.strip() != (row.opening_id or "") or (
            body.opening_id and body.company is not None and body.company.strip() != (row.company or "")):
        op = _opening_for(db, body.opening_id, (body.company if body.company is not None else row.company) or "")
        row.opening_id = op.id if op is not None else ""
    elif body.company is not None and body.company.strip() != (row.company or "") and (row.opening_id or ""):
        row.opening_id = ""                          # another company: not that company's opening any more
    changed = []
    for key in ("first_name", "last_name", "email", "phone", "role_title",
                "department", "expected_start", "source", "company", "notes"):
        value = getattr(body, key)
        if value is not None:
            value = value.strip().lower() if key == "email" else (value if key == "notes" else value.strip())
            if key == "phone":
                value = standard_phone(value, hr._phone_country(db, "", body.company if body.company is not None
                                                             else row.company))
            if key in _DETAIL_WORDS and value != (getattr(row, key) or ""):
                changed.append((key, getattr(row, key) or "", value))
            setattr(row, key, value)
    if changed:
        db.add(HrStageEvent(id=str(uuid.uuid4()), candidate_id=row.id, from_stage=row.stage, to_stage=row.stage,
                            note=_details_changed(db, changed), by_email=user["email"], created_at=now, kind="edit"))
    row.updated_at = now
    db.commit()
    db.refresh(row)
    # A role, department or company changed in Decision: the open "Decide on"
    # task follows whoever makes the final call now (Neil, 12/08/2026).
    if decision_task is None and any(getattr(body, k) is not None for k in ("role_id", "department", "company")):
        import hiring_decision
        if hiring_decision.follow(db, row, user["email"]):
            db.commit()
            db.refresh(row)
    if decision_task is not None and background is not None:
        from task_notify import notify_task_event
        background.add_task(notify_task_event, decision_task.id, "assigned", user["email"])
    out = _ser_candidate(row)
    out["canSkip"] = hr._may_skip(db, user, row.company)
    if created_employee:
        db.refresh(created_employee)
        out["createdEmployee"] = hr._pay_view(hr._serialize(created_employee, db=db), user, db)
    return out


class HiredAsIn(BaseModel):
    employee_id: str


@router.post("/candidates/{cid}/hired-as")
def candidate_hired_as(cid: str, body: HiredAsIn, user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
    """The candidate is already in People: close their card as Hired onto that
    record (hiring_in_people). HR for the company only, like Mark Hired By
    Hand, and only for the person who has the candidate's email."""
    import hiring_in_people
    import hr_life_events as hle
    row = db.query(HrCandidate).filter(HrCandidate.id == cid).with_for_update().first()
    if row is None:
        raise HTTPException(404, "Candidate not found")
    scope = hr.hr_scope(user, db)
    _cand_in_scope(row, scope)
    if not hr._may_skip(db, user, row.company):
        raise HTTPException(403, "Only HR can mark someone hired.")
    if row.stage not in hiring_in_people.OPEN_STAGES:
        raise HTTPException(409, f"They are already {_STAGE_WORDS.get(row.stage, row.stage)}.")
    emp = hiring_in_people.people_for(db, [row], scope).get(row.id)
    if emp is None or emp.id != body.employee_id:
        raise HTTPException(409, "That person's email no longer matches this candidate - reload and check.")
    if hle.active_hire_event(db, row.id):
        raise HTTPException(409, "Their offer letter or hiring packet is still open - void it first "
                                 "(on its card), then mark them hired.")
    hiring_in_people.mark_hired(db, row, emp, user["email"])
    db.commit()
    db.refresh(row)
    out = _ser_candidate(row)
    out["canSkip"], out["inPeople"] = hr._may_skip(db, user, row.company), None
    return out


@router.delete("/candidates/{cid}")
def delete_candidate(cid: str, user: dict = Depends(hr.require_hr_delete), db: Session = Depends(get_db)):
    row = _cand_in_scope(db.query(HrCandidate).filter(HrCandidate.id == cid).with_for_update().first(), hr.hr_scope(user, db))
    if row is None:
        raise HTTPException(404, "Candidate not found")
    import hr_life_events as hle
    if hle.active_hire_event(db, cid):
        raise HTTPException(409, "Their offer letter or hiring packet is still open - void it first (on its card).")
    # Nobody owes a move on a candidate who is gone: the hiring team's asks
    # about them are settled (kept in the bell, never deleted).
    import bell_settle
    import hiring_decision
    import hiring_screening
    from routers.hr_interviews import INTERVIEW_ASK
    bell_settle.settle(db, ref_id=cid, types=("custom_alert",),
                       title_prefixes=(hiring_screening.SCREEN_ASK, hiring_decision.DECIDE_ASK,
                                       hiring_decision.FINAL_CALL, INTERVIEW_ASK))
    hiring_screening.close(db, row)
    hiring_decision.close(db, row)
    from models import HrInterview
    from routers.hr_interviews import _cancel_round
    for iv in db.query(HrInterview).filter(HrInterview.candidate_id == cid, HrInterview.status == "scheduled").all():
        _cancel_round(db, iv, row, user["email"], "Interview canceled - Candidate deleted")
    db.flush()
    db.query(HrStageEvent).filter(HrStageEvent.candidate_id == cid).delete()
    db.query(HrCandidate).filter(HrCandidate.id == cid).delete()
    db.commit()
    return {"ok": True}


_RESUME_TYPES = (".pdf", ".doc", ".docx")


@router.post("/candidates/{cid}/resume")
def upload_resume(cid: str, file: UploadFile = File(...),
                  user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
    """Resume - private hr-docs bucket, path on the record. Same storage
    helpers as Nexus Sign, so it also works on a local backend without
    Supabase (files under Generated File/). The upload is a blocking HTTP
    call and so are the queries around it, so this is a plain `def`: FastAPI
    runs it in its threadpool - never on the event loop (CLAUDE.md)."""
    from routers import esign as _es
    row = db.query(HrCandidate).filter(HrCandidate.id == cid).first()
    if not row:
        raise HTTPException(404, "Candidate not found")
    _cand_in_scope(row, hr.hr_scope(user, db))
    name = file.filename or "resume.pdf"
    if not name.lower().endswith(_RESUME_TYPES):
        raise HTTPException(400, "Resumes can be PDF or Word files.")
    data = file.file.read()
    if not data:
        raise HTTPException(400, "That file is empty.")
    if len(data) > hr._MAX_DOC_BYTES:
        raise HTTPException(400, "File too large (max 15 MB)")
    safe = re.sub(r"[^a-zA-Z0-9._-]", "_", name)
    path = f"candidates/{cid}/{uuid.uuid4()}-{safe}"
    up = _es._storage_put(hr._DOC_BUCKET, path, data,
                          file.content_type or "application/octet-stream")
    if not up.is_success:
        raise HTTPException(424, f"Storage upload failed: {up.text[:200]}")
    row.resume_url = path
    row.updated_at = datetime.now(timezone.utc).isoformat()
    # The screeners read it from their task (Oct 15).
    if (row.screen_task_id or "").strip():
        import hiring_screening
        try:
            hiring_screening.attach_resume(db, row, name, data, file.content_type or "", user["email"])
        except Exception as e:   # noqa: BLE001 - the resume is saved either way
            print(f"[hiring] resume not attached to the screening task for {row.id}: {type(e).__name__}: {e}")
    db.commit()
    return _ser_candidate(row)


@router.get("/candidates/{cid}/resume-url")
def candidate_resume_url(cid: str, user: dict = Depends(hr.require_hr_read), db: Session = Depends(get_db)):
    from routers import esign as _es
    row = db.query(HrCandidate).filter(HrCandidate.id == cid).first()
    if not row or not row.resume_url:
        raise HTTPException(404, "No resume on file")
    _cand_in_scope(row, hr.hr_scope(user, db))
    # Legacy rows may hold a full external URL rather than a storage path.
    if row.resume_url.startswith("http"):
        return {"url": row.resume_url, "expiresIn": 0}
    got = _es._storage_signed_url(hr._DOC_BUCKET, row.resume_url, 300)
    if not got.is_success:
        raise HTTPException(424, "Could not open the resume - try uploading it again.")
    return got.json()
