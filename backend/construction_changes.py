"""Extra work signed on site -> change orders (Neil, 11/03/2026, plan
https://claude.ai/artifact/B5jm924fPPQ85AEDjBoSHr, phase 3).

FIELD TICKET (ConstructionFieldTicket). A time and material ticket the crew
writes on the phone: what was done, labor hours (prefilled, if chosen, from
the day's Time Clock punches at the jobsite - hours only, never pay), the
materials used, photos, and the customer's or owner's signature drawn on the
phone with Nexus Sign's own signature pad (components/ESign.jsx SignaturePad -
the one the Forms "live signature" opens; never a second signature engine).
Quantities only: nobody prices anything in the field. It can be written and
signed with no signal - the phone's outbox sends it later (docs/Offline.md).

CHANGE ORDER (ConstructionChangeOrder). A job manager prices a signed field
ticket (or writes one from scratch): amount, reason, schedule impact in days.
It goes for approval through Nexus Sign - ONE envelope to the owner or client
(HrSignRequest link_kind "change_order", link_id = the change order's id; a
PDF built here, document class "purchase_order"). When a person inside the
company must approve it first (`approver_email`), it waits in their Approvals
inbox ("Change Orders", approvals_inbox) and is sent only once they approve.

SIGNING MOVES THE JOB. on_completed (esign._link_hook) marks it Signed and,
once (`applied_at`), adds `amount` to the job's contract value and moves its
target finish by `schedule_impact_days` - the before / after kept on the row
and in the job's activity. A signed change order is never undone by code: the
reversal of one is another change order (a negative amount). Declined / voided
envelopes move nothing.

A DECLINED ONE IS NOT A DEAD END (12/27/2026): the owner's no, or a void in
Nexus Sign, frees the field ticket it priced; a declined change order goes
back to Draft (`redraft`) to be changed and sent again, or is voided.

A CHANGE ORDER WITH A SUB (Neil, 12/29/2026). The same record, made against
one of the job's commitments (`commitment_id`) instead of the client's
contract: it has no signer and no envelope. The named approver approves it -
or, when nobody is named, a job manager who may see its cost - and that
raises the commitment's amount by the change order's, once (`applied_at`,
the commitment's before / after kept in `contract_before` / `contract_after`,
one `commitment_changed` activity row naming the change order). It then
counts as an approved change in the budget (status Approved). Void takes the
amount back off the commitment.

Statuses: Draft, Awaiting Approval, Sent, Signed, Approved (one with a sub),
Declined, Void ("sending" for the seconds an envelope is being made). Bells are
server-side, one per change order per person, updated in place
(construction_notify.bell, family "change_order").
"""
from __future__ import annotations

import io
import uuid
from datetime import date, datetime, timedelta, timezone
from typing import Optional

from sqlalchemy.orm import Session

import models
from number_text import minus

LINK_KIND = "change_order"
STATUSES = ("draft", "awaiting_approval", "sent", "signed", "approved", "declined", "void")
OPEN = ("draft", "awaiting_approval", "sending", "sent")
DEAD = ("declined", "void")          # holds no field ticket and no RFI
SENDING_MINUTES = 5                  # longer than any send: the server died mid-way
REASONS = ("owner_request", "unforeseen", "design", "code", "other")
REASON_LABEL = {"owner_request": "Owner Request", "unforeseen": "Unforeseen Condition",
                "design": "Design Change", "code": "Code Requirement", "other": "Other"}
CO_FAMILY = ("change_order",)


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _us(iso: str) -> str:
    try:
        return date.fromisoformat(str(iso or "")[:10]).strftime("%m/%d/%Y")
    except ValueError:
        return str(iso or "")


def money(v) -> str:
    v = float(v or 0)
    body = f"{abs(v):,.2f}"
    return f"{minus(v, body)}${body}"


def local_us(db: Session, job, iso: str) -> str:
    """MM/DD/YYYY of a moment on the jobsite's own clock (12/27/2026: a
    ticket signed at 5 PM Pacific printed tomorrow's date)."""
    from construction_field import _zone, local_day_of
    return _us(local_day_of(iso, _zone(db, job)))


def is_stale(at: str) -> bool:
    """Has a send that started at `at` been going longer than any does?"""
    try:
        d = datetime.fromisoformat(str(at or "").replace("Z", "+00:00"))
    except ValueError:
        return True
    return datetime.now(timezone.utc) - (d if d.tzinfo else d.replace(tzinfo=timezone.utc)) > timedelta(minutes=SENDING_MINUTES)


def resting(c) -> str:
    """The status a change order reads as: a send that never finished is back
    where it was pressed (`unstick` writes it on the next action)."""
    st = c.status or "draft"
    if st == "sending" and is_stale(c.modified_at):
        return "awaiting_approval" if (c.approved_at or "") else "draft"
    return st


