import io
import uuid
from datetime import datetime
from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import StreamingResponse
from sqlalchemy.orm import Session
from pydantic import BaseModel
import models
from database import get_db
from auth import get_current_user, require_manager, require_administrator, require_level
from notify_company import notification_company

router = APIRouter(tags=["Requisitions & Hardware Assets"], dependencies=[Depends(get_current_user)])


def _ts():
    return datetime.utcnow().isoformat()


def _email_to_name(email: str) -> str:
    """Readable display name from an email local-part (auth tokens carry no name)."""
    local = (email or "").split("@", 1)[0]
    return " ".join(p.capitalize() for p in local.replace("_", ".").split(".") if p) or (email or "")


# Requisition lifecycle guard (target status → set of allowed predecessor statuses).
# Mirrors the _VALID_TRANSITIONS pattern in items.py / inventory_requests.py so a
# status can only advance along a legal edge; any other jump returns 409. This blocks
# reject-after-fulfilled, double-approve (which also double-fires notifications), and
# confirm/return of a never-allocated requisition.
_VALID_TRANSITIONS = {
    "manager_approved":  {"pending_manager"},
    "rejected":          {"pending_manager"},
    "ordered":           {"manager_approved"},
    "fulfilled":         {"manager_approved", "ordered"},
    "asset_allocated":   {"manager_approved"},
    "return_initiated":  {"asset_allocated"},
    "returned":          {"return_initiated"},
    "asset_lost":        {"asset_allocated", "return_initiated"},
}


def _check_transition(req, target: str):
    valid = _VALID_TRANSITIONS.get(target)
    if valid is not None and req.status not in valid:
        raise HTTPException(409, f"Cannot move a '{req.status}' requisition to '{target}'")


# ── Schemas ──────────────────────────────────────────────────────────────────

class RequisitionCreate(BaseModel):
    # NOTE: `id` and `status` are deliberately NOT accepted from the client - the
    # server generates the id and always starts the row at "pending_manager" so an
    # employee can't POST a pre-approved/fulfilled requisition and skip approval.
    employee_name: str
    employee_email: str = ""    # beneficiary - on-behalf requests tag THEIR email so it lands in their log
    employee_dept: str
    item: str
    quantity: int = 1
    reason: str = ""
    supervisor_name: str = ""
    approver_email: str = ""    # manager picked by the requester - only they get the notification
    # Optional: the construction job it is for (Neil, 11/03/2026, plan phase
    # 4) - a job the requester may read (construction_money.check_job_tag).
    job_id: str = ""
    # Optional (Neil, 12/05/2026, the integration pass): what it should cost,
    # who it would be bought from and the property it is for. models.Requisition.
    est_amount: str = ""
    vendor_name: str = ""
    vendor_id: str = ""
    property_asset_id: str = ""


# The names the browser sends (manager_name, by_name) are accepted and never
# read: who did it is the signed-in account (_actor_name).
class RequisitionApprove(BaseModel):
    manager_name: str = ""
    # Who will purchase & fulfill this - picked by the manager at approval
    # (mirrors the checkout allocator flow). Optional for backward compat.
    allocator_email: str = ""
    allocator_name:  str = ""


class RequisitionReject(BaseModel):
    manager_name: str = ""
    rejection_reason: str


class RequisitionOrder(BaseModel):
    by_name: str = ""
    note: str = ""           # vendor / expected arrival - shown to the requester


class RequisitionFulfill(BaseModel):
    by_name: str = ""
    note: str = ""
    item_id: str = ""        # items.id when the purchase was added to inventory


class RequisitionAllocate(BaseModel):
    asset_id: str
    supervisor_name: str
    expected_return_date: str = ""


class RequisitionReturn(BaseModel):
    initiated_by: str


class RequisitionConfirmReturn(BaseModel):
    supervisor_name: str
    condition: str = "Available"
    return_photo_name: str = ""
    return_photo_url: str = ""


class RequisitionMarkLost(BaseModel):
    supervisor_name: str
    notes: str = ""


class HardwareAssetCreate(BaseModel):
    id: str
    name: str
    category: str
    serial_number: str = ""
    assigned_to: str = "Unassigned"
    dept: str = ""
    location: str = ""
    status: str = "Available"
    purchased: str = ""
    warranty_end: str = ""


# ── Requisition Routes ────────────────────────────────────────────────────────



