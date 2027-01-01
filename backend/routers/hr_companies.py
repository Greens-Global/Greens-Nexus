"""Companies, their departments and signatures, and the work sites.

Split out of routers/hr.py on 12/30/2026, moved as it was. It adds its routes to
that file's router, and hr.py loads it and keeps every name: import from
`routers.hr`, never from here. A name read as `hr.x` lives there, or is one a
test replaces there.
"""
import asyncio
import department_teams
import httpx
import ipaddress
import json
import re
import uuid
from auth import is_team_scope
from database import get_db
from datetime import datetime, timezone
from fastapi import Depends, File, HTTPException, UploadFile
from models import (
    HrCandidate, HrCompanyHoliday, HrCompanyWorkSite, HrDepartment, HrEntity, HrHeadcountRequest, HrJobOpening,
    HrWorkSite, NexusEmployee, NexusGroup, NexusSetting)
from phone_format import standard as standard_phone
from pydantic import BaseModel
from services import logo_video
from sqlalchemy import func, or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session
from typing import List, Optional
from routers import hr
from routers.hr import router

# ---------------------------------------------------------------------------
# HR Section A - Companies/Entities + Work Sites (structural foundation)
# ---------------------------------------------------------------------------


class EntityIn(BaseModel):
    name:               str
    legal_name:         Optional[str] = ""
    country:            Optional[str] = ""
    region:             Optional[str] = ""   # US state (CA, TX) - picks the hiring documents for the place
    tax_id:             Optional[str] = ""
    registered_address: Optional[str] = ""   # legacy - the form now writes physical_address instead
    physical_address:   Optional[str] = ""
    mailing_address:    Optional[str] = ""
    signatory:          Optional[str] = ""
    logo_url:           Optional[str] = ""
    website:            Optional[str] = ""
    main_phone:         Optional[str] = ""
    main_phone_type:    Optional[str] = "phone"   # "phone" is the only one the UI offers now; "fax"/"telephone" only exist on rows from before Sep 22
    facebook_url:       Optional[str] = ""
    linkedin_url:       Optional[str] = ""
    twitter_url:        Optional[str] = ""
    instagram_url:      Optional[str] = ""
    notes:              Optional[str] = ""
    domains:            Optional[str] = ""   # comma-separated email domains
    work_email_domain:  Optional[str] = ""   # the one new work emails are made on
    manager_email:      Optional[str] = ""   # legacy mirror - kept for callers still reading the single field
    manager_emails:     Optional[list] = None   # company manager(s) (Nexus people or external users, Sep 29) - source of truth
    hr_contact_email:   Optional[str] = ""      # signs + finalizes timesheets (timesheet_review.py)
    it_contact_email:   Optional[str] = ""      # named in the new-hire welcome email (11/04/2026)
    signatory_email:    Optional[str] = ""      # the authorized signatory as a Nexus person (HR packets, Oct 14)
    invoice_recipients: Optional[list] = None   # who gets a contractor's approved invoice by email (Oct 21)


class EntityUpdate(BaseModel):
    name:               Optional[str] = None
    legal_name:         Optional[str] = None
    country:            Optional[str] = None
    region:             Optional[str] = None
    tax_id:             Optional[str] = None
    registered_address: Optional[str] = None
    physical_address:   Optional[str] = None
    mailing_address:    Optional[str] = None
    signatory:          Optional[str] = None
    logo_url:           Optional[str] = None
    website:            Optional[str] = None
    main_phone:         Optional[str] = None
    main_phone_type:    Optional[str] = None
    facebook_url:       Optional[str] = None
    linkedin_url:       Optional[str] = None
    twitter_url:        Optional[str] = None
    instagram_url:      Optional[str] = None
    signature_template: Optional[str] = None
    signature_color:    Optional[str] = None
    notes:              Optional[str] = None
    domains:            Optional[str] = None
    work_email_domain:  Optional[str] = None
    manager_email:      Optional[str] = None
    manager_emails:     Optional[list] = None
    hr_contact_email:   Optional[str] = None
    it_contact_email:   Optional[str] = None
    signatory_email:    Optional[str] = None
    invoice_recipients: Optional[list] = None


def _norm_emails(emails) -> list:
    """Free emails (no Nexus login needed): trimmed, lowercased, must carry an
    @, no repeats, order kept."""
    out = []
    for e in emails or []:
        e = str(e or "").strip().lower()
        if "@" in e and e not in out:
            out.append(e)
    return out


def _check_signatory_email(db: Session, email: str) -> str:
    """The Authorized Signatory is picked from Nexus People - a person who can
    sign in Nexus, never a free email."""
    e = (email or "").strip().lower()
    if e and not db.query(NexusEmployee).filter(NexusEmployee.work_email == e,
                                                 NexusEmployee.status.in_(("active", "onboarding"))).first():
        raise HTTPException(400, "The Authorized Signatory must be an active person in Nexus People.")
    return e


def _check_hr_contacts(db: Session, value: str, held: str = "") -> str:
    """The HR contact: one email or a comma list (hr_access.hr_contacts), each
    NEW one an active person in Nexus People - never a free email. Ones the
    company already holds (`held`) are not re-judged, so a save never fails
    on a contact set before this check."""
    emails = [e.strip().lower() for e in (value or "").split(",") if e.strip()]
    kept = {e.strip().lower() for e in (held or "").split(",") if e.strip()}
    for e in [x for x in emails if x not in kept]:
        if not (db.query(NexusEmployee.id)
                  .filter(func.lower(NexusEmployee.work_email) == e,
                          NexusEmployee.status.in_(("active", "onboarding"))).first()):
            raise HTTPException(400, f"The HR Contact must be an active person in Nexus People - {e} is not.")
    return ", ".join(dict.fromkeys(emails))


# Holding either of these makes a person HR for the company (hr_access) or its
# signer: reading confidential HR tickets, final approvals, HR Only fields,
# finalizing probation. A People editor grant alone must not hand that to
# anyone - themselves included (People review, Neil 11/11/2026: "fix what you
# think"). Only wide HR (an Administrator / Super Administrator, or Full
# People) inside their reach changes them; the form may send its copy back.
_HR_POWER_FIELDS = {"hr_contact_email": "HR Contact", "signatory_email": "Authorized Signatory"}


def _guard_hr_power_fields(db: Session, user: dict, row, fields: dict) -> None:
    import hr_access
    if hr_access.wide_hr(db, user):
        return
    for key, label in _HR_POWER_FIELDS.items():
        new = fields.get(key)
        if new is None:
            continue
        norm = lambda v: sorted(e.strip().lower() for e in (v or "").split(",") if e.strip())  # noqa: E731
        if norm(new) != norm(getattr(row, key, "") if row is not None else ""):
            raise HTTPException(403, f"Only an Administrator or a Full People grant can set the {label}.")


def _norm_manager_emails(manager_email, manager_emails) -> tuple:
    """Normalize whichever of manager_email/manager_emails a caller sent into
    (mirror_email, emails_list) - manager_emails (the list) wins when both are
    present, same primary-mirror shape as Task.assignee_email/assignee_emails."""
    if manager_emails is not None:
        emails = [e.strip().lower() for e in manager_emails if isinstance(e, str) and e.strip()]
        return (emails[0] if emails else ""), emails
    single = (manager_email or "").strip().lower()
    return single, ([single] if single else [])


def _norm_region(value) -> str:
    """A state code (CA, TX) - letters only, uppercase."""
    return re.sub(r"[^A-Za-z]", "", str(value or "")).upper()[:3]


def _serialize_entity(e: HrEntity) -> dict:
    return {
        "id": e.id, "name": e.name, "legalName": e.legal_name, "country": e.country, "region": e.region or "",
        "taxId": e.tax_id, "registeredAddress": e.registered_address, "signatory": e.signatory,
        # physicalAddress falls back to the legacy registered_address field for a
        # row that predates the physical/mailing split - the one-shot startup
        # backfill already copies it across, this just covers a row written
        # between deploy and that backfill running.
        "physicalAddress": e.physical_address or e.registered_address or "",
        "mailingAddress": e.mailing_address or "",
        "logoUrl": e.logo_url, "website": e.website or "", "mainPhone": e.main_phone or "",
        "mainPhoneType": e.main_phone_type or "phone",
        "facebookUrl": e.facebook_url or "", "linkedinUrl": e.linkedin_url or "",
        "twitterUrl": e.twitter_url or "", "instagramUrl": e.instagram_url or "",
        "signatureTemplate": e.signature_template or "classic",
        "signatureColor": e.signature_color or "",
        "notes": e.notes, "domains": e.domains or "", "workEmailDomain": e.work_email_domain or "",
        "managerEmail": e.manager_email or "",
        "managerEmails": e.manager_emails or ([e.manager_email] if e.manager_email else []),
        "hrContactEmail": e.hr_contact_email or "",
        "itContactEmail": e.it_contact_email or "",
        "signatoryEmail": getattr(e, "signatory_email", "") or "",
        "invoiceRecipients": e.invoice_recipients or [],
        "createdAt": e.created_at, "updatedAt": e.updated_at,
    }