def live_envelope(db: Session, link_kind: str, link_id: str) -> str:
    """The id of the envelope out for this record right now ('' = none): a
    failure after Nexus Sign saved it must not send a second one."""
    R = models.HrSignRequest
    row = (db.query(R.id).filter(R.link_kind == link_kind, R.link_id == link_id, R.status == "pending")
           .order_by(R.created_at.desc()).first())
    return row[0] if row else ""


def signed_envelope(db: Session, link_kind: str, link_id: str):
    """The id of the envelope for this record that was signed by everyone, or None."""
    R = models.HrSignRequest
    row = (db.query(R.id).filter(R.link_kind == link_kind, R.link_id == link_id, R.status == "completed")
           .order_by(R.created_at.desc()).first())
    return row[0] if row else None


def unstick(db: Session, c) -> None:
    """A change order left in "sending": its envelope is out (Sent), was
    signed meanwhile (Signed), or it is back where Send was pressed. Commits."""
    back = "awaiting_approval" if (c.approved_at or "") else "draft"
    rid = live_envelope(db, LINK_KIND, c.id)
    done = None if rid else signed_envelope(db, LINK_KIND, c.id)
    if rid:
        c.status, c.esign_request_id, c.sent_at = "sent", rid, c.sent_at or now()
    elif done is not None:
        # Its envelope got out AND the owner signed it while this still read
        # "sending" (12/29/2026): it is Signed, never back to Draft to be sent twice.
        job = db.query(models.ConstructionProject).filter(models.ConstructionProject.id == c.project_id) \
            .with_for_update().populate_existing().first()
        c.esign_request_id, c.sent_at = done, c.sent_at or now()
        if job is not None:
            _signed(db, job, c)
    else:
        c.status = back
        if back == "awaiting_approval":
            c.approved_by, c.approved_at = "", ""
    c.modified_at = now()
    db.commit()


def next_number(db: Session, model, project_id: str, prefix: str) -> str:
    """FT-001 / CO-001, per job: one past the highest number the job has used
    (void and removed rows included - a number is never reused)."""
    top = 0
    for (n,) in db.query(model.number).filter(model.project_id == project_id).all():
        try:
            top = max(top, int(str(n or "").split("-")[-1]))
        except ValueError:
            continue
    return f"{prefix}-{top + 1:03d}"


def ticket_to_dict(t, names: dict | None = None, full_labor: bool = True) -> dict:
    """`full_labor` False (a reader who is not a job reviewer): the labor is
    one total line, never each person's hours."""
    names = names or {}
    labor = list(t.labor or [])
    if not full_labor and labor:
        labor = [{"email": "", "name": "Crew", "hours": t.labor_hours or 0}]
    return {
        "id": t.id, "projectId": t.project_id, "number": t.number or "", "workDate": t.work_date or "",
        "description": t.description or "", "labor": labor, "laborHours": t.labor_hours or 0,
        "laborFromPunches": bool(t.labor_from_punches), "materials": list(t.materials or []),
        "photoUrls": list(t.photo_urls or []), "customerName": t.customer_name or "",
        "customerEmail": t.customer_email or "", "signatureUrl": t.signature_url or "",
        "signedName": t.signed_name or "", "signedAt": t.signed_at or "", "status": t.status or "open",
        "changeOrderId": t.change_order_id or "", "createdBy": t.created_by or "",
        "createdByName": names.get((t.created_by or "").lower(), ""), "createdAt": t.created_at or "",
    }


def kind_of(c) -> str:
    return "sub" if (getattr(c, "commitment_id", "") or "") else "client"


def co_to_dict(c, names: dict | None = None) -> dict:
    names = names or {}
    return {
        "id": c.id, "projectId": c.project_id, "number": c.number or "", "title": c.title or "",
        "reason": c.reason or "", "reasonLabel": REASON_LABEL.get(c.reason or "", ""),
        "description": c.description or "", "amount": c.amount or 0.0,
        "scheduleImpactDays": c.schedule_impact_days or 0, "fieldTicketId": c.field_ticket_id or "",
        "rfiId": getattr(c, "rfi_id", "") or "",
        # With the client (signed through Nexus Sign) or with a sub (12/29/2026: approved inside, raises its commitment).
        "kind": kind_of(c), "commitmentId": getattr(c, "commitment_id", "") or "",
        "vendorName": getattr(c, "vendor_name", "") or "", "costCode": getattr(c, "cost_code", "") or "",
        "status": resting(c), "approverEmail": c.approver_email or "",
        "approverName": names.get((c.approver_email or "").lower(), ""),
        "approvedBy": c.approved_by or "", "approvedAt": c.approved_at or "",
        "signerName": c.signer_name or "", "signerEmail": c.signer_email or "",
        "esignRequestId": c.esign_request_id or "", "sentAt": c.sent_at or "", "signedAt": c.signed_at or "",
        "declinedAt": c.declined_at or "", "declineReason": c.decline_reason or "",
        "appliedAt": c.applied_at or "", "contractBefore": c.contract_before or 0.0,
        "contractAfter": c.contract_after or 0.0, "finishBefore": c.finish_before or "",
        "finishAfter": c.finish_after or "", "createdBy": c.created_by or "",
        "createdByName": names.get((c.created_by or "").lower(), ""), "createdAt": c.created_at or "",
    }