def _manager_of(db: Session, email: str) -> str:
    e = db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == (email or "").lower()).first()
    return ((e.manager_email if e else "") or "").strip().lower()


def _actor_name(db: Session, user: dict) -> str:
    e = db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == (user["email"] or "").lower()).first()
    name = f"{e.first_name or ''} {e.last_name or ''}".strip() if e else ""
    return name or _email_to_name(user["email"])


def _refuse_own_request(req, user: dict) -> None:
    """Nobody decides a purchase they asked for or sent in, a principal's
    included (as on reimbursements), nor through Act As."""
    theirs = {(req.employee_email or "").lower(), (req.submitted_by_email or "").lower()} - {""}
    if theirs & {(user.get(k) or "").lower() for k in ("email", "real_email")}:
        raise HTTPException(403, "You can't decide your own purchase request - another manager does.")


@router.get("/requisitions")
def list_requisitions(
    user: dict = Depends(get_current_user),
    db:   Session = Depends(get_db),
):
    # Managers and above see all requisitions; employees/supervisors see only their own
    q = db.query(models.Requisition).order_by(models.Requisition.created_at.desc())
    if user["level"] < 3:
        q = q.filter(
            (models.Requisition.employee_email == user["email"]) |
            (models.Requisition.submitted_by_email == user["email"]) |  # on-behalf: the submitter can track it too
            # The person a manager picked to purchase & fulfill it (a supervisor
            # can be one) - _require_fulfiller already lets them act on it, and
            # Workday > Purchase Requests lists it for them (Oct 22 2026).
            (models.Requisition.allocator_email == user["email"]) |
            (models.Requisition.employee_email == "")  # legacy rows without email
        )

    reqs = q.all()
    # Company wall: once armed, only requisitions in the caller's companies
    # (Global Admin sees all; untagged/legacy -> Global-Admin-only). Off = unchanged.
    import auth
    _scope = auth.company_scope(user, db)
    if _scope is not None:
        reqs = [r for r in reqs if auth.company_ok(getattr(r, "company_id", ""), _scope)]
    kept = []
    for r in reqs:
        # For legacy rows (no email), restrict by name match as fallback
        if user["level"] < 3 and not r.employee_email:
            name_part = user["email"].split("@")[0].lower()
            if name_part not in r.employee_name.lower():
                continue
        kept.append(r)
    # Every request's history in one read, not one read per request
    # (12/07/2026: this list loads on every screen, and on production each
    # statement is a round trip to the database).
    history: dict = {}
    ids = [r.id for r in kept]
    for i in range(0, len(ids), 400):
        for h in (db.query(models.ApprovalHistory)
                  .filter(models.ApprovalHistory.requisition_id.in_(ids[i:i + 400]))
                  .order_by(models.ApprovalHistory.created_at, models.ApprovalHistory.id).all()):
            history.setdefault(h.requisition_id, []).append(h)
    result = []
    for r in kept:
        row = {c.name: getattr(r, c.name) for c in r.__table__.columns}
        row["history"] = [
            {"action": h.action, "by": h.action_by, "role": h.action_role,
             "comment": h.comment or "", "date": h.created_at}
            for h in history.get(r.id, [])
        ]
        result.append(row)
    return result


