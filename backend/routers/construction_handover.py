"""Construction - extra work, change orders and closeout: the routes (Neil,
11/03/2026, plan https://claude.ai/artifact/B5jm924fPPQ85AEDjBoSHr, phase 3).
The rules live in construction_changes.py and construction_closeout.py; the
reach is routers/construction.py's (`_project` / `_may_log` / `_may_review`
/ `_may_see_cost` - another company's job is a 404).

  The crew (_may_log)        writes and gets field tickets signed on the phone,
                             adds closeout records
  A job reviewer             prices change orders and sends them, closes the
  (_may_review)              job out, sends the owner's sign-off
  An internal approver       approves or sends back a change order named to them
  Money (_may_see_cost)      only reviewers see amounts and the contract value;
                             crew see their field tickets (quantities only)
  An outside guest who is    gets the published weekly reports only (Neil,
  only an executive          12/29/2026): nothing here (_may_read_field)

Every phone write takes the Idempotency-Key (idempotency.py - the ONE
mechanism; a field ticket also takes a phone-made id as its record id).
"""
from __future__ import annotations

import re
import uuid
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

import construction_change_limit as change_limit
import construction_changes as cc
import construction_closeout as cx
import construction_company
import construction_money
import models
from auth import get_current_user
from database import get_db
from idempotency import Idem, idempotency
from routers import construction as _cx
from routers.construction import (_EMAIL, _emit, _log_activity, _may_log, _may_read, _may_review,
                                  _may_see_cost, _me, _project)
from services import construction_storage as storage

router = APIRouter(prefix="/construction", tags=["Construction"],
                   dependencies=[Depends(get_current_user)])

_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{7,63}$")


REPORTS_ONLY = "You receive this job's published weekly reports."


def _reader(db: Session, user: dict, p, words: str = "You do not have access to this job.", status: int = 403) -> None:
    """May the caller read this job's field records (changes, closeout)?
    routers/construction._may_read_field, read at call time so this file
    loads whether or not that rule is in yet: an executive who is an outside
    guest gets the published weekly reports only (Neil, 12/29/2026)."""
    if not _may_read(db, user, p):
        raise HTTPException(status, words)
    field = getattr(_cx, "_may_read_field", None)
    if field is not None and not field(db, user, p):
        raise HTTPException(403, REPORTS_ONLY)


def _names(db: Session, emails) -> dict:
    return construction_company.people_names(db, {(e or "").lower() for e in emails if e})


def _urls_ok(urls, project_id: str, what: str) -> list:
    if urls in (None, ""):
        return []
    if not isinstance(urls, list) or len(urls) > 30:
        raise HTTPException(422, f"{what} must be a list of at most 30 links.")
    out = []
    for u in urls:
        u = str(u or "").strip()
        if not u:
            continue
        bad = storage.check_media(url=u, storage_path="", thumbnail_url="", project_id=project_id)
        if bad:
            raise HTTPException(422, bad)
        out.append(u)
    return out


def _one_url(u: str, project_id: str) -> str:
    return (_urls_ok([u], project_id, "The file") or [""])[0] if (u or "").strip() else ""


def _day_ok(v, words: str) -> None:
    """A real calendar day, not only its shape (12/27/2026)."""
    from construction_field import is_day
    if not is_day(v):
        raise HTTPException(422, words)


def _tdict(db: Session, user: dict, p, t) -> dict:
    """A field ticket for this reader, as the Changes tab lists it: each
    person's hours for a job reviewer, else the crew's one total (review M4;
    Sign answered any crew member with everyone's hours)."""
    return cc.ticket_to_dict(t, full_labor=_may_review(db, user, p))


def _replayed(idem: Idem, db, user):
    return idem.replay(db, user)


def _finish(idem: Idem, db, user, out, status=200):
    db.flush()
    idem.remember(db, user, out, status)
    lost = idem.commit(db, user)
    return lost if lost is not None else out


# ── The Changes tab ──────────────────────────────────────────────────────────

