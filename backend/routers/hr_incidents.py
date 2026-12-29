"""Corrective Action API (Neil, 12/07/2026). Rules, access and the notice are
hr_incidents.py; this file is shapes and checks. A case the caller has no
part in answers 404. HR's review is never in a response to anyone but HR for
the employee's company."""
from typing import List, Optional

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import Response
from pydantic import BaseModel
from sqlalchemy.orm import Session

import hr_incidents as hi
import hr_incidents_catalog as cat
import models
from auth import get_current_user
from database import get_db

router = APIRouter(prefix="/hr-incidents", tags=["Corrective Action"], dependencies=[Depends(get_current_user)])


def _internal(user: dict) -> None:
    if user.get("external"):
        raise HTTPException(403, "Corrective Action is for Nexus staff")


def _locked(db: Session, iid: str) -> models.HrIncident:
    inc = db.query(models.HrIncident).filter(models.HrIncident.id == iid).with_for_update().first()
    if inc is None:
        raise HTTPException(404, "Incident not found")
    return inc


def _out(db: Session, user: dict, iid: str) -> dict:
    inc = db.get(models.HrIncident, iid)
    return hi.case_out(db, user, inc, hi.reach_or_404(db, user, inc))


def _client(request: Request) -> tuple:
    ip = (request.headers.get("x-forwarded-for") or (request.client.host if request.client else "") or "")
    return ip.split(",")[0].strip()[:64], (request.headers.get("user-agent") or "")[:300]


# ── Read ───────────────────────────────────────────────────────────────────

@router.get("/catalog")
def catalog(user: dict = Depends(get_current_user)):
    _internal(user)
    return cat.public()


