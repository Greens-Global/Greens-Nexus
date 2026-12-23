"""Documents We Need From Them and Edit My Details (12/22/2026) - the rules are
hire_documents.py and hr_life_events.py.

Settings > Hiring & Onboarding keeps the starting list per country; HR changes
one offer's list and opens what came in; the new hire uploads on their own
details link, and corrects their details from their signing link. The link's
token is the credential on every /hr/intake/public route, throttled per IP
like the signing links.
"""
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, File, HTTPException, Request, UploadFile
from pydantic import BaseModel
from sqlalchemy.orm import Session

import hire_documents as hd
import hr_life_events as hle
import hr_packet_docs as hpd
from auth import hr_scope, hr_team_limited, require_module_grant
from database import get_db
from models import AuditLog, HrHireFile, HrLifeEvent, HrSignRequest
from routers.hr import _has_comp, require_hr_read, require_hr_write
from routers.hr_life_events import IntakeIn, _event_in_scope, _locked_event
from services.sign_uploads import MAX_BYTES

router = APIRouter(prefix="/hr", tags=["hire-documents"])
_people_read = require_module_grant("hr", "viewer")
GONE = "This link is not valid - please contact HR."


# ── Settings > Hiring & Onboarding ───────────────────────────────────────────

def _can_edit(db: Session, user: dict) -> bool:
    from routers.hr_checklists import _is_hr_editor
    return _is_hr_editor(user, db) and hr_scope(user, db) is None


class ListsIn(BaseModel):
    lists: dict


@router.get("/documents-wanted")
def get_lists(user: dict = Depends(_people_read), db: Session = Depends(get_db)):
    return {"lists": hd.lists(db), "canEdit": _can_edit(db, user)}


@router.put("/documents-wanted")
def put_lists(body: ListsIn, user: dict = Depends(_people_read), db: Session = Depends(get_db)):
    if not _can_edit(db, user):
        raise HTTPException(403, "Only HR editors and administrators for every company change these lists")
    try:
        lists = hd.save_lists(db, body.lists, user["email"])
    except hd.DocumentsProblem as e:
        raise HTTPException(e.status, str(e))
    db.commit()
    return {"lists": lists, "canEdit": True}


# ── one hire, for HR ─────────────────────────────────────────────────────────

class WantedIn(BaseModel):
    rows: list