def totals(cos) -> dict:
    """What the job's change orders come to - construction_money.
    change_figures, the ONE sum Changes, Money and the weekly report read
    (12/29/2026: this counted a draft as pending and Money did not).
    {signed, pending, draft, signedDays, pendingDays, clientSigned,
    clientPending, subApproved, count}: `signed` is every approved change
    (signed by the client, or approved with a sub) and `pending` every one
    waiting on an approver or out for signature; a draft is said apart.
    client* are the ones that move the contract; `count` is every change
    order that is not void."""
    import construction_money
    f = construction_money.change_figures([r for r in (construction_money.change_row(c) for c in cos) if r is not None])
    return {"signed": f["approved"], "pending": f["pending"], "draft": f["draft"],
            "signedDays": f["approvedDays"], "pendingDays": f["pendingDays"],
            "clientSigned": f["clientApproved"], "clientPending": f["clientPending"], "subApproved": f["subApproved"],
            "count": len([c for c in cos if c.status != "void"])}


# ── The envelope ─────────────────────────────────────────────────────────────

def build_pdf(job, co, ticket=None, signed_on: str = "") -> tuple[bytes, dict]:
    """The change order as signed: the job, the change, its price and days,
    the field ticket's quantities when it came from one, and one signature
    row for the owner or client. Returns (pdf, where the boxes go)."""
    from reportlab.lib.pagesizes import letter
    from reportlab.lib.utils import simpleSplit
    from reportlab.pdfgen import canvas as rl_canvas
    W, H = letter
    m = 0.08 * W
    buf = io.BytesIO()
    c = rl_canvas.Canvas(buf, pagesize=letter)
    c.setTitle(f"{co.number} {co.title}")
    st = {"y": H - m, "page": 0}

    def need(h):
        if st["y"] - h < m:
            c.showPage()
            st["y"], st["page"] = H - m, st["page"] + 1

    def line(s, font="Helvetica", size=10, gap=13):
        for part in simpleSplit(str(s or ""), font, size, W - 2 * m) or [""]:
            need(gap)
            c.setFont(font, size)
            c.drawString(m, st["y"], part)
            st["y"] -= gap

    line(f"Change Order {co.number}", "Helvetica-Bold", 16, 21)
    line(" · ".join(x for x in (job.name or "", job.code or "", job.address or "") if x), size=9, gap=13)
    st["y"] -= 8
    line(co.title or "Change Order", "Helvetica-Bold", 12, 16)
    line(f"Reason: {REASON_LABEL.get(co.reason or '', 'Other')}", size=10)
    line(f"Amount: {money(co.amount)}", "Helvetica-Bold", 11, 15)
    days = co.schedule_impact_days or 0
    line(f"Schedule impact: {days:+d} day{'s' if abs(days) != 1 else ''}" if days else "Schedule impact: none")
    if job.contract_value:
        line(f"Contract before this change: {money(job.contract_value)}; after: {money((job.contract_value or 0) + (co.amount or 0))}",
             size=9.5, gap=12)
    st["y"] -= 6
    for para in (co.description or "").split("\n"):
        line(para.strip())
    if ticket is not None:
        st["y"] -= 8
        line(f"From field ticket {ticket.number} ({_us(ticket.work_date)})", "Helvetica-Bold", 10.5, 14)
        if ticket.labor_hours:
            from construction_field import hours_words
            line(f"Labor: {hours_words(ticket.labor_hours)}", size=9.5, gap=12)
        for mt in ticket.materials or []:
            q = f"{mt.get('quantity', '')} {mt.get('unit', '')}".strip()
            line(f"Material: {mt.get('description', '')}" + (f" - {q}" if q else ""), size=9.5, gap=12)
        if ticket.signed_name:
            line(f"Work acknowledged on site by {ticket.signed_name} on {signed_on or _us(ticket.signed_at)}", size=9, gap=12)
    st["y"] -= 14
    need(120)
    line("Approval", "Helvetica-Bold", 11, 15)
    line("By signing, the owner or client approves this change to the contract, its price and its "
         "schedule impact.", size=9.5, gap=12)
    st["y"] -= 34
    base = st["y"]
    c.setFont("Helvetica-Bold", 9)
    c.drawString(m, base + 12, "Owner or Client")
    c.line(0.20 * W, base, 0.62 * W, base)
    c.line(0.70 * W, base, 0.88 * W, base)
    c.setFont("Helvetica", 7)
    c.drawString(0.20 * W, base - 9, "Signature")
    c.drawString(0.70 * W, base - 9, "Date")
    c.save()
    top = (H - (base + 0.05 * H)) / H
    spot = {"page": st["page"], "sign": (0.20, top, 0.42, 0.05), "date": (0.70, (H - (base + 0.03 * H)) / H, 0.18, 0.03)}
    return buf.getvalue(), spot