@router.post("/requisitions", status_code=201)
def create_requisition(
    data: RequisitionCreate,
    user: dict = Depends(get_current_user),
    db:   Session = Depends(get_db),
):
    payload = data.model_dump(exclude={"approver_email"})
    import construction_money
    payload["job_id"] = construction_money.check_job_tag(db, user, data.job_id)
    # What it should cost, who from, and where (each optional). The amount is
    # a plain figure; the vendor's id is kept only when the requester may pick
    # from the books (routers/vendor_book.py - a typed name otherwise); the
    # property is one the ticket picker would offer them.
    import property_links
    from routers import vendor_book
    payload["est_amount"] = property_links.normalize_cost(data.est_amount)   # 400 on a figure it cannot read
    payload["vendor_name"] = " ".join((data.vendor_name or "").split())[:200]
    payload["vendor_id"] = vendor_book.clean_pick(db, user, data.vendor_id, payload["vendor_name"])
    payload["property_asset_id"], payload["property_name"] = "", ""
    if (data.property_asset_id or "").strip():
        prop = property_links.require_linkable(db, data.property_asset_id, user)
        payload["property_asset_id"], payload["property_name"] = prop.id, property_links.display_name(prop)
    # id + status are server-owned (client can't supply them) - generate a unique id
    # (same shape as items.py) and pin the starting status to "pending_manager".
    server_id = f"REQ-{uuid.uuid4().hex[:8].upper()}-{uuid.uuid4().hex[:8].upper()}"
    # Verified submitter from the token - never trusted from the body.
    submitter_email = (user["email"] or "").lower().strip()
    submitter_name  = _email_to_name(user["email"])
    # Beneficiary tagging: an on-behalf request lands in the BENEFICIARY's log,
    # so honour a client-supplied email; default to the verified submitter.
    payload["employee_email"] = (data.employee_email or submitter_email).lower().strip()
    on_behalf = bool(payload["employee_email"]) and payload["employee_email"] != submitter_email
    # Nobody decides their own (_refuse_own_request), so it is never sent to them to decide either.
    own = {submitter_email, payload["employee_email"]} - {""}
    approver = (data.approver_email or "").lower().strip()
    if approver in own:
        raise HTTPException(400, "Pick another manager to approve this - nobody approves a request they made or that is for them.")
    approver = approver or next((m for m in (_manager_of(db, payload["employee_email"] or submitter_email),
                                             _manager_of(db, submitter_email)) if m and m not in own), "")
    import auth
    req = models.Requisition(
        **payload, id=server_id, status="pending_manager",
        company_id=auth.company_of(payload["employee_email"] or submitter_email, db),  # company wall
        submitted_by_email=submitter_email, submitted_by_name=submitter_name,
        created_at=_ts(), updated_at=_ts(),
    )
    db.add(req)

    # Notification is created HERE, server-side - employees can't write to the
    # notifications API (level gate), so the old frontend addNotification call
    # silently 403'd and managers never heard about employee requisitions.
    # The verified submitter is persisted (submitted_by_*) AND named in the body
    # on an on-behalf request so the approver can see who actually raised it.
    reason_snip = (data.reason or "").strip().split("\n")[0][:120]
    _req_notify(db,
        type="req_pending",
        # The chosen approver, else the requester's own manager (Neil, Oct 14
        # 2026: no more "all managers" broadcast when none was picked). With
        # neither on file it still goes to all managers - someone must decide.
        recipient=approver,
        title="New Purchase Requisition",
        body=f"{data.employee_name} ({data.employee_dept}) requested {data.quantity}× {data.item}."
             + (f" Submitted by {submitter_name}." if on_behalf else "")
             + (f' Reason: "{reason_snip}"' if reason_snip else ""),
        ref_id=server_id, item_name=data.item, requested_by=data.employee_name,
        actor=payload["employee_email"] or submitter_email,
    )
    # On-behalf: tell the beneficiary a request was raised for them
    if on_behalf:
        _req_notify(db,
            type="req_update",
            recipient=payload["employee_email"],
            title=f"Purchase Request Raised for You: {data.item}",
            body=f"{submitter_name} submitted a purchase request for {data.quantity}× {data.item} on your behalf. It is pending manager approval.",
            ref_id=server_id, item_name=data.item, requested_by=data.employee_name,
            actor=payload["employee_email"] or submitter_email,
        )

    db.commit()
    db.refresh(req)
    return req


def _req_notify(db: Session, *, type: str, recipient: str, title: str, body: str,
                ref_id: str = "", item_name: str = "", requested_by: str = "",
                actor: str = "") -> None:
    # `actor` = the email the request is about (requested_by is a display name):
    # its company is stamped so a broadcast (blank approver) obeys the company wall.
    from datetime import timezone as _tz
    import uuid as _uuid
    db.add(models.NexusNotification(
        id=str(_uuid.uuid4()), type=type,
        recipient=(recipient or "").lower().strip(),
        title=title, body=body,
        ref_id=ref_id, item_name=item_name, requested_by=requested_by,
        action="", actioned=False, read_by="",
        company=notification_company(db, actor, recipient),
        created_at=datetime.now(_tz.utc).isoformat(),
    ))


def _action_req_notification(db: Session, req_id: str):
    """Clear the req_pending bell entry once a manager resolves the requisition."""
    notif = db.query(models.NexusNotification).filter(
        models.NexusNotification.type == "req_pending",
        models.NexusNotification.ref_id == req_id,
        models.NexusNotification.actioned == False,
    ).first()
    if notif:
        notif.actioned = True