@router.get("/people")
def people(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Who the caller may write a report about (HR's companies, their
    reporting line). Contractors come back with the reason they cannot."""
    _internal(user)
    return hi.people_for(db, user)


@router.get("")
def list_cases(person: str = "", user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _internal(user)
    import hr_access
    rows = hi.list_for(db, user, person=person.strip())
    return {"rows": rows, "hr": hr_access.hr_anywhere(db, user), "today": hi.today_for(db, "")}


@router.get("/suggest")
def suggest(employeeId: str, category: str = "", incidentDate: str = "", exclude: str = "",
            user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The earlier incidents in a category and the level Nexus suggests, for
    the manager's sheet while it is filled in."""
    _internal(user)
    return hi.suggestion(db, user, employeeId, category, incidentDate, exclude)


@router.get("/person/{eid}/summary")
def person_summary(eid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _internal(user)
    out = hi.person_summary(db, user, db.get(models.NexusEmployee, eid))
    if out is None:
        raise HTTPException(404, "Not found")
    return out


@router.get("/{iid}")
def get_case(iid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _internal(user)
    return _out(db, user, iid)


@router.get("/{iid}/notice.pdf")
def notice_pdf(iid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The notice to print or save - the paper copy, with lines for comments
    and a witness block for a refusal. HR, the manager line, the reporter and
    the issuer, once HR has decided on a notice."""
    _internal(user)
    inc = db.get(models.HrIncident, iid)
    r = hi.reach_or_404(db, user, inc)
    n = hi.notice_of(db, inc.id)
    rv = hi.review_of(db, inc.id)
    if n is None or rv is None or rv.decision not in cat.NOTICE_LEVELS or inc.status == "voided":
        raise HTTPException(409, "There is no notice for this case yet.")
    if not (r.deliver or r.hr):
        raise HTTPException(404, "Incident not found")
    pdf, _ = hi.notice_pdf(db, inc, n, for_sign=False)
    title = "Notice" if hi.is_contractor(db, inc) else "Corrective Action Notice"
    name = f"{title} {inc.case_no} {inc.employee_name}".replace('"', "").strip()
    return Response(content=pdf, media_type="application/pdf",
                    headers={"Content-Disposition": f'inline; filename="{name}.pdf"',
                             "Cache-Control": "no-store"})


# ── The report ─────────────────────────────────────────────────────────────

class EvidenceIn(BaseModel):
    id: Optional[str] = ""
    kind: Optional[str] = "observation"
    note: Optional[str] = ""
    reference: Optional[str] = ""
    witness: Optional[str] = ""
    fileUrl: Optional[str] = ""
    fileName: Optional[str] = ""


class ItemIn(BaseModel):
    code: str
    details: Optional[dict] = None


class DraftIn(BaseModel):
    employeeId: Optional[str] = None
    incidentDate: Optional[str] = None
    incidentTime: Optional[str] = None
    discoveredDate: Optional[str] = None
    discussedDate: Optional[str] = None
    items: Optional[List[ItemIn]] = None
    facts: Optional[str] = None
    employeeAsked: Optional[bool] = None
    employeeReason: Optional[str] = None
    screenAnswer: Optional[str] = None
    screenNote: Optional[str] = None
    level: Optional[str] = None
    levelReason: Optional[str] = None
    expectations: Optional[str] = None
    followUpDate: Optional[str] = None
    evidence: Optional[List[EvidenceIn]] = None
    source: Optional[str] = None
    sourceRef: Optional[str] = None


def _body(m: BaseModel) -> dict:
    d = m.model_dump(exclude_none=True) if hasattr(m, "model_dump") else m.dict(exclude_none=True)
    return d


@router.post("")
def create(body: DraftIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _internal(user)
    inc = hi.save_draft(db, user, None, _body(body))
    db.commit()
    return _out(db, user, inc.id)


@router.put("/{iid}")
def save(iid: str, body: DraftIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _internal(user)
    inc = _locked(db, iid)
    hi.reach_or_404(db, user, inc)
    hi.save_draft(db, user, inc, _body(body))
    db.commit()
    return _out(db, user, iid)


@router.post("/{iid}/submit")
def submit(iid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _internal(user)
    inc = _locked(db, iid)
    hi.reach_or_404(db, user, inc)
    res = hi.submit(db, user, inc)
    db.commit()
    return {**_out(db, user, iid), "result": res}


@router.post("/{iid}/reopen")
def reopen(iid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Back to a draft, before the notice is issued (the manager's own)."""
    _internal(user)
    inc = _locked(db, iid)
    hi.reopen(db, user, inc)
    db.commit()
    return _out(db, user, iid)


@router.post("/{iid}/evidence")
def add_evidence(iid: str, body: EvidenceIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _internal(user)
    inc = _locked(db, iid)
    hi.add_evidence(db, user, inc, _body(body))
    db.commit()
    return _out(db, user, iid)


# ── HR ─────────────────────────────────────────────────────────────────────

class ReviewIn(BaseModel):
    protected: Optional[List[str]] = None
    noneConfirmed: Optional[bool] = None
    sickBeyond: Optional[str] = None
    notes: Optional[str] = None
    employeeAsked: Optional[bool] = None
    discussedDate: Optional[str] = None
    employeeReason: Optional[str] = None


@router.put("/{iid}/review")
def save_review(iid: str, body: ReviewIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _internal(user)
    inc = _locked(db, iid)
    hi.save_review(db, user, inc, _body(body))
    db.commit()
    return _out(db, user, iid)


class NoteIn(BaseModel):
    note: Optional[str] = ""


@router.post("/{iid}/hold")
def put_on_hold(iid: str, body: NoteIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _internal(user)
    inc = _locked(db, iid)
    hi.hold(db, user, inc, body.note or "")
    db.commit()
    return _out(db, user, iid)


@router.post("/{iid}/release")
def release(iid: str, body: NoteIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _internal(user)
    inc = _locked(db, iid)
    hi.release(db, user, inc, body.note or "")
    db.commit()
    return _out(db, user, iid)


@router.post("/{iid}/send-back")
def send_back(iid: str, body: NoteIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _internal(user)
    inc = _locked(db, iid)
    hi.send_back(db, user, inc, body.note or "")
    db.commit()
    return {"ok": True, "status": "draft"}


class DecideIn(BaseModel):
    decision: str
    overrideReason: Optional[str] = ""
    rationale: Optional[str] = ""
    counts: Optional[bool] = None
    issuerEmail: Optional[str] = ""


@router.post("/{iid}/decide")
def decide(iid: str, body: DecideIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _internal(user)
    inc = _locked(db, iid)
    hi.decide(db, user, inc, _body(body))
    db.commit()
    return _out(db, user, iid)


class ApproveIn(BaseModel):
    ok: bool
    note: Optional[str] = ""


@router.post("/{iid}/approve")
def approve(iid: str, body: ApproveIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _internal(user)
    inc = _locked(db, iid)
    hi.approve(db, user, inc, body.ok, body.note or "")
    db.commit()
    return _out(db, user, iid)


class NoticeIn(BaseModel):
    summary: Optional[str] = None
    expectations: Optional[str] = None
    followUpDate: Optional[str] = None
    suspensionFrom: Optional[str] = None
    suspensionTo: Optional[str] = None
    issuerEmail: Optional[str] = None


@router.put("/{iid}/notice")
def save_notice(iid: str, body: NoticeIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _internal(user)
    inc = _locked(db, iid)
    hi.save_notice(db, user, inc, _body(body))
    db.commit()
    return _out(db, user, iid)


# ── Delivering the notice ──────────────────────────────────────────────────

class IssueIn(BaseModel):
    mode: str                       # sign | paper
    meetingDate: Optional[str] = ""


@router.post("/{iid}/issue")
def issue(iid: str, body: IssueIn, request: Request, user: dict = Depends(get_current_user),
          db: Session = Depends(get_db)):
    _internal(user)
    if user.get("acting_as"):
        raise HTTPException(403, "A notice is not issued while acting as someone else.")
    inc = _locked(db, iid)
    ip, ua = _client(request)
    res = hi.issue(db, user, inc, body.mode, body.meetingDate or "", ip=ip, user_agent=ua)
    db.commit()
    return {**_out(db, user, iid), "result": res}


class ResultIn(BaseModel):
    result: str                     # signed | refused
    on: Optional[str] = ""
    witness: Optional[str] = ""
    statement: Optional[str] = ""
    fileUrl: Optional[str] = ""
    fileName: Optional[str] = ""


@router.post("/{iid}/result")
def record_result(iid: str, body: ResultIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _internal(user)
    inc = _locked(db, iid)
    hi.record_result(db, user, inc, _body(body))
    db.commit()
    return _out(db, user, iid)


class CopyIn(BaseModel):
    url: str
    name: Optional[str] = ""


@router.post("/{iid}/copy")
def attach_copy(iid: str, body: CopyIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _internal(user)
    inc = _locked(db, iid)
    hi.attach_copy(db, user, inc, body.url, body.name or "")
    db.commit()
    return _out(db, user, iid)


class FollowUpIn(BaseModel):
    result: str                     # met | not_met
    note: Optional[str] = ""


@router.post("/{iid}/follow-up")
def follow_up(iid: str, body: FollowUpIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _internal(user)
    inc = _locked(db, iid)
    res = hi.follow_up(db, user, inc, body.result, body.note or "")
    db.commit()
    return {**_out(db, user, iid), "result": res}


@router.post("/{iid}/close")
def close(iid: str, body: NoteIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _internal(user)
    inc = _locked(db, iid)
    hi.close(db, user, inc, body.note or "")
    db.commit()
    return _out(db, user, iid)


class VoidIn(BaseModel):
    reason: Optional[str] = ""


@router.post("/{iid}/void")
def void(iid: str, body: VoidIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _internal(user)
    inc = _locked(db, iid)
    hi.void(db, user, inc, body.reason or "")
    db.commit()
    try:
        return _out(db, user, iid)
    except HTTPException:
        return {"ok": True, "status": "voided"}