def send_envelope(db: Session, user: dict, job, co, *, title: str, pdf: bytes, spot: dict, link_kind: str,
                  link_id: str, signer_name: str, signer_email: str, message: str,
                  internal_emails: set | None = None, expires_on: str = "") -> str:
    """One Nexus Sign envelope to one signer (the owner or client) through
    esign._create_request (the one send path). Returns the request id.
    Raises RuntimeError when the PDF cannot be stored."""
    from routers import esign
    path = f"esign/{uuid.uuid4()}/{esign._safe_filename(title)}.pdf"
    up = esign._storage_put(esign._DOC_BUCKET, path, pdf, "application/pdf")
    if not up.is_success:
        raise RuntimeError("the document could not be stored for signing")
    fields = [{"id": f"owner_{k}", "role": "owner", "type": k, "page": spot["page"],
               **dict(zip(("x", "y", "w", "h"), spot[k])), "required": True} for k in ("sign", "date")]
    em = (signer_email or "").strip().lower()
    kind = "internal" if em in (internal_emails or set()) else "external"
    out = esign._create_request(
        db, {"email": (user.get("email") or "").lower()}, title=title, source="pdf", template_id="",
        employee_id="", candidate_id="", entity_id=getattr(job, "company_id", "") or "",
        body_snapshot=[], pdf_storage_path=path, fields=esign._clean_fields(fields), message=message,
        expires_on=expires_on or "", parties=[esign.PartyIn(role_key="owner", name=signer_name, email=em, kind=kind,
                                              ordinal=1, party_role="signer")],
        ip="", user_agent="", routing="sequential", excluded_ack=True, document_class="purchase_order",
        link_kind=link_kind, link_id=link_id)
    return out["id"]


def _internal(db: Session, emails) -> set:
    from sqlalchemy import func
    ems = [e.lower() for e in emails if e]
    if not ems:
        return set()
    E = models.NexusEmployee
    return {(r[0] or "").lower() for r in db.query(E.work_email).filter(func.lower(E.work_email).in_(ems)).all()}


def send_for_signature(db: Session, user: dict, job, co) -> None:
    """Draft (or approved) -> Sent: build the PDF, send ONE envelope to the
    owner or client. Commits (the send path does)."""
    ticket = db.get(models.ConstructionFieldTicket, co.field_ticket_id) if co.field_ticket_id else None
    pdf, spot = build_pdf(job, co, ticket, local_us(db, job, ticket.signed_at) if ticket is not None and ticket.signed_at else "")
    rid = send_envelope(
        db, user, job, co, title=f"Change Order {co.number} - {job.name}", pdf=pdf, spot=spot,
        link_kind=LINK_KIND, link_id=co.id, signer_name=co.signer_name, signer_email=co.signer_email,
        # No amount in the message (12/29/2026): Nexus Sign's lists carry it to
        # people who may not see the job's cost. The amount is on the paper.
        message=f"Please review and sign change order {co.number} ({co.title}) for {job.name}.",
        internal_emails=_internal(db, [co.signer_email]))
    co = db.get(models.ConstructionChangeOrder, co.id)
    co.esign_request_id, co.status, co.sent_at, co.modified_at = rid, "sent", now(), now()
    _activity(db, job, co, "sent", (user.get("email") or "").lower(),
              f"sent {co.number} to {co.signer_name} for signature")
    db.commit()


def _activity(db: Session, job, co, kind: str, actor: str, detail: str) -> None:
    db.add(models.ConstructionActivity(id=str(uuid.uuid4()), project_id=job.id, entity_kind="change_order",
                                       entity_id=co.id, type=kind, actor_email=actor or "", at=now(),
                                       detail=detail[:500]))