def waiting_on(db: Session, user: dict) -> list:
    """Purchase requests waiting on the caller's decision, oldest first: still
    pending_manager, and routed to them - the approver the request was sent to
    (its req_pending bell: the chosen approver, else the requester's manager,
    Neil Oct 14 2026), or every manager when it had nobody to go to. Only for
    someone the approve / reject routes admit (require_manager), inside the
    company wall list_requisitions applies. The Approvals inbox
    (approvals_inbox.py) lists these; the module's own queue still shows an
    approver every pending request."""
    me = (user.get("email") or "").strip().lower()
    if not me or int(user.get("level") or 0) < 3:
        return []
    pending = (db.query(models.Requisition).filter(models.Requisition.status == "pending_manager")
               .order_by(models.Requisition.created_at).all())
    if not pending:
        return []
    import auth
    scope = auth.company_scope(user, db)
    if scope is not None:
        pending = [r for r in pending if auth.company_ok(getattr(r, "company_id", ""), scope)]
    sent_to: dict = {}
    for n in (db.query(models.NexusNotification.ref_id, models.NexusNotification.recipient)
              .filter(models.NexusNotification.type == "req_pending",
                      models.NexusNotification.ref_id.in_([r.id for r in pending])).all()):
        sent_to.setdefault(n.ref_id, set()).add((n.recipient or "").strip().lower())
    out = []
    for r in pending:
        to = sent_to.get(r.id)
        if to is None:   # no bell on file (an older row): the create rule's own fallback
            to = {_manager_of(db, r.employee_email or r.submitted_by_email or "")}
        if me in to or "" in to:
            if me not in {(r.employee_email or "").lower(), (r.submitted_by_email or "").lower()}:
                out.append(r)
    return out


@router.patch("/requisitions/{req_id}/approve")
def approve_requisition(req_id: str, body: RequisitionApprove, user: dict = Depends(require_manager), db: Session = Depends(get_db)):
    req = db.query(models.Requisition).filter(models.Requisition.id == req_id).first()
    if not req:
        raise HTTPException(404, "Requisition not found")
    _refuse_own_request(req, user)
    _check_transition(req, "manager_approved")
    who = _actor_name(db, user)
    req.status = "manager_approved"
    req.manager_name = who
    req.manager_approval_date = _ts()
    req.allocator_email = (body.allocator_email or "").lower().strip()
    req.allocator_name  = (body.allocator_name or "").strip()
    req.updated_at = _ts()
    db.add(models.ApprovalHistory(requisition_id=req_id, action="Approved", action_by=who, action_role="Manager",
                                  comment=(f"Fulfillment: {req.allocator_name}" if req.allocator_name else ""), created_at=_ts()))
    _action_req_notification(db, req_id)
    if req.employee_email:
        _req_notify(db,
            type="req_approved",
            recipient=req.employee_email,
            title=f"Requisition Approved: {req.item}",
            body=f"Your purchase request for {req.quantity}× {req.item} was approved by {who}."
                 + (f"\n{req.allocator_name} will purchase it for you." if req.allocator_name else ""),
            ref_id=req_id, item_name=req.item, requested_by=req.employee_name,
        )
    # Targeted work item for the allocator - their bell deep-links to the
    # To Fulfill queue in Purchase Requests.
    if req.allocator_email:
        _req_notify(db,
            type="req_fulfill",
            recipient=req.allocator_email,
            title=f"Purchase to Fulfill: {req.quantity}× {req.item}",
            body=f"{who} approved {req.employee_name}'s request and assigned the purchase to you."
                 + (f"\nReason: {req.reason}" if (req.reason or "").strip() else ""),
            ref_id=req_id, item_name=req.item, requested_by=req.employee_name,
        )
    import workflows
    workflows.emit(db, "purchase_request.decided", subject=req, actor=user["email"],
                   changes={"status": ("pending_manager", "manager_approved")}, extra={"decision": "approve", "note": ""})
    db.commit()
    db.refresh(req)
    return req


def _require_fulfiller(req, user):
    """Only the assigned allocator or a manager+ may act on fulfillment."""
    if user["level"] >= 3:
        return
    if (req.allocator_email or "").lower() != user["email"].lower():
        raise HTTPException(403, "Only the assigned fulfiller or a manager can do this")