@router.get("/projects/{job_id}/changes")
def job_changes(job_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Field tickets (everyone on the job) and change orders with the money
    (job reviewers - the contract value's own rule)."""
    p = _project(db, job_id, user)
    _reader(db, user, p)
    T, C = models.ConstructionFieldTicket, models.ConstructionChangeOrder
    tickets = db.query(T).filter(T.project_id == p.id, T.deleted_at == "").order_by(T.created_at.desc()).all()
    money = _may_see_cost(db, user, p)
    cos = db.query(C).filter(C.project_id == p.id, C.deleted_at == "").order_by(C.created_at.desc()).all() if money else []
    names = _names(db, [t.created_by for t in tickets] + [c.created_by for c in cos] + [c.approver_email for c in cos])
    full = _may_review(db, user, p)
    limit = change_limit.limit_for(db, p.company_id or "") if money else 0
    may_be_named = [e for e in change_limit.approvers(db, p) if e != _me(user)] if money and full else []
    approver_names = _names(db, may_be_named) if may_be_named else {}
    # A ticket whose change order was voided or declined before that freed it
    # (12/27/2026) reads as signed: it can be priced again.
    held = [t.change_order_id for t in tickets if t.status == "priced" and t.change_order_id]
    live = ({i for (i,) in db.query(C.id).filter(C.id.in_(held), C.deleted_at == "", C.status.notin_(cc.DEAD)).all()}
            if held else set())

    def _t(t):
        d = cc.ticket_to_dict(t, names, full_labor=full)
        return {**d, "status": "signed", "changeOrderId": ""} if d["status"] == "priced" and t.change_order_id not in live else d
    return {
        # Each person's hours only for a job reviewer (review M4): the crew
        # sees one total line - the hours-only rule of the labor tab.
        "fieldTickets": [_t(t) for t in tickets],
        "changeOrders": [{**cc.co_to_dict(c, names), "overLimit": change_limit.over(c.amount, limit)} for c in cos],
        # The company's change order limit (12/29/2026) and who may be named to
        # approve one - for the people who price them.
        "limit": limit, "approvers": [{"email": e, "name": approver_names.get(e, "") or e} for e in may_be_named],
        # The same sums Money reads (12/29/2026): `pending` is waiting on an
        # approver or out for signature, a draft is `draft`; `contractValue` is
        # the client's contract as it stands, the signed changes it does not
        # hold yet on top.
        "totals": cc.totals(cos) if money else None,
        "contractValue": construction_money.contract_of(
            p, [r for r in (construction_money.change_row(c) for c in cos) if r is not None]) if money else None,
        # Who a change order can be WITH besides the client: the job's live commitments.
        "commitments": [{"id": c.id, "number": c.number or "", "vendorName": c.vendor_name or c.vendor_id or "",
                         "title": c.title or "", "costCode": c.cost_code or "", "amount": round(float(c.amount or 0), 2),
                         "status": c.status or "active"}
                        for c in construction_money.job_commitments(db, p.id)] if money else [],
        "targetFinishOn": p.target_finish_on or "",
        "canWrite": _may_log(db, user, p), "canPrice": money and _may_review(db, user, p),
        "today": construction_company.local_today(db, p).isoformat(),
        "reasons": [{"key": k, "label": cc.REASON_LABEL[k]} for k in cc.REASONS],
    }


@router.get("/projects/{job_id}/field-tickets/labor")
def field_ticket_labor(job_id: str, date: str = "", user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    p = _project(db, job_id, user)
    if not _may_log(db, user, p):
        raise HTTPException(403, "You are not on this job.")
    day = (date or "").strip()[:10] or construction_company.local_today(db, p).isoformat()
    _day_ok(day, "date must be a full date (YYYY-MM-DD)")
    return cc.ticket_labor(db, user, p, day, full=_may_review(db, user, p))


class TicketBody(BaseModel):
    id: Optional[str] = None
    work_date: Optional[str] = None
    description: Optional[str] = None
    labor: Optional[list] = None
    labor_from_punches: Optional[bool] = None
    materials: Optional[list] = None
    photo_urls: Optional[list] = None
    customer_name: Optional[str] = None
    customer_email: Optional[str] = None
    signature_url: Optional[str] = None
    signed_name: Optional[str] = None


def _apply_ticket(db, user, p, t, data: dict) -> None:
    if data.get("work_date") is not None:
        if data["work_date"]:
            _day_ok(data["work_date"], "The work date must be a full date.")
        t.work_date = data["work_date"] or t.work_date
    if data.get("description") is not None:
        t.description = data["description"].strip()[:4000]
    try:
        if data.get("labor") is not None:
            t.labor = cc.clean_labor(data["labor"])
            t.labor_hours = round(sum(x["hours"] for x in t.labor), 2)
        if data.get("materials") is not None:
            t.materials = cc.clean_materials(data["materials"])
    except ValueError as e:
        raise HTTPException(422, str(e))
    if data.get("labor_from_punches") is not None:
        t.labor_from_punches = bool(data["labor_from_punches"])
        if t.labor_from_punches and data.get("labor") is None:
            got = cc.ticket_labor(db, user, p, t.work_date, full=_may_review(db, user, p))
            t.labor, t.labor_hours = got["lines"], got["total"]
    if data.get("photo_urls") is not None:
        t.photo_urls = _urls_ok(data["photo_urls"], p.id, "Photos")
    if data.get("customer_name") is not None:
        t.customer_name = " ".join(data["customer_name"].split())[:120]
    if data.get("customer_email") is not None:
        em = data["customer_email"].strip().lower()
        if em and not _EMAIL.match(em):
            raise HTTPException(422, f"{em!r} is not an email address")
        t.customer_email = em


def _sign_ticket(p, t, signature_url: str, signed_name: str) -> None:
    url = _one_url(signature_url, p.id)
    name = " ".join((signed_name or t.customer_name or "").split())[:120]
    if not url:
        raise HTTPException(422, "The customer's signature is missing - have them sign again.")
    if not name:
        raise HTTPException(422, "Type the name of the person signing.")
    t.signature_url, t.signed_name, t.signed_at, t.status = url, name, cc.now(), "signed"
    if not t.customer_name:
        t.customer_name = name


@router.post("/projects/{job_id}/field-tickets", status_code=201)
def create_field_ticket(job_id: str, body: TicketBody, user: dict = Depends(get_current_user),
                        db: Session = Depends(get_db), idem: Idem = Depends(idempotency)):
    """A time and material ticket. Written with no signal on the phone, the
    signature and all, it lands here once (the outbox's key; the phone-made id)."""
    hit = _replayed(idem, db, user)
    if hit is not None:
        return hit
    p = _project(db, job_id, user)
    if not _may_log(db, user, p):
        raise HTTPException(403, "You are not on this job.")
    T = models.ConstructionFieldTicket
    tid = (body.id or "").strip()
    if tid:
        if not _ID.match(tid):
            raise HTTPException(422, "A field ticket id is 8 to 64 letters, digits, '.', '_', ':' or '-'.")
        was = db.get(T, tid)
        if was is not None:
            if was.project_id != p.id or (was.created_by or "").lower() != _me(user):
                raise HTTPException(409, "That field ticket id is taken.")
            return _tdict(db, user, p, was)
    data = body.model_dump(exclude_unset=True)
    if not (data.get("description") or "").strip():
        raise HTTPException(422, "Say what extra work was done.")
    t = T(id=tid or str(uuid.uuid4()), project_id=p.id, number=cc.next_number(db, T, p.id, "FT"),
          work_date=construction_company.local_today(db, p).isoformat(), status="open", created_by=_me(user),
          created_at=cc.now(), modified_at=cc.now(), deleted_at="", labor=[], materials=[], photo_urls=[])
    _apply_ticket(db, user, p, t, data)
    if data.get("signature_url"):
        _sign_ticket(p, t, data["signature_url"], data.get("signed_name") or "")
    db.add(t)
    _log_activity(db, project_id=p.id, entity_kind="field_ticket", entity_id=t.id, type="created",
                  actor_email=_me(user), detail=f"wrote field ticket {t.number}" + (" (signed)" if t.status == "signed" else ""))
    return _finish(idem, db, user, _tdict(db, user, p, t), 201)


def _ticket(db, ticket_id: str, user):
    t = cc.find_ticket(db, ticket_id)
    if t is None:
        raise HTTPException(404, "Field ticket not found")
    p = _project(db, t.project_id, user)
    _reader(db, user, p, "Field ticket not found", 404)
    return t, p


@router.patch("/field-tickets/{ticket_id}")
def update_field_ticket(ticket_id: str, body: TicketBody, user: dict = Depends(get_current_user),
                        db: Session = Depends(get_db), idem: Idem = Depends(idempotency)):
    hit = _replayed(idem, db, user)
    if hit is not None:
        return hit
    t, p = _ticket(db, ticket_id, user)
    if (t.created_by or "").lower() != _me(user) and not _may_review(db, user, p):
        raise HTTPException(403, "Only its writer or a job manager can change this field ticket.")
    if t.status != "open":
        raise HTTPException(409, "A signed field ticket is the customer's record and cannot be changed.")
    _apply_ticket(db, user, p, t, body.model_dump(exclude_unset=True))
    t.modified_at = cc.now()
    return _finish(idem, db, user, _tdict(db, user, p, t))


class SignBody(BaseModel):
    signature_url: str
    signed_name: Optional[str] = ""
    customer_name: Optional[str] = None
    customer_email: Optional[str] = None


@router.post("/field-tickets/{ticket_id}/sign")
def sign_field_ticket(ticket_id: str, body: SignBody, user: dict = Depends(get_current_user),
                      db: Session = Depends(get_db), idem: Idem = Depends(idempotency)):
    """The customer or owner signs on the phone (Nexus Sign's signature pad)."""
    hit = _replayed(idem, db, user)
    if hit is not None:
        return hit
    t, p = _ticket(db, ticket_id, user)
    if not _may_log(db, user, p):
        raise HTTPException(403, "You are not on this job.")
    if t.status == "signed":
        return _tdict(db, user, p, t)
    if t.status != "open":
        raise HTTPException(409, "This field ticket can no longer be signed.")
    _apply_ticket(db, user, p, t, {k: v for k, v in body.model_dump(exclude_unset=True).items()
                                   if k in ("customer_name", "customer_email")})
    _sign_ticket(p, t, body.signature_url, body.signed_name or "")
    t.modified_at = cc.now()
    _log_activity(db, project_id=p.id, entity_kind="field_ticket", entity_id=t.id, type="signed",
                  actor_email=_me(user), detail=f"{t.signed_name} signed field ticket {t.number}")
    _emit(db, "field_ticket.signed", t, user, extra={"job_id": p.id})
    return _finish(idem, db, user, _tdict(db, user, p, t))


@router.post("/field-tickets/{ticket_id}/void")
def void_field_ticket(ticket_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    t, p = _ticket(db, ticket_id, user)
    if (t.created_by or "").lower() != _me(user) and not _may_review(db, user, p):
        raise HTTPException(403, "Only its writer or a job manager can void this field ticket.")
    if t.status == "signed" and not _may_review(db, user, p):
        raise HTTPException(403, "The customer signed this one - only a job manager can void it.")
    if t.status == "priced" and cc.held_by(db, t) is not None:
        raise HTTPException(409, "This field ticket is on a change order - void the change order instead.")
    t.status, t.modified_at = "void", cc.now()
    _log_activity(db, project_id=p.id, entity_kind="field_ticket", entity_id=t.id, type="voided",
                  actor_email=_me(user), detail=f"voided field ticket {t.number}")
    db.commit()
    return _tdict(db, user, p, t)


# ── Change orders ────────────────────────────────────────────────────────────

class COBody(BaseModel):
    id: Optional[str] = None
    field_ticket_id: Optional[str] = None
    rfi_id: Optional[str] = None
    commitment_id: Optional[str] = None      # one WITH A SUB (12/29/2026): no signer, approved inside
    cost_code: Optional[str] = None          # the budget line it is carried on ('' = "Approved Changes")
    title: Optional[str] = None
    reason: Optional[str] = None
    description: Optional[str] = None
    amount: Optional[float] = None
    schedule_impact_days: Optional[int] = None
    approver_email: Optional[str] = None
    signer_name: Optional[str] = None
    signer_email: Optional[str] = None


def _pricer(db, user, p):
    if not (_may_review(db, user, p) and _may_see_cost(db, user, p)):
        raise HTTPException(403, "Only a job manager can price a change order.")


def _apply_co(db, user, p, c, data: dict) -> None:
    import math
    if data.get("title") is not None:
        c.title = data["title"].strip()[:200]
    if data.get("reason") is not None:
        if data["reason"] not in cc.REASONS:
            raise HTTPException(422, "Pick the reason for the change.")
        c.reason = data["reason"]
    if data.get("description") is not None:
        c.description = data["description"].strip()[:6000]
    if data.get("amount") is not None:
        a = float(data["amount"])
        if math.isnan(a) or abs(a) > 1e10:
            raise HTTPException(422, "The amount must be a number.")
        c.amount = round(a, 2)
    if data.get("cost_code") is not None:
        from routers.construction_money import _cost_code
        c.cost_code = _cost_code(data["cost_code"])
    if data.get("schedule_impact_days") is not None:
        d = int(data["schedule_impact_days"])
        if abs(d) > 3650:
            raise HTTPException(422, "Schedule impact is at most 3650 days.")
        c.schedule_impact_days = d
    if data.get("approver_email") is not None:
        em = data["approver_email"].strip().lower()
        if em:
            if em == _me(user):
                raise HTTPException(422, "The approver must be someone else.")
            # A Super Administrator works in one company and may approve in any
            # (12/29/2026): offered on the list, so taken from it.
            if em not in change_limit.approvers(db, p):
                from routers.construction import _check_people
                _check_people(db, user, [em])
            # Review M2: the approver reads the amount, so they must be a job
            # reviewer who may see the contract value.
            if not cc.may_approve(db, em, p):
                raise HTTPException(422, "The approver must be a manager of this job who can see its money.")
        # Review M3: once an approver was asked, the pricer cannot take them off.
        if not em and (c.approver_email or "") and _approval_asked(db, c):
            raise HTTPException(409, "This change order already went to its approver - it needs their approval.")
        c.approver_email = em
    if data.get("signer_name") is not None:
        c.signer_name = " ".join(data["signer_name"].split())[:120]
    if data.get("signer_email") is not None:
        em = data["signer_email"].strip().lower()
        if em and not _EMAIL.match(em):
            raise HTTPException(422, f"{em!r} is not an email address")
        c.signer_email = em


@router.post("/projects/{job_id}/change-orders", status_code=201)
def create_change_order(job_id: str, body: COBody, user: dict = Depends(get_current_user),
                        db: Session = Depends(get_db), idem: Idem = Depends(idempotency)):
    """A Draft change order - from a signed field ticket or an answered RFI
    (prefilled from it) or blank. With `commitment_id` it is one WITH A SUB
    (Neil, 12/29/2026): against that commitment, with no signer."""
    hit = _replayed(idem, db, user)
    if hit is not None:
        return hit
    p = _project(db, job_id, user)
    _pricer(db, user, p)
    C = models.ConstructionChangeOrder
    cid = (body.id or "").strip()
    if cid and db.get(C, cid) is not None:
        was = db.get(C, cid)
        if was.project_id != p.id:
            raise HTTPException(409, "That change order id is taken.")
        return cc.co_to_dict(was)
    c = C(id=cid or str(uuid.uuid4()), project_id=p.id, number=cc.next_number(db, C, p.id, "CO"), status="draft",
          reason="owner_request", amount=0.0, schedule_impact_days=0, created_by=_me(user), created_at=cc.now(),
          modified_at=cc.now(), deleted_at="")
    t = None
    if body.field_ticket_id:
        t = cc.find_ticket(db, body.field_ticket_id)
        if t is None or t.project_id != p.id:
            raise HTTPException(422, "Pick a field ticket from this job.")
        if t.status != "signed" and not (t.status == "priced" and cc.held_by(db, t) is None):
            raise HTTPException(409, "Only a signed field ticket can be priced." if t.status == "open"
                                else "That field ticket is already on a change order.")
        c.field_ticket_id = t.id
        c.title = (t.description or "").split("\n")[0][:120] or f"Extra work on {t.work_date}"
        c.description = t.description or ""
        c.signer_name, c.signer_email = t.customer_name or t.signed_name or "", t.customer_email or ""
    if body.rfi_id and t is None:
        _from_rfi(db, p, c, body.rfi_id)
    sub = None
    if (body.commitment_id or "").strip():
        sub = cc.commitment_for(db, p, body.commitment_id.strip())
        c.commitment_id, c.vendor_name = sub.id, sub.vendor_name or sub.vendor_id or ""
        c.cost_code = sub.cost_code or ""        # carried on the commitment's own budget line unless another is picked
        c.signer_name, c.signer_email = "", ""   # nobody outside signs one with a sub
    # Round Three (11/11/2026): who signs defaults to the job's client contact.
    elif not (c.signer_name or "").strip() and not (c.signer_email or "").strip():
        c.signer_name = getattr(p, "client_contact_name", "") or ""
        c.signer_email = getattr(p, "client_contact_email", "") or ""
    data = body.model_dump(exclude_unset=True)
    if sub is not None:
        data.pop("signer_name", None)
        data.pop("signer_email", None)
    _apply_co(db, user, p, c, data)
    if not (c.title or "").strip():
        raise HTTPException(422, "Give the change order a title.")
    db.add(c)
    if t is not None:
        t.status, t.change_order_id, t.modified_at = "priced", c.id, cc.now()
    cc._activity(db, p, c, "created", _me(user), f"wrote change order {c.number}")
    return _finish(idem, db, user, cc.co_to_dict(c), 201)


def _from_rfi(db, p, c, rfi_id: str) -> None:
    """Prefill a draft from an answered RFI (Round Three, 11/11/2026): its
    number and subject as the title, the question and answer as the
    description, its cost and schedule impact as the amount and days. ONE
    live change order per RFI - a second is refused while one is not void or
    declined."""
    R, C = models.ConstructionRfi, models.ConstructionChangeOrder
    r = db.query(R).filter(R.id == rfi_id, R.deleted_at == "").first()
    if r is None or r.project_id != p.id:
        raise HTTPException(422, "Pick an RFI from this job.")
    if (r.status or "open") not in ("answered", "closed"):
        raise HTTPException(409, "Only an answered RFI can become a change order.")
    was = (db.query(C).filter(C.rfi_id == r.id, C.deleted_at == "", C.status.notin_(cc.DEAD)).first())
    if was is not None:
        raise HTTPException(409, f"This RFI is already on change order {was.number}.")
    c.rfi_id = r.id
    c.reason = "design"
    c.title = " ".join(x for x in ((r.number or "").strip(), (r.subject or "").strip()) if x)[:200]
    c.description = "\n\n".join(x for x in (
        f"Question: {r.question.strip()}" if (r.question or "").strip() else "",
        f"Answer: {r.answer.strip()}" if (r.answer or "").strip() else "") if x)[:6000]
    c.amount = round(float(r.cost_impact or 0), 2)
    c.schedule_impact_days = int(r.schedule_impact_days or 0)


def _co(db, co_id: str, user):
    """The change order, read under its row lock (12/27/2026: a Send Back and
    an Approve at once each decided on what the other had not saved), and its
    job. One a server left mid-send is put right first."""
    C = models.ConstructionChangeOrder

    def read():
        return db.query(C).filter(C.id == co_id).with_for_update().populate_existing().first()
    c = read()
    if c is None or c.deleted_at:
        raise HTTPException(404, "Change order not found")
    p = _project(db, c.project_id, user)
    if c.status == "sending" and cc.is_stale(c.modified_at):
        cc.unstick(db, c)
        c = read()
    return c, p


@router.patch("/change-orders/{co_id}")
def update_change_order(co_id: str, body: COBody, user: dict = Depends(get_current_user),
                        db: Session = Depends(get_db), idem: Idem = Depends(idempotency)):
    hit = _replayed(idem, db, user)
    if hit is not None:
        return hit
    c, p = _co(db, co_id, user)
    _pricer(db, user, p)
    if c.status != "draft":
        raise HTTPException(409, "Only a draft change order can be changed.")
    data = body.model_dump(exclude_unset=True)
    data.pop("field_ticket_id", None)
    data.pop("rfi_id", None)
    data.pop("commitment_id", None)          # who it is with is set when it is written
    if cc.kind_of(c) == "sub":
        data.pop("signer_name", None)
        data.pop("signer_email", None)
    _apply_co(db, user, p, c, data)
    # Review M3: a changed draft is not what anyone approved.
    c.approved_by, c.approved_at = "", ""
    c.modified_at = cc.now()
    return _finish(idem, db, user, cc.co_to_dict(c))


def _approval_asked(db, c) -> bool:
    A = models.ConstructionActivity
    return db.query(A.id).filter(A.entity_kind == "change_order", A.entity_id == c.id,
                                 A.type == "approval_asked").first() is not None


def _claim_co(db, c, frm: str, to: str, **values) -> None:
    """Move a change order on only if it is still `frm` - one conditional
    UPDATE (review M6): two Send / Approve taps never make two envelopes."""
    C = models.ConstructionChangeOrder
    n = (db.query(C).filter(C.id == c.id, C.status == frm)
         .update({"status": to, "modified_at": cc.now(), **values}, synchronize_session=False))
    if n != 1:
        db.rollback()
        raise HTTPException(409, "This change order changed a moment ago - reload it.")
    db.commit()
    db.refresh(c)


def _ready_to_send(db, p, c) -> None:
    if cc.kind_of(c) == "sub":
        if not c.approver_email:
            raise HTTPException(422, "A change order with a sub is not sent to anyone. Approve it, or name someone to approve it.")
    elif not (c.signer_name or "").strip() or not _EMAIL.match((c.signer_email or "").strip()):
        raise HTTPException(422, "Name the owner or client who signs it, with their email.")
    if not (c.title or "").strip():
        raise HTTPException(422, "Give the change order a title.")
    if c.approver_email and not c.approved_at and not cc.may_approve(db, c.approver_email, p):
        raise HTTPException(422, "Its approver can no longer approve it. Edit it and pick someone else.")
    # Over the company's limit (Neil, 12/29/2026): never out without a second person.
    if not c.approved_at:
        no = change_limit.refusal(db, p, c)
        if no:
            raise HTTPException(422, no)


def _send(db, user, p, c, back: str, **undo) -> models.ConstructionChangeOrder:
    """One envelope for a change order claimed as "sending". Whatever goes
    wrong it never stays there (12/27/2026: a storage timeout is not a
    RuntimeError, and left it with no way on): Sent when the envelope did get
    out, else back to `back` with the reason."""
    cid = c.id
    try:
        cc.send_for_signature(db, user, p, c)
    except Exception as e:   # noqa: BLE001 - every failure puts it back
        db.rollback()
        c = db.query(models.ConstructionChangeOrder).filter_by(id=cid).populate_existing().one()
        if c.status == "sending":
            rid = cc.live_envelope(db, cc.LINK_KIND, cid)
            if rid:
                _claim_co(db, c, "sending", "sent", esign_request_id=rid, sent_at=cc.now())
                return c
            _claim_co(db, c, "sending", back, **undo)
        print(f"[construction-changes] send {cid}: {type(e).__name__}: {e}")
        if isinstance(e, HTTPException):
            raise
        raise HTTPException(502, str(e) if isinstance(e, RuntimeError)
                            else "Nexus Sign did not answer just now - nothing was sent. Try again in a minute.")
    return db.get(models.ConstructionChangeOrder, cid)


@router.post("/change-orders/{co_id}/send")
def send_change_order(co_id: str, body: COBody = None, user: dict = Depends(get_current_user),
                      db: Session = Depends(get_db), idem: Idem = Depends(idempotency)):
    """Draft -> Awaiting Approval (an internal approver is named and has not
    approved) or -> Sent (one Nexus Sign envelope to the owner or client).
    One with a sub only ever goes to its approver: nobody outside signs it."""
    hit = _replayed(idem, db, user)
    if hit is not None:
        return hit
    c, p = _co(db, co_id, user)
    _pricer(db, user, p)
    if c.status not in ("draft",):
        raise HTTPException(409, f"This change order is already {c.status.replace('_', ' ')}.")
    if body is not None and cc.kind_of(c) != "sub":
        data = {k: v for k, v in body.model_dump(exclude_unset=True).items() if k in ("signer_name", "signer_email")}
        _apply_co(db, user, p, c, data)
    _ready_to_send(db, p, c)
    if c.approver_email and not c.approved_at:
        db.flush()
        _claim_co(db, c, "draft", "awaiting_approval")
        cc.ask_approval(db, p, c)
        cc._activity(db, p, c, "approval_asked", _me(user), f"asked {c.approver_email} to approve {c.number}")
        _emit(db, "change_order.approval_asked", c, user, extra={"job_id": p.id})
        return _finish(idem, db, user, cc.co_to_dict(c))
    db.flush()
    _claim_co(db, c, "draft", "sending")
    c = _send(db, user, p, c, "draft")
    _emit(db, "change_order.sent", c, user, extra={"job_id": p.id})
    return _finish(idem, db, user, cc.co_to_dict(c))


class DecideBody(BaseModel):
    note: Optional[str] = ""


@router.post("/change-orders/{co_id}/approve")
def approve_change_order(co_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db),
                         idem: Idem = Depends(idempotency)):
    """The named internal approver approves. One with the client then goes to
    the owner or client for signature. One with a sub (Neil, 12/29/2026) is
    done: its commitment rises by the amount, once - approved by its named
    approver (from Draft or once asked), or, when nobody was named, by a job
    manager who may see its cost, from Draft."""
    hit = _replayed(idem, db, user)
    if hit is not None:
        return hit
    c, p = _co(db, co_id, user)
    if cc.kind_of(c) == "sub":
        return _finish(idem, db, user, _approve_sub(db, user, p, c))
    if (c.approver_email or "").lower() != _me(user):
        raise HTTPException(403, "This change order is waiting on someone else.")
    if c.status != "awaiting_approval":
        raise HTTPException(409, "This change order is not waiting for approval.")
    if not _may_review(db, user, p) or not _may_see_cost(db, user, p):
        raise HTTPException(403, "Only a manager of this job who can see its money can approve it.")
    _claim_co(db, c, "awaiting_approval", "sending", approved_by=_me(user), approved_at=cc.now())
    c = _send(db, user, p, c, "awaiting_approval", approved_by="", approved_at="")
    # Said once it is true (12/27/2026): the envelope is out.
    cc._bell(db, p, c, c.approver_email, "Change Order Approved",
             f"You approved {c.number} {c.title} on {p.name}. It went to {c.signer_name} for signature.", done=True, quiet=True)
    cc._activity(db, p, c, "approved", _me(user), f"approved {c.number}")
    _emit(db, "change_order.approved", c, user, extra={"job_id": p.id})
    return _finish(idem, db, user, cc.co_to_dict(c))


def _approve_sub(db, user, p, c) -> dict:
    """Approve a change order with a sub, under its row lock (_co): the
    commitment rises once, in the same transaction as the status."""
    me = _me(user)
    if not _may_review(db, user, p) or not _may_see_cost(db, user, p):
        raise HTTPException(403, "Only a manager of this job who can see its money can approve it.")
    if c.approver_email and c.approver_email.lower() != me:
        raise HTTPException(403, "This change order is waiting on someone else.")
    # The named approver approves it as a draft too (they may open it before
    # anyone pressed Send); with nobody named it is approved from Draft.
    if c.status not in (("draft", "awaiting_approval") if c.approver_email else ("draft",)):
        raise HTTPException(409, "This change order is not waiting for approval.")
    if not (c.title or "").strip():
        raise HTTPException(422, "Give the change order a title.")
    no = change_limit.refusal(db, p, c)
    if no:
        raise HTTPException(422, no)
    c.status, c.approved_by, c.approved_at, c.modified_at = "approved", me, cc.now(), cc.now()
    cc.apply_sub(db, p, c, me)
    if c.approver_email:
        cc._bell(db, p, c, c.approver_email, "Change Order Approved",
                 f"You approved {c.number} {c.title} on {p.name}.", done=True, quiet=True)
    cc._activity(db, p, c, "approved", me, f"approved {c.number}")
    for em in sorted({(c.created_by or "").lower(), *[(e or "").lower() for e in (p.manager_emails or [])]} - {"", me}):
        cc._bell(db, p, c, em, "Change Order Approved",
                 f"{c.number} {c.title} on {p.name} was approved: {cc.money(c.amount)} on {c.vendor_name or 'the sub'}'s commitment.",
                 done=True)
    _emit(db, "change_order.approved", c, user, extra={"job_id": p.id})
    return cc.co_to_dict(c)


@router.post("/change-orders/{co_id}/send-back")
def send_back_change_order(co_id: str, body: DecideBody, user: dict = Depends(get_current_user),
                           db: Session = Depends(get_db)):
    """The internal approver sends it back to Draft, with a note for its writer."""
    c, p = _co(db, co_id, user)
    if (c.approver_email or "").lower() != _me(user):
        raise HTTPException(403, "This change order is waiting on someone else.")
    if c.status != "awaiting_approval":
        raise HTTPException(409, "This change order is not waiting for approval.")
    note = (body.note or "").strip()[:500]
    if not note:
        raise HTTPException(422, "Say what should change before it is sent again.")
    c.status, c.decline_reason, c.declined_at, c.modified_at = "draft", note, "", cc.now()
    c.approved_by, c.approved_at = "", ""
    cc._bell(db, p, c, c.approver_email, "Change Order Sent Back", f"You sent {c.number} back: {note}", done=True, quiet=True)
    if c.created_by:
        cc._bell(db, p, c, c.created_by, "Change Order Sent Back",
                 f"{c.number} {c.title} on {p.name} was sent back: {note}")
    cc._activity(db, p, c, "sent_back", _me(user), f"sent {c.number} back: {note}")
    _emit(db, "change_order.sent_back", c, user, extra={"job_id": p.id, "note": note})
    db.commit()
    return cc.co_to_dict(c)


@router.post("/change-orders/{co_id}/void")
def void_change_order(co_id: str, body: DecideBody, user: dict = Depends(get_current_user),
                      db: Session = Depends(get_db)):
    """Void a change order that is not signed (its open envelope is voided
    too). A signed one is never voided - write a credit change order. One
    with a sub can be voided after it was approved: the amount comes back
    off its commitment."""
    c, p = _co(db, co_id, user)
    _pricer(db, user, p)
    if c.status == "approved" and cc.kind_of(c) == "sub":
        reason = (body.note or "").strip()[:300] or "voided by the job manager"
        cc.reverse_sub(db, p, c, _me(user), reason)
        c.status, c.modified_at = "void", cc.now()
        cc.free_ticket(db, c)
        cc._activity(db, p, c, "voided", _me(user), f"voided {c.number}: {reason}")
        db.commit()
        return cc.co_to_dict(c)
    if c.status == "signed":
        raise HTTPException(409, "A signed change order moved the contract - write a credit change order instead.")
    if c.status == "void":
        cc.free_ticket(db, c)          # one voided in Nexus Sign before that freed its ticket
        db.commit()
        return cc.co_to_dict(c)
    if c.status == "sending":
        raise HTTPException(409, "It is being sent for signature right now - try again in a minute.")
    reason = (body.note or "").strip()[:300] or "voided by the job manager"
    cc.void_envelope(db, c, _me(user), reason)
    c.status, c.modified_at = "void", cc.now()
    import construction_notify
    construction_notify.close_bells(db, ref_id=f"co:{c.id}", family=cc.CO_FAMILY, kind="change_order",
                                    title="Change Order Voided", body=f"{c.number} {c.title} on {p.name} was voided.")
    cc.free_ticket(db, c)              # the ticket can be priced again
    cc._activity(db, p, c, "voided", _me(user), f"voided {c.number}: {reason}")
    db.commit()
    return cc.co_to_dict(c)


@router.post("/change-orders/{co_id}/redraft")
def redraft_change_order(co_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """A declined change order back to Draft (12/27/2026): the owner said no,
    or the signing link ran out - change it and send it again, as a new
    envelope. Its field ticket or RFI comes back with it, unless another
    change order has it by now. An internal approver approves again."""
    c, p = _co(db, co_id, user)
    _pricer(db, user, p)
    if c.status != "declined":
        raise HTTPException(409, "Only a declined change order goes back to draft.")
    C = models.ConstructionChangeOrder
    if c.field_ticket_id:
        t = cc.find_ticket(db, c.field_ticket_id)
        other = cc.held_by(db, t) if t is not None and t.status == "priced" and t.change_order_id != c.id else None
        if other is not None:
            raise HTTPException(409, f"Its field ticket is on change order {other.number} now. Void that one first.")
        if t is None or t.status not in ("signed", "priced"):
            raise HTTPException(409, "Its field ticket was voided, so write a new change order instead.")
        t.status, t.change_order_id, t.modified_at = "priced", c.id, cc.now()
    if c.rfi_id:
        other = db.query(C).filter(C.rfi_id == c.rfi_id, C.id != c.id, C.deleted_at == "", C.status.notin_(cc.DEAD)).first()
        if other is not None:
            raise HTTPException(409, f"Its RFI is on change order {other.number} now. Void that one first.")
    c.status, c.modified_at, c.approved_by, c.approved_at = "draft", cc.now(), "", ""
    cc._activity(db, p, c, "redrafted", _me(user), f"put {c.number} back to draft")
    db.commit()
    return cc.co_to_dict(c)


# ── Closeout ─────────────────────────────────────────────────────────────────

@router.get("/projects/{job_id}/closeout")
def job_closeout(job_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    import property_links
    p = _project(db, job_id, user)
    _reader(db, user, p)
    R = models.ConstructionCloseoutRecord
    recs = db.query(R).filter(R.project_id == p.id, R.deleted_at == "").order_by(R.created_at).all()
    prop = db.get(models.PropertyAsset, p.property_id) if p.property_id else None
    asset_write = False
    if prop is not None:
        try:
            from routers import property_assets as pa
            pa.require_asset_write(user=user, db=db)
            asset_write = True
        except HTTPException:
            asset_write = False
    # Start a Preventive Schedule (Round Two, Tickets - 12/04/2026): the
    # property's own schedule form, for whoever keeps its maintenance
    # (property_tickets._require_manage - the asset manager, Asset Management
    # editors, administrators). Its occurrences file tickets by the daily scan.
    can_schedule = False
    if prop is not None:
        try:
            from routers import property_assets as pa
            from routers import property_tickets as ptk
            pa.require_asset_read(user=user, db=db)
            ptk._require_manage(db, user, prop.id)
            can_schedule = True
        except HTTPException:
            can_schedule = False
    # The permits this property already has that the job does not carry (12/27/2026):
    # offered on the Permits tab, so nobody types in a permit Nexus already knows.
    import construction_permits
    elsewhere = (construction_permits.not_on_job((prop.payload or {}).get("permits") or [], recs)
                 if prop is not None and property_links.viewable(prop, user) else [])
    items = {}
    ids = [r.item_id for r in recs if r.item_id]
    if ids:
        items = {i.id: i.name for i in db.query(models.Item).filter(models.Item.id.in_(ids)).all()}
    # The follow-up task made for a record (Make a Task), with its title and
    # whether it is done - read from Tasks, never copied onto the record.
    tids = [(r.written or {}).get("followTask", {}).get("id") for r in recs]
    tids = [t for t in tids if t]
    tasks = ({t.id: {"id": t.id, "title": t.title or "", "completed": bool(t.completed)}
              for t in db.query(models.Task).filter(models.Task.id.in_(tids), models.Task.deleted_at == "").all()}
             if tids else {})
    sids = [(r.written or {}).get("schedule", {}).get("id") for r in recs]
    sids = [x for x in sids if x]
    M = models.PropertyMaintenanceService
    import maintenance_services
    schedules = ({s.id: {"id": s.id, "subject": (s.template or {}).get("subject") or "", "active": bool(s.active),
                         "label": maintenance_services.schedule_label(s)}
                  for s in db.query(M).filter(M.id.in_(sids)).all()} if sids else {})
    today = construction_company.local_today(db, p).isoformat()
    state = cx.state_of(p)                       # a job that is not Complete is not closed out
    signoff = cx.signoff_of(p, today) if state.get("signoff") else {}
    return {
        "checklist": cx.checklist(db, p),
        # What is still open, in words, above Close Out (12/29/2026) - it still closes on the hold.
        "open": cx.open_items(db, p, recs, signoff),
        "records": [{**cx.record_to_dict(r), "itemName": items.get(r.item_id, ""),
                     "followTask": tasks.get((r.written or {}).get("followTask", {}).get("id") or ""),
                     "schedule": schedules.get((r.written or {}).get("schedule", {}).get("id") or "")} for r in recs],
        "propertyPermits": elsewhere,
        "canSchedule": can_schedule,
        "taskProjectId": getattr(p, "task_project_id", "") or "",
        "closeout": {**state, **({"signoff": signoff or None} if state.get("signoff") else {})},
        "property": ({"id": prop.id, "name": property_links.display_name(prop), "canWrite": asset_write}
                     if prop is not None and property_links.viewable(prop, user) else None),
        "canAdd": _may_log(db, user, p), "canClose": _may_review(db, user, p),
        "kinds": list(cx.KINDS),
    }


class RecordBody(BaseModel):
    id: Optional[str] = None
    kind: Optional[str] = None
    title: Optional[str] = None
    item_id: Optional[str] = None
    serial: Optional[str] = None
    vendor: Optional[str] = None
    start_on: Optional[str] = None
    end_on: Optional[str] = None
    ahj: Optional[str] = None
    number: Optional[str] = None
    result: Optional[str] = None
    date_on: Optional[str] = None
    due_on: Optional[str] = None      # an inspection's scheduled day (Round Two)
    category: Optional[str] = None
    doc_url: Optional[str] = None
    doc_name: Optional[str] = None
    notes: Optional[str] = None


def _apply_record(db, user, p, r, data: dict) -> None:
    for k in ("start_on", "end_on", "date_on", "due_on"):
        if data.get(k):
            _day_ok(data[k], "Dates must be full dates.")
    if data.get("result") is not None and data["result"] not in cx.RESULTS:
        raise HTTPException(422, "The result is Passed, Failed, Partial or Pending.")
    if data.get("category") is not None and data["category"] and data["category"] not in cx.DOC_CATEGORIES:
        raise HTTPException(422, "Pick the document's category.")
    if data.get("item_id"):
        import auth
        it = db.get(models.Item, data["item_id"])
        # An item of the caller's own companies (the Items wall).
        if it is None or (it.deleted_at or "") or not auth.company_ok(it.company_id or "", auth.company_scope(user, db)):
            raise HTTPException(422, "Pick an item from Items.")
    if data.get("doc_url") is not None:
        data["doc_url"] = _one_url(data["doc_url"], p.id)
    limits = {"title": 200, "serial": 80, "vendor": 200, "ahj": 200, "number": 80, "doc_name": 200, "notes": 2000}
    for k, v in data.items():
        if k in ("id", "kind") or v is None:
            continue
        setattr(r, k, v.strip()[:limits[k]] if k in limits and isinstance(v, str) else v)


@router.post("/projects/{job_id}/closeout/records", status_code=201)
def add_closeout_record(job_id: str, body: RecordBody, user: dict = Depends(get_current_user),
                        db: Session = Depends(get_db), idem: Idem = Depends(idempotency)):
    hit = _replayed(idem, db, user)
    if hit is not None:
        return hit
    p = _project(db, job_id, user)
    if not _may_log(db, user, p):
        raise HTTPException(403, "You are not on this job.")
    if body.kind not in cx.KINDS:
        raise HTTPException(422, "A record is a warranty, permit, inspection or document.")
    if not (body.title or "").strip() and not (body.number or "").strip():
        raise HTTPException(422, "Say what it is.")
    if body.kind == "warranty" and not body.end_on:
        raise HTTPException(422, "A warranty needs its end date.")
    R = models.ConstructionCloseoutRecord
    rid = (body.id or "").strip()
    if body.kind == "permit" and not (rid and db.get(R, rid)):
        # One permit, one row (Neil, 12/27/2026: "it should say this already exists").
        import construction_permits
        why = construction_permits.already(db, user, p, body.number or "")
        if why:
            raise HTTPException(409, why)
    if rid:
        if not _ID.match(rid):
            raise HTTPException(422, "A record id is 8 to 64 letters, digits, '.', '_', ':' or '-'.")
        was = db.get(R, rid)
        if was is not None:
            if was.project_id != p.id:
                raise HTTPException(409, "That record id is taken.")
            return cx.record_to_dict(was)
    r = R(id=rid or str(uuid.uuid4()), project_id=p.id, kind=body.kind, written={}, created_by=_me(user),
          created_at=cx.now(), modified_at=cx.now(), deleted_at="")
    _apply_record(db, user, p, r, body.model_dump(exclude_unset=True))
    db.add(r)
    _log_activity(db, project_id=p.id, entity_kind="closeout", entity_id=r.id, type="created",
                  actor_email=_me(user), detail=f"added a {r.kind}: {(r.title or '').strip()[:120]}" if (r.title or "").strip() else f"added a {r.kind}")
    if r.kind in ("permit", "inspection"):   # one list, the property's (Round Two item 6, construction_permits.py)
        import construction_permits
        construction_permits.sync(db, user, p, r)
        r = db.get(models.ConstructionCloseoutRecord, r.id) or r
    return _finish(idem, db, user, cx.record_to_dict(r), 201)


def _record(db, rid, user):
    r = db.get(models.ConstructionCloseoutRecord, rid)
    if r is None or r.deleted_at:
        raise HTTPException(404, "Record not found")
    p = _project(db, r.project_id, user)
    if not _may_log(db, user, p):
        raise HTTPException(403, "You are not on this job.")
    return r, p


_DATE_LABELS = {"start_on": "Start", "end_on": "End / Expires", "date_on": "Issued / Inspected",
                "due_on": "Scheduled For"}


@router.patch("/closeout/records/{record_id}")
def update_closeout_record(record_id: str, body: RecordBody, user: dict = Depends(get_current_user),
                           db: Session = Depends(get_db)):
    r, p = _record(db, record_id, user)
    if (r.written or {}).get("asset"):
        raise HTTPException(409, "This record is already in Asset Management - change it there.")
    if r.kind == "permit" and body.number is not None:
        import construction_permits
        if construction_permits.number_key(body.number) != construction_permits.number_key(r.number):
            why = construction_permits.already(db, user, p, body.number, skip=r.id)
            if why:
                raise HTTPException(409, why)
    was = r.result or ""
    days = {k: getattr(r, k) or "" for k in _DATE_LABELS}
    _apply_record(db, user, p, r, body.model_dump(exclude_unset=True))
    if not (r.title or "").strip() and not (r.number or "").strip():
        raise HTTPException(422, "Say what it is.")
    # Edit (a permit extended, an inspection moved): each changed date goes on
    # the job's activity with before and after.
    moved = [f"{_DATE_LABELS[k]} {cx._us(v) if v else 'blank'} to {cx._us(getattr(r, k)) if getattr(r, k) else 'blank'}"
             for k, v in days.items() if (getattr(r, k) or "") != v]
    if moved:
        _log_activity(db, project_id=p.id, entity_kind="closeout", entity_id=r.id, type="edited",
                      actor_email=_me(user), detail=f"changed the {r.kind} {r.title or r.number}: " + "; ".join(moved))
    r.modified_at = cx.now()
    db.flush()
    if r.kind == "inspection":
        cx.settle_bells(db, r)
        if (r.result or "") == "failed" and was != "failed":
            cx.failed_bell(db, p, r, _me(user))
    elif r.kind == "permit":
        import construction_field   # renewed or finaled: its "Permits Expiring" bell has less to say
        construction_field.settle_permits(db, p)
    if r.kind in ("permit", "inspection"):
        import construction_permits
        construction_permits.sync(db, user, p, r)
        r = db.get(models.ConstructionCloseoutRecord, r.id) or r
    db.commit()
    return cx.record_to_dict(r)


class FollowTaskBody(BaseModel):
    task_id: str


@router.post("/closeout/records/{record_id}/follow-task")
def link_follow_task(record_id: str, body: FollowTaskBody, user: dict = Depends(get_current_user),
                     db: Session = Depends(get_db)):
    """A failed inspection, or a permit that failed or partly passed, is
    waiting on us (Neil, 12/04/2026, plan Round Two - Tasks): Make a Task
    opens New Task's one door in the job's own task project, and the task it
    made is kept on the record so the row says it and opens it. Offered,
    never automatic: nothing here makes a task."""
    r, p = _record(db, record_id, user)
    if r.kind not in ("permit", "inspection"):
        raise HTTPException(422, "Only a permit or an inspection takes a follow-up task here.")
    t = db.get(models.Task, (body.task_id or "").strip())
    tp = (getattr(p, "task_project_id", "") or "").strip()
    if t is None or (t.deleted_at or "") or not tp or (t.project_id or "") != tp:
        raise HTTPException(422, "Pick a task in this job's schedule.")
    w = dict(r.written or {})
    w["followTask"] = {"id": t.id, "at": cx.now(), "by": _me(user)}
    r.written = w
    r.modified_at = cx.now()
    _log_activity(db, project_id=p.id, entity_kind="closeout", entity_id=r.id, type="follow_task",
                  actor_email=_me(user), detail=f"made a task for the {r.kind}: {t.title or ''}".strip())
    db.commit()
    return cx.record_to_dict(r)


class ScheduleLinkBody(BaseModel):
    service_id: str


SCHEDULE_KINDS = ("warranty", "document")


@router.post("/closeout/records/{record_id}/schedule")
def link_schedule(record_id: str, body: ScheduleLinkBody, user: dict = Depends(get_current_user),
                  db: Session = Depends(get_db)):
    """A warranty or an as-built / O&M document handed over with upkeep that
    repeats (filters, a roof check, a gate operator's service): Start a
    Preventive Schedule opens the PROPERTY's own schedule form (Asset
    Management's, its own rule for who may) and the schedule it made is kept
    on the record so the row says it. Offered, never made by itself; its
    occurrences file tickets through the same daily scan as every schedule."""
    r, p = _record(db, record_id, user)
    if r.kind not in SCHEDULE_KINDS:
        raise HTTPException(422, "Only a warranty or a document takes a preventive schedule here.")
    s = db.get(models.PropertyMaintenanceService, (body.service_id or "").strip())
    if s is None or not p.property_id or (s.property_asset_id or "") != p.property_id:
        raise HTTPException(422, "Pick a schedule on this job's property.")
    w = dict(r.written or {})
    w["schedule"] = {"id": s.id, "at": cx.now(), "by": _me(user)}
    r.written = w
    r.modified_at = cx.now()
    _log_activity(db, project_id=p.id, entity_kind="closeout", entity_id=r.id, type="schedule_started",
                  actor_email=_me(user),
                  detail=f"started a preventive schedule for the {r.kind}: {(s.template or {}).get('subject') or ''}".strip())
    db.commit()
    return cx.record_to_dict(r)


@router.delete("/closeout/records/{record_id}", status_code=204)
def remove_closeout_record(record_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Take a record off the closeout (kept, marked removed). One already in
    Asset Management stays there - it is that module's row now."""
    r, p = _record(db, record_id, user)
    if (r.written or {}).get("asset"):
        raise HTTPException(409, "This record is already in Asset Management - it stays there.")
    r.deleted_at = cx.now()
    db.flush()
    if r.kind == "inspection":
        cx.settle_bells(db, r, gone=True)
    elif r.kind == "permit":
        import construction_field
        construction_field.settle_permits(db, p)
    if r.kind in ("permit", "inspection") and (r.written or {}).get("permitList", {}).get("id"):
        import construction_permits   # its row leaves the property too
        construction_permits.sync(db, user, p, r, remove=True)
    db.commit()


class CloseBody(BaseModel):
    write_back: bool = True


@router.post("/projects/{job_id}/closeout")
def close_out(job_id: str, body: CloseBody = None, user: dict = Depends(get_current_user),
              db: Session = Depends(get_db)):
    """Close Out: write the records to Asset Management and Items (as the
    caller, through their own APIs), mark the job Complete and keep who and
    when. Again on a closed job = try the records that did not land."""
    p = _project(db, job_id, user)
    if not _may_review(db, user, p):
        raise HTTPException(403, "Only a job manager can close a job out.")
    recs = cx.write_back(db, user, p) if (body is None or body.write_back) else []
    # Under the row's lock: two presses close it once, and the sign-off beside it stands.
    P = models.ConstructionProject
    p = db.query(P).filter(P.id == p.id).with_for_update().populate_existing().first()
    state = dict(p.closeout or {})
    was = p.status or "active"
    # Closed whenever the job is not Complete (12/29/2026): a job closed out,
    # reopened and worked on again is closed out again - it used to keep the
    # first date and stay Active.
    first = was != "complete" or not state.get("closedOutAt")
    if first:
        if state.get("closedOutAt") and was != "complete":
            state["lastClosedOut"] = {"at": state.get("closedOutAt"), "by": state.get("closedOutBy", "")}
        state.update({"closedOutAt": cx.now(), "closedOutBy": _me(user)})
        p.closeout = state
        p.status, p.modified_at = "complete", cx.now()
        p._nx_actor = _me(user)
        _log_activity(db, project_id=p.id, entity_kind="project", entity_id=p.id, type="closed_out",
                      actor_email=_me(user), detail=f"closed the job out ({len(recs)} record(s) handed over)")
        if was != "complete":
            _emit(db, "job.status_changed", p, user, changes={"status": (was, "complete")})
        _emit(db, "job.closed_out", p, user, extra={"records": len(recs)})
        import construction_property
        import construction_field
        db.flush()
        construction_field.settle_permits(db, p)      # a closed job's permits are nobody's morning bell
        construction_property.log_closed_out(db, p, _me(user), sum(   # rows this close out wrote, not ones already there
            1 for r in recs if (r.written or {}).get("asset") and not (r.written or {})["asset"].get("already")))
    db.commit()
    return {"closeout": dict(p.closeout or {}), "status": p.status,
            "records": [cx.record_to_dict(r) for r in recs]}


class SignoffBody(BaseModel):
    signer_name: str
    signer_email: str


@router.post("/projects/{job_id}/closeout/signoff")
def send_signoff(job_id: str, body: SignoffBody, user: dict = Depends(get_current_user), db: Session = Depends(get_db),
                 idem: Idem = Depends(idempotency)):
    """The owner's or client's sign-off on substantial completion, through
    Nexus Sign (one envelope; link_kind owner_signoff). Claimed before it is
    sent (cx.claim_signoff), so two presses make one envelope."""
    hit = _replayed(idem, db, user)
    if hit is not None:
        return hit
    p = _project(db, job_id, user)
    if not _may_review(db, user, p):
        raise HTTPException(403, "Only a job manager can send the sign-off.")
    name = " ".join((body.signer_name or "").split())[:120]
    em = (body.signer_email or "").strip().lower()
    if not name or not _EMAIL.match(em):
        raise HTTPException(422, "Name the owner or client who signs, with their email.")
    so, claim = cx.claim_signoff(db, p.id)
    if not claim:
        raise HTTPException(409, {"sent": "The sign-off was already sent.",
                                  "signed": "The owner already signed."}.get(
            so.get("status"), "The sign-off is being sent right now."))
    p = db.get(models.ConstructionProject, job_id)
    try:
        out = cx.send_signoff(db, user, p, name, em)
    except Exception as e:   # noqa: BLE001 - every failure hands the claim back
        db.rollback()
        rid = cc.live_envelope(db, cx.SIGNOFF_KIND, job_id)
        if rid:                                    # it did get out: this is the one
            out = cx.keep_signoff(db, user, job_id, rid, name, em)
        else:
            cx.release_signoff(db, job_id)
            print(f"[construction-closeout] sign-off {job_id}: {type(e).__name__}: {e}")
            if isinstance(e, HTTPException):
                raise
            raise HTTPException(502, str(e) if isinstance(e, RuntimeError)
                                else "Nexus Sign did not answer just now - nothing was sent. Try again in a minute.")
    return _finish(idem, db, user, {"signoff": out})


@router.post("/projects/{job_id}/closeout/signoff/void")
def void_signoff(job_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Take back a sign-off that is still out (a wrong address, a job not
    ready after all): a job manager voids it here, its Nexus Sign envelope
    with it, and it can be sent again. A signed one stands."""
    p = _project(db, job_id, user)
    if not _may_review(db, user, p):
        raise HTTPException(403, "Only a job manager can void the sign-off.")
    return {"signoff": cx.void_signoff(db, user, p.id)}


# ── The change order limit (Neil, 12/29/2026, construction_change_limit.py) ──

class LimitIn(BaseModel):
    amount: Optional[float] = 0          # 0 = no limit
    reset: bool = False                  # a company: drop its own and follow the default


def _limit_company(db: Session, user: dict, company: str) -> str:
    """Settings > Construction is an Administrator's; one limited to certain
    companies sets those, never the default everyone follows."""
    from auth import company_ok, company_scope
    from routers.construction import _level
    if _level(user) < 4:
        raise HTTPException(403, "Only an administrator can open the change order limit.")
    cid = (company or "").strip()
    if cid and db.get(models.HrEntity, cid) is None:
        raise HTTPException(404, "That company was not found.")
    scope = company_scope(user, db)
    if scope is not None and (not cid or not company_ok(cid, scope)):
        raise HTTPException(403, "The change order limit of that company is outside your access.")
    return cid


def _limit_out(db: Session, cid: str) -> dict:
    return {"amount": change_limit.limit_for(db, cid), "company": cid,
            "hasOverride": change_limit.scoped_settings.has_override(db, change_limit.SETTING_KEY, cid)}


@router.get("/change-order-limit")
def get_change_order_limit(company: str = "", user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    return _limit_out(db, _limit_company(db, user, company))


@router.put("/change-order-limit")
def save_change_order_limit(body: LimitIn, company: str = "", user: dict = Depends(get_current_user),
                            db: Session = Depends(get_db)):
    """The limit for every company (company '') or one company's own."""
    import math
    cid = _limit_company(db, user, company)
    if body.reset and cid:
        change_limit.scoped_settings.reset(db, change_limit.SETTING_KEY, cid)
    else:
        n = float(body.amount or 0)
        if not math.isfinite(n) or n < 0 or n > change_limit.MOST:
            raise HTTPException(422, "The limit is a dollar amount, or 0 for none.")
        change_limit.scoped_settings.save(db, change_limit.SETTING_KEY, cid, {"amount": round(n, 2)}, _me(user))
    db.commit()
    return _limit_out(db, cid)