# What a manager's People list needs of a company: its name, and the badge beside it.
_TEAM_ENTITY = ("id", "name", "legalName", "country", "region", "logoUrl")


def _team_entity(e: HrEntity) -> dict:
    """A company as a manager gets it (People review, 01/01/2027): the tax ID,
    HR's notes, the contacts and who gets the invoices were sent to them and
    never shown. The same keys, blank, so no screen has to ask which it got."""
    return {k: v if k in _TEAM_ENTITY else type(v)() if v is not None else ""
            for k, v in _serialize_entity(e).items()}


@router.get("/entities")
def list_entities(user: dict = Depends(hr.require_hr_read), db: Session = Depends(get_db)):
    scope = hr.hr_scope(user, db)
    q = db.query(HrEntity)
    if is_team_scope(scope):
        # Their team's companies, for the names on the cards - nothing else.
        ids = {c for (c,) in hr._scoped(db.query(NexusEmployee.company), scope).all() if c}
        q = q.filter(HrEntity.id.in_(sorted(ids)))
    elif scope is not None:
        q = q.filter(HrEntity.id.in_(scope))
    rows = q.order_by(HrEntity.name).all()
    return [_team_entity(e) if is_team_scope(scope) else _serialize_entity(e) for e in rows]


@router.post("/entities")
def create_entity(body: EntityIn, user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
    hr._require_unrestricted(user, db)
    _guard_hr_power_fields(db, user, None, {"hr_contact_email": body.hr_contact_email,
                                            "signatory_email": body.signatory_email})
    if not body.name.strip():
        raise HTTPException(400, "name is required")
    now = datetime.now(timezone.utc).isoformat()
    mgr_email, mgr_emails = _norm_manager_emails(body.manager_email, body.manager_emails)
    row = HrEntity(
        id=str(uuid.uuid4()), name=body.name.strip(), legal_name=(body.legal_name or "").strip(),
        country=(body.country or "").strip(), tax_id=(body.tax_id or "").strip(),
        region=_norm_region(body.region),
        registered_address=(body.registered_address or "").strip(),
        physical_address=(body.physical_address or "").strip(), mailing_address=(body.mailing_address or "").strip(),
        signatory=(body.signatory or "").strip(),
        logo_url=(body.logo_url or "").strip(), website=(body.website or "").strip(),
        main_phone=standard_phone(body.main_phone or "", body.country or ""),
        main_phone_type=(body.main_phone_type or "phone").strip() or "phone",
        facebook_url=(body.facebook_url or "").strip(), linkedin_url=(body.linkedin_url or "").strip(),
        twitter_url=(body.twitter_url or "").strip(), instagram_url=(body.instagram_url or "").strip(),
        notes=body.notes or "",
        domains=hr._norm_domains(body.domains or ""), work_email_domain=hr._one_domain(body.work_email_domain),
        manager_email=mgr_email, manager_emails=mgr_emails,
        hr_contact_email=_check_hr_contacts(db, body.hr_contact_email or ""),
        it_contact_email=(body.it_contact_email or "").strip().lower(),
        signatory_email=_check_signatory_email(db, body.signatory_email or ""),
        invoice_recipients=_norm_emails(body.invoice_recipients),
        created_by=user["email"], created_at=now, updated_at=now,
    )
    db.add(row)
    hr._assign_company_by_domain(db, row)
    db.commit(); db.refresh(row)
    return _serialize_entity(row)


@router.patch("/entities/{entity_id}")
def update_entity(entity_id: str, body: EntityUpdate, user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
    row = db.query(HrEntity).filter(HrEntity.id == entity_id).first()
    if not row:
        raise HTTPException(404, "Entity not found")
    scope = hr.hr_scope(user, db)
    if scope is not None and entity_id not in scope:
        raise HTTPException(404, "Entity not found")
    # Email domains drive _assign_company_by_domain, which re-tags every UNTAGGED
    # (company=='') employee on that domain into this company - a re-tag escape
    # that would pull people the scoped admin must not see into their scope. Only
    # a company-wide admin may touch domains, and only their edits run the
    # domain-based auto-assignment. The form may send its copy back: only a
    # CHANGE is refused (11/02/2026), and the unchanged value is not re-saved.
    if scope is not None and body.domains is not None:
        if set(hr._norm_domains(body.domains).split(",")) - {""} != set(hr._norm_domains(row.domains or "").split(",")) - {""}:
            raise HTTPException(403, "Only a company-wide admin can change a company's email domains")
        body.domains = None
    if body.name is not None and not body.name.strip():
        raise HTTPException(400, "name cannot be empty")
    if body.signature_template is not None:
        from routers.myhr import SIGNATURE_TEMPLATES
        if body.signature_template not in SIGNATURE_TEMPLATES:
            raise HTTPException(400, "Unknown signature template")
    if body.signature_color is not None:
        import email_theme
        color = body.signature_color.strip()
        if color and not email_theme.normalize_hex(color):
            raise HTTPException(400, "Signature color must be a hex color such as #1f8a4d")
        body.signature_color = email_theme.normalize_hex(color) or ""
    fields = body.model_dump(exclude_unset=True)
    _guard_hr_power_fields(db, user, row, fields)
    # manager_emails (the list) is the source of truth whenever the request sends
    # it - skip the plain manager_email key entirely so processing order can't
    # make a stale single value win over it (matches _norm_manager_emails).
    has_manager_emails = "manager_emails" in fields and fields["manager_emails"] is not None
    for key, value in fields.items():
        if value is None or (key == "manager_email" and has_manager_emails):
            continue
        if key == "domains":
            value = hr._norm_domains(value)
        elif key == "work_email_domain":
            value = hr._one_domain(value)
        elif key == "hr_contact_email":
            value = _check_hr_contacts(db, value, row.hr_contact_email or "")
        elif key in ("manager_email", "it_contact_email"):
            value = value.strip().lower()
        elif key == "signatory_email":
            value = _check_signatory_email(db, value)
        elif key == "invoice_recipients":
            value = _norm_emails(value)
        elif key == "region":
            value = _norm_region(value)
        elif key == "manager_emails":
            mgr_email, value = _norm_manager_emails(None, value)
            row.manager_email = mgr_email
        elif key == "main_phone":
            value = standard_phone(value, fields.get("country") or row.country or "")
        setattr(row, {"legal_name": "legal_name", "tax_id": "tax_id", "registered_address": "registered_address"}.get(key, key),
                value.strip() if isinstance(value, str) and key != "notes" else value)
    row.updated_at = datetime.now(timezone.utc).isoformat()
    if scope is None:
        hr._assign_company_by_domain(db, row)
    db.commit(); db.refresh(row)
    return _serialize_entity(row)


def _count_phrase(n: int, one: str, many: str, binned: int = 0, binned_word: str = "") -> str:
    text = f"{n} {one if n == 1 else many}"
    return f"{text} ({binned} {binned_word})" if binned else text


def _join_phrases(parts: list) -> str:
    return parts[0] if len(parts) == 1 else ", ".join(parts[:-1]) + " and " + parts[-1]


def _entity_references(db: Session, entity_id: str) -> list:
    """What still points at a company, as phrases for the 409 ("12 employees").

    Nothing here has a foreign key, so a deleted company leaves every one of
    these holding an id that resolves to nothing - and the company walls
    (auth.company_scope) then show those people and records to nobody.

    Removed people, trashed tasks and deleted tickets are counted as well
    (include_deleted): each can be restored, and would come back pointing at a
    company that is gone. The message calls them out because the person
    deleting the company cannot see them in the normal lists."""
    from models import (Document, ExternalLink, HrChecklist, HrLifeEvent, HrSignRequest,
                        HrSignTemplate, Item, NexusAccessScope, NexusGroup, Requisition, Task,
                        TaskTicket)

    def _n(model, column):
        return db.query(model).filter(column == entity_id).count()

    def _soft(model, column):
        q = db.query(model).execution_options(include_deleted=True).filter(column == entity_id)
        return q.count(), q.filter(model.deleted_at != "", model.deleted_at.isnot(None)).count()

    # A link lists the companies it is shown to and [] means every company, so
    # dropping the id from a one-company link would show it to everyone.
    links = sum(1 for (ids,) in db.query(ExternalLink.companies).all()
                if isinstance(ids, list) and entity_id in ids)
    # 'entity' scope rows are what confine a person to this company. They block
    # instead of going with it: a person left with no scope rows reads as
    # unrestricted (auth.hr_scope).
    scopes = (db.query(NexusAccessScope)
              .filter(NexusAccessScope.scope_type == "entity",
                      NexusAccessScope.scope_id == entity_id).count())
    parts = []
    for (count, binned), one, many, binned_word in (
        (_soft(NexusEmployee, NexusEmployee.company), "employee", "employees", "removed, still restorable"),
        ((_n(HrCandidate, HrCandidate.company), 0), "candidate", "candidates", ""),
        ((_n(HrDepartment, HrDepartment.company_id), 0), "department", "departments", ""),
        ((_n(NexusGroup, NexusGroup.company_id), 0), "role or group", "roles or groups", ""),
        ((scopes, 0), "access scope", "access scopes", ""),
        ((_n(Item, Item.company_id), 0), "inventory item", "inventory items", ""),
        (_soft(Task, Task.company_id), "task", "tasks", "in the trash"),
        (_soft(TaskTicket, TaskTicket.company_id), "ticket", "tickets", "deleted, still restorable"),
        ((_n(Requisition, Requisition.company_id), 0), "requisition", "requisitions", ""),
        ((_n(Document, Document.entity_id), 0), "document", "documents", ""),
        ((_n(HrSignTemplate, HrSignTemplate.entity_id), 0), "signing template", "signing templates", ""),
        ((_n(HrSignRequest, HrSignRequest.entity_id), 0), "signing envelope", "signing envelopes", ""),
        ((_n(HrLifeEvent, HrLifeEvent.entity_id), 0), "HR life event", "HR life events", ""),
        ((_n(HrChecklist, HrChecklist.company), 0), "checklist", "checklists", ""),
        ((links, 0), "app link", "app links", ""),
    ):
        if count:
            parts.append(_count_phrase(count, one, many, binned, binned_word))
    return parts


@router.delete("/entities/{entity_id}")
def delete_entity(entity_id: str, user: dict = Depends(hr.require_hr_delete), db: Session = Depends(get_db)):
    """Deletes a company that nothing points at any more - 409 otherwise.

    What is purely the company's own setup goes with it in the same
    transaction: its work-site picks (the sites stay in the library), its
    holiday calendar, its monitoring policy, its packet settings and checklist
    templates, and the ticket-desk settings of its departments."""
    hr._require_unrestricted(user, db)
    row = db.query(HrEntity).filter(HrEntity.id == entity_id).first()
    if row:
        refs = _entity_references(db, entity_id)
        if refs:
            raise HTTPException(409, f"This company still has {_join_phrases(refs)}. Move or remove them first.")
        from models import HrChecklistTemplate, HrHolidayPolicyAssignment, HrPacketSetting, MonitoringPolicy, TicketDepartment
        for model, column in ((HrCompanyWorkSite, HrCompanyWorkSite.company_id),
                              (HrCompanyHoliday, HrCompanyHoliday.company_id),
                              (HrHolidayPolicyAssignment, HrHolidayPolicyAssignment.company_id),
                              (MonitoringPolicy, MonitoringPolicy.company_id),
                              (HrPacketSetting, HrPacketSetting.entity_id),
                              (HrChecklistTemplate, HrChecklistTemplate.entity_id),
                              (TicketDepartment, TicketDepartment.company_id)):
            db.query(model).filter(column == entity_id).delete(synchronize_session=False)
        # The legacy one-company pointer on a library site (see HrWorkSite).
        db.query(HrWorkSite).filter(HrWorkSite.company == entity_id).update(
            {HrWorkSite.company: ""}, synchronize_session=False)
        db.delete(row); db.commit()
    return {"ok": True}


@router.post("/entities/{entity_id}/logo")
async def upload_entity_logo(entity_id: str, file: UploadFile = File(...),
                             user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
    """Company logo for branding/signature use - same avatar bucket and size
    limit as employee photos (Sep 16, Neil: consistent company branding).

    Also accepts MP4 and MOV (Sep 17, Pranshu: "convenient to upload any live
    signature") - converted server-side to an animated GIF before storage,
    since no email client plays a raw video in a signature. The conversion
    is real CPU work (a worst-case noisy clip took 45s in testing), so it
    runs in a thread with a hard timeout rather than blocking this async
    endpoint - see main.py's reminders_loop for the same to_thread pattern
    and why it matters (Aug 2 instance-wide freeze incident).

    The endpoint stays `async` for that timeout, so the queries and the
    storage POST go to threads as well. The request's session is only ever
    used by one of those calls at a time, never by the loop alongside."""
    def _find():
        row = db.query(HrEntity).filter(HrEntity.id == entity_id).first()
        if not row:
            raise HTTPException(404, "Entity not found")
        scope = hr.hr_scope(user, db)
        if scope is not None and entity_id not in scope:
            raise HTTPException(404, "Entity not found")
        return row

    row = await asyncio.to_thread(_find)

    content_type = file.content_type or ""
    # Browsers send video/quicktime for .mov; some send video/mp4 for both
    # containers after a client-side re-mux, so fall back to the filename
    # suffix when the content-type alone can't tell them apart.
    _VIDEO_EXTENSIONS = {"video/mp4": ".mp4", "video/quicktime": ".mov"}
    video_ext = _VIDEO_EXTENSIONS.get(content_type)
    if not video_ext and (file.filename or "").lower().endswith((".mp4", ".mov")):
        video_ext = "." + file.filename.rsplit(".", 1)[-1].lower()
    if video_ext:
        data = await file.read()
        if len(data) > logo_video.MAX_SOURCE_VIDEO_BYTES:
            raise HTTPException(400, f"Video must be under {logo_video.MAX_SOURCE_VIDEO_BYTES // (1024 * 1024)} MB")
        try:
            data = await asyncio.wait_for(
                asyncio.to_thread(logo_video.video_to_gif, data, video_ext), timeout=60)
        except asyncio.TimeoutError:
            raise HTTPException(400, "Video took too long to convert - try a shorter or simpler clip")
        except logo_video.VideoConversionError as exc:
            raise HTTPException(400, str(exc))
        ext, content_type = "gif", "image/gif"
    else:
        ext = hr._IMAGE_TYPES.get(content_type)
        if not ext:
            raise HTTPException(400, "Logo must be JPEG, PNG, WebP, GIF, MP4, or MOV")
        data = await file.read()
        if len(data) > hr._MAX_AVATAR_BYTES:
            raise HTTPException(400, "Logo must be under 5 MB")

    def _store():
        path = f"entities/{entity_id}/{uuid.uuid4()}.{ext}"
        resp = httpx.post(
            f"{hr._SUPABASE_URL}/storage/v1/object/{hr._AVATAR_BUCKET}/{path}",
            headers={**hr._storage_headers(), "Content-Type": content_type,
                     "cache-control": "max-age=31536000"},
            content=data, timeout=60,
        )
        if not resp.is_success:
            # 424, not 502 (People review, 12/29/2026): the network in front
            # swaps a 502's body for its own page - see push_to_entra.
            raise HTTPException(424, f"Storage upload failed: {resp.text[:200]}")
        row.logo_url = f"{hr._SUPABASE_URL}/storage/v1/object/public/{hr._AVATAR_BUCKET}/{path}"
        row.updated_at = datetime.now(timezone.utc).isoformat()
        db.commit(); db.refresh(row)
        return _serialize_entity(row)

    return await asyncio.to_thread(_store)


@router.get("/entities/{entity_id}/signature-templates")
def entity_signature_templates(entity_id: str, color: Optional[str] = None,
                               user: dict = Depends(hr.require_hr_read), db: Session = Depends(get_db)):
    """Every signature template pre-rendered with this company's real
    branding + placeholder person data, for the Settings picker (Pranshu,
    Sep 16: template is a company-wide admin choice, not personal; Sep 19:
    sign-off moved OUT to My Profile - each employee sets their own, admin
    no longer controls or previews it here)."""
    row = db.query(HrEntity).filter(HrEntity.id == entity_id).first()
    if not row:
        raise HTTPException(404, "Entity not found")
    scope = hr.hr_scope(user, db)
    if scope is not None and entity_id not in scope:
        raise HTTPException(404, "Entity not found")
    from routers.myhr import admin_preview_templates, template_id
    import email_theme
    # `color` previews an unsaved pick; anything that is not a hex is ignored.
    pick = email_theme.normalize_hex(color or "") if color is not None else None
    return {
        "templates": admin_preview_templates(row, pick),
        "template": template_id(row.signature_template),
        "color": row.signature_color or "",
    }


# ── Sender template overrides - global, not tied to any company (Sep 22,
# Pranshu: "it will be for all whom email id we are adding so it should not
# be company specific"). Storage/validation logic lives in myhr.py
# (get_sender_overrides, SENDER_OVERRIDES_SETTING_KEY) since myhr.py is what
# actually renders them; this router only exposes the admin CRUD surface.
_MAX_SENDER_OVERRIDE_CUSTOM_FIELDS = 12


def _clean_custom_fields(raw) -> list:
    out = []
    for item in (raw or [])[:_MAX_SENDER_OVERRIDE_CUSTOM_FIELDS]:
        label = str((item or {}).get("label", "")).strip()[:60]
        value = str((item or {}).get("value", "")).strip()[:200]
        if label or value:
            out.append({"label": label, "value": value})
    return out


class SenderOverridesIn(BaseModel):
    """The whole list, or (01/01/2027) only what changed: `changed` groups
    replace the saved one with their id or join the end, `removed` ids go."""
    overrides: Optional[list] = None
    changed:   Optional[list] = None
    removed:   Optional[list] = None


def _sender_overrides_wide(db: Session, user: dict) -> bool:
    """May this caller read and change the sender overrides - company-wide
    People access (no company wall, no company-limited or team People grant)?"""
    from auth import company_scope
    return company_scope(user, db) is None and hr.hr_scope(user, db) is None


@router.get("/signature-sender-overrides")
def get_signature_sender_overrides(user: dict = Depends(hr.require_hr_read), db: Session = Depends(get_db)):
    from routers.myhr import get_sender_overrides, _render_override_signature, SIGNATURE_TEMPLATES
    # The overrides apply in every company and name addresses from any of
    # them (11/02/2026): a caller whose People reach is walled or limited
    # to some companies sees none; only a Super Administrator changes them.
    overrides = get_sender_overrides(db) if _sender_overrides_wide(db, user) else []
    return {
        "templates": [{"id": tid, "label": label} for tid, (label, _) in SIGNATURE_TEMPLATES.items()],
        # previewHtml is the SAVED state, re-rendered on every load - not live
        # while the admin is still typing, that's what the /preview endpoint
        # below is for.
        "senderOverrides": [{**grp, "previewHtml": _render_override_signature(grp)["html"]} for grp in overrides],
    }


def _clean_sender_overrides(groups) -> list:
    """The groups as stored; one with no address in it is left out."""
    from routers.myhr import SIGNATURE_TEMPLATES, _OVERRIDE_FIELD_KEYS, _TEMPLATE_ALIASES
    import email_theme
    cleaned = []
    for grp in groups or []:
        if not isinstance(grp, dict):
            continue
        tmpl = _TEMPLATE_ALIASES.get(grp.get("template"), grp.get("template"))
        if tmpl not in SIGNATURE_TEMPLATES:
            raise HTTPException(400, "Unknown signature template in sender override")
        # Free-typed (Sep 22, Pranshu: "admin should have the control to type
        # down the email id") - not restricted to Nexus employees, since this
        # is exactly how a shared mailbox with no HR record gets covered.
        # Only a bare "contains @" sanity check, no directory lookup.
        emails = sorted({str(x).strip().lower() for x in (grp.get("emails") or []) if "@" in str(x).strip()})
        if not emails:
            continue
        raw_fields = grp.get("fields") or {}
        fields = {k: str(raw_fields.get(k) or "").strip()[:300] for k in _OVERRIDE_FIELD_KEYS}
        fields["accent"] = email_theme.normalize_hex(fields["accent"]) or ""
        custom_fields = _clean_custom_fields(grp.get("customFields"))
        # Whatever order the admin last dragged into - only ever read back
        # key-by-key (myhr._ordered_row_values skips anything unrecognized),
        # so no validation needed beyond "is a list".
        field_order = [str(k) for k in (grp.get("fieldOrder") or []) if isinstance(k, str)]
        cleaned.append({
            "id": str(grp.get("id") or uuid.uuid4()),
            "label": str(grp.get("label") or "").strip()[:80],
            "emails": emails,
            "template": tmpl,
            "fields": fields,
            "customFields": custom_fields,
            "fieldOrder": field_order,
        })
    return cleaned


def _merge_sender_overrides(stored: list, changed: list, removed: list) -> list:
    """`stored` with the changes laid over it: the others, and the order, stay."""
    new = {g["id"]: g for g in _clean_sender_overrides(changed)}
    sent = {str(g.get("id") or "") for g in changed or [] if isinstance(g, dict)}
    gone = ({str(i) for i in removed or []} | (sent - set(new))) - {""}      # no address left = no override, as in a whole save
    out = []
    for g in stored:
        gid = str(g.get("id") or "") if isinstance(g, dict) else ""
        if gid in new:
            out.append(new.pop(gid))
        elif not gid or gid not in gone:
            out.append(g)
    return out + list(new.values())


@router.put("/signature-sender-overrides")
def save_signature_sender_overrides(body: SenderOverridesIn,
                                    user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
    from routers.myhr import SENDER_OVERRIDES_SETTING_KEY, get_sender_overrides
    import scoped_settings
    # Every company shares them (Neil, 11/02/2026): a Super Administrator's
    # to change; company-wide HR reads them (read only on the screen).
    import settings_walls
    settings_walls.require_super_admin_for_org(db, user, "Changing the sender template overrides")
    if body.overrides is None and body.changed is None and body.removed is None:
        raise HTTPException(400, "Nothing to save")
    row = scoped_settings.lock_row(db, SENDER_OVERRIDES_SETTING_KEY)
    if row is None:
        try:
            with db.begin_nested():
                db.add(NexusSetting(key=SENDER_OVERRIDES_SETTING_KEY, value="[]"))
        except IntegrityError:
            pass      # another first save a moment ago: merge into theirs
        row = scoped_settings.lock_row(db, SENDER_OVERRIDES_SETTING_KEY)
    if body.overrides is not None:
        cleaned = _clean_sender_overrides(body.overrides)
    else:
        cleaned = _merge_sender_overrides(get_sender_overrides(db), body.changed, body.removed)
    row.value = json.dumps(cleaned)
    row.updated_by = user["email"]
    row.updated_at = datetime.now(timezone.utc).isoformat()
    db.commit()
    return get_signature_sender_overrides(user=user, db=db)


class SenderOverridePreviewIn(BaseModel):
    template: str = "classic"
    fields: Optional[dict] = None
    custom_fields: Optional[list] = None
    field_order: Optional[list] = None


@router.post("/signature-sender-overrides/preview")
def preview_sender_override(body: SenderOverridePreviewIn,
                            user: dict = Depends(hr.require_hr_read), db: Session = Depends(get_db)):
    """Live preview while the admin is still editing an override in the
    modal - nothing here is persisted. Reuses the exact same render path a
    real send would take (myhr._render_override_signature), so what's shown
    here is guaranteed to match what actually goes out."""
    from routers.myhr import _render_override_signature, _OVERRIDE_FIELD_KEYS, template_id
    tmpl = template_id(body.template)
    raw_fields = body.fields or {}
    grp = {
        "template": tmpl,
        "fields": {k: str(raw_fields.get(k) or "") for k in _OVERRIDE_FIELD_KEYS},
        "customFields": _clean_custom_fields(body.custom_fields),
        "fieldOrder": [str(k) for k in (body.field_order or []) if isinstance(k, str)],
    }
    return _render_override_signature(grp)


@router.post("/signature-sender-overrides/logo")
def upload_sender_override_logo(file: UploadFile = File(...),
                                user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
    """Upload-and-return-a-URL only (Sep 22, Pranshu: "should be same as we
    upload in for normal employee") - an override isn't its own DB row (it
    lives inside the global signature-sender-overrides setting, only written
    on the section's whole-list Save), so there's no row here to attach the
    URL to; the frontend puts the returned URL straight into the in-progress
    override's fields.logoUrl."""
    import settings_walls
    settings_walls.require_super_admin_for_org(db, user, "Uploading a sender override logo")
    ext = hr._IMAGE_TYPES.get(file.content_type or "")
    if not ext:
        raise HTTPException(400, "Logo must be JPEG, PNG, WebP, or GIF")
    data = file.file.read()
    if len(data) > hr._MAX_AVATAR_BYTES:
        raise HTTPException(400, "Logo must be under 5 MB")
    path = f"signature-sender-overrides/{uuid.uuid4()}.{ext}"
    resp = httpx.post(
        f"{hr._SUPABASE_URL}/storage/v1/object/{hr._AVATAR_BUCKET}/{path}",
        headers={**hr._storage_headers(), "Content-Type": file.content_type, "cache-control": "max-age=31536000"},
        content=data, timeout=60,
    )
    if not resp.is_success:
        # 424, not 502 (People review, 12/29/2026) - see push_to_entra.
        raise HTTPException(424, f"Storage upload failed: {resp.text[:200]}")
    return {"logoUrl": f"{hr._SUPABASE_URL}/storage/v1/object/public/{hr._AVATAR_BUCKET}/{path}"}


# ── Group manager - one person overseeing ALL companies (the escalation step
# above each company's manager). A singleton, stored in nexus_settings.

_GROUP_MANAGER_KEY = "hr.group_manager_email"


class GroupManagerIn(BaseModel):
    email: Optional[str] = ""


@router.get("/group-manager")
def get_group_manager(user: dict = Depends(hr.require_hr_read), db: Session = Depends(get_db)):
    row = db.query(NexusSetting).filter(NexusSetting.key == _GROUP_MANAGER_KEY).first()
    return {"email": (row.value if row else "") or ""}


@router.put("/group-manager")
def set_group_manager(body: GroupManagerIn, user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
    hr._require_unrestricted(user, db)   # oversees ALL companies by definition
    row = db.query(NexusSetting).filter(NexusSetting.key == _GROUP_MANAGER_KEY).first()
    if not row:
        row = NexusSetting(key=_GROUP_MANAGER_KEY)
        db.add(row)
    row.value = (body.email or "").strip().lower()
    row.updated_by = user["email"]
    row.updated_at = datetime.now(timezone.utc).isoformat()
    db.commit()
    return {"email": row.value}


# ── Departments - scoped to a company, NOT a Nexus-wide hardcoded list ──────────
# Companies are global (HrEntity); each one owns its own editable department set.
# Greens Global is seeded from the legacy hardcoded list the first time its
# departments are read; every other company starts empty. Whatever departments
# already exist as free-text on employee rows are backfilled non-destructively so
# nothing breaks the day we switch the form to this dropdown.
_DEFAULT_DEPTS = ["Operations", "Accounting", "IT", "Construction", "Facilities", "Marketing", "Real Estate", "Administration", "HR"]


def _dept_key(s: str) -> str:
    return (s or "").strip().lower()


def _is_primary_greens(e: HrEntity) -> bool:
    # Tolerate legal suffixes/punctuation: "Greens Global, Inc." must still match
    # (an exact-string check here once left the primary entity unseeded - the Add
    # Employee department dropdown came up empty and blocked the whole form).
    key = re.sub(r"[^a-z ]", "", _dept_key(e.name)).strip()
    return key == "greens" or key.startswith("greens global")


def _ensure_departments(db: Session, entity: HrEntity) -> None:
    """Seed + backfill this company's department list, idempotently."""
    existing = db.query(HrDepartment).filter(HrDepartment.company_id == entity.id).all()
    have = {_dept_key(d.name) for d in existing}
    now = datetime.now(timezone.utc).isoformat()
    nxt = max([d.sort_order for d in existing], default=-1) + 1
    to_add = []
    # 1) seed the standard list onto the primary Greens entity if it has none yet
    if not existing and _is_primary_greens(entity):
        to_add = list(_DEFAULT_DEPTS)
    # 2) backfill any department strings already sitting on this company's employees
    used = db.query(NexusEmployee.department).filter(NexusEmployee.company == entity.id).distinct().all()
    entity_key = _dept_key(entity.name or "")   # never let the company's OWN name become a department
    for (name,) in used:
        name = (name or "").strip()
        if not name or _dept_key(name) == entity_key:
            continue
        if _dept_key(name) not in have and name not in to_add:
            to_add.append(name)
    for name in to_add:
        if _dept_key(name) in have:
            continue
        db.add(HrDepartment(id=str(uuid.uuid4()), company_id=entity.id, name=name, sort_order=nxt, created_by="system", created_at=now))
        have.add(_dept_key(name)); nxt += 1
    if to_add:
        db.commit()


def _serialize_dept(d: HrDepartment) -> dict:
    return {"id": d.id, "name": d.name, "sortOrder": d.sort_order,
            "leadEmail": d.lead_email or "", "backupEmail": d.backup_email or "",
            # Weather Calls (Neil, 10/29/2026, weather_scope.py).
            "weather": bool(int(d.weather or 0)),
            # Its team in Microsoft Teams (Neil, 12/24/2026, department_teams.py).
            "team": department_teams.team_of(d)}


@router.get("/entities/{entity_id}/departments")
def list_departments(entity_id: str, user: dict = Depends(hr.require_hr_read), db: Session = Depends(get_db)):
    entity = db.query(HrEntity).filter(HrEntity.id == entity_id).first()
    if not entity:
        raise HTTPException(404, "Company not found")
    scope = hr.hr_scope(user, db)
    if scope is not None and entity_id not in scope:
        raise HTTPException(404, "Company not found")
    _ensure_departments(db, entity)
    rows = db.query(HrDepartment).filter(HrDepartment.company_id == entity_id).order_by(HrDepartment.sort_order, HrDepartment.name).all()
    return [_serialize_dept(d) for d in rows]


class DepartmentIn(BaseModel):
    name: str
    lead_email: str = ""     # the department head (Oct 15 2026) - optional when adding


@router.post("/entities/{entity_id}/departments", status_code=201)
def add_department(entity_id: str, body: DepartmentIn, user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
    entity = db.query(HrEntity).filter(HrEntity.id == entity_id).first()
    if not entity:
        raise HTTPException(404, "Company not found")
    scope = hr.hr_scope(user, db)
    if scope is not None and entity_id not in scope:
        raise HTTPException(404, "Company not found")
    name = (body.name or "").strip()
    if not name:
        raise HTTPException(400, "Department name cannot be empty")
    if len(name) > 40:
        raise HTTPException(400, "Department name is too long (40 characters max)")
    if _dept_key(name) == _dept_key(entity.name or ""):
        raise HTTPException(400, "A department can't have the same name as the company")
    _ensure_departments(db, entity)
    rows = db.query(HrDepartment).filter(HrDepartment.company_id == entity_id).all()
    if any(_dept_key(r.name) == _dept_key(name) for r in rows):
        return [_serialize_dept(d) for d in sorted(rows, key=lambda d: (d.sort_order, d.name))]
    nxt = max([r.sort_order for r in rows], default=-1) + 1
    db.add(HrDepartment(id=str(uuid.uuid4()), company_id=entity_id, name=name, sort_order=nxt,
                        lead_email=(body.lead_email or "").strip().lower(),
                        created_by=user["email"], created_at=datetime.now(timezone.utc).isoformat()))
    db.commit()
    rows = db.query(HrDepartment).filter(HrDepartment.company_id == entity_id).order_by(HrDepartment.sort_order, HrDepartment.name).all()
    return [_serialize_dept(d) for d in rows]


class DepartmentUpdate(BaseModel):
    name:         Optional[str] = None
    lead_email:   Optional[str] = None
    backup_email: Optional[str] = None
    # Rain advisories and weather calls apply to this department's people
    # (Neil, 10/29/2026, weather_scope.py). None = leave as is.
    weather:      Optional[bool] = None
    # {id, channels: [{id, titles}]}; id "" = no team. None = leave as is.
    team:         Optional[dict] = None


def _my_teams(user: dict, db: Session) -> tuple:
    """(channels, why not): what the caller may see in Teams, on their own
    sign-in - the only places they may give a department."""
    from routers.timeclock import my_channels
    r = my_channels(user, db)
    return r.get("channels") or [], r.get("reason") or ""


@router.get("/entities/{entity_id}/departments/{dept_id}/team")
def department_team(entity_id: str, dept_id: str, user: dict = Depends(hr.require_hr_read), db: Session = Depends(get_db)):
    """What the department's Microsoft team sheet shows (Neil, 12/24/2026): who
    is in, who is waiting and why, and - for an Administrator, who may change
    it - the teams they can pick from and the job titles."""
    scope = hr.hr_scope(user, db)
    row = db.query(HrDepartment).filter(HrDepartment.id == dept_id, HrDepartment.company_id == entity_id).first()
    if not row or (scope is not None and entity_id not in scope):
        raise HTTPException(404, "Department not found")
    may = int(user.get("level", 0) or 0) >= 4
    places, why = hr._my_teams(user, db) if may else ([], "")
    teams = {}
    for p in places:
        t = teams.setdefault(p["teamId"], {"id": p["teamId"], "name": p["teamName"], "channels": []})
        t["channels"].append({"id": p["channelId"], "name": p["channelName"], "type": p["membershipType"]})
    return {"mayChange": may, "teams": list(teams.values()), "reason": why,
            "titles": department_teams.title_choices(db, row) if may else [],
            **department_teams.people_of(db, row)}


def _carry_department(db: Session, entity_id: str, old: str, new: str) -> None:
    """A department's name is TEXT on everything in it, so a rename or a delete
    goes to all of it in the same commit: the company's people (removed ones
    too - they can be restored), its candidates, its job openings, its headcount
    requests and the job roles. A role left on the old name put the next hire in it, and
    _ensure_departments then made the old department again (People review,
    01/01/2027). A job role shared by every company follows only when no other
    company has a department of that name."""
    key = _dept_key(old)
    for model in (NexusEmployee, HrCandidate, HrJobOpening, HrHeadcountRequest):
        for r in (db.query(model).execution_options(include_deleted=True)
                  .filter(model.company == entity_id, func.coalesce(model.department, "") != "").all()):
            if _dept_key(r.department) == key:
                r.department = new
    elsewhere = any(_dept_key(n) == key for (n,) in
                    db.query(HrDepartment.name).filter(HrDepartment.company_id != entity_id).all())
    for g in db.query(NexusGroup).filter(NexusGroup.is_job_role == 1).all():
        mine = (g.company_id or "") == entity_id or (not (g.company_id or "") and not elsewhere)
        if mine and _dept_key(g.department or "") == key:
            g.department = new


@router.patch("/entities/{entity_id}/departments/{dept_id}")
def update_department(entity_id: str, dept_id: str, body: DepartmentUpdate,
                      user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
    """Rename a department and/or set its head / backup. The head is THE
    department head everywhere (Pranshu, Oct 15 2026): ticket escalations,
    hiring screening, equipment reminders and the Contact Directory all read
    hr_departments.lead_email - never keep a second one."""
    row = db.query(HrDepartment).filter(HrDepartment.id == dept_id, HrDepartment.company_id == entity_id).first()
    if not row:
        raise HTTPException(404, "Department not found")
    scope = hr.hr_scope(user, db)
    if scope is not None and entity_id not in scope:
        raise HTTPException(404, "Department not found")
    people_before = (row.lead_email or "", row.backup_email or "", row.name or "")
    if body.name is not None:
        new_name = (body.name or "").strip()
        if not new_name:
            raise HTTPException(400, "Department name cannot be empty")
        if len(new_name) > 40:
            raise HTTPException(400, "Department name is too long (40 characters max)")
        siblings = db.query(HrDepartment).filter(HrDepartment.company_id == entity_id,
                                                 HrDepartment.id != dept_id).all()
        if any(_dept_key(s.name) == _dept_key(new_name) for s in siblings):
            raise HTTPException(409, f"“{new_name}” already exists for this company")
        if new_name != row.name:
            # Employees carry the department as a NAME string, not an id - follow
            # the rename so nobody is left in a no-longer-pickable department.
            _carry_department(db, entity_id, row.name, new_name)
            row.name = new_name
    for field in ("lead_email", "backup_email"):
        val = getattr(body, field)
        if val is None:
            continue
        val = (val or "").strip().lower()
        # Curated People list only (CLAUDE.md) - a typo here would quietly
        # leave HR / IT / Accounting steps with nobody on them.
        if val and not db.query(NexusEmployee.id).filter(
                func.lower(NexusEmployee.work_email) == val,
                NexusEmployee.status.in_(["active", "onboarding"])).first():
            raise HTTPException(400, f"{val} is not an active person in Nexus People")
        setattr(row, field, val)
    if row.backup_email and row.backup_email == row.lead_email:
        raise HTTPException(400, "The backup has to be someone other than the department head")
    if body.weather is not None:
        row.weather = 1 if body.weather else 0
    if body.team is not None:
        # Whoever sets this decides who reads a team's channels: an
        # Administrator, and only for a team they are in themselves.
        if int(user.get("level", 0) or 0) < 4:
            raise HTTPException(403, "Only an Administrator can change a department's Microsoft team")
        places, why = hr._my_teams(user, db) if (body.team or {}).get("id") else ([], "")
        try:
            department_teams.set_team(row, body.team, places)
        except ValueError as e:
            raise HTTPException(400, f"{e} Teams could not be read: {why}" if why else str(e))
    if (row.lead_email or "", row.backup_email or "", row.name or "") != people_before:
        # Checklist steps owned by this department follow the new head / backup,
        # or the new name: HR, IT and Accounting steps go by it (Neil, Oct 22: one
        # company setup, applied everywhere; Pranshu, Oct 23: no owner setting).
        db.flush()
        import hr_checklists
        hr_checklists.resync_company(db, entity_id, user["email"].lower())
        # Open hiring decisions follow the new head too (Neil, 12/08/2026).
        import hiring_decision
        hiring_decision.resync_company(db, entity_id, user["email"].lower())
    db.commit()
    rows = db.query(HrDepartment).filter(HrDepartment.company_id == entity_id).order_by(HrDepartment.sort_order, HrDepartment.name).all()
    return [_serialize_dept(d) for d in rows]


@router.delete("/entities/{entity_id}/departments/{dept_id}")
def delete_department(entity_id: str, dept_id: str, reassign_to: Optional[str] = None,
                      user: dict = Depends(hr.require_hr_delete), db: Session = Depends(get_db)):
    scope = hr.hr_scope(user, db)
    if scope is not None and entity_id not in scope:
        raise HTTPException(404, "Department not found")
    row = db.query(HrDepartment).filter(HrDepartment.id == dept_id, HrDepartment.company_id == entity_id).first()
    if row:
        # Move (or clear) anyone still tagged with this department FIRST - otherwise
        # _ensure_departments backfills it straight back from those employee records
        # on the next load, which is why a deleted department "came back on refresh".
        # reassign_to = another department name to merge people into, else blank
        # leaves them with no department.
        _carry_department(db, entity_id, row.name, (reassign_to or "").strip())
        db.delete(row)
        db.flush()
        import hr_checklists                 # its open checklist steps go back to HR
        hr_checklists.resync_company(db, entity_id, user["email"].lower())
        import hiring_decision               # and its open hiring decisions follow
        hiring_decision.resync_company(db, entity_id, user["email"].lower())
        db.commit()
    rows = db.query(HrDepartment).filter(HrDepartment.company_id == entity_id).order_by(HrDepartment.sort_order, HrDepartment.name).all()
    return [_serialize_dept(d) for d in rows]


class WorkSiteIn(BaseModel):
    name:     str
    address:  Optional[str] = ""
    latitude: Optional[str] = ""
    longitude: Optional[str] = ""
    radius_m: Optional[int] = 150
    # The office's own internet address(es) - see timeclock._site_by_ip.
    office_ips: Optional[str] = ""
    # Optional: also add the new site to this company's list (adding a site from
    # a company's Work Sites tab). Blank = library only.
    company:  Optional[str] = ""
    notes:    Optional[str] = ""
    # True when latitude/longitude came from an address the person searched and
    # picked (Sep 30).
    address_verified: Optional[bool] = False
    # "google_link" when the point came from a pasted Google Maps link or
    # coordinates (map_link keeps what was pasted); "address" for a search pick.
    location_source: Optional[str] = ""
    map_link: Optional[str] = ""
    # The companies that use this location (Neil, Oct 1: pick them right in
    # the library - All, or some). None = leave the links alone.
    company_ids: Optional[List[str]] = None


class WorkSiteUpdate(BaseModel):
    name:     Optional[str] = None
    address:  Optional[str] = None
    latitude: Optional[str] = None
    longitude: Optional[str] = None
    radius_m: Optional[int] = None
    office_ips: Optional[str] = None
    notes:    Optional[str] = None
    address_verified: Optional[bool] = None
    location_source: Optional[str] = None
    map_link: Optional[str] = None
    company_ids: Optional[List[str]] = None


class CompanySitesIn(BaseModel):
    site_ids: List[str] = []


def _site_links(db: Session, site_ids=None) -> dict:
    """site_id -> [company_id, ...] from the company/site link table."""
    q = db.query(HrCompanyWorkSite)
    if site_ids is not None:
        q = q.filter(HrCompanyWorkSite.site_id.in_(list(site_ids)))
    out = {}
    for ln in q.all():
        out.setdefault(ln.site_id, []).append(ln.company_id)
    return out


def _serialize_site(s: HrWorkSite, companies=None) -> dict:
    return {
        "id": s.id, "name": s.name, "address": s.address, "latitude": s.latitude,
        "longitude": s.longitude, "radiusM": s.radius_m,
        "officeIps": getattr(s, "office_ips", "") or "",
        "companies": sorted(companies or []),
        "notes": s.notes, "createdAt": s.created_at, "updatedAt": s.updated_at,
        # '' = the point came from the old map pin; the UI asks for a re-check.
        "addressVerifiedAt": s.address_verified_at or "", "addressVerifiedBy": s.address_verified_by or "",
        "locationSource": getattr(s, "location_source", "") or "", "mapLink": getattr(s, "map_link", "") or "",
    }


def _clean_office_ips(raw: str) -> str:
    """A site's office internet addresses as stored: public IPs or small
    ranges, comma-separated. Refused: anything that is not an address, a
    private / reserved one (every home router hands those out), and a range
    wider than one office (/24, or /48 for IPv6) - a punch from it counts as
    at the site (timeclock._site_by_ip), so a wide range would excuse anyone."""
    out = []
    for part in re.split(r"[,\s]+", (raw or "").strip()):
        if not part:
            continue
        try:
            net = ipaddress.ip_network(part, strict=False)
        except ValueError:
            raise HTTPException(400, f"Office internet address: '{part}' is not an internet address.")
        if not net.network_address.is_global:
            raise HTTPException(400, f"Office internet address: {part} is a private address - use the office's public one.")
        if net.prefixlen < (24 if net.version == 4 else 48):
            raise HTTPException(400, f"Office internet address: {part} covers too many addresses - use the office's own address.")
        text = str(net.network_address) if net.num_addresses == 1 else str(net)
        if text not in out:
            out.append(text)
    if len(out) > 10:
        raise HTTPException(400, "Office internet address: 10 at most.")
    return ", ".join(out)


_LOCATION_SOURCES = ("", "address", "google_link")


def _check_location_source(source: str, link: str, has_point: bool) -> tuple:
    """(source, link) to store. A Google-link site must carry the Google Maps
    link (or coordinates) it came from - the record of where the point was
    taken - and a point; anything else is refused rather than half-saved."""
    from maps_link import MapLinkError, needs_resolving, parse_point
    source = (source or "").strip()
    link = (link or "").strip()[:2000]
    if source not in _LOCATION_SOURCES:
        raise HTTPException(400, "Unknown location source")
    if source != "google_link":
        return source, ""
    if not link or not has_point:
        raise HTTPException(400, "Paste the Google Maps link again - the site has no point from it yet")
    if not needs_resolving(link):
        try:
            parse_point(link)
        except MapLinkError as e:
            raise HTTPException(400, str(e))
    return source, link


def company_sites(db: Session, company_id: str):
    """The work sites a company's employees punch at: its picks from the global
    library (Neil, Sep 25 - Sacred Natural has one site, so its people must not
    resolve to a Greens office). A company that hasn't picked any yet (or a
    person with no company) falls back to every site, the behavior before the
    library existed, so an unconfigured company never breaks punching."""
    cid = (company_id or "").strip()
    if cid:
        rows = (db.query(HrWorkSite)
                .join(HrCompanyWorkSite, HrCompanyWorkSite.site_id == HrWorkSite.id)
                .filter(HrCompanyWorkSite.company_id == cid)
                .order_by(HrWorkSite.name).all())
        if rows:
            return rows
    return db.query(HrWorkSite).order_by(HrWorkSite.name).all()


def allowed_site_ids(emp) -> list:
    """The work sites a person may punch at (Charmi, Sep 29): HR can allow
    several, and ANY of them is on-site. [] = every site on their company's
    list. The single work_site_id from Sep 25 still counts as a one-site list."""
    ids = []
    raw = (getattr(emp, "work_site_ids", "") or "").strip()
    if raw:
        try:
            v = json.loads(raw)
            ids = [str(x).strip() for x in v if str(x).strip()] if isinstance(v, list) else []
        except ValueError:
            ids = []
    if not ids and (getattr(emp, "work_site_id", "") or "").strip():
        ids = [emp.work_site_id.strip()]
    return ids


def _set_allowed_sites(emp, ids: list) -> None:
    """Store the allowed list; work_site_id mirrors it only while it is ONE
    site, so an older build reading that column still sees the truth."""
    ids = list(dict.fromkeys(i for i in ids if i))
    emp.work_site_ids = json.dumps(ids) if ids else ""
    emp.work_site_id = ids[0] if len(ids) == 1 else ""


def _link_site(db: Session, company_id: str, site_id: str, email: str) -> bool:
    lid = f"{company_id}:{site_id}"
    if db.query(HrCompanyWorkSite).filter(HrCompanyWorkSite.id == lid).first():
        return False
    db.add(HrCompanyWorkSite(id=lid, company_id=company_id, site_id=site_id, created_by=email,
                             created_at=datetime.now(timezone.utc).isoformat()))
    return True


def _unlink_site(db: Session, company_id: str, site_id: str) -> None:
    """Take a site off one company - its Locations tab and the library's picker
    alike. It stays in the library."""
    db.query(HrCompanyWorkSite).filter(HrCompanyWorkSite.company_id == company_id,
                                       HrCompanyWorkSite.site_id == site_id).delete(synchronize_session=False)
    site = db.query(HrWorkSite).filter(HrWorkSite.id == site_id).first()
    if site and (site.company or "") == company_id:
        site.company = ""   # else main.py's link backfill would re-add it on the next boot
    # This company's people allowed at the site lose it; with none left they
    # go back to "any company site".
    for emp in db.query(NexusEmployee).filter(NexusEmployee.company == company_id).all():
        ids = allowed_site_ids(emp)
        if site_id in ids:
            _set_allowed_sites(emp, [i for i in ids if i != site_id])


def _set_site_companies(db: Session, site_id: str, company_ids: list, scope, email: str) -> None:
    """Make `company_ids` the companies using a location (Neil, Oct 1 - picked
    in the library form: All, or some). A company-scoped admin changes only
    their own companies' links; links to companies outside their scope are
    kept as they are. Unknown company ids are refused."""
    wanted = list(dict.fromkeys(str(c).strip() for c in (company_ids or []) if str(c).strip()))
    if wanted:
        known = {e.id for e in db.query(HrEntity.id).filter(HrEntity.id.in_(wanted)).all()}
        missing = [c for c in wanted if c not in known]
        if missing:
            raise HTTPException(404, "Company not found")
    if scope is not None:
        outside = [c for c in wanted if c not in scope]
        if outside:
            raise HTTPException(403, "Pick only your own companies - your People access is limited to specific companies")
    current = set(_site_links(db, [site_id]).get(site_id, []))
    changeable = current if scope is None else {c for c in current if c in scope}
    for cid in changeable - set(wanted):
        _unlink_site(db, cid, site_id)
    for cid in wanted:
        _link_site(db, cid, site_id, email)


def _assert_site_editable(db: Session, site_id: str, scope) -> None:
    """A library site is shared, so a company-scoped admin may only change or
    delete one that no company outside their scope uses."""
    if scope is None:
        return
    used_by = set(_site_links(db, [site_id]).get(site_id, []))
    if used_by - set(scope):
        raise HTTPException(403, "Another company uses this location - ask an admin with access to every company")


@router.get("/work-sites")
def list_work_sites(user: dict = Depends(hr.require_hr_read), db: Session = Depends(get_db)):
    """The global work-site library - every site, with the companies using it.
    Readable in full by every HR admin: a site is entered once and any company
    can pick it."""
    rows = db.query(HrWorkSite).order_by(HrWorkSite.name).all()
    links = _site_links(db)
    return [_serialize_site(s, links.get(s.id)) for s in rows]


@router.post("/work-sites")
def create_work_site(body: WorkSiteIn, user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
    if not body.name.strip():
        raise HTTPException(400, "name is required")
    company = (body.company or "").strip()
    scope = hr.hr_scope(user, db)
    # A company-scoped admin's new location must belong to one of their
    # companies - from a company's tab (`company`) or picked in the form.
    if scope is not None and company not in scope and not (body.company_ids or []):
        raise HTTPException(403, "Pick one of your companies - your People access is limited to specific companies")
    if company and not db.query(HrEntity).filter(HrEntity.id == company).first():
        raise HTTPException(404, "Company not found")
    now = datetime.now(timezone.utc).isoformat()
    row = HrWorkSite(
        id=str(uuid.uuid4()), name=body.name.strip(), address=(body.address or "").strip(),
        latitude=(body.latitude or "").strip(), longitude=(body.longitude or "").strip(),
        radius_m=body.radius_m if body.radius_m is not None else 150,
        office_ips=_clean_office_ips(body.office_ips),
        company="", notes=body.notes or "",
        created_by=user["email"], created_at=now, updated_at=now,
    )
    row.location_source, row.map_link = _check_location_source(
        body.location_source, body.map_link, bool(row.latitude and row.longitude))
    if (body.address_verified or row.location_source) and row.latitude and row.longitude:
        row.address_verified_at, row.address_verified_by = now, user["email"]
    db.add(row)
    # Added from a company = in the library for everyone AND on that company's
    # list (Neil, Sep 25: "if you add it from the company, it should go into
    # global also").
    if company:
        _link_site(db, company, row.id, user["email"])
    if body.company_ids is not None:
        db.flush()
        _set_site_companies(db, row.id, body.company_ids + ([company] if company else []), scope, user["email"])
    db.commit(); db.refresh(row)
    return _serialize_site(row, _site_links(db, [row.id]).get(row.id))


@router.patch("/work-sites/{site_id}")
def update_work_site(site_id: str, body: WorkSiteUpdate, user: dict = Depends(hr.require_hr_write), db: Session = Depends(get_db)):
    row = db.query(HrWorkSite).filter(HrWorkSite.id == site_id).first()
    if not row:
        raise HTTPException(404, "Location not found")
    _assert_site_editable(db, site_id, hr.hr_scope(user, db))
    if body.name is not None and not body.name.strip():
        raise HTTPException(400, "name cannot be empty")
    before = (row.latitude or "", row.longitude or "")
    fields = body.model_dump(exclude_unset=True)
    verified = fields.pop("address_verified", None)
    source = fields.pop("location_source", None)
    link = fields.pop("map_link", None)
    company_ids = fields.pop("company_ids", None)
    if fields.get("office_ips") is not None:
        fields["office_ips"] = _clean_office_ips(fields["office_ips"])
    if company_ids is not None:
        _set_site_companies(db, site_id, company_ids, hr.hr_scope(user, db), user["email"])
    for key, value in fields.items():
        if value is None:
            continue
        setattr(row, key, value.strip() if isinstance(value, str) and key != "notes" else value)
    row.updated_at = datetime.now(timezone.utc).isoformat()
    # Coordinates from a picked address mark the site verified; coordinates
    # that changed any other way (an older client, the API) clear it, so the
    # badge never vouches for a point nobody checked against an address.
    if source is not None:
        row.location_source, row.map_link = _check_location_source(
            source, link or "", bool(row.latitude and row.longitude))
    if (verified or (source and row.location_source)) and row.latitude and row.longitude:
        row.address_verified_at, row.address_verified_by = row.updated_at, user["email"]
    elif (row.latitude or "", row.longitude or "") != before:
        # Moved some other way (an older client, the API): nothing vouches
        # for the new point any more.
        row.address_verified_at, row.address_verified_by = "", ""
        row.location_source, row.map_link = "", ""
    db.commit(); db.refresh(row)
    return _serialize_site(row, _site_links(db, [row.id]).get(row.id))


class MapLinkIn(BaseModel):
    link: str


@router.post("/work-sites/resolve-link")
def resolve_work_site_link(body: MapLinkIn, user: dict = Depends(hr.require_hr_write)):
    """The point in a pasted Google Maps link or coordinates (Sep 30): the
    place's own pin when the link has one, a dropped pin, or - flagged as
    `view` - only where the map was looking. Short share links are opened on
    the server, Google hosts only (maps_link.resolve_link). Plain def: the
    short-link fetch runs on a worker thread, never the event loop."""
    from maps_link import MapLinkError, resolve_link
    link = (body.link or "").strip()
    if len(link) > 2000:
        raise HTTPException(400, "That link is too long to be a Google Maps link")
    try:
        point = resolve_link(link)
    except MapLinkError as e:
        raise HTTPException(422, str(e))
    # The location's address comes from the same link (Neil, Oct 1): read off
    # the link, or looked up from the point, written the US way. "" = HR types it.
    from site_address import address_for
    return {**point, **address_for(point)}


_FENCE_CHECK_DAYS = 30


@router.get("/work-sites/fence-check")
def work_site_fence_check(lat: float, lng: float, radius_m: int = 150, site_id: str = "",
                          user: dict = Depends(hr.require_hr_read), db: Session = Depends(get_db)):
    """Before a site's point or radius is saved: the last 30 days of located
    punches near the proposed fence, and how many fall inside it - and inside
    the SAVED fence when editing, so a point that would turn a crew's on-site
    punches into Out of Location shows up before it is saved. Same rule as the
    time clock's verdict (GPS accuracy credit capped at 150 m; a fix worse
    than 500 m never counts as inside). Punches of the viewer's companies
    only; no names leave the server, only dots and counts."""
    from maps_link import haversine_m
    from models import TimePunch
    from datetime import timedelta
    from sqlalchemy import func
    if not (-90 <= lat <= 90 and -180 <= lng <= 180):
        raise HTTPException(400, "Invalid point")
    radius = max(25, min(int(radius_m or 150), 5000))
    old = None
    if site_id:
        st = db.query(HrWorkSite).filter(HrWorkSite.id == site_id).first()
        try:
            if st:
                old = (float(st.latitude), float(st.longitude), max(25, int(st.radius_m or 150)))
        except (TypeError, ValueError):
            old = None
    since = (datetime.now(timezone.utc) - timedelta(days=_FENCE_CHECK_DAYS + 1)).strftime("%Y-%m-%d")
    q = (db.query(TimePunch.lat, TimePunch.lng, TimePunch.accuracy_m, TimePunch.employee_email)
         .filter(TimePunch.voided == 0, TimePunch.local_date >= since,
                 TimePunch.lat != "", TimePunch.lng != "", TimePunch.kind.in_(("in", "out"))))
    scope = hr.hr_scope(user, db)
    if scope is not None:
        emails = [e.lower() for (e,) in db.query(NexusEmployee.work_email)
                  .filter(NexusEmployee.company.in_(list(scope))).all() if e]
        if not emails:
            return {"days": _FENCE_CHECK_DAYS, "near": 0, "inside": 0, "people": 0,
                    "savedInside": 0 if old else None, "points": []}
        q = q.filter(func.lower(TimePunch.employee_email).in_(emails))

    def _in(d, acc, r):
        return acc <= 500 and max(0.0, d - min(acc, 150)) <= r

    near = inside = saved_inside = 0
    people = set()
    points = []
    reach = radius + 1000
    for plat_s, plng_s, acc, email in q.all():
        try:
            plat, plng = float(plat_s), float(plng_s)
        except (TypeError, ValueError):
            continue
        acc = max(0, int(acc or 0))
        if old and _in(haversine_m(plat, plng, old[0], old[1]), acc, old[2]):
            saved_inside += 1
        d = haversine_m(plat, plng, lat, lng)
        if d > reach:
            continue
        near += 1
        hit = _in(d, acc, radius)
        if hit:
            inside += 1
            people.add((email or "").lower())
        if len(points) < 600:
            points.append({"lat": round(plat, 6), "lng": round(plng, 6), "accuracyM": acc,
                           "distanceM": int(round(d)), "inside": hit})
    return {"days": _FENCE_CHECK_DAYS, "near": near, "inside": inside, "people": len(people),
            "savedInside": saved_inside if old else None, "points": points}


@router.delete("/work-sites/{site_id}")
def delete_work_site(site_id: str, user: dict = Depends(hr.require_hr_delete), db: Session = Depends(get_db)):
    """Removes the site from the library and from every company using it -
    409 while a person is assigned to it.

    Removed people count (include_deleted): restoring one would bring back an
    assignment to a site that is gone. Punches and location pings that name
    the site are history - they neither block nor get deleted."""
    row = db.query(HrWorkSite).filter(HrWorkSite.id == site_id).first()
    if row:
        _assert_site_editable(db, site_id, hr.hr_scope(user, db))
        # work_site_ids is a JSON list in a text column: narrow in SQL, then
        # read the list itself so an id inside a longer one cannot match.
        assigned = [e for e in (db.query(NexusEmployee).execution_options(include_deleted=True)
                                .filter(or_(NexusEmployee.work_site_id == site_id,
                                            NexusEmployee.work_site_ids.contains(site_id))).all())
                    if site_id == (e.work_site_id or "").strip() or site_id in allowed_site_ids(e)]
        if assigned:
            binned = sum(1 for e in assigned if e.deleted_at)
            who = _count_phrase(len(assigned), "employee", "employees", binned, "removed, still restorable")
            raise HTTPException(409, f"This work site is still assigned to {who}. "
                                     "Assign them to another site first.")
        db.query(HrCompanyWorkSite).filter(HrCompanyWorkSite.site_id == site_id).delete(synchronize_session=False)
        db.delete(row); db.commit()
    return {"ok": True}


@router.post("/entities/{entity_id}/work-sites")
def add_company_work_sites(entity_id: str, body: CompanySitesIn, user: dict = Depends(hr.require_hr_write),
                           db: Session = Depends(get_db)):
    """Add library sites to a company's list - one, several, or all of them."""
    scope = hr.hr_scope(user, db)
    if scope is not None and entity_id not in scope:
        raise HTTPException(404, "Company not found")
    if not db.query(HrEntity).filter(HrEntity.id == entity_id).first():
        raise HTTPException(404, "Company not found")
    wanted = {(s or "").strip() for s in body.site_ids if (s or "").strip()}
    known = ({sid for (sid,) in db.query(HrWorkSite.id).filter(HrWorkSite.id.in_(list(wanted))).all()}
             if wanted else set())
    added = sum(1 for sid in known if _link_site(db, entity_id, sid, user["email"]))
    db.commit()
    return {"ok": True, "added": added}


@router.delete("/entities/{entity_id}/work-sites/{site_id}")
def remove_company_work_site(entity_id: str, site_id: str, user: dict = Depends(hr.require_hr_write),
                             db: Session = Depends(get_db)):
    """Take a site off one company's list. It stays in the library for everyone."""
    scope = hr.hr_scope(user, db)
    if scope is not None and entity_id not in scope:
        raise HTTPException(404, "Company not found")
    _unlink_site(db, entity_id, site_id)
    db.commit()
    return {"ok": True}