@router.patch("/requisitions/{req_id}/mark-ordered")
def mark_ordered(req_id: str, body: RequisitionOrder, user: dict = Depends(require_level(2)), db: Session = Depends(get_db)):
    req = db.query(models.Requisition).filter(models.Requisition.id == req_id).first()
    if not req:
        raise HTTPException(404, "Requisition not found")
    _check_transition(req, "ordered")
    _require_fulfiller(req, user)
    who = _actor_name(db, user)
    req.status = "ordered"
    req.ordered_at = _ts()
    req.updated_at = _ts()
    db.add(models.ApprovalHistory(requisition_id=req_id, action="Ordered", action_by=who, action_role="Fulfiller", comment=body.note or "", created_at=_ts()))
    if req.employee_email:
        _req_notify(db,
            type="req_update",
            recipient=req.employee_email,
            title=f"Ordered: {req.item}",
            body=f"{who} has placed the order for your {req.quantity}× {req.item}."
                 + (f"\n{body.note}" if (body.note or "").strip() else ""),
            ref_id=req_id, item_name=req.item, requested_by=req.employee_name,
        )
    db.commit()
    db.refresh(req)
    return req


@router.patch("/requisitions/{req_id}/fulfill")
def fulfill_requisition(req_id: str, body: RequisitionFulfill, user: dict = Depends(require_level(2)), db: Session = Depends(get_db)):
    req = db.query(models.Requisition).filter(models.Requisition.id == req_id).first()
    if not req:
        raise HTTPException(404, "Requisition not found")
    _check_transition(req, "fulfilled")
    _require_fulfiller(req, user)
    who = _actor_name(db, user)
    req.status = "fulfilled"
    req.fulfilled_at = _ts()
    req.fulfillment_note = (body.note or "").strip()
    req.fulfilled_item_id = (body.item_id or "").strip()
    req.updated_at = _ts()
    db.add(models.ApprovalHistory(requisition_id=req_id, action="Fulfilled", action_by=who, action_role="Fulfiller",
                                  comment=(body.note or "") + (" · added to inventory" if body.item_id else ""), created_at=_ts()))
    # Clear the allocator's req_fulfill work item from the bell
    notif = db.query(models.NexusNotification).filter(
        models.NexusNotification.type == "req_fulfill",
        models.NexusNotification.ref_id == req_id,
        models.NexusNotification.actioned == False,
    ).first()
    if notif:
        notif.actioned = True
    if req.employee_email:
        _req_notify(db,
            type="req_update",
            recipient=req.employee_email,
            title=f"Ready for You: {req.item}",
            body=f"Your {req.quantity}× {req.item} has been purchased{' and added to inventory' if body.item_id else ''}."
                 + (f"\n{req.fulfillment_note}" if req.fulfillment_note else "")
                 + f"\nCoordinate with {who} to receive it.",
            ref_id=req_id, item_name=req.item, requested_by=req.employee_name,
        )
    db.commit()
    db.refresh(req)
    return req


@router.patch("/requisitions/{req_id}/reject")
def reject_requisition(req_id: str, body: RequisitionReject, user: dict = Depends(require_manager), db: Session = Depends(get_db)):
    req = db.query(models.Requisition).filter(models.Requisition.id == req_id).first()
    if not req:
        raise HTTPException(404, "Requisition not found")
    _refuse_own_request(req, user)
    _check_transition(req, "rejected")
    who = _actor_name(db, user)
    req.status = "rejected"
    req.manager_name = who
    req.rejection_reason = body.rejection_reason
    req.updated_at = _ts()
    db.add(models.ApprovalHistory(requisition_id=req_id, action="Rejected", action_by=who, action_role="Manager", comment=body.rejection_reason, created_at=_ts()))
    _action_req_notification(db, req_id)
    if req.employee_email:
        _req_notify(db,
            type="req_rejected",
            recipient=req.employee_email,
            title=f"Requisition Rejected: {req.item}",
            body=f"Your purchase request for {req.quantity}× {req.item} was not approved. Reason: {body.rejection_reason or 'No reason given.'}",
            ref_id=req_id, item_name=req.item, requested_by=req.employee_name,
        )
    import workflows
    workflows.emit(db, "purchase_request.decided", subject=req, actor=user["email"],
                   changes={"status": ("pending_manager", "rejected")},
                   extra={"decision": "reject", "note": body.rejection_reason or ""})
    db.commit()
    db.refresh(req)
    return req