def _bell(db: Session, job, co, recipient: str, title: str, body: str, done: bool = False, quiet: bool = False) -> None:
    import construction_notify
    construction_notify.bell(db, kind="change_order", family=CO_FAMILY, recipient=recipient, ref_id=f"co:{co.id}",
                             title=title, body=body, label="Open Changes", sub=f"project:{job.id}:changes",
                             done=done, company=getattr(job, "company_id", "") or "", quiet=quiet)


def ask_approval(db: Session, job, co) -> None:
    then = (f"raise {co.vendor_name or 'the sub'}'s commitment by it" if kind_of(co) == "sub"
            else f"send it to {co.signer_name or 'the owner'} for signature")
    _bell(db, job, co, co.approver_email, "Change Order to Approve",
          f"{co.number} {co.title} on {job.name}: {money(co.amount)}. Approve it to {then}.")


def apply(db: Session, job, co) -> bool:
    """Signed: move the job's contract value and target finish, once. A job
    with no contract value set keeps none (12/27/2026): the change stays on
    the order - `applied_at` '' - and counts on top once a contract value is
    typed. Adding it made one $4,200 change the whole budget of a job with
    $80,000 spent."""
    if co.applied_at:
        return False
    has_contract = bool(job.contract_value)
    if has_contract:
        co.contract_before = job.contract_value
        job.contract_value = round(job.contract_value + (co.amount or 0.0), 2)
        co.contract_after = job.contract_value
        co.applied_at = now()
    co.finish_before = job.target_finish_on or ""
    days = int(co.schedule_impact_days or 0)
    if days and job.target_finish_on:
        try:
            job.target_finish_on = (date.fromisoformat(job.target_finish_on[:10]) + timedelta(days=days)).isoformat()
        except ValueError:
            pass
    co.finish_after = job.target_finish_on or ""
    job.modified_at = now()
    if co.finish_before and co.finish_after != co.finish_before:
        # A move like any other (12/27/2026): the reason is the change order,
        # read by construction_health.target_moves and the weekly report.
        why = f"{co.number}: {co.title or 'Change Order'}"[:300]
        db.add(models.ConstructionActivity(
            id=str(uuid.uuid4()), project_id=job.id, entity_kind="project", entity_id=job.id, type="target_moved",
            actor_email="", at=now(),
            detail=f"moved the target finish from {_us(co.finish_before)} to {_us(co.finish_after)}: {why}"[:500],
            before={"target_finish_on": co.finish_before}, after={"target_finish_on": co.finish_after, "reason": why}))
        if job.property_id:
            import construction_property
            construction_property.log_target_moved(db, job, co.created_by or "", co.finish_before, co.finish_after, why)
    _activity(db, job, co, "applied", "",
              (f"{co.number} signed: contract {money(co.contract_before)} to {money(co.contract_after)}" if has_contract
               else f"{co.number} signed: {money(co.amount)} - no contract value is set on the job")
              + (f"; target finish {_us(co.finish_before)} to {_us(co.finish_after)}" if days and co.finish_before else ""))
    return True


# ── A change order with a sub (Neil, 12/29/2026) ─────────────────────────────

def commitment_for(db: Session, job, commitment_id: str, lock: bool = False):
    """The commitment a change order is made against: on this job, not void.
    Raises HTTPException in words."""
    from fastapi import HTTPException
    C = models.ConstructionCommitment
    q = db.query(C).filter(C.id == (commitment_id or ""))
    c = (q.with_for_update().populate_existing() if lock else q).first()
    if c is None or c.project_id != job.id:
        raise HTTPException(422, "Pick a commitment on this job.")
    if (c.status or "active") == "void":
        raise HTTPException(409, f"{c.number} is void, so nothing can be changed on it.")
    return c


def apply_sub(db: Session, job, co, actor: str) -> None:
    """Approved: raise the commitment by the change order's amount, once.
    The commitment's amount before and after are kept on the change order and
    on the commitment's own history, naming the change order."""
    from fastapi import HTTPException
    if co.applied_at:
        return
    c = commitment_for(db, job, co.commitment_id, lock=True)
    if (c.status or "active") == "closed":
        raise HTTPException(409, f"{c.number} is closed. Reopen it before a change order changes it.")
    before = round(float(c.amount or 0), 2)
    after = round(before + float(co.amount or 0), 2)
    if after < 0:
        raise HTTPException(422, f"That would take {c.number} below zero ({money(before)} now).")
    c.amount, c.modified_at = after, now()
    co.contract_before, co.contract_after, co.applied_at = before, after, now()
    why = f"Change order {co.number}: {co.title or 'Change Order'}"[:300]
    db.add(models.ConstructionActivity(
        id=str(uuid.uuid4()), project_id=job.id, entity_kind="commitment", entity_id=c.id, type="commitment_changed",
        actor_email=actor or "", at=now(), detail=f"{c.number} {money(before)} to {money(after)}: {why}"[:500],
        before={"amount": before}, after={"amount": after, "reason": why, "changeOrderId": co.id}))
    _activity(db, job, co, "sub_applied", actor,
              f"{co.number} approved: {c.number} {c.vendor_name or ''} {money(before)} to {money(after)}".replace("  ", " "))