@router.put("/life-events/{eid}/wanted-docs")
def put_wanted(eid: str, body: WantedIn, user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    ev = _locked_event(db, eid, user)
    try:
        hd.set_wanted(db, ev, body.rows)
    except hd.DocumentsProblem as e:
        db.rollback()
        raise HTTPException(e.status, str(e))
    db.commit()
    return hle.ser_event(db, ev, show_pay=_has_comp(user, db))


@router.post("/life-events/{eid}/hire-files/retry")
def retry_filing(eid: str, user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    ev = _locked_event(db, eid, user)
    if not hd.queue(db, ev, retry=True):
        raise HTTPException(409, "Nothing is waiting to be filed.")
    db.commit()
    return hle.ser_event(db, ev, show_pay=_has_comp(user, db))


@router.get("/hire-files/{fid}/url")
def hire_file_url(fid: str, user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    """A five-minute link to one ID or bank paper - HR only, audited."""
    from routers import esign
    f = db.query(HrHireFile).filter(HrHireFile.id == fid).first()
    ev = db.query(HrLifeEvent).filter(HrLifeEvent.id == f.event_id).first() if f is not None else None
    if ev is None or not f.storage_path:
        raise HTTPException(404, "Document not found")
    _event_in_scope(db, ev, hr_scope(user, db), user)
    if hr_team_limited(user) or user.get("hiring_reach"):
        raise HTTPException(403, "Only HR opens a new hire's ID and bank documents")
    resp = esign._storage_signed_url(esign._DOC_BUCKET, f.storage_path)
    if not resp.is_success:
        raise HTTPException(502, "Could not open the document - try again in a minute.")
    db.add(AuditLog(timestamp=datetime.now(timezone.utc).isoformat(), user_email=user["email"],
                    user_role=user.get("role", ""), action="hire_document_opened",
                    resource_type="hr_hire_file", resource_id=f.id))
    db.commit()
    return {"url": resp.json()["url"]}


# ── the new hire's own page ──────────────────────────────────────────────────

def _open_event(db: Session, token: str, request: Request) -> HrLifeEvent:
    """The event behind a details link that still takes documents, row locked."""
    from routers.esign import _note_token_miss
    ev = hle.intake_by_token(db, token, lock=True)
    if ev is None:
        _note_token_miss(request)
        raise HTTPException(404, GONE)
    try:
        if not hle.intake_open(db, ev)["detailsSaved"]:
            raise hle.PacketError("Please save your details first.", 409)
    except hle.PacketError as e:
        db.rollback()
        raise HTTPException(e.status, str(e))
    return ev


def _change(db: Session, ev: HrLifeEvent, fn, *args) -> dict:
    try:
        fn(db, ev, *args)
    except hd.DocumentsProblem as e:
        db.rollback()
        raise HTTPException(e.status, str(e))
    return {"documents": hd.public_rows(db, ev)}


@router.post("/intake/public/{token}/files/{doc_id}")
def upload_document(token: str, doc_id: str, request: Request, file: UploadFile = File(...),
                    db: Session = Depends(get_db)):
    blob = file.file.read(MAX_BYTES + 1)
    return _change(db, _open_event(db, token, request), hd.upload, doc_id, file.filename or "", blob)


@router.delete("/intake/public/{token}/files/{doc_id}")
def remove_document(token: str, doc_id: str, request: Request, db: Session = Depends(get_db)):
    return _change(db, _open_event(db, token, request), hd.remove, doc_id)


@router.post("/intake/public/{token}/another/{doc_id}")
def show_another_document(token: str, doc_id: str, request: Request, db: Session = Depends(get_db)):
    return _change(db, _open_event(db, token, request), hd.show_another, doc_id)


@router.post("/intake/public/{token}/finish")
def finish(token: str, request: Request, db: Session = Depends(get_db)):
    ev = _open_event(db, token, request)
    try:
        hle.finish_intake(db, ev)
    except hle.PacketError as e:
        db.rollback()
        raise HTTPException(e.status, str(e))
    db.refresh(ev)
    return {"ok": True, "signUrl": hpd.subject_sign_link(db, ev)}


# ── Edit My Details, on the signing link ─────────────────────────────────────

NO_EDIT = "Your details can no longer be changed here - please contact HR."


@router.get("/intake/public/{token}/edit")
def edit_page(token: str, request: Request, db: Session = Depends(get_db)):
    from routers.esign import _check_expiry, _party_by_token
    req, party = _party_by_token(db, token, request)
    _check_expiry(db, req)
    ev = hle.signer_edit(db, req, party)
    if ev is None:
        raise HTTPException(409, NO_EDIT)
    return {**hle.intake_public(db, ev, editing=True), "signUrl": ""}


@router.post("/intake/public/{token}/edit")
def edit_save(token: str, body: IntakeIn, request: Request, db: Session = Depends(get_db)):
    from routers.esign import _check_expiry, _party_by_token
    req, party = _party_by_token(db, token, request)
    _check_expiry(db, req)
    # Locked in the order a signature takes them, then read again: a signature
    # that landed first wins.
    db.query(HrSignRequest).filter(HrSignRequest.id == req.id).with_for_update().first()
    db.query(HrLifeEvent).filter(HrLifeEvent.id == req.link_id).with_for_update().first()
    db.expire_all()
    ev = hle.signer_edit(db, req, party)
    if ev is None:
        db.rollback()
        raise HTTPException(409, NO_EDIT)
    try:
        hle.save_signer_edit(db, ev, req, body.values or {})
    except hle.PacketError as e:
        db.rollback()
        raise HTTPException(e.status, str(e))
    db.refresh(ev)
    return {"ok": True, "signUrl": hpd.subject_sign_link(db, ev)}