@router.patch("/requisitions/{req_id}/allocate")
def allocate_asset(req_id: str, body: RequisitionAllocate, user: dict = Depends(require_level(2)), db: Session = Depends(get_db)):
    req = db.query(models.Requisition).filter(models.Requisition.id == req_id).first()
    asset = db.query(models.HardwareAsset).filter(models.HardwareAsset.id == body.asset_id).first()
    if not req:
        raise HTTPException(404, "Requisition not found")
    _check_transition(req, "asset_allocated")
    if not asset:
        raise HTTPException(404, "Asset not found")
    if asset.status != "Available":
        raise HTTPException(400, "Asset not available")

    asset.status = "Checked Out"
    asset.assigned_to = req.employee_name
    asset.assigned_req_id = req_id
    asset.last_updated = _ts()[:10]

    req.status = "asset_allocated"
    req.asset_id = body.asset_id
    req.asset_name = asset.name
    req.asset_category = asset.category
    req.asset_serial = asset.serial_number
    req.asset_allocated_date = _ts()
    req.expected_return_date = body.expected_return_date
    req.allocated_by = body.supervisor_name
    req.updated_at = _ts()

    db.add(models.ApprovalHistory(requisition_id=req_id, action="Asset Allocated", action_by=body.supervisor_name, action_role="Supervisor", comment=f"{asset.name} ({body.asset_id})", created_at=_ts()))
    db.commit()
    db.refresh(req)
    return req