def reverse_sub(db: Session, job, co, actor: str, reason: str) -> None:
    """Voided after it was approved: the amount comes back off the commitment
    (never below zero), with the same kind of row on its history."""
    if not co.applied_at:
        return
    C = models.ConstructionCommitment
    c = db.query(C).filter(C.id == co.commitment_id).with_for_update().populate_existing().first()
    co.applied_at = ""
    if c is None:
        return
    before = round(float(c.amount or 0), 2)
    after = round(max(0.0, before - float(co.amount or 0)), 2)
    c.amount, c.modified_at = after, now()
    why = f"Change order {co.number} voided: {reason}"[:300]
    db.add(models.ConstructionActivity(
        id=str(uuid.uuid4()), project_id=job.id, entity_kind="commitment", entity_id=c.id, type="commitment_changed",
        actor_email=actor or "", at=now(), detail=f"{c.number} {money(before)} to {money(after)}: {why}"[:500],
        before={"amount": before}, after={"amount": after, "reason": why, "changeOrderId": co.id}))
    _activity(db, job, co, "sub_reversed", actor, f"{co.number} voided: {c.number} back to {money(after)}")


# ── Nexus Sign callbacks (esign._link_hook, link_kind "change_order") ────────

def _co_for(db: Session, req):
    if (getattr(req, "link_kind", "") or "") != LINK_KIND:
        return None, None
    co = db.get(models.ConstructionChangeOrder, req.link_id or "")
    if co is None or (co.esign_request_id and co.esign_request_id != req.id):
        return None, None
    job = db.get(models.ConstructionProject, co.project_id)
    return co, job


def can_view_envelope(db: Session, req, user: dict) -> bool:
    """Who may open a change order's Nexus Sign envelope (Neil's cost rule,
    12/29/2026: the paper prints the amount and the contract before and
    after, and Nexus Sign's own lists showed it to every HR reader): the
    people who may see the job's cost, whoever sent it, and its signer."""
    me = (user.get("email") or "").strip().lower()
    if not me:
        return False
    if me == (getattr(req, "created_by", "") or "").strip().lower():
        return True
    P = models.HrSignParty
    if db.query(P.id).filter(P.request_id == req.id, P.email == me).first() is not None:
        return True
    co = db.get(models.ConstructionChangeOrder, getattr(req, "link_id", "") or "")
    job = db.get(models.ConstructionProject, co.project_id) if co is not None else None
    if job is None or job.deleted_at:
        return False
    from routers.construction import _may_read, _may_see_cost
    return bool(_may_read(db, user, job) and _may_see_cost(db, user, job))


def free_ticket(db: Session, co) -> None:
    """The field ticket this change order priced can be priced again - only
    while it is still held by this one."""
    t = db.get(models.ConstructionFieldTicket, co.field_ticket_id) if co.field_ticket_id else None
    if t is not None and t.status == "priced" and (t.change_order_id or co.id) == co.id:
        t.status, t.change_order_id, t.modified_at = "signed", "", now()


def held_by(db: Session, t):
    """The live change order a priced field ticket is on, or None (one voided
    or declined holds nothing, whatever the ticket's row still says)."""
    co = db.get(models.ConstructionChangeOrder, t.change_order_id) if (t.change_order_id or "") else None
    return None if co is None or co.deleted_at or co.status in DEAD else co


def signed_folder(db: Session, req) -> str:
    """Where a signed change order is filed (Neil, 12/05/2026, the integration
    pass: a signed paper is filed by what it is about): `<the job's Egnyte
    folder>/Change Orders`, beside its Daily Logs and Drawings - the job's
    folder by construction_worker.media_folder, the ONE rule for where a job's
    files go (the property's pinned folder first). '' when that cannot be
    worked out right now (Egnyte not answering, a pinned folder that is
    missing): Nexus Sign then files it where it always has, the sender's
    folder, and the envelope's trail says where - a signed copy is never
    held or lost over a folder."""
    co, job = _co_for(db, req)
    if co is None or job is None:
        return ""
    try:
        import construction_worker
        base = construction_worker.media_folder(db, job, (co.signed_at or now())[:10], {})
        return base.rsplit("/Daily Logs/", 1)[0] + "/Change Orders"
    except Exception as e:   # noqa: BLE001 - never costs the signature or the copy
        print(f"[construction-changes] signed folder for {co.number}: {type(e).__name__}: {e}")
        return ""