@router.patch("/requisitions/{req_id}/initiate-return")
def initiate_return(req_id: str, body: RequisitionReturn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    req = db.query(models.Requisition).filter(models.Requisition.id == req_id).first()
    if not req:
        raise HTTPException(404, "Requisition not found")
    if user["level"] < 2 and req.employee_email.lower() != user["email"]:
        raise HTTPException(403, "You can only return your own allocated items")
    _check_transition(req, "return_initiated")
    if req.asset_id:
        asset = db.query(models.HardwareAsset).filter(models.HardwareAsset.id == req.asset_id).first()
        if asset:
            asset.status = "Return Pending"
            asset.last_updated = _ts()[:10]
    req.status = "return_initiated"
    req.updated_at = _ts()
    db.add(models.ApprovalHistory(requisition_id=req_id, action="Return Initiated", action_by=body.initiated_by, action_role="Employee", created_at=_ts()))
    db.commit()
    db.refresh(req)
    return req


@router.patch("/requisitions/{req_id}/confirm-return")
def confirm_return(req_id: str, body: RequisitionConfirmReturn, user: dict = Depends(require_level(2)), db: Session = Depends(get_db)):
    req = db.query(models.Requisition).filter(models.Requisition.id == req_id).first()
    if not req:
        raise HTTPException(404, "Requisition not found")
    # Evidence must come from our own storage (imported here: items.py is heavy
    # and nothing else in this router needs it).
    from routers.items import _validate_photo_url
    _validate_photo_url(body.return_photo_url, "return_photo_url")
    _check_transition(req, "returned")
    if req.asset_id:
        asset = db.query(models.HardwareAsset).filter(models.HardwareAsset.id == req.asset_id).first()
        if asset:
            asset.status = body.condition
            asset.assigned_to = "Unassigned" if body.condition == "Available" else asset.assigned_to
            asset.assigned_req_id = ""
            asset.last_updated = _ts()[:10]
    req.status = "returned"
    req.actual_return_date = _ts()
    req.return_confirmed_by = body.supervisor_name
    req.return_asset_condition = body.condition
    req.return_photo_name = body.return_photo_name or ""
    req.return_photo_url  = body.return_photo_url  or ""
    req.updated_at = _ts()
    db.add(models.ApprovalHistory(requisition_id=req_id, action="Return Confirmed", action_by=body.supervisor_name, action_role="Supervisor", comment=f"Condition: {body.condition}", created_at=_ts()))
    db.commit()
    db.refresh(req)
    return req


@router.patch("/requisitions/{req_id}/mark-lost")
def mark_lost(req_id: str, body: RequisitionMarkLost, user: dict = Depends(require_level(2)), db: Session = Depends(get_db)):
    req = db.query(models.Requisition).filter(models.Requisition.id == req_id).first()
    if not req:
        raise HTTPException(404, "Requisition not found")
    _check_transition(req, "asset_lost")
    if req.asset_id:
        asset = db.query(models.HardwareAsset).filter(models.HardwareAsset.id == req.asset_id).first()
        if asset:
            asset.status = "Lost"
            asset.last_updated = _ts()[:10]
    req.status = "asset_lost"
    req.updated_at = _ts()
    db.add(models.ApprovalHistory(requisition_id=req_id, action="Asset Lost", action_by=body.supervisor_name, action_role="Supervisor", comment=body.notes, created_at=_ts()))
    db.commit()
    db.refresh(req)
    return req


@router.get("/requisitions/export/excel")
def export_requisitions_excel(user: dict = Depends(require_manager), db: Session = Depends(get_db)):
    try:
        from openpyxl import Workbook
        from openpyxl.styles import Font, PatternFill, Alignment
    except ImportError:
        raise HTTPException(500, "openpyxl not installed - run: pip install openpyxl")

    reqs = db.query(models.Requisition).all()
    wb = Workbook()
    ws = wb.active
    ws.title = "Requisitions"

    headers = [
        "Requisition ID", "Employee Name", "Employee Department", "Manager Name",
        "Dept Supervisor", "Item Requested", "Quantity", "Reason", "Request Date",
        "Manager Approval Status", "Manager Approval Date", "Manager Rejection Reason",
        "Asset Allocation Status", "Asset Name", "Asset Category", "Asset Serial / ID",
        "Asset Assigned Date", "Expected Return Date", "Actual Return Date",
        "Return Confirmed By", "Return Asset Condition", "Final Status", "Notes",
    ]

    header_fill = PatternFill(start_color="1A1A2E", end_color="1A1A2E", fill_type="solid")
    header_font = Font(bold=True, color="FFFFFF")

    for col, h in enumerate(headers, 1):
        cell = ws.cell(row=1, column=col, value=h)
        cell.font = header_font
        cell.fill = header_fill
        cell.alignment = Alignment(horizontal="center")

    status_label = {
        "pending_manager": "Pending Manager Approval",
        "rejected": "Rejected by Manager",
        "manager_approved": "Manager Approved",
        "asset_allocated": "Asset Allocated",
        "return_initiated": "Return Initiated",
        "returned": "Returned & Closed",
        "asset_lost": "Asset Lost",
    }

    for row_idx, r in enumerate(reqs, 2):
        ws.append([
            r.id, r.employee_name, r.employee_dept, r.manager_name or "",
            r.supervisor_name or "", r.item, r.quantity, r.reason,
            r.created_at[:10] if r.created_at else "",
            "Approved" if r.manager_name and r.status != "rejected" else ("Rejected" if r.status == "rejected" else "Pending"),
            r.manager_approval_date[:10] if r.manager_approval_date else "",
            r.rejection_reason or "",
            "Allocated" if r.status in ("asset_allocated", "return_initiated", "returned", "asset_lost") else "",
            r.asset_name or "", r.asset_category or "", r.asset_serial or "",
            r.asset_allocated_date[:10] if r.asset_allocated_date else "",
            r.expected_return_date or "",
            r.actual_return_date[:10] if r.actual_return_date else "",
            r.return_confirmed_by or "", r.return_asset_condition or "",
            status_label.get(r.status, r.status), "",
        ])

    for col in ws.columns:
        max_len = max((len(str(cell.value or "")) for cell in col), default=0)
        ws.column_dimensions[col[0].column_letter].width = min(max_len + 4, 40)

    buf = io.BytesIO()
    wb.save(buf)
    buf.seek(0)
    filename = f"requisitions_{datetime.utcnow().strftime('%Y%m%d')}.xlsx"
    return StreamingResponse(
        buf,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f"attachment; filename={filename}"},
    )


# ── Hardware Assets ───────────────────────────────────────────────────────────

@router.get("/hardware-assets")
def list_hardware_assets(db: Session = Depends(get_db)):
    return db.query(models.HardwareAsset).all()


@router.post("/hardware-assets", status_code=201)
def create_hardware_asset(data: HardwareAssetCreate, user: dict = Depends(require_administrator), db: Session = Depends(get_db)):
    asset = models.HardwareAsset(**data.model_dump(), last_updated=_ts()[:10])
    db.add(asset)
    db.commit()
    db.refresh(asset)
    return asset


@router.get("/approval-history/{req_id}")
def get_approval_history(req_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    if user["level"] < 3:
        req = db.query(models.Requisition).filter(
            models.Requisition.id == req_id,
            models.Requisition.employee_email == user["email"]
        ).first()
        if not req:
            raise HTTPException(403, "Access denied")
    return db.query(models.ApprovalHistory).filter(models.ApprovalHistory.requisition_id == req_id).all()