def _tell_owners(db: Session, job, co, title: str, body: str) -> None:
    for em in sorted({(co.created_by or "").lower(), *[(e or "").lower() for e in (job.manager_emails or [])]} - {""}):
        _bell(db, job, co, em, title, body, done=True)


def on_completed(db: Session, req) -> None:
    co, job = _co_for(db, req)
    if co is not None and job is not None:
        # Two signatures at once each add to the contract as the other left it.
        P = models.ConstructionProject
        job = db.query(P).filter(P.id == job.id).with_for_update().populate_existing().first()
    # Only a change order out for signature is signed (review L12) - "sending"
    # too (12/29/2026): a server that died after Nexus Sign saved the envelope
    # left it there, and the owner's signature on that envelope was ignored.
    if co is None or job is None or co.status not in ("sent", "sending"):
        return
    if co.status == "sending":
        co.esign_request_id, co.sent_at = req.id, co.sent_at or now()
    _signed(db, job, co)


def _signed(db: Session, job, co) -> None:
    """The owner or client signed: Signed, applied once, everyone told."""
    co.status, co.signed_at, co.modified_at = "signed", now(), now()
    apply(db, job, co)
    _activity(db, job, co, "signed", "", f"{co.number} signed by {co.signer_name or 'the owner'}")
    _tell_owners(db, job, co, "Change Order Signed",
                 f"{co.signer_name or 'The owner'} signed {co.number} {co.title} on {job.name}: {money(co.amount)}. "
                 + (f"The contract is now {money(job.contract_value)}." if job.contract_value
                    else "The job has no contract value set, so nothing was added to it."))
    try:
        import workflows
        workflows.emit(db, "change_order.signed", subject=co, actor="",
                       extra={"job_id": job.id, "schedule_impact_days": co.schedule_impact_days})
    except Exception as e:   # noqa: BLE001 - an automation never costs a signature
        print(f"[construction-changes] emit: {e}")


def on_declined(db: Session, req, party=None, reason: str = "") -> None:
    co, job = _co_for(db, req)
    if co is None or job is None or co.status not in ("sent", "awaiting_approval"):
        return
    co.status, co.declined_at, co.modified_at = "declined", now(), now()
    co.decline_reason = (reason or "").strip()[:500]
    free_ticket(db, co)
    _activity(db, job, co, "declined", "", f"{co.number} declined" + (f": {co.decline_reason}" if co.decline_reason else ""))
    _tell_owners(db, job, co, "Change Order Declined",
                 f"{getattr(party, 'name', '') or co.signer_name or 'The owner'} declined {co.number} {co.title} on {job.name}"
                 + (f": {co.decline_reason[:200]}" if co.decline_reason else "."))
    try:
        import workflows
        workflows.emit(db, "change_order.declined", subject=co, actor="",
                       extra={"job_id": job.id, "reason": co.decline_reason or ""})
    except Exception as e:   # noqa: BLE001 - an automation never costs a decision
        print(f"[construction-changes] emit: {e}")


def on_voided(db: Session, req, actor: str = "") -> None:
    co, job = _co_for(db, req)
    if co is None or job is None or co.status in ("signed", "void", "declined"):
        return
    co.status, co.modified_at = "void", now()
    free_ticket(db, co)
    import construction_notify
    construction_notify.close_bells(db, ref_id=f"co:{co.id}", family=CO_FAMILY, kind="change_order",
                                    title="Change Order Voided", body=f"{co.number} {co.title} on {job.name} was voided.")
    _activity(db, job, co, "voided", actor or "", f"{co.number} voided")


def on_expired(db: Session, req) -> None:
    on_declined(db, req, None, "The signing link expired.")


def safe(fn, *a, **kw) -> None:
    """A problem here must never cost anyone their signature."""
    try:
        fn(*a, **kw)
    except Exception as e:   # pragma: no cover - logged, never raised
        print(f"[construction-changes] {getattr(fn, '__name__', fn)} failed: {type(e).__name__}: {e}")


def may_approve(db: Session, email: str, job) -> bool:
    """May this person be the change order's internal approver: they work
    here, run the job and may see its money (review M2 - they read the amount)."""
    import task_automation
    from routers.construction import _may_review, _may_see_cost
    ap = task_automation._person_user(db, email)
    return bool(ap) and _may_review(db, ap, job) and _may_see_cost(db, ap, job)


def hand_approvals(db: Session, leaver: str, to: str, why: str) -> set:
    """An approver left (leaver_asks.hand_on, 12/27/2026): the change orders
    waiting on them go to `to` when that person may approve one, else back to
    Draft for its writer to name someone who can. Returns the notice refs
    (`co:<id>`) that go on to `to`."""
    from sqlalchemy import func
    C, P = models.ConstructionChangeOrder, models.ConstructionProject
    refs = set()
    for co in (db.query(C).filter(func.lower(C.approver_email) == leaver, C.status == "awaiting_approval", C.deleted_at == "")
               .with_for_update().populate_existing().all()):
        job = db.get(P, co.project_id)
        if job is None:
            continue
        if to and to != (co.created_by or "").lower() and may_approve(db, to, job):
            co.approver_email, co.modified_at = to, now()
            import construction_company
            name = construction_company.people_names(db, [to]).get(to) or to
            _activity(db, job, co, "approver_changed", "", f"{co.number} waits on {name} now. {why}")
            refs.add(f"co:{co.id}")
            continue
        co.status, co.modified_at = "draft", now()
        co.declined_at = ""
        co.decline_reason = "Its approver left. Pick someone else to approve it, then send it again."
        _activity(db, job, co, "sent_back", "", f"{co.number} back to draft. {why}")
        for em in sorted({(co.created_by or "").lower(), *[(e or "").lower() for e in (job.manager_emails or [])]} - {"", leaver}):
            _bell(db, job, co, em, "Change Order Needs an Approver",
                  f"{co.number} {co.title} on {job.name}: its approver left. Pick someone else and send it again.")
    return refs


def void_envelope(db: Session, co, actor: str, reason: str) -> None:
    """Void the change order's open envelope (Nexus Sign's own row and log)."""
    from routers.esign import _log
    R = models.HrSignRequest
    req = (db.query(R).filter(R.id == co.esign_request_id).populate_existing().first() if co.esign_request_id else None)
    if req is not None and req.status == "completed":
        from fastapi import HTTPException
        raise HTTPException(409, "The owner has just signed this one - reload it.")
    if req is not None and req.status == "pending":
        req.status = "voided"
        _log(db, req.id, "voided", f"by {actor}: change order {co.number} voided - {reason}"[:500])


def ticket_labor(db: Session, user: dict, job, day: str, *, full: bool) -> dict:
    """The labor lines a field ticket can start from: the day's punches at
    the jobsite. A job reviewer gets each person's hours; anyone else one
    line with the crew's total (the hours-only rule - crews see their own)."""
    import construction_company
    import construction_labor
    worked = construction_labor.hours(db, job, date_from=day, date_to=day)
    by = dict(worked.get("byPerson") or {})
    if full:
        names = construction_company.people_names(db, list(by))
        lines = [{"email": e, "name": names.get(e, ""), "hours": h} for e, h in sorted(by.items())]
    else:
        lines = [{"email": "", "name": f"Crew ({len(by)} {'person' if len(by) == 1 else 'people'})",
                  "hours": round(sum(by.values()), 2)}] if by else []
    return {"date": day, "lines": lines, "total": round(sum(by.values()), 2), "people": len(by)}


def clean_labor(value) -> list:
    if value in (None, ""):
        return []
    if not isinstance(value, list) or len(value) > 60:
        raise ValueError("Labor is a list of people and hours.")
    out = []
    for x in value:
        if not isinstance(x, dict):
            raise ValueError("Each labor line needs hours.")
        try:
            h = round(float(x.get("hours") or 0), 2)
        except (TypeError, ValueError):
            raise ValueError("Hours must be a number.")
        if h < 0 or h > 24 * 7:
            raise ValueError("Hours must be between 0 and 168.")
        out.append({"email": str(x.get("email") or "").strip().lower()[:200],
                    "name": str(x.get("name") or "").strip()[:120], "hours": h})
    return out


def clean_materials(value) -> list:
    if value in (None, ""):
        return []
    if not isinstance(value, list) or len(value) > 80:
        raise ValueError("Materials is a list of lines.")
    out = []
    for x in value:
        if not isinstance(x, dict):
            raise ValueError("Each material line needs a description.")
        d = str(x.get("description") or "").strip()[:200]
        if not d:
            continue
        q = x.get("quantity")
        try:
            q = round(float(q), 3) if q not in (None, "") else None
        except (TypeError, ValueError):
            raise ValueError("A quantity must be a number.")
        out.append({"description": d, "quantity": q, "unit": str(x.get("unit") or "").strip()[:20]})
    return out


def find_ticket(db: Session, ticket_id: str) -> Optional[models.ConstructionFieldTicket]:
    t = db.get(models.ConstructionFieldTicket, ticket_id)
    return None if t is None or t.deleted_at else t
