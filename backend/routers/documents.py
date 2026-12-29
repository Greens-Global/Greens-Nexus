"""Documents (DMS) - Phase 1: folders, drafts, and a document library that sits
next to (not inside) the e-sign envelope pipeline in esign.py.

Design notes:
- A Document only becomes an e-sign envelope at the moment the user sends it for
  signature (future phase: export to PDF, hand to esign.py's existing PDF-send
  path). This file never touches HrSignRequest/HrSignParty/HrSignEvent.
- System folders (HR, Finance, Legal, Sales, Operations, Personal, Archived) are
  lazily seeded on first `GET /documents/folders` per install - no lifespan hook
  needed, mirrors the "Add starter templates" idiom in esign.py but automatic
  since every user needs folders to exist, not just the first person to click a
  button. Personal is per-user (owner_email-scoped); the rest are shared.
- No rich content editor yet (Document Builder lands Phase 2) - `content` is
  just opaque JSON round-tripped as-is; a save always appends a DocumentVersion
  row so version history is real data before any UI reads it.
- Visibility: documents in shared system folders are readable by any
  authenticated Documents-module user (same org-wide visibility as e-sign
  templates); a Personal-folder document is only visible to its owner. Only the
  owner or an administrator (level >= 4) may edit/archive/delete a document.

Working together (Neil, 11/05/2026):
  Sheets      - a spreadsheet is a Document of kind 'sheet'; its content is the
                workbook snapshot ({type: 'nexus-sheet', tabs: [...]},
                SHEET_MAX characters) the browser's engine (frontend/src/sheets)
                writes. Folders, tags, the library, archive, Trash and version
                history are a document's; templates, merge fields, letterheads
                and the server's PDF / Word exports are not (a sheet downloads
                as .xlsx / .csv in the browser). Since 12/01/2026 (Neil) a sheet
                also prints, downloads as a PDF and goes to Nexus Sign - all
                from a PDF the browser makes (frontend/src/sheets/pdf.js), so
                the export and signing-pdf routes here still refuse a sheet.
  Sharing     - the owner (or an administrator) shares with people in Nexus
                People: Can Edit or Can View (shared_with). A share opens the
                document wherever it sits - a Personal folder or another
                company's - and nothing else: an editor changes the title and
                the content, never the folder, status, tags, sharing or Trash.
                One bell per new share.
  Live        - editors type together live: Yjs updates over a Supabase
                Realtime broadcast channel ENCRYPTED in the browser with the
                document's AES-GCM key from GET /{did}/collab (never to a
                viewer; rotated when an editor is removed or made a viewer) -
                the same wire Notes uses (frontend/src/notes/collabTransport.js).
                The Yjs state is kept here (ydoc) with an epoch; the first
                editor seeds it (/collab/seed, first wins). A live save carries
                the state, the epoch and the rev (current_version) it was read
                with: an older rev is 409 with the stored state, which the
                browser merges and sends again; a stale epoch is 409 and the
                session reloads. A content save made outside the live session
                drops the state, so the next opener rebuilds it. Live saves keep
                a version only when the newest one is ten minutes old or by
                someone else, so autosave does not flood the history. Viewers
                follow along by polling GET /{did}/head.
  Final       - a final document is never live (Unlock first, as before).
"""
import base64
import copy
import hashlib
import json
import secrets
import math
import re
import uuid
from datetime import datetime, timedelta, timezone
from urllib.parse import quote
from fastapi import APIRouter, Depends, File, Form, HTTPException, Response, UploadFile
from sqlalchemy.orm import Session
from pydantic import BaseModel
from typing import Optional, List

from sqlalchemy import or_, cast, func, String as SqlString

from database import get_db
from auth import get_current_user, require_module_grant
from models import (DocFolder, Document, DocumentVersion, DocTemplate, DocTemplateVersion,
                    DocLetterhead, HrEntity, HrSignRequest, HrSignParty, NexusEmployee)
from services.merge_fields import (BUILTIN_VARIABLES, builtin_when, group_label, is_auto_token,
                                   is_valid_token, resolve_merge_data, token_group)
from services.doc_export import tiptap_to_blocks, render_pdf, render_docx
import pdf_templates
from routers.hr import require_hr_read, _hr_notify

router = APIRouter(prefix="/documents", tags=["documents"])

_ADMIN_LEVEL = 4  # auth._LEVELS["administrator"]
SHEET_MAX = 4_000_000                 # characters of a sheet's snapshot JSON
YDOC_MAX = 6_000_000                  # base64; bigger and the state is rebuilt from the content instead
SHARES_MAX = 50
LIVE_VERSION_GAP = timedelta(minutes=10)

_SYSTEM_FOLDERS = [
    ("HR", "hr"), ("Finance", "finance"), ("Legal", "legal"), ("Sales", "sales"),
    ("Operations", "operations"), ("Engineering", "engineering"),
    ("Personal", "personal"), ("Archived", "archived"),
]

_TEMPLATE_CATEGORIES = ("letterhead", "hr", "legal", "finance", "operations", "sales", "engineering", "general",
                        # One per role, picked when an HR packet starts (Oct 14).
                        "job_description",
                        # The one document an offer is (Neil, Oct 14: "there is a
                        # document to sign, but it's a single document called an
                        # offer letter") - one per kind of hire.
                        "offer_letter",
                        # Forms & Checklists (Neil, 11/02/2026): what a form is for.
                        "inspection", "incident", "vehicle", "checklist", "safety")


def _clean_category(db: Session, value) -> str:
    """A template's category (Pranshu, 12/17/2026: HR adds its own). A
    built-in key, or a name HR typed, stored as typed - one that names a
    built-in ("Legal") is that key, one that differs from an existing name
    only in case is that name, so no category comes in twice. Matches
    frontend/src/lib/templateCategories.js categoryFromName."""
    name = " ".join(str(value or "").split())[:40]
    if not name:
        raise HTTPException(400, "A category needs a name.")
    low = name.lower().replace("_", " ")
    for key in _TEMPLATE_CATEGORIES:
        if low == key.replace("_", " "):
            return key
    for (used,) in db.query(DocTemplate.category).distinct():
        if used and used.lower() == name.lower():
            return used
    return name

# Requirement 3. A template is DRAFT while it is being written, ACTIVE once it
# is the company's approved language, ARCHIVED when it is retired. Only an
# active template may be generated from - that is what "company-approved"
# buys you, and requirement 20 asks for a plain "template inactive" error
# rather than a document quietly produced from unfinished language.
_TEMPLATE_STATUSES = ("draft", "active", "archived")
# 'form' (Neil, 11/02/2026): a field form filled on a phone - the same
# template record and field list, plus the form-only keys and types below.
_TEMPLATE_TYPES = ("document", "email", "form")

# Template Builder (Phase 13) - merge-field type registry. "Reserved" types
# never get a value out of the Generate-Document fill form (signature/initials
# are placed later by the separate E-Sign field-placement step; image/file
# upload-at-fill-time is a documented fast-follow) - see _reserved_placeholder.
# Requirement 5 asks for text, number, currency, date, email, address and
# person/name at minimum - and requirement 19 for the validation that goes with
# them ("Email -> valid email"). email/address/person are their own types
# rather than "text with a regex someone remembers to set", so a template
# author picks the meaning and gets the checking for free.
_FIELD_TYPES = ("text", "multiline", "number", "currency", "date", "time",
                "email", "address", "person",
                "dropdown", "radio", "checkbox", "signature", "initials", "image", "file")
_RESERVED_FIELD_TYPES = ("signature", "initials", "image", "file")
# Form-only field types (Neil, 11/02/2026) - allowed only when doc_type is
# 'form': photo (a list of storage URLs), gps (a location stamp), scan (a QR
# code's text), rating (1 to 5), yesno (true / false). On a form, signature is
# a live pad whose PNG is stored as a URL, not a Nexus Sign placement.
_FORM_FIELD_TYPES = ("photo", "gps", "scan", "rating", "yesno")
# A form's audience - the Announcements rule (form_audience.py).
_FORM_AUDIENCES = ("company", "department", "site")
_SHOW_IF_OPS = ("eq", "ne", "any", "empty", "notEmpty")
_REPEAT_MAX_CAP = 50
# Who fills a template variable in an HR packet (Oct 14) - see _clean_field_defs.
_FIELD_SOURCES = ("person", "hr")


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _ensure_system_folders(db: Session, user: dict) -> None:
    existing_keys = {f.key for f in db.query(DocFolder).filter(DocFolder.key != "").all()}
    now = _now_iso()
    added = False
    for name, key in _SYSTEM_FOLDERS:
        if key == "personal":
            # One Personal folder per user, keyed the same but owner-scoped.
            mine = db.query(DocFolder).filter(DocFolder.key == "personal", DocFolder.owner_email == user["email"]).first()
            if mine:
                continue
            db.add(DocFolder(id=str(uuid.uuid4()), name=name, key=key, is_system=True,
                              owner_email=user["email"], created_by=user["email"], created_at=now))
            added = True
            continue
        if key in existing_keys:
            continue
        db.add(DocFolder(id=str(uuid.uuid4()), name=name, key=key, is_system=True,
                          owner_email="", created_by=user["email"], created_at=now))
        added = True
    if added:
        db.commit()


def _ser_folder(f: DocFolder) -> dict:
    return {"id": f.id, "name": f.name, "key": f.key, "isSystem": f.is_system,
            "ownerEmail": f.owner_email, "createdBy": f.created_by, "createdAt": f.created_at}


def _ser_document(d: Document, sign_status: str = "") -> dict:
    return {"id": d.id, "title": d.title, "folderId": d.folder_id, "templateId": d.template_id,
            "templateVersion": d.template_version or 0,
            "content": d.content, "letterheadId": d.letterhead_id, "status": d.status,
            "employeeId": d.employee_id, "entityId": d.entity_id, "mergeOverrides": d.merge_overrides or {},
            "ownerEmail": d.owner_email, "tags": d.tags or [], "currentVersion": d.current_version,
            "signRequestId": d.sign_request_id, "signStatus": sign_status,
            "createdBy": d.created_by, "createdAt": d.created_at,
            "updatedBy": d.updated_by, "updatedAt": d.updated_at, "archivedAt": d.archived_at,
            "kind": d.kind or ""}


def _executed_entries(db: Session, email: str) -> list:
    """Envelopes this person was part of that are now fully executed.

    My Documents is where someone looks for "the signed copy", and until now
    it held only authored documents - so a fully executed envelope lived
    nowhere they would think to look (Sagar, Sep 22 2026). These are not
    `documents` rows and are deliberately not made into any: the artifact is a
    sealed PDF in storage, and inventing a builder document for it would offer
    an Edit button over a signed record.

    Any role counts - signer, approver, certified delivery, CC - because
    everyone on the envelope receives the executed copy anyway.
    """
    email = (email or "").strip().lower()
    if not email:
        return []
    parties = (db.query(HrSignParty)
               .filter(HrSignParty.email == email).all())
    if not parties:
        return []
    by_request: dict = {}
    for p in parties:
        by_request.setdefault(p.request_id, p)
    reqs = (db.query(HrSignRequest)
            .filter(HrSignRequest.id.in_(list(by_request)),
                    HrSignRequest.status == "completed").all())
    out = []
    for r in reqs:
        signers = [p.name for p in
                   db.query(HrSignParty).filter(HrSignParty.request_id == r.id)
                   .order_by(HrSignParty.ordinal).all()
                   if (p.party_role or "signer") in ("signer", "countersigner", "witness")
                   and (p.name or "").strip()]
        when = _us_date(r.completed_at or r.updated_at or "")
        who = ", ".join(signers)
        title = f"{r.title} Signed"
        if who:
            title += f" - {who}"
        if when:
            title += f" - {when}"
        party = by_request[r.id]
        out.append({
            "id": f"sign:{r.id}", "title": title, "folderId": "", "templateId": "",
            "templateVersion": 0, "content": None, "letterheadId": "", "status": "final",
            "employeeId": r.employee_id or "", "entityId": r.entity_id or "",
            "mergeOverrides": {}, "ownerEmail": r.created_by or "", "tags": [],
            "currentVersion": 1, "signRequestId": r.id, "signStatus": "completed",
            "createdBy": r.created_by or "", "createdAt": r.created_at or "",
            "updatedBy": "", "updatedAt": r.completed_at or r.updated_at or "",
            "archivedAt": "",
            # What tells the browser to offer Download instead of Edit.
            "kind": "signed", "partyId": party.id,
        })
    return out


def _us_date(iso: str) -> str:
    """MM/DD/YYYY, the app-wide format (CLAUDE.md). Never the raw ISO string."""
    from datetime import datetime
    try:
        return datetime.fromisoformat((iso or "").replace("Z", "+00:00")).strftime("%m/%d/%Y")
    except (TypeError, ValueError):
        return ""


_ISO_DATE_RE = re.compile(r"\d{4}-\d{2}-\d{2}")
_CLOCK_RE = re.compile(r"([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?")
# The built-in variables that are dates (services/merge_fields.py). A template
# declares no type for these; one that does declare them wins.
_BUILTIN_DATE_TOKENS = ("start_date", "template.last_updated",
                        # HR packet dates travel as ISO (Oct 14).
                        "offer_expires", "effective_date", "last_day")


def _display_value(ftype: str, raw: str) -> str:
    """A date or time value as a generated document prints it: MM/DD/YYYY and
    12-hour AM/PM, the app-wide format (CLAUDE.md). What is stored and
    validated stays ISO - only the render changes. A value that is not a
    clean ISO date / HH:MM clock comes back as it was: words a person typed
    are theirs."""
    s = (raw or "").strip()
    if ftype == "date" and _ISO_DATE_RE.fullmatch(s):
        return _us_date(s) or raw
    if ftype == "time":
        m = _CLOCK_RE.fullmatch(s)
        if m:
            h = int(m.group(1))
            return f"{h % 12 or 12}:{m.group(2)} {'PM' if h >= 12 else 'AM'}"
    return raw


def _sign_statuses(db: Session, docs: list) -> dict:
    """Read-only batch lookup of HrSignRequest.status for whichever documents
    have a sign_request_id - no polling/webhook sync needed, always accurate
    at read time. Never touches HrSignRequest beyond this SELECT."""
    ids = [d.sign_request_id for d in docs if d.sign_request_id]
    if not ids:
        return {}
    rows = db.query(HrSignRequest.id, HrSignRequest.status).filter(HrSignRequest.id.in_(ids)).all()
    return {rid: status for rid, status in rows}


_MAX_TAGS = 20
_MAX_TAG_LEN = 40


def _clean_tags(tags) -> list:
    """Normalize a tag list before persisting: trimmed, lowercased, de-duped,
    order preserved. Lowercasing is what makes tag search predictable - the
    search endpoint ILIKEs the serialized JSON, so "HR" and "hr" would
    otherwise be two tags that both match and neither groups by."""
    if not isinstance(tags, list):
        return []
    out = []
    for t in tags:
        if not isinstance(t, str):
            continue
        t = t.strip().lower()[:_MAX_TAG_LEN]
        if t and t not in out:
            out.append(t)
        if len(out) >= _MAX_TAGS:
            break
    return out


def _assert_folder_ok(db: Session, folder_id: str, user: dict) -> None:
    """A document may live in any shared folder, or in the caller's OWN
    Personal folder - never in someone else's (that would file it where only
    they can see it, which _get_readable then honors)."""
    if not folder_id:
        return
    folder = db.query(DocFolder).filter(DocFolder.id == folder_id).first()
    if not folder:
        raise HTTPException(400, "Folder not found")
    if folder.key == "personal" and folder.owner_email != user["email"]:
        raise HTTPException(403, "That is someone else's Personal folder")


def _visible(q, user: dict):
    """Shared-folder documents are org-visible; documents whose folder is the
    caller's own Personal folder are the only ones scoped to just them. Admins
    see everything regardless."""
    if user["level"] >= _ADMIN_LEVEL:
        return q
    personal_ids = {f.id for f in q.session.query(DocFolder).filter(
        DocFolder.key == "personal", DocFolder.owner_email == user["email"]).all()}
    other_personal_ids = {f.id for f in q.session.query(DocFolder).filter(
        DocFolder.key == "personal", DocFolder.owner_email != user["email"]).all()}
    if not other_personal_ids:
        return q
    return q.filter(~Document.folder_id.in_(other_personal_ids))


class FolderIn(BaseModel):
    name: str


class DocumentIn(BaseModel):
    title: str
    folderId: Optional[str] = ""
    templateId: Optional[str] = ""
    content: Optional[dict] = None
    tags: Optional[List[str]] = None
    fillValues: Optional[dict] = None   # Template Builder (Phase 13) - Generate Document fill-form values, keyed by token
    # Merge-field subject + company, same two ids DocumentUpdate already
    # carries. Without them a document generated straight from a template
    # (Nexus Sign's "start from a template") had no person and no company to
    # resolve {{full_name}} / {{company_address}} against, so the export kept
    # the raw tokens (Sagar, Sep 21).
    employeeId: Optional[str] = None
    entityId: Optional[str] = None
    # Set by the Send for Signature wizard. What it generates is the PDF that
    # goes into an envelope, not a document someone authored, so it is kept
    # out of My Documents instead of filling it with one "Final" row per send
    # attempt (Sagar, Sep 22 2026).
    forSignature: Optional[bool] = False
    kind: Optional[str] = ""            # '' = a document, 'sheet' = a spreadsheet


class DocumentUpdate(BaseModel):
    title: Optional[str] = None
    folderId: Optional[str] = None
    content: Optional[dict] = None
    tags: Optional[List[str]] = None
    letterheadId: Optional[str] = None
    employeeId: Optional[str] = None
    entityId: Optional[str] = None
    mergeOverrides: Optional[dict] = None
    status: Optional[str] = None
    signRequestId: Optional[str] = None
    note: Optional[str] = ""
    # A live session's save (Working together): its Yjs state and epoch, and
    # the rev (currentVersion) the content was read with.
    ydoc: Optional[str] = None
    yepoch: Optional[str] = None
    rev: Optional[int] = None


@router.get("/folders")
def list_folders(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _ensure_system_folders(db, user)
    rows = db.query(DocFolder).filter(
        (DocFolder.key != "personal") | (DocFolder.owner_email == user["email"])
    ).order_by(DocFolder.name).all()
    return [_ser_folder(f) for f in rows]


@router.post("/folders")
def create_folder(body: FolderIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    if user["level"] < _ADMIN_LEVEL:
        raise HTTPException(403, "Only administrators can add folders")
    name = body.name.strip()
    if not name:
        raise HTTPException(400, "name is required")
    # Folders are picked from a flat <select>; two same-named entries are
    # indistinguishable there, so reject the twin rather than create it.
    clash = db.query(DocFolder).filter(DocFolder.name.ilike(name), DocFolder.owner_email == "").first()
    if clash:
        raise HTTPException(400, f'A folder named "{clash.name}" already exists')
    row = DocFolder(id=str(uuid.uuid4()), name=name, key="", is_system=False,
                     owner_email="", created_by=user["email"], created_at=_now_iso())
    db.add(row); db.commit(); db.refresh(row)
    return _ser_folder(row)


@router.get("")
def list_documents(folder_id: str = "", status: str = "", q: str = "", mine: bool = False,
                    limit: int = 0, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    # The wizard's own generated PDFs are plumbing, never listed.
    query = db.query(Document).filter((Document.source == "") | (Document.source.is_(None)))
    if folder_id:
        query = query.filter(Document.folder_id == folder_id)
    if status:
        query = query.filter(Document.status == status)
    if mine:
        query = query.filter(Document.owner_email == user["email"].lower())
    if q:
        like = f"%{q.strip()}%"
        query = query.filter(Document.title.ilike(like))
    query = _visible(query, user).order_by(Document.updated_at.desc())
    if limit:
        query = query.limit(limit)
    rows = query.all()
    # Company wall: once armed, a document owned by a company's person is private
    # to that company (untagged -> Global-Admin-only). Off = unchanged.
    import auth
    _scope = auth.company_scope(user, db)
    if _scope is not None:
        _emp = auth.company_of_email_map(db)
        rows = [d for d in rows if auth.company_ok(_emp.get((d.owner_email or "").lower(), ""), _scope)]
    statuses = _sign_statuses(db, rows)
    out = [_ser_document(d, statuses.get(d.sign_request_id, "")) for d in rows]
    # Fully executed envelopes this person was on, filed alongside. Folder and
    # tag filters do not apply to them - they live in no folder - and a title
    # search does.
    if not folder_id and status in ("", "final"):
        signed = _executed_entries(db, user["email"])
        if q:
            needle = q.strip().lower()
            signed = [s for s in signed if needle in s["title"].lower()]
        out = sorted(out + signed, key=lambda d: d.get("updatedAt") or "", reverse=True)
    return out


# ── The library (Neil, 10/31/2026) ───────────────────────────────────────────
# Documents > Documents reads this one list: every document the caller may see
# and every envelope they may see, one row each, with who it is for and where it
# stands. Read-only and never a second access rule: documents pass the same
# filters as list_documents, an envelope is listed for its parties and sender,
# and for HR readers as GET /esign/requests lists it. HR packet paperwork stays
# behind GET /hr/packet-documents (the screen merges those rows in). No content
# travels here, so the list stays light.

def _envelope_status(req: HrSignRequest) -> str:
    """The envelope's status as of today, without the write _check_expiry does."""
    if req.status == "pending" and req.expires_on:
        day = str(req.expires_on)[:10]
        try:
            datetime.strptime(day, "%Y-%m-%d")
        except ValueError:
            return req.status
        # The Pacific day, as _check_expiry keeps it: a signer has the whole of that day (12/28/2026).
        from zoneinfo import ZoneInfo
        if day < datetime.now(ZoneInfo("America/Los_Angeles")).strftime("%Y-%m-%d"):
            return "expired"
    return req.status


def _library_party(p: HrSignParty) -> dict:
    return {"name": p.name or "", "role": p.party_role or "signer", "status": p.status or "",
            "signedAt": p.signed_at or "", "viewedAt": p.viewed_at or "", "ordinal": p.ordinal or 0}


_LIBRARY_SIGNING_ROLES = ("signer", "countersigner", "witness")


def _stamp_about(db: Session, user: dict, out: list, docs: list, requests: dict) -> None:
    """What each library row is ABOUT, as record refs (Neil, 12/05/2026 -
    filing that follows the record), so the library can show "the papers of
    this job / this person": a change order's envelope names its JOB, a
    document or envelope with an employee names that PERSON. Each ref is
    there only for someone who could open that record in its own module (the
    job's walls, the curated People directory) - never a second access rule,
    and a failure here never costs the list."""
    try:
        import record_kinds
        from models import ConstructionChangeOrder, ConstructionProject
        from routers import construction
        emp_of = {f"sign:{r.id}": r.employee_id for r in requests.values() if r.employee_id}
        emp_of.update({d.id: d.employee_id for d in docs if d.employee_id})
        listed = {(p.get("email") or "").lower() for p in record_kinds._people(db, user)}
        ids = set(emp_of.values())
        person_ok = ({e.id for e in db.query(NexusEmployee).filter(NexusEmployee.id.in_(ids)).all()
                      if (e.work_email or "").lower() in listed and record_kinds.split(f"person:{e.id}")[0]}
                     if ids and listed else set())
        cos = {r.id: r.link_id for r in requests.values() if (r.link_kind or "") == "change_order" and r.link_id}
        job_of, jobs = {}, {}
        if cos:
            for co in db.query(ConstructionChangeOrder).filter(ConstructionChangeOrder.id.in_(set(cos.values()))).all():
                if cos.get(co.esign_request_id or "") != co.id:
                    continue                                   # only the envelope the change order itself sent
                if co.project_id not in jobs:
                    p = db.get(ConstructionProject, co.project_id)
                    jobs[co.project_id] = p if (p is not None and not p.deleted_at
                                                and construction._may_read(db, user, p)) else None
                if jobs[co.project_id] is not None:
                    job_of[co.esign_request_id] = jobs[co.project_id]
        for row in out:
            refs, name = [], ""
            job = job_of.get(row.get("signRequestId") or "")
            if job is not None:
                refs.append(f"job:{job.id}")
                name = job.name or ""
            emp = emp_of.get(row["id"]) or emp_of.get(f"sign:{row.get('signRequestId') or ''}")
            if emp in person_ok:
                refs.append(f"person:{emp}")
            if refs:
                row["aboutRefs"], row["aboutName"] = refs, name
    except Exception as e:   # noqa: BLE001
        print(f"[documents] library about: {type(e).__name__}: {e}")


@router.get("/library")
def document_library(q: str = "", limit: int = 6,
                     user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """`q` is the header search (11/13/2026): the SAME rows, built the same
    way, then narrowed to the titles that hold the words - so a search can
    never name a document the library would not list. Ranked the search's
    way (a title that starts with the words, then alphabetical), `limit` at
    most. HR packet envelopes are left out of a search: their rows are HR
    Records' (GET /hr/packet-documents)."""
    import auth
    from routers.esign import _its_their_turn
    me = user["email"].lower()
    query = db.query(Document).filter((Document.source == "") | (Document.source.is_(None)))
    docs = _visible(query, user).order_by(Document.updated_at.desc()).all()
    scope = auth.company_scope(user, db)
    company_of = auth.company_of_email_map(db)
    if scope is not None:
        docs = [d for d in docs if auth.company_ok(company_of.get((d.owner_email or "").lower(), ""), scope)]
    # Shared with me (Working together): listed wherever they sit.
    have = {d.id for d in docs}
    docs += [d for d in query.filter(Document.shared_with.like(f'%"{me}"%')).all()
             if d.id not in have and _share_of(d, me)]

    try:
        require_hr_read(user=user, db=db)
        hr_reader = True
    except HTTPException:
        hr_reader = False

    mine = {p.request_id: p for p in db.query(HrSignParty).filter(HrSignParty.email == me).all()}
    ids = {d.sign_request_id for d in docs if d.sign_request_id} | set(mine)
    env_query = db.query(HrSignRequest)
    if hr_reader:
        # What Nexus Sign's Sent Requests lists an HR reader, less the packets
        # (their rows come from HR Records), behind the company wall.
        listed = env_query.filter(or_(
            HrSignRequest.id.in_(ids), HrSignRequest.created_by == me,
            HrSignRequest.link_kind.is_(None),
            HrSignRequest.link_kind.notin_(("timesheet", "perf_review", "life_event",
                                            "corrective_action")))).all()
    else:
        listed = env_query.filter(or_(HrSignRequest.id.in_(ids), HrSignRequest.created_by == me)).all()
    requests = {}
    for r in listed:
        if r.id in ids or (r.created_by or "").lower() == me or scope is None or auth.company_ok(
                r.entity_id or company_of.get((r.created_by or "").lower(), ""), scope):
            requests[r.id] = r
    parties: dict = {}
    if requests:
        for p in (db.query(HrSignParty).filter(HrSignParty.request_id.in_(list(requests)))
                  .order_by(HrSignParty.ordinal).all()):
            parties.setdefault(p.request_id, []).append(p)

    emp_ids = {d.employee_id for d in docs if d.employee_id} | {r.employee_id for r in requests.values() if r.employee_id}
    people = ({e.id: f"{e.first_name or ''} {e.last_name or ''}".strip()
               for e in db.query(NexusEmployee).filter(NexusEmployee.id.in_(emp_ids)).all()} if emp_ids else {})
    entities = {e.id: e.name for e in db.query(HrEntity).all()}

    def company(entity_id: str, email: str) -> str:
        return entities.get(entity_id or company_of.get((email or "").lower(), ""), "")

    def envelope_part(r: HrSignRequest, owner: str = "") -> dict:
        """What a row says about its envelope. Who is on it reaches only someone
        who could already see that: a party, the sender, the document's owner,
        an administrator or an HR reader; anyone else sees the status alone."""
        rows = parties.get(r.id, [])
        party = mine.get(r.id)
        may_see = (hr_reader or party is not None or user["level"] >= _ADMIN_LEVEL
                   or me in ((r.created_by or "").lower(), (owner or "").lower()))
        signing = [p for p in rows if (p.party_role or "signer") in _LIBRARY_SIGNING_ROLES]
        out = {"signRequestId": r.id, "signStatus": _envelope_status(r),
               "partyId": party.id if party else "",
               "myTurn": bool(party and _its_their_turn(r, party)),
               "signers": len(signing), "signed": sum(1 for p in signing if p.status == "signed"),
               "canManageEnvelope": hr_reader, "expiresOn": r.expires_on or ""}
        out["parties"] = [_library_party(p) for p in rows] if may_see else []
        return out

    out, covered = [], set()
    for d in docs:
        row = {"id": d.id, "kind": "document", "title": d.title, "folderId": d.folder_id or "",
               "tags": d.tags or [], "status": d.status, "templateId": d.template_id or "",
               "version": d.current_version or 1, "ownerEmail": d.owner_email or "",
               "mine": (d.owner_email or "") == me,
               "canManage": user["level"] >= _ADMIN_LEVEL or (d.owner_email or "") == me,
               "docKind": d.kind or "", "shareCan": _share_of(d, me),
               "shared": bool(_shares(d)),
               "forName": people.get(d.employee_id, ""),
               "company": company(d.entity_id, d.owner_email),
               "updatedAt": d.updated_at or "", "signRequestId": "", "signStatus": ""}
        req = requests.get(d.sign_request_id) if d.sign_request_id else None
        if req is not None:
            covered.add(req.id)
            row.update(envelope_part(req, d.owner_email))
        out.append(row)
    for r in requests.values():
        if r.id in covered:
            continue
        # A person's own Time Sheets and reviews stay theirs: signed copies
        # list for them as they always have, the waiting ones ask for a signature.
        out.append({"id": f"sign:{r.id}", "kind": "envelope", "title": r.title, "folderId": "", "tags": [],
                    "status": "final", "templateId": r.template_id or "", "version": 1,
                    "ownerEmail": r.created_by or "", "canManage": False,
                    "forName": people.get(r.employee_id, ""),
                    "company": company(r.entity_id, r.created_by),
                    "updatedAt": r.completed_at or r.created_at or "",
                    "linkKind": r.link_kind or "", **envelope_part(r)})
    _stamp_about(db, user, out, docs, requests)
    out.sort(key=lambda x: x.get("updatedAt") or "", reverse=True)
    needle = (q or "").strip().lower()
    if needle:
        if len(needle) < 2:
            return []
        hits = [r for r in out if needle in (r.get("title") or "").lower() and r.get("linkKind") != "life_event"]
        hits.sort(key=lambda r: (0 if (r.get("title") or "").lower().startswith(needle) else 1,
                                 (r.get("title") or "").lower()))
        return hits[:max(1, min(int(limit or 6), 20))]
    return out


@router.post("")
def create_document(body: DocumentIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    if not body.title.strip():
        raise HTTPException(400, "title is required")
    _assert_folder_ok(db, body.folderId or "", user)
    kind = body.kind or ""
    if kind not in ("", "sheet"):
        raise HTTPException(400, "kind must be '' or 'sheet'")
    if kind == "sheet" and (body.templateId or body.forSignature):
        raise HTTPException(400, "A sheet starts blank or from an imported file")
    now = _now_iso()
    if pdf_templates.is_pdf(body.content):
        # A PDF form's content names a stored file: only the server writes it
        # (sync_documents, from a published PDF template) - never a client.
        raise HTTPException(400, "A PDF form is made from its template in an HR packet, not typed as a document.")
    content = as_pages(body.content) if body.content is not None else {}
    if kind == "sheet":
        content = _clean_sheet(body.content)
    letterhead_id = ""
    merge_overrides = {}
    tpl = None
    released_version = 0
    # Starting from a template clones its content (and, if the template
    # requires one, its letterhead - falling back to the org default) rather
    # than just recording template_id as a label. It also seeds the template's
    # default merge-field values/custom variables (Phase 12) onto the new
    # document, so common defaults only need to be entered once, on the
    # template, not re-typed on every document created from it.
    if body.templateId:
        tpl = db.query(DocTemplate).filter(DocTemplate.id == body.templateId).first()
        if not tpl:
            raise HTTPException(404, "That template no longer exists. Pick another from the library.")
        if tpl.status != "active":
            # Requirement 3/20 - a draft is unfinished language and an archived
            # template is retired; neither is something to generate from.
            raise HTTPException(409, f'The template "{tpl.name}" is {tpl.status}, so it cannot be '
                                     f'used to create a document. Ask its department to publish it.')
        if pdf_templates.is_pdf(tpl.content):
            # Its page is a PDF, not text the editor can open.
            raise HTTPException(409, f'"{tpl.name}" is a PDF template - add it to an HR packet, where the '
                                     f'person fills its fields while signing.')
        if tpl:
            # One Publish (Neil, 10/31/2026): a document is made from the wording
            # last published, the same text an HR packet prints - edits in
            # progress stay out of it until someone publishes them.
            released = _released(db, tpl)
            field_defs = released["fieldDefs"]
            if body.content is None:
                content = copy.deepcopy(released["content"]) if released["content"] else {}
            if released["requiresLetterhead"]:
                letterhead_id = released["letterheadId"] or ""
                if not letterhead_id:
                    default_lh = db.query(DocLetterhead).filter(DocLetterhead.is_default == True).first()  # noqa: E712
                    letterhead_id = default_lh.id if default_lh else ""
            merge_overrides = dict(released["mergeOverrides"] or {})
            # Template Builder (Phase 13) - Generate Document: fill-form values
            # win over the template's own defaults (same "last writer wins"
            # convention resolve_merge_data already uses for its overrides).
            if body.fillValues:
                merge_overrides.update(body.fillValues)
            merge_overrides = _clean_merge_overrides(merge_overrides)
            # Required-field guard: the fill-form blocks this client-side, but a
            # direct API call must not be able to create a blank required field
            # silently. Reserved types (signature/initials/image/file) are
            # legitimately empty at generation time - see _FIELD_TYPES.
            missing = [
                fd.get("label") or fd.get("token") for fd in field_defs
                if fd.get("required") and fd.get("type") not in _RESERVED_FIELD_TYPES
                and not is_auto_token(fd.get("token"))
                and not (merge_overrides.get(fd.get("token")) or "").strip()
            ]
            if missing:
                raise HTTPException(422, f"Missing required field(s): {', '.join(missing)}")
            bad = _invalid_values(field_defs, merge_overrides)
            if bad:
                raise HTTPException(422, "; ".join(bad))
            released_version = released["version"]
    # Requirement 7: "The generated output should be non-editable. The user
    # should not be able to freely modify the final generated document after
    # the template values have been populated."
    #
    # A document GENERATED from a template is therefore born final - the lock
    # is not something someone has to remember to apply afterwards, or the
    # guarantee is only as good as the person clicking. A document authored
    # from scratch is not generated output and starts as a draft, as before.
    # Unlock (POST /{did}/unlock) is the recorded way back for a typo.
    _assert_subject_ok(db, user, body.employeeId or "")
    generated = bool(body.templateId)
    status = "final" if generated else "draft"
    row = Document(id=str(uuid.uuid4()), title=body.title.strip(), folder_id=body.folderId or "",
                    template_id=body.templateId or "",
                    employee_id=body.employeeId or "", entity_id=body.entityId or "",
                    template_version=released_version if (generated and tpl) else 0,
                    content=content, letterhead_id=letterhead_id,
                    merge_overrides=merge_overrides,
                    status=status, owner_email=user["email"].lower(), tags=_clean_tags(body.tags or []), current_version=1,
                    source="esign-send" if body.forSignature else "", kind=kind,
                    created_by=user["email"], created_at=now, updated_by=user["email"], updated_at=now)
    db.add(row); db.flush()
    db.add(DocumentVersion(id=str(uuid.uuid4()), document_id=row.id, version_no=1, content=content,
                            edited_by=user["email"], edited_at=now,
                            note="Generated from template" if generated else "Created"))
    db.commit(); db.refresh(row)
    return _ser_document(row)


# ── Template ownership ───────────────────────────────────────────────────────
# Requirement 12: "Department heads should be able to manage the templates
# belonging to their respective departments." Templates carry the company's
# APPROVED language, so who may rewrite them is the whole point - before this,
# every template endpoint was guarded by get_current_user alone and any signed-in
# person could rewrite or delete the legal team's NDA.
#
#   administrator+  - every template, including company-wide ones
#   manager         - templates of their own department only
#   below manager   - read only
#
# Reading stays open to the whole company: a template nobody can find is a
# template nobody reuses, which is the behavior this module exists to fix.
_MANAGER_LEVEL = 3  # auth._LEVELS["manager"]


def _caller_department(db: Session, user: dict) -> str:
    row = (db.query(NexusEmployee.department)
           .filter(func.lower(NexusEmployee.work_email) == (user.get("email") or "").lower())
           .first())
    return (row[0] or "").strip() if row else ""


def _same_department(a: str, b: str) -> bool:
    return (a or "").strip().lower() == (b or "").strip().lower()


def _require_template_manager(db: Session, user: dict, department: str) -> None:
    """May this caller create or change a template owned by `department`?"""
    if user.get("level", 0) >= _ADMIN_LEVEL:
        return
    if user.get("level", 0) < _MANAGER_LEVEL:
        raise HTTPException(403, "Only department heads can manage templates")
    if not (department or "").strip():
        # Company-wide language is not any one department's to rewrite.
        raise HTTPException(403, "Only an administrator can manage a company-wide template")
    mine = _caller_department(db, user)
    if not mine or not _same_department(mine, department):
        raise HTTPException(403, f"This template belongs to {department}, not your department")


_CONTENT_TOKEN_RE = re.compile(r"\{\{\s*([a-z0-9_]+(?:\.[a-z0-9_]+)*)\s*\}\}")


def _template_tokens(t: DocTemplate) -> list:
    """Every {{variable}} the template actually uses, however it was written -
    the editor's mergeField nodes AND plain text (typed by hand, pasted, or
    imported from Word). `template.*` and `today` fill themselves, so they are
    never asked of anyone. Sorted, so the fill form's order is stable.

    Nexus Sign asks for these when a template is picked, which is why it is
    computed here rather than re-derived from the editor JSON in two clients."""
    found = set()

    def walk(node):
        if isinstance(node, dict):
            if node.get("type") == "mergeField":
                token = (node.get("attrs") or {}).get("token") or ""
                if token:
                    found.add(token)
            text = node.get("text")
            if isinstance(text, str):
                found.update(_CONTENT_TOKEN_RE.findall(text))
            for v in node.values():
                walk(v)
        elif isinstance(node, list):
            for v in node:
                walk(v)

    walk(t.content if isinstance(t.content, dict) else {})
    found |= pdf_templates.tokens(t.content)      # a PDF template's Variable boxes
    return sorted(tk for tk in found if tk != "today" and not is_auto_token(tk))


def signature_roles(content) -> set:
    """Every signer key a signature block in this content signs as (body pages,
    header and footer). A signature block is where a signer signs, carried by
    the template itself, so nobody places boxes by hand at send time. On a
    PDF template the placed boxes say it (pdf_templates.roles)."""
    if pdf_templates.is_pdf(content):
        return pdf_templates.roles(content)
    found = set()

    def walk(node):
        if isinstance(node, dict):
            if node.get("type") == "signatureBlock":
                role = str((node.get("attrs") or {}).get("role") or "").strip().lower()
                if role:
                    found.add(role)
            for v in node.values():
                walk(v)
        elif isinstance(node, list):
            for v in node:
                walk(v)

    walk(content if isinstance(content, dict) else {})
    return found


def _publish_meta(t: DocTemplate) -> dict:
    """What a publish freezes besides the content (DocTemplateVersion holds
    content only)."""
    return {"fieldDefs": copy.deepcopy(t.field_defs or []),
            "signerRoles": list(t.signer_roles or []),
            "mergeOverrides": dict(t.merge_overrides or {}),
            "letterheadId": t.letterhead_id or "",
            "requiresLetterhead": bool(t.requires_letterhead)}


def _has_unpublished_changes(t: DocTemplate) -> bool:
    if not t.published_version:
        return False                       # an unedited live template IS its released text
    return (t.version or 0) > t.published_version or _publish_meta(t) != (t.published_meta or {})


def _template_state(t: DocTemplate) -> str:
    """The ONE status a template shows (Neil, 10/31/2026 - Active and Published
    merged): draft, published, changes (edited since) or archived."""
    if t.status != "active":
        return t.status
    return "changes" if _has_unpublished_changes(t) else "published"


def _ser_template(t: DocTemplate) -> dict:
    return {"id": t.id, "name": t.name, "category": t.category, "tags": t.tags or [],
            "content": t.content, "requiresLetterhead": t.requires_letterhead,
            "letterheadId": t.letterhead_id, "mergeOverrides": t.merge_overrides or {},
            "fieldDefs": t.field_defs or [],
            "tokens": _template_tokens(t),
            "department": t.department or "",
            "docType": t.doc_type or "document",
            # A PDF kept as it is, with fields placed on it (pdf_templates.py).
            "isPdf": pdf_templates.is_pdf(t.content),
            # Forms (Neil, 11/02/2026): who may fill it, and the shift card.
            "audience": t.audience or "company",
            "workSiteId": t.work_site_id or "",
            "showOnShifts": bool(t.show_on_shifts),
            "signerRoles": t.signer_roles or [],
            "signatureRoles": sorted(signature_roles(t.content)),
            "status": t.status, "version": t.version,
            "publishedVersion": t.published_version or 0,
            "publishedAt": t.published_at or "", "publishedBy": t.published_by or "",
            "hasUnpublishedChanges": _has_unpublished_changes(t),
            "state": _template_state(t),
            # What Use Template and the Send wizard ask for: the published
            # fields, never ones added by an edit still in progress.
            "releasedFieldDefs": (t.published_meta or {}).get("fieldDefs", t.field_defs or [])
            if t.published_version else (t.field_defs or []),
            "createdBy": t.created_by, "createdAt": t.created_at,
            "updatedBy": t.updated_by, "updatedAt": t.updated_at}


def _ser_letterhead(l: DocLetterhead) -> dict:  # noqa: E741
    return {"id": l.id, "name": l.name, "logoPath": l.logo_path, "headerJson": l.header_json,
            "footerJson": l.footer_json, "address": l.address, "isDefault": l.is_default,
            "createdBy": l.created_by, "createdAt": l.created_at}


class TemplateIn(BaseModel):
    name: str
    category: Optional[str] = "general"
    tags: Optional[List[str]] = None
    content: Optional[dict] = None
    requiresLetterhead: Optional[bool] = False
    letterheadId: Optional[str] = ""
    fieldDefs: Optional[List[dict]] = None
    department: Optional[str] = None
    docType: Optional[str] = None
    signerRoles: Optional[List[dict]] = None
    status: Optional[str] = None
    # Forms (Neil, 11/02/2026)
    audience: Optional[str] = None
    workSiteId: Optional[str] = None
    showOnShifts: Optional[bool] = None


class TemplateUpdate(BaseModel):
    name: Optional[str] = None
    category: Optional[str] = None
    department: Optional[str] = None
    docType: Optional[str] = None
    signerRoles: Optional[List[dict]] = None
    tags: Optional[List[str]] = None
    content: Optional[dict] = None
    requiresLetterhead: Optional[bool] = None
    letterheadId: Optional[str] = None
    mergeOverrides: Optional[dict] = None
    fieldDefs: Optional[List[dict]] = None
    status: Optional[str] = None
    note: Optional[str] = ""
    # Forms (Neil, 11/02/2026)
    audience: Optional[str] = None
    workSiteId: Optional[str] = None
    showOnShifts: Optional[bool] = None


class LetterheadIn(BaseModel):
    name: str
    logoPath: Optional[str] = ""
    headerJson: Optional[dict] = None
    footerJson: Optional[dict] = None
    address: Optional[str] = ""
    isDefault: Optional[bool] = False


class LetterheadUpdate(BaseModel):
    name: Optional[str] = None
    logoPath: Optional[str] = None
    headerJson: Optional[dict] = None
    footerJson: Optional[dict] = None
    address: Optional[str] = None
    isDefault: Optional[bool] = None


def _get_template(db: Session, tid: str) -> DocTemplate:
    row = db.query(DocTemplate).filter(DocTemplate.id == tid).first()
    # A PDF uploaded for one hire is HR's, not the library's: templates are readable by everyone.
    if not row or row.status == "one_off":
        raise HTTPException(404, "Template not found")
    return row


def _get_template_owned_or_admin(db: Session, tid: str, user: dict) -> DocTemplate:
    row = db.query(DocTemplate).filter(DocTemplate.id == tid).first()
    if not row:
        raise HTTPException(404, "Template not found")
    if user["level"] < _ADMIN_LEVEL and row.created_by != user["email"]:
        raise HTTPException(403, "You don't own this template")
    return row


@router.get("/variables")
def list_variables(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The variable library (requirements 5.1/5.2): everything a template author
    can insert, grouped, so nobody has to remember or hand-type a curly-brace
    token.

    Two sources, one list. The BUILT-INS this server resolves by itself from
    the subject person and company, and every CUSTOM variable the company's own
    templates already define - which is what makes the library grow with the
    library rather than needing a separate registry to maintain. A custom
    variable groups by the part before its first dot (`principal.amount` ->
    "principal"), which is the whole point of the dotted taxonomy.
    """
    seen = {}
    for token, label, group in BUILTIN_VARIABLES:
        seen[token] = {"token": token, "label": label, "group": group, "when": builtin_when(token, group),
                       "description": "", "source": "builtin", "usedBy": []}
    # The More Details fields HR defines on employee records (Oct 27 2026):
    # filled from the person, like the other Person variables.
    # Only the fields this caller could ever merge (release review, Oct 27
    # 2026): their own company's (or shared) fields and those of a company
    # they are HR for; an HR Only field's label only to HR for its company.
    import auth
    import hr_access
    import hr_custom_fields
    my_company = auth.company_of(user.get("email") or "", db) or ""
    hr_memo: dict = {}

    def _hr_for(cid: str) -> bool:
        if cid not in hr_memo:
            hr_memo[cid] = (hr_access.hr_anywhere(db, user) if not cid
                            else hr_access.is_hr_for_company(db, user, cid))
        return hr_memo[cid]

    for f in hr_custom_fields.all_fields(db):
        token = f"custom.{f.field_key}"
        cid = f.company_id or ""
        if not (hr_custom_fields.applies_to(f, my_company) or _hr_for(cid)):
            continue
        if (f.visibility or "hr_only") == "hr_only" and not _hr_for(cid):
            continue
        if is_valid_token(token):
            seen[token] = {"token": token, "label": f.label, "group": "More Details", "when": "person",
                           "description": ("From More Details on the person's record"
                                           + (" - HR Only: prints only in documents made by HR" if (f.visibility or "hr_only") == "hr_only" else "")),
                           "source": "builtin", "usedBy": []}
    # Drafts count too: two templates written side by side should agree on a
    # shared field before either is activated.
    for t in db.query(DocTemplate).filter(DocTemplate.status != "archived").all():
        # A template declares its variables two ways: typed fields the wizard
        # asks for, and plain default values set on the template itself.
        tokens = {str(fd.get("token") or ""): (str(fd.get("label") or ""), str(fd.get("description") or ""))
                  for fd in (t.field_defs or []) if isinstance(fd, dict)}
        for key in (t.merge_overrides or {}):
            tokens.setdefault(str(key), ("", ""))
        for token, (label, description) in tokens.items():
            if not is_valid_token(token):
                continue
            entry = seen.get(token)
            if entry is None:
                entry = seen[token] = {
                    "token": token,
                    "label": label or token.split(".")[-1].replace("_", " ").title(),
                    "description": description,
                    "group": group_label(token_group(token)),
                    "source": "template", "usedBy": []}
            else:
                if label and entry["source"] == "template" and not entry["label"]:
                    entry["label"] = label
                if description and not entry.get("description"):
                    entry["description"] = description
            if t.name not in entry["usedBy"]:
                entry["usedBy"].append(t.name)
        # How each template defines its own fields, so another template using
        # the same {{token}} can start from - and stay in step with - it.
        for fd in (t.field_defs or []):
            entry = seen.get(str((fd or {}).get("token") or "")) if isinstance(fd, dict) else None
            if entry is not None and entry["source"] == "template":
                entry.setdefault("defs", []).append({
                    "templateId": t.id, "templateName": t.name, "type": fd.get("type") or "text",
                    "source": fd.get("source") or "", "required": bool(fd.get("required")),
                    "sensitive": bool(fd.get("sensitive"))})
    # Built-ins first, then the company's own groups alphabetically - a browser
    # opens on the variables that always resolve.
    order = {"Person": 0, "Company": 1, "Document": 2}
    return sorted(seen.values(),
                  key=lambda v: (0 if v["source"] == "builtin" else 1,
                                 order.get(v["group"], 3), v["group"], v["token"]))


@router.post("/templates/migrate-sign-templates")
def migrate_sign_templates(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Bring the separate Nexus Sign templates into the one library.

    Two template systems existed because hr_sign_templates carried signer roles
    and the Documents library did not. It does now (signer_roles), so an e-sign
    template has nothing left that this library cannot hold, and requirement
    10/25 - "Nexus Sign is for signing, not template management" - can actually
    be met.

    What moves: the body (a list of plain strings) becomes real paragraphs,
    {{tokens}} in it become merge fields with typed definitions, and the signing
    roles become the template's default signers. The [[sign:role]] markers are
    dropped from the body - they are field PLACEHOLDERS, and fields are placed
    on the rendered PDF at send time.

    Idempotent, and non-destructive: the e-sign templates are left exactly as
    they are. Run it again after adding one and only the new one is copied.
    """
    if user.get("level", 0) < _ADMIN_LEVEL:
        raise HTTPException(403, "Only an administrator can migrate the signing templates")
    from models import HrSignTemplate
    existing = {(t.name or "").strip().lower() for t in db.query(DocTemplate).all()}
    now = _now_iso()
    moved, skipped = [], []
    for src in db.query(HrSignTemplate).filter(HrSignTemplate.status == "active").all():
        if (src.name or "").strip().lower() in existing:
            skipped.append(src.name)
            continue
        content, field_defs = _sign_body_to_content(src.body or [])
        row = DocTemplate(
            id=str(uuid.uuid4()), name=src.name, category="hr" if src.kind == "offer" else "legal",
            tags=["migrated-from-nexus-sign"], content=content, field_defs=field_defs,
            department="", doc_type="document",
            signer_roles=_clean_signer_roles(src.roles or []),
            # Draft, not active: migrated language is reviewed before anyone
            # generates from it. Requirement 3.
            status="draft", version=1, created_by=user["email"], created_at=now,
            updated_by=user["email"], updated_at=now)
        db.add(row); db.flush()
        db.add(DocTemplateVersion(id=str(uuid.uuid4()), template_id=row.id, version_no=1,
                                  content=content, edited_by=user["email"], edited_at=now,
                                  note=f"Migrated from the Nexus Sign template \"{src.name}\""))
        moved.append(src.name)
    db.commit()
    return {"migrated": moved, "skipped": skipped}


# [[sign:role]] / [[date:role]] / [[check:role:label]] - field placeholders in an
# e-sign body. They are not content: fields are placed on the rendered PDF at
# send time, so they are dropped rather than carried across as literal text.
_SIGN_MARKER_RE = re.compile(r"^\[\[(sign|date|initials|check|text)[^\]]*\]\]$")
_BODY_TOKEN_RE = re.compile(r"\{\{\s*([a-z0-9_.]+)\s*\}\}", re.I)


def _sign_body_to_content(body: list):
    """A list of plain paragraph strings -> Document Builder content, with
    {{tokens}} turned into real merge fields and typed definitions for them."""
    paragraphs, tokens = [], []
    for raw in body or []:
        line = str(raw or "")
        if _SIGN_MARKER_RE.match(line.strip()):
            continue
        inline, last = [], 0
        for m in _BODY_TOKEN_RE.finditer(line):
            token = m.group(1).lower()
            if not is_valid_token(token):
                continue
            if m.start() > last:
                inline.append({"type": "text", "text": line[last:m.start()]})
            inline.append({"type": "mergeField", "attrs": {"token": token}})
            if token not in tokens:
                tokens.append(token)
            last = m.end()
        if last < len(line):
            inline.append({"type": "text", "text": line[last:]})
        paragraphs.append({"type": "paragraph", **({"content": inline} if inline else {})})
    if not paragraphs:
        paragraphs = [{"type": "paragraph"}]
    content = {"pages": [{"id": "pg_migrated", "json": {"type": "doc", "content": paragraphs}}]}
    field_defs = _clean_field_defs([{
        "token": t,
        "label": t.split(".")[-1].replace("_", " ").title(),
        "type": "date" if t.endswith("date") or t == "today" else "text",
        "required": True,
    } for t in tokens])
    return content, field_defs


@router.get("/templates")
def list_templates(category: str = "", status: str = "", q: str = "", sort: str = "",
                    user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The template library. `sort=usage` puts the most-used first, which is
    what a picker wants: with 15-60 templates, the handful people actually send
    should be the ones at the top rather than whatever starts with "A"."""
    query = db.query(DocTemplate).filter(DocTemplate.status != "one_off")
    if category:
        query = query.filter(DocTemplate.category == category)
    if status:
        query = query.filter(DocTemplate.status == status)
    if q:
        query = query.filter(DocTemplate.name.ilike(f"%{q.strip()}%"))
    rows = query.order_by(DocTemplate.name).all()
    # How many documents have actually been generated from each one. Counted in
    # a single grouped query, not per template.
    counts = dict(db.query(Document.template_id, func.count(Document.id))
                  .filter(Document.template_id != "")
                  .group_by(Document.template_id).all())
    out = [{**_ser_template(t), "usageCount": int(counts.get(t.id, 0))} for t in rows]
    if sort == "usage":
        out.sort(key=lambda t: (-t["usageCount"], t["name"].lower()))
    return out


@router.post("/templates")
def create_template(body: TemplateIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    if not body.name.strip():
        raise HTTPException(400, "name is required")
    department = (body.department or "").strip()
    doc_type = body.docType or "document"
    if doc_type not in _TEMPLATE_TYPES:
        raise HTTPException(400, f"docType must be one of {', '.join(_TEMPLATE_TYPES)}")
    if not department and _MANAGER_LEVEL <= user.get("level", 0) < _ADMIN_LEVEL:
        # A manager's new form or template is their department's (they may
        # manage it); company-wide ones stay an administrator's. New Template
        # opens a blank draft at once (Neil, 11/11/2026) with no department
        # picked, so this is what lets a department head start one.
        department = _caller_department(db, user)
    _require_template_manager(db, user, department)
    status = body.status or "active"
    if status not in _TEMPLATE_STATUSES:
        raise HTTPException(400, f"status must be one of {', '.join(_TEMPLATE_STATUSES)}")
    category = _clean_category(db, body.category or "general")
    audience, work_site_id = _clean_form_audience(body.audience, department, body.workSiteId, form=doc_type == "form")
    now = _now_iso()
    if pdf_templates.is_pdf(body.content):
        raise HTTPException(400, "A PDF template is saved from PDF Tools, with its file.")
    content = as_pages(body.content) if body.content is not None else {}
    row = DocTemplate(id=str(uuid.uuid4()), name=body.name.strip(), category=category,
                       tags=body.tags or [], content=content,
                       requires_letterhead=bool(body.requiresLetterhead), letterhead_id=body.letterheadId or "",
                       field_defs=_clean_field_defs(body.fieldDefs or [], form=doc_type == "form"),
                       department=department, doc_type=doc_type,
                       signer_roles=_clean_signer_roles(body.signerRoles or []),
                       audience=audience, work_site_id=work_site_id,
                       show_on_shifts=1 if (body.showOnShifts and doc_type == "form") else 0,
                       status=status, version=1, created_by=user["email"], created_at=now,
                       updated_by=user["email"], updated_at=now)
    db.add(row); db.flush()
    db.add(DocTemplateVersion(id=str(uuid.uuid4()), template_id=row.id, version_no=1, content=content,
                              edited_by=user["email"], edited_at=now, note="Created"))
    if status == "active":
        # Created to be used: what the author submitted is the released text.
        db.flush()
        _publish(db, row, user["email"])
    db.commit(); db.refresh(row)
    return _ser_template(row)


@router.post("/templates/pdf")
def create_pdf_template(file: UploadFile = File(...), name: str = Form(...), fields: str = Form("[]"),
                        category: str = Form("general"), user: dict = Depends(get_current_user),
                        db: Session = Depends(get_db)):
    """Save As Template from PDF Tools (Pranshu, 12/18/2026): the PDF is kept
    byte for byte - its pages are never re-typed, so the format cannot break -
    with the fields placed on it. Published at once: saving it is the release.
    Who may: whoever may create a template (create_template's own rule)."""
    if not name.strip():
        raise HTTPException(400, "Give the template a name.")
    department = ""
    if _MANAGER_LEVEL <= user.get("level", 0) < _ADMIN_LEVEL:
        department = _caller_department(db, user)
    _require_template_manager(db, user, department)
    try:
        placed = json.loads(fields or "[]")
    except ValueError:
        raise HTTPException(400, "The fields did not arrive as a list.")
    try:
        blob = file.file.read(pdf_templates.MAX_BYTES + 1)
        # The fields are checked before the file is kept, so a refused save leaves nothing behind.
        pdf_templates.clean_fields(placed, pdf_templates.page_count(blob))
        stored = pdf_templates.store(blob, file.filename or "document.pdf")
        content = pdf_templates.clean_content({"fields": placed}, stored)
    except pdf_templates.PdfTemplateProblem as e:
        raise HTTPException(400, str(e))
    now = _now_iso()
    row = DocTemplate(id=str(uuid.uuid4()), name=name.strip()[:200], category=_clean_category(db, category or "general"),
                      tags=[], content=content, field_defs=[], department=department, doc_type="document",
                      signer_roles=_pdf_signer_roles(content), status="active", version=1,
                      created_by=user["email"], created_at=now, updated_by=user["email"], updated_at=now)
    db.add(row); db.flush()
    db.add(DocTemplateVersion(id=str(uuid.uuid4()), template_id=row.id, version_no=1, content=content,
                              edited_by=user["email"], edited_at=now, note="Saved from PDF Tools"))
    db.flush()
    _publish(db, row, user["email"])
    db.commit(); db.refresh(row)
    return _ser_template(row)


def _pdf_signer_roles(content: dict) -> list:
    """The Signers list of a PDF template: one per signer its boxes name, the
    person first."""
    keys = sorted(pdf_templates.roles(content), key=lambda k: (k != pdf_templates.PERSON, k))
    return _clean_signer_roles([{"key": k, "label": "The Person" if k == pdf_templates.PERSON
                                 else k.replace("_", " ").title(), "order": i + 1} for i, k in enumerate(keys)])


def _mf(token: str) -> dict:
    return {"type": "mergeField", "attrs": {"token": token}}


def _t(text: str, bold: bool = False) -> dict:
    node = {"type": "text", "text": text}
    if bold:
        node["marks"] = [{"type": "bold"}]
    return node


def _p(*parts, align=None) -> dict:
    node = {"type": "paragraph", "attrs": {"textAlign": align}}
    if parts:
        node["content"] = list(parts)
    return node


def _h(text: str, level: int = 1, align=None) -> dict:
    return {"type": "heading", "attrs": {"textAlign": align, "level": level}, "content": [_t(text)]}


def _li(*parts) -> dict:
    return {"type": "listItem", "content": [_p(*parts)]}


def _ul(*items) -> dict:
    return {"type": "bulletList", "content": list(items)}


# Real starter content for the common HR letters (Phase 12) - real, editable
# body content (headings/paragraphs/merge-field chips/bullet lists), not the
# blank single-paragraph shell the original 8 category starters use. Built as
# plain TipTap JSON dicts directly (no HTML/generateJSON - that's a frontend
# @tiptap/core helper, not available server-side); the frontend's schema
# normalizes any attrs left implicit, same as any hand-crafted TipTap doc.
def as_pages(content):
    """Documents and templates are stored as {pages: [{id, json}], header,
    footer} - what the editor saves and the renderer reads. A bare TipTap doc
    (an API caller, an import script) is wrapped instead of saved as-is: the
    renderer skips it and the PDF comes out blank (Oct 23 walkthrough)."""
    if isinstance(content, dict) and content.get("type") == "doc":
        return {"pages": [{"id": str(uuid.uuid4()), "json": content}], "header": None, "footer": None}
    return content


def _offer_letter_content() -> dict:
    return {"type": "doc", "content": [
        _h("Offer of Employment"),
        _p(_mf("today")),
        _p(_t("Dear "), _mf("full_name"), _t(",")),
        _p(_t("We are pleased to offer you the position of "), _mf("job_title"),
           _t(" in the "), _mf("department"), _t(" department at "), _mf("company"),
           _t(". This letter outlines the key terms of your offer.")),
        _ul(
            _li(_t("Position: ", bold=True), _mf("job_title")),
            _li(_t("Department: ", bold=True), _mf("department")),
            _li(_t("Start Date: ", bold=True), _mf("start_date")),
            _li(_t("Annual Salary: ", bold=True), _mf("salary")),
            _li(_t("Reporting Manager: ", bold=True), _mf("manager")),
        ),
        _p(_t("This offer is contingent upon successful completion of any applicable background and reference checks, and your acceptance of the Company's standard employment terms and policies.")),
        _p(_t("Please sign and return a copy of this letter to confirm your acceptance.")),
        _p(_t("We look forward to welcoming you to "), _mf("company_legal"), _t(".")),
        _p(_t("Sincerely,")),
        _p(_mf("signatory")),
        _p(_mf("company_legal")),
    ]}


def _joining_letter_content() -> dict:
    return {"type": "doc", "content": [
        _h("Appointment Letter"),
        _p(_mf("today")),
        _p(_t("Dear "), _mf("full_name"), _t(",")),
        _p(_t("Further to your acceptance of our offer, we are pleased to confirm your appointment as "),
           _mf("job_title"), _t(" in the "), _mf("department"), _t(" department, effective "),
           _mf("start_date"), _t(".")),
        _ul(
            _li(_t("Position: ", bold=True), _mf("job_title")),
            _li(_t("Department: ", bold=True), _mf("department")),
            _li(_t("Date of Joining: ", bold=True), _mf("start_date")),
            _li(_t("Reporting Manager: ", bold=True), _mf("manager")),
            _li(_t("Work Location: ", bold=True), _mf("company_address")),
        ),
        _p(_t("Your employment will be governed by the terms and conditions outlined in your offer letter and the Company's policies, as amended from time to time.")),
        _p(_t("Please report to "), _mf("manager"), _t(" on your date of joining with the required documents for onboarding.")),
        _p(_t("We are excited to have you join "), _mf("company_legal"), _t(" and look forward to a successful association.")),
        _p(_t("Sincerely,")),
        _p(_mf("signatory")),
        _p(_mf("company_legal")),
    ]}


def _nda_content() -> dict:
    return {"type": "doc", "content": [
        _h("Non-Disclosure Agreement"),
        _p(_t("This Non-Disclosure Agreement (“Agreement”) is entered into on "), _mf("today"),
           _t(" between "), _mf("company_legal"), _t(", located at "), _mf("company_address"),
           _t(" (“Company”), and "), _mf("full_name"), _t(" (“Recipient”).")),
        _h("1. Purpose", level=2),
        _p(_t("The Company and Recipient wish to explore a business or working relationship in connection with which the Company may disclose certain confidential and proprietary information to the Recipient.")),
        _h("2. Confidential Information", level=2),
        _p(_t("“Confidential Information” means any non-public information disclosed by the Company to the Recipient, whether oral, written, or in any other form, that is designated as confidential or that would reasonably be understood to be confidential.")),
        _h("3. Obligations", level=2),
        _p(_t("The Recipient agrees to:")),
        _ul(
            _li(_t("Hold the Confidential Information in strict confidence")),
            _li(_t("Not disclose the Confidential Information to any third party without the Company's prior written consent")),
            _li(_t("Use the Confidential Information solely in connection with the purpose above")),
            _li(_t("Return or destroy all Confidential Information upon the Company's request")),
        ),
        _h("4. Term", level=2),
        _p(_t("This Agreement shall remain in effect for two (2) years from the date first written above, unless terminated earlier by mutual written consent.")),
        _h("5. Governing Law", level=2),
        _p(_t("This Agreement shall be governed by the laws applicable at "), _mf("company_address"), _t(".")),
        _p(_t("Recipient: "), _mf("full_name")),
        _p(_t("Signature: ______________________     Date: ______________")),
        _p(_t("For "), _mf("company_legal"), _t(":")),
        _p(_mf("signatory")),
    ]}


def _relieving_letter_content() -> dict:
    return {"type": "doc", "content": [
        _h("Relieving Letter"),
        _p(_mf("today")),
        _p(_t("Dear "), _mf("full_name"), _t(",")),
        _p(_t("This is to confirm that your resignation from the position of "), _mf("job_title"),
           _t(" in the "), _mf("department"), _t(" department has been accepted, and you are relieved from your duties at "),
           _mf("company_legal"), _t(", effective your last working day.")),
        _p(_t("We appreciate your contributions during your tenure with us and wish you success in your future endeavors.")),
        _p(_t("Please note that you continue to be bound by the confidentiality and other post-employment obligations outlined in your employment agreement.")),
        _p(_t("We wish you all the best.")),
        _p(_t("Sincerely,")),
        _p(_mf("signatory")),
        _p(_mf("company_legal")),
    ]}


def _experience_letter_content() -> dict:
    return {"type": "doc", "content": [
        _h("Experience Letter"),
        _p(_mf("today")),
        _p(_t("To Whom It May Concern,")),
        _p(_t("This is to certify that "), _mf("full_name"), _t(" was employed with "), _mf("company_legal"),
           _t(" as "), _mf("job_title"), _t(" in the "), _mf("department"), _t(" department.")),
        _p(_t("During this period, we found them to be sincere, hardworking, and professional in their conduct. We wish them success in all future endeavors.")),
        _p(_t("This letter is issued upon the employee's request for whatever purpose it may serve.")),
        _p(_t("Sincerely,")),
        _p(_mf("signatory")),
        _p(_mf("company_legal")),
    ]}


def _sig(role: str, label: str) -> dict:
    return {"type": "signatureBlock", "attrs": {"role": role, "label": label}}


def _promotion_letter_content() -> dict:
    """ONE letter for a promotion, a role change and a pay change (Neil,
    12/15/2026: "on the first page ... promoted from this to this and your pay
    is increasing from this to this effective from date"; the new role's job
    description follows by itself). The person signs, then the company - the
    packet's signing order needs steps keyed employee and company (HR). Not
    the manager: whoever signs a letter that shows pay needs Pay & Benefits."""
    return {"type": "doc", "content": [
        _p(_mf("today")),
        _p(_t("Dear "), _mf("full_name"), _t(",")),
        _p(_t("Thank you for your work at "), _mf("company"), _t(". This letter confirms a change to your employment, effective "),
           _mf("effective_date"), _t(".")),
        _p(_mf("change_line"), _t(" "), _mf("pay_change_line")),
        _ul(
            _li(_t("Position: ", bold=True), _mf("new_title")),
            _li(_t("Effective Date: ", bold=True), _mf("effective_date")),
        ),
        _p(_t("All other terms of your employment stay the same. Please sign below to confirm you have received this letter.")),
        _p(_t("Sincerely,")),
        _p(_mf("company")),
        _sig("employee", "Employee"),
        _sig("company", "For the Company"),
    ]}


# Unsecured Promissory Note (Neil, Sep 29) - a United States loan note between
# a Lender and a Borrower with no collateral. Kept to the clauses a note needs
# to be enforceable and clear (promise to pay, interest, installments, prepayment,
# late charge, default and acceleration with notice and a cure period, waivers,
# usury savings, governing law, electronic signatures) and nothing more. It is
# written to be a negotiable instrument under UCC Article 3 (unconditional
# promise, fixed sum, "to the order of", definite time) and deliberately has
# no confession of judgment, jury waiver or arbitration clause - those are
# unenforceable or restricted in a number of states and would need per-state
# language. Clause-by-clause reasoning and the state and federal checkpoints
# for counsel: docs/Promissory-Note-Template-Review.md. Every
# figure is a typed field (see _PROMISSORY_NOTE_FIELDS) so the fill form
# validates the money and the dates before anything is generated. The fill
# form writes a currency value grouped but WITHOUT a symbol (a rupee salary
# once got a dollar sign that way), so the "$" is literal text before each
# money chip - this note is US dollars by definition. It is a
# starting point, not legal advice: state usury caps, late-charge limits and
# consumer-lending rules vary, and the lender's counsel should review it before
# it is first used.
def _promissory_note_content() -> dict:
    return {"type": "doc", "content": [
        _h("Unsecured Promissory Note", align="center"),
        _p(_t("Principal Amount: $", bold=True), _mf("loan.principal"),
           _t("        Date: ", bold=True), _mf("note.date"), align="center"),
        _p(_t("FOR VALUE RECEIVED, ", bold=True), _mf("borrower.name"), _t(", of "), _mf("borrower.address"),
           _t(" (the \u201cBorrower\u201d), promises to pay to the order of "), _mf("lender.name"), _t(", of "),
           _mf("lender.address"), _t(" (the \u201cLender\u201d), the principal sum of $"), _mf("loan.principal"),
           _t(" (the \u201cPrincipal\u201d), together with interest on the unpaid Principal as set out in this Note.")),
        _h("1. Interest", level=2),
        _p(_t("Interest accrues on the unpaid Principal at the rate of "), _mf("loan.interest_rate"),
           _t("% per year (simple interest) from the date of this Note until the Principal is paid in full, "
              "computed on the basis of a 365-day year for the actual number of days elapsed.")),
        _h("2. Payment", level=2),
        _p(_t("The Borrower shall repay this Note in consecutive "), _mf("loan.payment_frequency"),
           _t(" installments of $"), _mf("loan.installment_amount"), _t(" each, beginning on "),
           _mf("loan.first_payment_date"), _t(" and continuing on the same day of each period thereafter. "
              "The entire unpaid Principal and all accrued and unpaid interest are due and payable in full on "),
           _mf("loan.maturity_date"), _t(" (the \u201cMaturity Date\u201d).")),
        _p(_t("Each payment shall be applied first to any late charges and costs then due, then to accrued interest, "
              "and then to Principal. Payments shall be made in United States dollars to the Lender at the address "
              "above, or at such other place or by such other method as the Lender designates in writing. "
              "A payment due on a Saturday, Sunday or legal holiday may be made on the next business day.")),
        _h("3. Prepayment", level=2),
        _p(_t("The Borrower may prepay all or any part of the Principal at any time without penalty or premium. "
              "A partial prepayment is applied to the Principal and does not postpone the due date or change the "
              "amount of any installment unless the Lender agrees in writing.")),
        _h("4. Late Charge", level=2),
        _p(_t("If any installment is not received within "), _mf("loan.late_grace_days"),
           _t(" days after its due date, the Borrower shall pay a late charge of "), _mf("loan.late_fee_percent"),
           _t("% of the overdue installment, to the extent permitted by applicable law. The parties agree that "
              "this charge is a reasonable estimate of the Lender's administrative costs of a late payment, which "
              "would be difficult to determine. A late charge is not a waiver of the default or of the Lender's "
              "other rights.")),
        _h("5. Default", level=2),
        _p(_t("Each of the following is an \u201cEvent of Default\u201d:")),
        _ul(
            _li(_t("the Borrower fails to make any payment under this Note when due and the failure continues for "),
                _mf("loan.cure_days"), _t(" days after the Lender gives the Borrower written notice of it;")),
            _li(_t("the Borrower breaches any other term of this Note and does not cure the breach within "),
                _mf("loan.cure_days"), _t(" days after written notice from the Lender;")),
            _li(_t("any representation made by the Borrower in this Note proves to have been materially false when "
                   "made;")),
            _li(_t("the Borrower becomes insolvent, makes an assignment for the benefit of creditors, or becomes the "
                   "subject of any bankruptcy, receivership or similar proceeding; or")),
            _li(_t("the Borrower dies or, if the Borrower is an entity, dissolves or ceases to do business.")),
        ),
        _p(_t("On an Event of Default, the Lender may declare the entire unpaid Principal and all accrued interest "
              "immediately due and payable, and may exercise any other right or remedy available under applicable "
              "law. The Lender's rights and remedies are cumulative.")),
        _h("6. Unsecured", level=2),
        _p(_t("This Note is unsecured. Nothing in this Note grants the Lender a lien on or security interest in any "
              "property of the Borrower.")),
        _h("7. Purpose and Authority", level=2),
        _p(_t("The Borrower represents that the loan evidenced by this Note is for "), _mf("loan.purpose"),
           _t(" purposes, and that the Borrower has full power and authority to sign and perform this Note. If the "
              "Borrower is an entity, the person signing for it represents that they are authorized to do so.")),
        _h("8. Costs of Collection", level=2),
        _p(_t("If this Note is not paid when due, the Borrower shall pay the Lender's reasonable costs of collection "
              "and enforcement, including reasonable attorneys' fees and court costs, to the extent permitted by "
              "applicable law.")),
        _h("9. Waivers", level=2),
        _p(_t("The Borrower and every endorser and guarantor of this Note waive presentment, demand for payment, "
              "notice of dishonor, protest and notice of protest, and agree that the Lender may extend the time of "
              "payment, accept partial payments, or otherwise modify this Note without affecting their liability.")),
        _h("10. Maximum Lawful Interest", level=2),
        _p(_t("Nothing in this Note requires the payment of interest, fees or charges in excess of the maximum "
              "permitted by applicable law. If the Lender ever receives interest in excess of that maximum, the "
              "excess is applied to reduce the Principal or, if the Principal has been paid in full, refunded to "
              "the Borrower, and the rate under this Note is reduced to the maximum lawful rate.")),
        _h("11. Joint and Several Liability", level=2),
        _p(_t("If more than one person signs this Note as Borrower, each of them is jointly and severally liable "
              "for the whole of it, and the Lender may enforce this Note against any of them without first "
              "proceeding against the others.")),
        _h("12. Assignment and Successors", level=2),
        _p(_t("The Lender may assign or transfer this Note without the Borrower's consent. The Borrower may not "
              "assign its obligations under this Note without the Lender's prior written consent. This Note binds "
              "and benefits the parties and their respective heirs, personal representatives, successors and "
              "permitted assigns.")),
        _h("13. Amendment and Waiver", level=2),
        _p(_t("This Note may be amended only by a writing signed by both the Borrower and the Lender. No delay or "
              "failure by the Lender in exercising any right is a waiver of it, and a waiver on one occasion is not a "
              "waiver on any other occasion.")),
        _h("14. Notices", level=2),
        _p(_t("Any notice under this Note must be in writing and delivered by hand, by nationally recognized "
              "overnight courier, or by certified mail, return receipt requested, to the party's address above or to "
              "any other address a party designates by notice. A notice is effective when delivered or, if sent by "
              "certified mail, three business days after it is mailed.")),
        _h("15. Governing Law and Venue", level=2),
        _p(_t("This Note is governed by the laws of the State of "), _mf("governing.state"),
           _t(", without regard to its conflict-of-laws rules. Any action on this Note may be brought in the state "
              "or federal courts located in the State of "), _mf("governing.state"),
           _t(", and the Borrower consents to the jurisdiction of those courts.")),
        _h("16. Severability", level=2),
        _p(_t("If any provision of this Note is held invalid or unenforceable, the remaining provisions remain in "
              "full force and effect.")),
        _h("17. Entire Agreement", level=2),
        _p(_t("This Note is the entire agreement between the Borrower and the Lender about this loan and supersedes "
              "all prior discussions and agreements about it.")),
        _h("18. Time; Headings", level=2),
        _p(_t("Time is of the essence of this Note. Section headings are for convenience only and do not affect "
              "its interpretation.")),
        _h("19. Electronic Signatures", level=2),
        _p(_t("This Note may be signed electronically and in counterparts. An electronic signature or an "
              "electronically transmitted copy of a signed Note has the same effect as an original.")),
        _p(_t("IN WITNESS WHEREOF, the Borrower has signed this Note as of the date first written above.")),
        _p(_t("BORROWER:", bold=True)),
        _p(_t("Signature: ______________________________     Date: ______________")),
        _p(_t("Name: "), _mf("borrower.name")),
        _p(_t("Address: "), _mf("borrower.address")),
        _p(_t("ACCEPTED BY LENDER:", bold=True)),
        _p(_t("Signature: ______________________________     Date: ______________")),
        _p(_t("Name: "), _mf("lender.name")),
        _p(_t("Address: "), _mf("lender.address")),
    ]}


# The note's variables, in the dotted taxonomy (borrower.*, lender.*, loan.*),
# typed so the fill form checks them. The three figures that are policy rather
# than deal terms (grace days, late charge, cure period) carry defaults.
_PROMISSORY_NOTE_FIELDS = [
    {"token": "note.date", "label": "Date of Note", "type": "date", "required": True,
     "description": "The date the note is made; interest runs from this date."},
    {"token": "borrower.name", "label": "Borrower Name", "type": "person", "required": True,
     "description": "Full legal name of the person or entity borrowing the money."},
    {"token": "borrower.address", "label": "Borrower Address", "type": "address", "required": True},
    {"token": "lender.name", "label": "Lender Name", "type": "person", "required": True,
     "description": "Full legal name of the person or entity lending the money."},
    {"token": "lender.address", "label": "Lender Address", "type": "address", "required": True},
    {"token": "loan.principal", "label": "Principal Amount", "type": "currency", "required": True,
     "description": "The amount lent, as a number (for example 10000). The note prints the dollar sign.", "validation": {"min": 0}},
    {"token": "loan.interest_rate", "label": "Interest Rate (% per year)", "type": "number", "required": True,
     "description": "Simple annual rate. Must not exceed the usury limit of the governing state.",
     "validation": {"min": 0, "max": 100}},
    {"token": "loan.payment_frequency", "label": "Payment Frequency", "type": "dropdown", "required": True,
     "default": "monthly", "options": ["monthly", "quarterly", "annual"]},
    {"token": "loan.installment_amount", "label": "Installment Amount", "type": "currency", "required": True,
     "validation": {"min": 0}},
    {"token": "loan.first_payment_date", "label": "First Payment Date", "type": "date", "required": True},
    {"token": "loan.maturity_date", "label": "Maturity Date", "type": "date", "required": True,
     "description": "When the whole remaining balance is due."},
    {"token": "loan.late_grace_days", "label": "Late Charge Grace Period (days)", "type": "number",
     "required": True, "default": "10", "validation": {"min": 0, "max": 60}},
    {"token": "loan.late_fee_percent", "label": "Late Charge (% of installment)", "type": "number",
     "required": True, "default": "5", "validation": {"min": 0, "max": 25},
     "description": "Many states cap late charges; check the governing state's limit."},
    {"token": "loan.cure_days", "label": "Cure Period After Notice (days)", "type": "number",
     "required": True, "default": "10", "validation": {"min": 0, "max": 90}},
    {"token": "loan.purpose", "label": "Loan Purpose", "type": "dropdown", "required": True,
     "default": "business or commercial", "options": ["business or commercial", "personal, family or household"],
     "description": "A personal, family or household loan is consumer credit: federal Truth in Lending "
                    "disclosures and state consumer-lending rules may apply to the Lender."},
    {"token": "governing.state", "label": "Governing Law State", "type": "text", "required": True,
     "description": "The US state whose law governs the note, for example California."},
]

# Who normally signs a document generated from a starter, in order - the
# send step's default. Only the note has one today.
_STARTER_EXTRAS = {
    "Promotion Letter": {
        "tags": ["promotion", "pay change", "hr letter"],
        "signer_roles": [{"key": "employee", "label": "Employee", "order": 1},
                         {"key": "company", "label": "For the Company", "order": 2}],
    },
    "Unsecured Promissory Note": {
        "tags": ["loan", "promissory note", "united states"],
        "field_defs": _PROMISSORY_NOTE_FIELDS,
        "signer_roles": [{"key": "borrower", "label": "Borrower", "order": 1},
                         {"key": "lender", "label": "Lender", "order": 2}],
    },
}


@router.post("/templates/starters")
def seed_starter_templates(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Add-if-missing-by-name, mirrors esign.py's POST /esign/templates/starters.
    Seeds a default letterhead (if none exists) + one starter template per
    category, so the auto-attach-letterhead behavior has something real to
    demonstrate immediately. Phase 12 added 5 real HR-letter starters (Offer,
    Appointment/Joining, NDA, Relieving, Experience) with actual merge-field
    content, not just an empty shell; Sep 29 added the Unsecured Promissory
    Note, the first starter with typed field definitions and signer roles."""
    if user["level"] < _ADMIN_LEVEL:
        raise HTTPException(403, "Only administrators can seed starters")
    now = _now_iso()
    default_lh = db.query(DocLetterhead).filter(DocLetterhead.is_default == True).first()  # noqa: E712
    if not default_lh:
        default_lh = DocLetterhead(id=str(uuid.uuid4()), name="Standard",
                                    logo_path="", header_json={}, footer_json={},
                                    address="123 Placeholder Ave, Suite 100, Anytown, ST 00000",
                                    is_default=True, created_by=user["email"], created_at=now)
        db.add(default_lh); db.flush()

    starters = [
        ("Company Letterhead", "letterhead", False, "", None),
        ("Company Memo", "hr", True, default_lh.id, None),
        ("Legal Notice", "legal", False, "", None),
        ("Invoice Template", "finance", False, "", None),
        ("SOP Cover Sheet", "operations", False, "", None),
        ("Sales Proposal", "sales", False, "", None),
        ("Engineering Spec", "engineering", False, "", None),
        ("General Letter", "general", False, "", None),
        ("Offer Letter", "hr", True, default_lh.id, _offer_letter_content),
        ("Joining Letter", "hr", True, default_lh.id, _joining_letter_content),
        ("NDA (Non-Disclosure Agreement)", "legal", True, default_lh.id, _nda_content),
        ("Relieving Letter", "hr", True, default_lh.id, _relieving_letter_content),
        ("Experience Letter", "hr", True, default_lh.id, _experience_letter_content),
        ("Promotion Letter", "hr", True, default_lh.id, _promotion_letter_content),
        ("Unsecured Promissory Note", "finance", False, "", _promissory_note_content),
    ]
    existing = {t.name for t in db.query(DocTemplate).all()}
    added = 0
    for name, category, requires_lh, lh_id, content_fn in starters:
        if name in existing:
            continue
        body = content_fn() if content_fn else {"type": "doc", "content": [{"type": "paragraph"}]}
        extras = _STARTER_EXTRAS.get(name, {})
        content = {"pages": [{"id": str(uuid.uuid4()), "json": body}], "header": None, "footer": None}
        row = DocTemplate(id=str(uuid.uuid4()), name=name, category=category, tags=list(extras.get("tags") or []),
                          content=content,
                          requires_letterhead=requires_lh, letterhead_id=lh_id,
                          field_defs=_clean_field_defs(extras.get("field_defs") or []),
                          signer_roles=_clean_signer_roles(extras.get("signer_roles") or []),
                          status="active", version=1, created_by=user["email"], created_at=now,
                          updated_by=user["email"], updated_at=now)
        db.add(row); db.flush()
        # Starter text is reviewed product text, not a half-typed draft: it is
        # born with its version row and published.
        db.add(DocTemplateVersion(id=str(uuid.uuid4()), template_id=row.id, version_no=1,
                                  content=copy.deepcopy(content), edited_by=user["email"], edited_at=now,
                                  note="Starter"))
        db.flush()
        _publish(db, row, user["email"])
        added += 1
    db.commit()
    return {"added": added}


@router.get("/templates/{tid}")
def get_template(tid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    row = _get_template(db, tid)
    out = _ser_template(row)
    out["mine"] = (row.created_by or "").lower() == (user.get("email") or "").lower()
    return out


@router.patch("/templates/{tid}")
def update_template(tid: str, body: TemplateUpdate, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    row = _get_template(db, tid)
    _require_template_manager(db, user, row.department)
    was_status = row.status
    if body.department is not None and not _same_department(body.department, row.department):
        # Moving approved language between departments needs rights over BOTH
        # ends, or a department head could annex another department's template.
        _require_template_manager(db, user, (body.department or "").strip())
        row.department = (body.department or "").strip()
    if body.name is not None:
        if not body.name.strip():
            raise HTTPException(400, "name cannot be blank")
        row.name = body.name.strip()
    if body.category is not None:
        row.category = _clean_category(db, body.category)
    if body.tags is not None:
        row.tags = body.tags
    if body.requiresLetterhead is not None:
        row.requires_letterhead = body.requiresLetterhead
    if body.letterheadId is not None:
        row.letterhead_id = body.letterheadId
    if body.mergeOverrides is not None:
        row.merge_overrides = _clean_merge_overrides(body.mergeOverrides)
    if body.docType is not None and body.docType not in _TEMPLATE_TYPES:
        raise HTTPException(400, f"docType must be one of {', '.join(_TEMPLATE_TYPES)}")
    if body.docType not in (None, "document") and pdf_templates.is_pdf(row.content):
        raise HTTPException(400, "A PDF template stays a document template.")
    is_form = (body.docType or row.doc_type or "document") == "form"
    if body.fieldDefs is not None:
        row.field_defs = _clean_field_defs(body.fieldDefs, form=is_form)
    if body.audience is not None or body.workSiteId is not None or body.department is not None:
        row.audience, row.work_site_id = _clean_form_audience(
            body.audience if body.audience is not None else row.audience,
            row.department,
            body.workSiteId if body.workSiteId is not None else row.work_site_id,
            form=is_form)
    if body.showOnShifts is not None:
        row.show_on_shifts = 1 if (body.showOnShifts and is_form) else 0
    if body.status is not None:
        # Was unvalidated - any string at all became the template's status,
        # so a typo could silently take a template out of the library.
        if body.status not in _TEMPLATE_STATUSES:
            raise HTTPException(400, f"status must be one of {', '.join(_TEMPLATE_STATUSES)}")
        row.status = body.status
    if body.signerRoles is not None:
        row.signer_roles = _clean_signer_roles(body.signerRoles)
    if body.docType is not None:
        row.doc_type = body.docType
    if body.content is not None:
        if was_status == "active" and not row.published_version:
            # Live since before Publish was one step: what it said until now is
            # its released text, so the first edit does not reach anyone.
            _publish(db, row, row.updated_by or user["email"], "Released as it stood before this edit")
            db.flush()
        new_content = as_pages(body.content)
        if pdf_templates.is_pdf(row.content) != pdf_templates.is_pdf(body.content):
            raise HTTPException(400, "A PDF template stays a PDF, and a typed template stays typed.")
        if pdf_templates.is_pdf(row.content):
            # Only its fields change: the file is the one already kept for it.
            try:
                new_content = pdf_templates.clean_content(body.content, row.content.get("file") or {})
            except pdf_templates.PdfTemplateProblem as e:
                raise HTTPException(400, str(e))
            row.signer_roles = _pdf_signer_roles(new_content)
        row.content = new_content
        row.version += 1
        db.add(DocTemplateVersion(id=str(uuid.uuid4()), template_id=row.id, version_no=row.version,
                                  content=new_content, edited_by=user["email"], edited_at=_now_iso(),
                                  note=(body.note or "").strip()))
    if was_status != "active" and row.status == "active" and not row.published_version:
        # First activation releases the text. An autosave never publishes.
        db.flush()
        _publish(db, row, user["email"], "Published")
    row.updated_by = user["email"]
    row.updated_at = _now_iso()
    db.commit(); db.refresh(row)
    return _ser_template(row)


# ── Publish (Oct 14) ─────────────────────────────────────────────────────────
# Editing is not releasing. The editor autosaves an active template every
# 1.5 s and each save bumps `version`, so HR packets never read the live
# content - they read the version someone deliberately published. Generic
# document generation (create_document) still uses the live content, as before.

class TemplateNotPublished(Exception):
    """A template a packet needs has no usable published version."""


def _publish(db: Session, tpl: DocTemplate, by: str, note: str = "") -> int:
    """Release the template's CURRENT content as its published version. Never
    assumes a version row exists (templates seeded or duplicated before
    publishing existed have none): tpl.content IS version tpl.version, because
    update_template is the only writer of template content and it bumps
    version on every write. The caller flushes pending rows first
    (autoflush is off) and commits.

    The version row keeps the field list it was published with
    (`field_defs`), and a FORM whose fields changed since its last publish
    with no content edit gets a new version number here - its entries pin
    the number (routers/forms.py), so one number never means two field
    lists."""
    if ((tpl.doc_type or "") == "form" and tpl.published_version and tpl.version == tpl.published_version
            and (tpl.field_defs or []) != (tpl.published_meta or {}).get("fieldDefs", [])):
        tpl.version = (tpl.version or 1) + 1
    v = (db.query(DocTemplateVersion)
           .filter(DocTemplateVersion.template_id == tpl.id,
                   DocTemplateVersion.version_no == tpl.version).first())
    if v is None:
        v = DocTemplateVersion(id=str(uuid.uuid4()), template_id=tpl.id, version_no=tpl.version,
                               content=copy.deepcopy(tpl.content or {}), edited_by=by,
                               edited_at=_now_iso(), note="")
        db.add(v)
    v.note = ((v.note or "") + " (published)" + (f" - {note}" if note else "")).strip()
    v.field_defs = copy.deepcopy(tpl.field_defs or [])
    tpl.published_version = tpl.version
    tpl.published_meta = _publish_meta(tpl)
    tpl.published_by, tpl.published_at = by, _now_iso()
    return tpl.version


def published_snapshot(db: Session, tpl: DocTemplate) -> tuple:
    """(content, meta, version) of what the template last PUBLISHED - what
    every HR packet prints. Raises TemplateNotPublished rather than ever
    returning empty content."""
    if not tpl.published_version:
        if tpl.status != "active":
            raise TemplateNotPublished(f'"{tpl.name}" has not been published yet - open it in '
                                       f'Documents > Templates and click Publish.')
        # Live since before Publish was one step (Neil, 10/31/2026: anything you
        # can generate from, HR packets can use too): release it as it stands.
        _publish(db, tpl, tpl.updated_by or "", "Released on first use")
        db.flush()
    v = (db.query(DocTemplateVersion)
           .filter(DocTemplateVersion.template_id == tpl.id,
                   DocTemplateVersion.version_no == tpl.published_version).first())
    if v is None:
        raise TemplateNotPublished(f'The published version of "{tpl.name}" is missing - publish it again.')
    return copy.deepcopy(v.content or {}), dict(tpl.published_meta or {}), tpl.published_version


def _released(db: Session, tpl: DocTemplate) -> dict:
    """What a document generated from this template is made from."""
    if tpl.published_version:
        content, meta, version = published_snapshot(db, tpl)
        return {"content": content, "version": version,
                "fieldDefs": meta.get("fieldDefs", tpl.field_defs or []),
                "mergeOverrides": meta.get("mergeOverrides", tpl.merge_overrides or {}),
                "letterheadId": meta.get("letterheadId", tpl.letterhead_id or ""),
                "requiresLetterhead": meta.get("requiresLetterhead", bool(tpl.requires_letterhead))}
    return {"content": tpl.content, "version": tpl.version or 1, "fieldDefs": tpl.field_defs or [],
            "mergeOverrides": tpl.merge_overrides or {}, "letterheadId": tpl.letterhead_id or "",
            "requiresLetterhead": bool(tpl.requires_letterhead)}


class PublishIn(BaseModel):
    note: Optional[str] = ""


@router.post("/templates/{tid}/publish")
def publish_template(tid: str, body: PublishIn, user: dict = Depends(get_current_user),
                     db: Session = Depends(get_db)):
    """Release the template's current wording. Every packet not yet sent picks
    it up; documents already out for signature never change."""
    row = db.query(DocTemplate).filter(DocTemplate.id == tid).with_for_update().first()
    if not row:
        raise HTTPException(404, "Template not found")
    _require_template_manager(db, user, row.department)
    if row.status == "archived":
        raise HTTPException(409, f'"{row.name}" is archived - restore it before publishing.')
    # One step (Neil, 10/31/2026): publishing a draft is what makes it usable.
    row.status = "active"
    # A signature block for a signer the template does not list yet: add the
    # signer rather than refuse, so the Signers list always covers the blocks.
    keys = {r.get("key") for r in (row.signer_roles or [])}
    missing = sorted(signature_roles(row.content) - keys)
    if missing:
        roles = list(row.signer_roles or [])
        for k in missing:
            roles.append({"key": k, "label": k.replace("_", " ").title(), "order": len(roles) + 1})
        row.signer_roles = _clean_signer_roles(roles)
    _publish(db, row, user["email"], (body.note or "").strip()[:200])
    row.updated_by, row.updated_at = user["email"], _now_iso()
    db.commit(); db.refresh(row)
    return _ser_template(row)


# ── Edit Letter (Pranshu, 12/29/2026) ────────────────────────────────────────
# HR changes the words of an offer or raise letter and saves: one step, live for
# the next letter. What must match the profile stays in it (letter_parts).

class LetterIn(BaseModel):
    content: dict
    version: int


def _letter_row(db: Session, tid: str, user: dict, lock: bool = False) -> DocTemplate:
    row = (db.query(DocTemplate).filter(DocTemplate.id == tid).with_for_update().first() if lock
           else _get_template(db, tid))
    if not row:
        raise HTTPException(404, "Template not found")
    _require_template_manager(db, user, row.department)
    if row.status != "active":
        raise HTTPException(409, f'"{row.name}" is not in use - open it in Documents > Templates.')
    if pdf_templates.is_pdf(row.content):
        raise HTTPException(409, "This letter is a PDF, so its words cannot be edited here - change its fields in "
                                 "Documents > Templates.")
    if _has_unpublished_changes(row):
        raise HTTPException(409, f'"{row.name}" has changes in Documents > Templates that are not published yet - '
                                 "publish or undo them there first.")
    return row


@router.get("/templates/{tid}/letter")
def read_letter(tid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    import letter_parts
    row = _letter_row(db, tid, user)
    return {"name": row.name, "content": row.content or {}, "version": row.version or 1,
            "parts": letter_parts.parts_of(_template_tokens(row))}


@router.put("/templates/{tid}/letter")
def save_letter(tid: str, body: LetterIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    import letter_parts
    row = _letter_row(db, tid, user, lock=True)
    if body.version != (row.version or 1):
        raise HTTPException(409, "Someone else changed this letter after you opened it - close it and open it again.")
    content = as_pages(body.content)
    if pdf_templates.is_pdf(content):
        raise HTTPException(400, "That is not a letter.")
    gone = letter_parts.dropped(_template_tokens(row), letter_parts.tokens_of(content))
    if gone:
        raise HTTPException(400, letter_parts.refusal(gone))
    if signature_roles(content) != signature_roles(row.content):
        raise HTTPException(400, "Keep the signature spots as they are - who signs is set on the packet.")
    if not row.published_version:            # live since before Publish: what it said until now stays in its history
        _publish(db, row, row.updated_by or user["email"], "Released as it stood before this edit")
        db.flush()
    row.content, row.version = content, (row.version or 1) + 1
    row.updated_by, row.updated_at = user["email"], _now_iso()
    _publish(db, row, user["email"], "Edit Letter")
    db.commit()
    return {"version": row.version}


@router.get("/templates/{tid}/preview")
def preview_template(tid: str, plain: int = 0, user: dict = Depends(get_current_user),
                     db: Session = Depends(get_db)):
    """The page a template makes: its published wording (a draft's current text),
    with its blanks showing as fields. Reading templates is open to the company.
    A PDF template answers its own PDF with each field drawn where it sits;
    `plain=1` is the file alone, which is what its field editor places on."""
    from types import SimpleNamespace
    tpl = _get_template(db, tid)
    released = _released(db, tpl)
    if pdf_templates.is_pdf(tpl.content):
        try:
            pdf_bytes = (pdf_templates.fetch(tpl.content) if plain
                         else pdf_templates.preview(released["content"], {}, outline=True))
        except pdf_templates.PdfTemplateProblem as e:
            raise HTTPException(502, str(e))
        return Response(content=pdf_bytes, media_type="application/pdf",
                        headers={"Content-Disposition": _content_disposition(tpl.name, "pdf")})
    page = SimpleNamespace(content=released["content"] or {}, letterhead_id=released["letterheadId"]
                           if released["requiresLetterhead"] else "")
    header_blocks, pages_blocks, footer_blocks, letterhead, page_setup = render_parts(db, page, {})
    pdf_bytes = render_pdf(tpl.name, header_blocks, pages_blocks, footer_blocks, letterhead, page_setup)
    return Response(content=pdf_bytes, media_type="application/pdf",
                    headers={"Content-Disposition": _content_disposition(tpl.name, "pdf")})


@router.get("/templates/{tid}/export/docx")
def export_template_docx(tid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """A template as a Word file (Neil, 11/11/2026): the wording as it stands
    in the editor, its variables as Word merge fields («token») so Word's own
    mail merge - and an import back into Nexus - knows them as variables.
    Reading templates is open to the company, as the preview is."""
    from types import SimpleNamespace
    tpl = _get_template(db, tid)
    if pdf_templates.is_pdf(tpl.content):
        raise HTTPException(400, "A PDF template has no wording to open in Word - open it in PDF Tools instead.")
    page = SimpleNamespace(content=tpl.content or {}, letterhead_id=tpl.letterhead_id if tpl.requires_letterhead else "")
    header_blocks, pages_blocks, footer_blocks, letterhead, page_setup = render_parts(db, page, {})
    docx_bytes = render_docx(tpl.name, header_blocks, pages_blocks, footer_blocks, letterhead, page_setup,
                             comments=docx_comments(db, "template", tpl.id), merge_fields=True)
    return Response(content=docx_bytes, media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                    headers={"Content-Disposition": _content_disposition(tpl.name, "docx")})


@router.get("/templates/{tid}/versions")
def list_template_versions(tid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _get_template(db, tid)
    rows = (db.query(DocTemplateVersion).filter(DocTemplateVersion.template_id == tid)
            .order_by(DocTemplateVersion.version_no.desc()).all())
    return [{"id": v.id, "versionNo": v.version_no, "editedBy": v.edited_by, "editedAt": v.edited_at, "note": v.note}
            for v in rows]


@router.get("/templates/{tid}/versions/{vid}")
def get_template_version(tid: str, vid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _get_template(db, tid)
    v = db.query(DocTemplateVersion).filter(DocTemplateVersion.id == vid, DocTemplateVersion.template_id == tid).first()
    if not v:
        raise HTTPException(404, "Version not found")
    return {"id": v.id, "versionNo": v.version_no, "editedBy": v.edited_by, "editedAt": v.edited_at,
            "note": v.note, "content": v.content}


@router.delete("/templates/{tid}")
def delete_template(tid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    row = _get_template(db, tid)
    _require_template_manager(db, user, row.department)
    # A template can be deleted out from under documents already generated
    # from it (Document.template_id is a plain string, no FK constraint) -
    # block it instead of silently orphaning those documents.
    if db.query(Document).filter(Document.template_id == tid).first():
        raise HTTPException(409, "Cannot delete a template that has generated documents - archive it instead")
    # A form's entries pin the template they were filled on (Forms, Neil
    # 11/02/2026) - deleting it would leave every entry without its fields.
    from models import DocFormEntry
    if db.query(DocFormEntry.id).filter(DocFormEntry.template_id == tid).first():
        raise HTTPException(409, "This form has entries - archive it instead")
    # An HR packet sends it (Oct 14): deleting it would break every hire,
    # promotion or separation that packet covers.
    from models import HrPacketSetting
    using = [s.name or "an HR packet" for s in db.query(HrPacketSetting).filter(HrPacketSetting.engine == "documents").all()
             if tid in (s.doc_template_ids or [])]
    if using:
        raise HTTPException(409, f"{using[0]} uses this template - take it out of the packet first, or archive it instead")
    # Its saved versions are only reachable through the template.
    db.query(DocTemplateVersion).filter(DocTemplateVersion.template_id == tid).delete(synchronize_session=False)
    db.delete(row); db.commit()
    return {"ok": True}


@router.post("/templates/{tid}/duplicate")
def duplicate_template(tid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    src = _get_template(db, tid)
    _require_template_manager(db, user, src.department)
    now = _now_iso()
    row = DocTemplate(id=str(uuid.uuid4()), name=f"{src.name} (Copy)", category=src.category,
                       department=src.department or "", doc_type=src.doc_type or "document",
                       signer_roles=list(src.signer_roles or []),
                       audience=src.audience or "company", work_site_id=src.work_site_id or "",
                       show_on_shifts=src.show_on_shifts or 0,
                       tags=src.tags or [], content=copy.deepcopy(src.content) if src.content else {},
                       requires_letterhead=src.requires_letterhead, letterhead_id=src.letterhead_id,
                       merge_overrides=src.merge_overrides or {},
                       field_defs=copy.deepcopy(src.field_defs) if src.field_defs else [],
                       status="draft", version=1, created_by=user["email"], created_at=now,
                       updated_by=user["email"], updated_at=now)
    db.add(row); db.flush()
    # A copy exists to be edited: it gets its first version row and stays a
    # Draft until someone clicks Publish, so a half-finished copy never reaches
    # an HR packet or a new document.
    db.add(DocTemplateVersion(id=str(uuid.uuid4()), template_id=row.id, version_no=1,
                              content=copy.deepcopy(row.content or {}), edited_by=user["email"],
                              edited_at=now, note=f'Copied from "{src.name}"'))
    db.commit(); db.refresh(row)
    return _ser_template(row)


@router.get("/letterheads")
def list_letterheads(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    rows = db.query(DocLetterhead).order_by(DocLetterhead.name).all()
    return [_ser_letterhead(l) for l in rows]


@router.post("/letterheads")
def create_letterhead(body: LetterheadIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    # Any employee can add their own letterhead (e.g. from the Document
    # Builder's letterhead picker) - only setting the org-wide DEFAULT is
    # admin-gated below, since that changes what every other document falls
    # back to.
    if not body.name.strip():
        raise HTTPException(400, "name is required")
    now = _now_iso()
    make_default = bool(body.isDefault) and user["level"] >= _ADMIN_LEVEL
    if make_default:
        db.query(DocLetterhead).update({DocLetterhead.is_default: False}, synchronize_session=False)
    row = DocLetterhead(id=str(uuid.uuid4()), name=body.name.strip(), logo_path=body.logoPath or "",
                         header_json=body.headerJson or {}, footer_json=body.footerJson or {},
                         address=body.address or "", is_default=make_default,
                         created_by=user["email"], created_at=now)
    db.add(row); db.commit(); db.refresh(row)
    return _ser_letterhead(row)


@router.patch("/letterheads/{lid}")
def update_letterhead(lid: str, body: LetterheadUpdate, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    row = db.query(DocLetterhead).filter(DocLetterhead.id == lid).first()
    if not row:
        raise HTTPException(404, "Letterhead not found")
    is_admin = user["level"] >= _ADMIN_LEVEL
    if not is_admin and row.created_by != user["email"]:
        raise HTTPException(403, "You can only edit letterheads you created")
    if body.name is not None:
        if not body.name.strip():
            raise HTTPException(400, "name cannot be blank")
        row.name = body.name.strip()
    if body.logoPath is not None:
        row.logo_path = body.logoPath
    if body.headerJson is not None:
        row.header_json = body.headerJson
    if body.footerJson is not None:
        row.footer_json = body.footerJson
    if body.address is not None:
        row.address = body.address
    if body.isDefault is not None and body.isDefault and is_admin:
        db.query(DocLetterhead).update({DocLetterhead.is_default: False}, synchronize_session=False)
        row.is_default = True
    elif body.isDefault is not None and is_admin:
        row.is_default = False
    db.commit(); db.refresh(row)
    return _ser_letterhead(row)


@router.delete("/letterheads/{lid}")
def delete_letterhead(lid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    row = db.query(DocLetterhead).filter(DocLetterhead.id == lid).first()
    if row:
        if user["level"] < _ADMIN_LEVEL and row.created_by != user["email"]:
            raise HTTPException(403, "You can only delete letterheads you created")
        # Same story as delete_template above: letterhead_id is a plain string
        # with no FK, and a template or document left pointing at a deleted
        # letterhead exports with no letterhead at all.
        templates = db.query(DocTemplate).filter(DocTemplate.letterhead_id == lid).count()
        documents = db.query(Document).filter(Document.letterhead_id == lid).count()
        if templates or documents:
            used = " and ".join(f"{n} {one if n == 1 else many}" for n, one, many in
                                ((templates, "template", "templates"), (documents, "document", "documents")) if n)
            raise HTTPException(409, f"Cannot delete a letterhead that is still used by {used} - "
                                     "switch them to another letterhead first")
        db.delete(row); db.commit()
    return {"ok": True}


@router.get("/search")
def search_documents(q: str = "", user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Unified cross-module search (Phase 6) - documents + templates always,
    e-sign envelopes only if the caller actually has HR read access (esign.py's
    own listing endpoints are gated behind require_hr_read; this must not leak
    envelope data around that gate). Read-only everywhere - never writes to
    hr_sign_* tables, matches the precedent set by Phase 5's signStatus join."""
    q = q.strip()
    if len(q) < 2:
        return []
    like = f"%{q}%"
    results = []

    # Tags are a JSON column - casting to text and ILIKE-ing the serialized
    # form (e.g. '["hr", "urgent"]') matches tag content without needing a
    # JSON-specific operator, and works identically on SQLite and Postgres.
    doc_query = db.query(Document).filter(
        or_(Document.title.ilike(like), cast(Document.tags, SqlString).ilike(like)),
        or_(Document.source.is_(None), Document.source != "hr-packet"))   # HR packet paperwork lives in People
    for d in _visible(doc_query, user).order_by(Document.updated_at.desc()).limit(20).all():
        results.append({"type": "document", "id": d.id, "title": d.title,
                        "subtitle": d.status, "updatedAt": d.updated_at})

    tpl_query = db.query(DocTemplate).filter(
        DocTemplate.status != "one_off",
        or_(DocTemplate.name.ilike(like), DocTemplate.category.ilike(like), cast(DocTemplate.tags, SqlString).ilike(like)))
    for t in tpl_query.order_by(DocTemplate.updated_at.desc()).limit(20).all():
        results.append({"type": "template", "id": t.id, "title": t.name,
                        "subtitle": t.category, "updatedAt": t.updated_at})

    try:
        require_hr_read(user=user, db=db)
        party_matches = db.query(HrSignParty.request_id).filter(
            or_(HrSignParty.name.ilike(like), HrSignParty.email.ilike(like)))
        esign_query = db.query(HrSignRequest).filter(
            or_(HrSignRequest.title.ilike(like), HrSignRequest.id.in_(party_matches)),
            # Signed Time Sheets are not Documents results (Neil, Oct 20 2026),
            # nor are performance reviews (Oct 27 2026 - person, chain and HR only).
            or_(HrSignRequest.link_kind.is_(None),
                HrSignRequest.link_kind.notin_(("timesheet", "perf_review", "corrective_action"))))
        for r in esign_query.order_by(HrSignRequest.created_at.desc()).limit(20).all():
            results.append({"type": "esign", "id": r.id, "title": r.title,
                            "subtitle": f"sent by {r.created_by}" if r.created_by else "", "updatedAt": r.created_at})
    except HTTPException:
        pass  # no HR/e-sign access - omit those results, don't fail the whole search

    results.sort(key=lambda r: r.get("updatedAt") or "", reverse=True)
    return results


def _get_readable(db: Session, did: str, user: dict) -> Document:
    """Fetch one document by id through the same walls _visible() puts on the
    list endpoints: the company wall (another company's document is 404,
    owner-derived) and the Personal-folder rule this module's header promises.

    Every by-id READ path goes through here. A document you cannot list must
    not be readable, version-browsable, exportable or copyable through its id
    either - the list filter alone only made personal drafts unenumerable, not
    private, and the ids travel (links, search results, an old bookmark).
    """
    row = db.query(Document).filter(Document.id == did).first()
    # An HR packet document (Oct 14) is a person's offer / promotion /
    # separation paperwork, often with pay in it: it is read only through the
    # HR packet screens (HR scope, Pay & Benefits), never through the generic
    # owner/department/company rules here - administrators included.
    if not row or (row.source or "") == "hr-packet":
        raise HTTPException(404, "Document not found")
    # Shared with the caller (Working together): open wherever it sits.
    if _share_of(row, user["email"]):
        return row
    import auth
    auth.assert_company(auth.company_of(row.owner_email or "", db), user, db)
    if user["level"] >= _ADMIN_LEVEL or (row.owner_email or "") == user["email"].lower():
        return row
    # Mirrors _visible(): a shared system folder is org-visible, and only a
    # Personal folder is scoped - to its owner alone. 404 (not 403) so the
    # existence of someone else's personal draft stays unconfirmed.
    folder = db.query(DocFolder).filter(DocFolder.id == row.folder_id).first() if row.folder_id else None
    if folder is not None and folder.key == "personal" and folder.owner_email != user["email"]:
        raise HTTPException(404, "Document not found")
    return row


def _notify_owner(db: Session, row: Document, user: dict, title: str, body: str) -> None:
    """Bell the owner when SOMEONE ELSE (an administrator - nobody else gets
    through the write gate) archives or deletes their document. Server-side
    only, targeted at one recipient, never a broadcast - the items.py contract.
    Acting on your own document notifies nobody."""
    owner = (row.owner_email or "").strip().lower()
    if not owner or owner == user["email"].lower():
        return
    _hr_notify(db, owner, title, body, ref_id=row.id,
               requested_by=user["email"], action={"view": "documents", "sub": "documents-browse"})


def _get_owned_or_admin(db: Session, did: str, user: dict) -> Document:
    """Write gate - readable first (so another company's row is 404 rather than
    a 403 that confirms it exists), then ownership. An administrator owns only
    what their own walls reach - never through a share alone."""
    row = _get_readable(db, did, user)
    if _access(row, user, db) != "owner":
        raise HTTPException(403, "You don't own this document")
    return row


# ── working together (module docstring) ────────────────────────────────────
def _shares(row: Document) -> list:
    try:
        raw = json.loads(row.shared_with or "[]")
    except (TypeError, ValueError):
        raw = []
    return [{"email": str(x["email"]).lower(), "can": "edit" if x.get("can") == "edit" else "view"}
            for x in raw if isinstance(x, dict) and x.get("email")] if isinstance(raw, list) else []


def _share_of(row: Document, email: str) -> str:
    me = (email or "").lower()
    return next((x["can"] for x in _shares(row) if x["email"] == me), "")


def _access(row: Document, user: dict, db: Session) -> str:
    """'owner' (the owner, or an administrator inside their company walls),
    'edit' or 'view' - for a row _get_readable already let through. An
    administrator who reaches a document only through a share (another
    company's) gets the share's level, nothing more."""
    if (row.owner_email or "").lower() == user["email"].lower():
        return "owner"
    if user["level"] >= _ADMIN_LEVEL:
        import auth
        if auth.company_ok(auth.company_of(row.owner_email or "", db), auth.company_scope(user, db)):
            return "owner"
    return "edit" if _share_of(row, user["email"]) == "edit" else "view"


def _drop_live_state(row: Document) -> None:
    """The content changed outside the live session: the next opener rebuilds from it."""
    row.ydoc = ""
    row.yepoch = ""


def _rotate_key(row: Document) -> None:
    row.collab_key = base64.b64encode(secrets.token_bytes(32)).decode()


def _key_tag(row: Document) -> str:
    return hashlib.sha256(f"tag:{row.collab_key}".encode()).hexdigest()[:12]


def _live_state(row: Document) -> dict:
    return {"ydoc": row.ydoc or "", "yepoch": row.yepoch or "", "rev": row.current_version or 1}


def _clean_sheet(content) -> dict:
    """A sheet's snapshot as the browser wrote it - shape and size only; the
    engine validates the cells before it shows them."""
    if not isinstance(content, dict) or content.get("type") != "nexus-sheet" or not isinstance(content.get("tabs"), list):
        raise HTTPException(400, "Not a sheet")
    if len(json.dumps(content)) > SHEET_MAX:
        raise HTTPException(413, "This sheet is too big to save - split it into two sheets")
    return content


def _full_document(db: Session, row: Document, user: dict) -> dict:
    statuses = _sign_statuses(db, [row])
    out = _ser_document(row, statuses.get(row.sign_request_id, ""))
    can = _access(row, user, db)
    out["access"] = can
    # The caller's own document (not an administrator's reach): the builder
    # drops a blank, unnamed draft of yours on Close (11/11/2026).
    out["mine"] = (row.owner_email or "").lower() == (user.get("email") or "").lower()
    # Who else is on it: editors and the owner see the list; a viewer does not.
    out["sharedWith"] = _shares(row) if can != "view" else []
    return out


@router.get("/{did}")
def get_document(did: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    row = _get_readable(db, did, user)
    return _full_document(db, row, user)


class ShareIn(BaseModel):
    email: str
    can: Optional[str] = "view"


@router.put("/{did}/share")
def share_document(did: str, body: ShareIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Share with one person from Nexus People, or change what they may do."""
    row = _get_owned_or_admin(db, did, user)
    from routers.notes import _directory_person
    email = (body.email or "").strip().lower()
    if not email or email == (row.owner_email or "").lower():
        raise HTTPException(400, "Pick someone other than the owner")
    if _directory_person(db, user, email) is None:
        raise HTTPException(400, "Documents are shared only with people in Nexus People")
    level = "edit" if body.can == "edit" else "view"
    shares = _shares(row)
    was = next((x["can"] for x in shares if x["email"] == email), "")
    if not was and len(shares) >= SHARES_MAX:
        raise HTTPException(400, f"A document is shared with {SHARES_MAX} people at most")
    row.shared_with = json.dumps([x for x in shares if x["email"] != email] + [{"email": email, "can": level}])
    if was == "edit" and level == "view":
        _rotate_key(row)
    if not was:
        import notify_rollup
        from auth import company_of
        what = "Sheet" if row.kind == "sheet" else "Document"
        notify_rollup.upsert_rollup(
            db, recipient=email, key=f"doc-share:{row.id}", title=f"{what} Shared With You",
            line=f"{user.get('name') or user['email']} shared \"{(row.title or '')[:80]}\" with you "
                 f"({'can edit' if level == 'edit' else 'can view'}).",
            action={"view": "documents", "sub": "documents-browse"},
            company=company_of(email, db) or "", requested_by=user["email"].lower(), replace=True)
    db.commit()
    return _full_document(db, row, user)


@router.delete("/{did}/share/{email}")
def unshare_document(did: str, email: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The owner takes someone off; anyone may take themselves off."""
    email = (email or "").strip().lower()
    row = _get_readable(db, did, user)
    if _access(row, user, db) != "owner" and email != user["email"].lower():
        raise HTTPException(403, "Only the document's owner changes who it is shared with")
    shares = _shares(row)
    if any(x["email"] == email for x in shares):
        row.shared_with = json.dumps([x for x in shares if x["email"] != email])
        if any(x["email"] == email and x["can"] == "edit" for x in shares):
            _rotate_key(row)
        db.commit()
    return {"ok": True}


@router.get("/{did}/head")
def document_head(did: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The cheap poll an open document makes: has it moved since I read it?"""
    row = _get_readable(db, did, user)
    out = {"rev": row.current_version or 1, "updatedBy": row.updated_by or "", "updatedAt": row.updated_at or "",
           "yepoch": row.yepoch or "", "status": row.status or "draft"}
    if _access(row, user, db) != "view" and row.collab_key:
        out["keyTag"] = _key_tag(row)
    return out


def _live_editor(db: Session, did: str, user: dict, lock: bool = False) -> Document:
    row = _get_readable(db, did, user)
    if lock:
        row = db.query(Document).filter(Document.id == row.id).with_for_update().populate_existing().first()
    if _access(row, user, db) == "view":
        raise HTTPException(403, "This document was shared with you to view only")
    if row.status == "final":
        raise HTTPException(409, "This document is final. Unlock it before editing.")
    return row


@router.get("/{did}/collab")
def document_collab(did: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """What an editor needs to type together live: the channel key and name,
    and the stored Yjs state with its epoch. Never to a viewer."""
    row = _live_editor(db, did, user)
    if not row.collab_key:
        row = _live_editor(db, did, user, lock=True)     # two editors never mint two keys
        if not row.collab_key:
            _rotate_key(row)
            db.commit()
    return {"key": row.collab_key, "keyTag": _key_tag(row),
            "channel": "nx-doc-" + hashlib.sha256(f"{row.id}:{row.collab_key}".encode()).hexdigest()[:32],
            "content": row.content or {}, "kind": row.kind or "", **_live_state(row)}


class SeedIn(BaseModel):
    rev: int
    ydoc: str
    yepoch: str


@router.post("/{did}/collab/seed")
def seed_document_collab(did: str, body: SeedIn, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Start the live state from the saved content. The first editor wins; a
    second gets 409 with the winner's state and joins it."""
    row = _live_editor(db, did, user, lock=True)
    epoch = (body.yepoch or "").strip()
    if not re.fullmatch(r"[A-Za-z0-9_-]{8,64}", epoch) or not body.ydoc or len(body.ydoc) > YDOC_MAX:
        raise HTTPException(400, "Not a live state")
    if row.yepoch or body.rev != (row.current_version or 1):
        raise HTTPException(409, {"message": "Someone else started the live session first.",
                                  "collab": _live_state(row)})
    row.ydoc, row.yepoch = body.ydoc, epoch
    db.commit()
    return _live_state(row)


@router.post("/{did}/collab/reset")
def reset_document_collab(did: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Drop the live state (a browser could not read it); the content stays
    as saved and the next opener rebuilds the state from it."""
    row = _live_editor(db, did, user, lock=True)
    if row.yepoch or row.ydoc:
        _drop_live_state(row)
        db.commit()
    return {"ok": True}


def _clean_form_audience(audience, department: str, work_site_id, *, form: bool) -> tuple:
    """(audience, work_site_id) a template may store. Only a form has an
    audience; a department form needs the template's department, a site form
    a work site. Not a form: 'company' and no site, whatever was sent."""
    if not form:
        return "company", ""
    aud = (audience or "company").strip().lower()
    if aud not in _FORM_AUDIENCES:
        raise HTTPException(400, f"audience must be one of {', '.join(_FORM_AUDIENCES)}")
    site = str(work_site_id or "").strip()[:80]
    if aud == "department" and not (department or "").strip():
        raise HTTPException(400, "A department form needs a department")
    if aud == "site" and not site:
        raise HTTPException(400, "A site form needs a work site")
    return aud, site if aud == "site" else ""


def _clean_show_if(raw) -> Optional[dict]:
    """{token, op, value} - show this field only when the answer to `token`
    says so. `value` is a list for 'any', anything scalar otherwise."""
    if not isinstance(raw, dict):
        return None
    token = str(raw.get("token") or "")
    op = str(raw.get("op") or "eq")
    if not is_valid_token(token) or op not in _SHOW_IF_OPS:
        return None
    value = raw.get("value")
    if op == "any":
        value = [v for v in (value if isinstance(value, list) else [value]) if isinstance(v, (str, int, float, bool))][:50]
    elif op in ("empty", "notEmpty"):
        value = None
    elif not isinstance(value, (str, int, float, bool)) and value is not None:
        return None
    return {"token": token, "op": op, "value": value}


def _clean_repeat(raw) -> Optional[dict]:
    """{group, max} - the field repeats inside the named group ("Add Another")."""
    if not isinstance(raw, dict):
        return None
    group = str(raw.get("group") or "").strip()
    if not is_valid_token(group):
        return None
    try:
        mx = int(raw.get("max") or 10)
    except (TypeError, ValueError):
        mx = 10
    return {"group": group, "max": max(1, min(_REPEAT_MAX_CAP, mx))}


# Keys a form entry's answers share a space with: the workflow event's own
# fields and `extra`'s reserved keys (routers/forms.py emits the answers FLAT
# beside `form` / `decision` / `note`), and the GPS stamp `_location`. A
# field may not be named one of them - it would be shadowed or shadow.
_FORM_RESERVED_TOKENS = ("id", "key", "at", "actor", "form", "decision", "note", "_location")


def _clean_field_defs(defs: list, *, form: bool = False) -> list:
    """Template Builder (Phase 13) - validate/normalize field_defs before
    persisting: dedupe by token (last one wins), enforce the token shape
    _clean_merge_overrides already requires for the values themselves, drop
    entries with an unknown type, strip unknown keys, coerce `required` to
    bool. Options only kept for dropdown/radio.

    `form` (Neil, 11/02/2026): a form template also keeps the form-only
    types (_FORM_FIELD_TYPES) and keys - `section` (the heading the field
    sits under), `showIf`, `formula` (the Tasks formula language over the
    other answers, checked with task_formula) and `repeat`. A document never
    stores any of them."""
    import task_formula
    by_token = {}
    for d in defs or []:
        if not isinstance(d, dict):
            continue
        token = str(d.get("token") or "")
        # The dotted taxonomy (principal.amount) as well as the undotted
        # built-ins - one shared validator, so a name the template editor
        # accepts is never silently dropped here.
        if not is_valid_token(token):
            continue
        if form and token in _FORM_RESERVED_TOKENS:
            raise HTTPException(400, f'"{token}" is a reserved name on a form - name the field something else')
        ftype = d.get("type")
        if ftype not in _FIELD_TYPES and not (form and ftype in _FORM_FIELD_TYPES):
            continue
        validation = d.get("validation") if isinstance(d.get("validation"), dict) else {}
        clean = {
            "token": token,
            "label": str(d.get("label") or token)[:200],
            "type": ftype,
            # Requirement 5's variable metadata: a description the library can
            # show, so someone browsing knows what a variable MEANS rather than
            # guessing from its name. Category defaults to the token's own
            # group, which is what the dotted taxonomy is for.
            "description": str(d.get("description") or "")[:500],
            "category": str(d.get("category") or token_group(token))[:80],
            "required": bool(d.get("required")),
            "default": str(d.get("default") or "")[:2000],
            "validation": {k: v for k, v in validation.items()
                          if k in ("maxLength", "regex", "min", "max", "minDate", "maxDate")},
            # Pay (Restricted): the value is pay, so HR packets keep it out of
            # the document row and show it only to Pay & Benefits holders.
            "pay": bool(d.get("pay")) or ftype == "currency",
            # Who fills it in an HR packet (Neil, Oct 14: "you can't send an
            # offer without answering these questions - who has to answer
            # those? HR has to"): 'person' = the person on their intake form,
            # 'hr' = HR when they make the offer, '' = typed each time.
            "source": d.get("source") if d.get("source") in _FIELD_SOURCES else "",
            # A person's answer only Pay & Benefits sees (a bank account, an
            # ID number), and one kept - and printed - as its last four.
            "sensitive": bool(d.get("sensitive")),
            "last4": bool(d.get("last4")) and ftype in ("text", "number"),
        }
        if ftype in ("dropdown", "radio"):
            clean["options"] = [str(o)[:200] for o in (d.get("options") or []) if str(o).strip()][:50]
        if form:
            # A form checks min / max at every submit: they are numbers or
            # nothing, so a stored "ten" can never 500 a crew's entry.
            for key in ("min", "max"):
                raw = clean["validation"].get(key)
                if raw in (None, ""):
                    clean["validation"].pop(key, None)
                    continue
                try:
                    num = float(raw)
                    if isinstance(raw, bool) or not math.isfinite(num):
                        raise ValueError
                except (TypeError, ValueError):
                    raise HTTPException(400, f'"{clean["label"]}" {key} must be a number')
                clean["validation"][key] = int(num) if num.is_integer() else num
            section = str(d.get("section") or "").strip()[:120]
            if section:
                clean["section"] = section
            show_if = _clean_show_if(d.get("showIf"))
            if show_if:
                clean["showIf"] = show_if
            formula = str(d.get("formula") or "").strip()
            if formula:
                try:
                    task_formula.parse(formula)
                except task_formula.FormulaError as e:
                    raise HTTPException(400, f'"{clean["label"]}" formula: {e}')
                clean["formula"] = formula[:task_formula.MAX_LENGTH]
            repeat = _clean_repeat(d.get("repeat"))
            if repeat:
                if repeat.get("group") in _FORM_RESERVED_TOKENS:
                    raise HTTPException(400, f'"{repeat["group"]}" is a reserved name on a form - '
                                             f'name the repeat group something else')
                clean["repeat"] = repeat
        by_token[token] = clean
    return list(by_token.values())


# Requirement 19: "Validate variable values before generation." The fill form
# checks these too, but a direct API call must not be able to put "not-an-email"
# into a document someone then signs. Deliberately the SAME small set the
# requirement lists - date, email, number, currency - rather than a validation
# framework nobody asked for.
_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s.]+\.[^@\s]+$")
_NON_NUMERIC_RE = re.compile(r"[^0-9.,\-]")


def _invalid_values(field_defs: list, values: dict) -> list:
    """Human-readable complaints about the supplied values, or []."""
    out = []
    for fd in field_defs or []:
        if not isinstance(fd, dict):
            continue
        token, ftype = fd.get("token"), fd.get("type")
        raw = (values.get(token) or "").strip()
        if not raw:
            continue                      # absent is the required guard's business, not ours
        label = fd.get("label") or token
        if ftype == "email" and not _EMAIL_RE.match(raw):
            out.append(f'"{label}" needs a valid email address')
        elif ftype in ("number", "currency"):
            # People write money the way people write money: "$1,000",
            # "INR 50,000", "₹12,00,000", "1 200,50". Strip the symbols, the
            # grouping and a currency code, then insist on a number - rather
            # than rejecting a figure that is perfectly clear to a reader.
            # Keep the digits and separators, drop everything else: a symbol,
            # a currency code, a stray space, whatever the browser's locale
            # formatter produced ("US$12,00,000.00" is a real value from an
            # en-IN browser). Anything with no number left in it still fails.
            cleaned = _NON_NUMERIC_RE.sub("", raw).replace(",", "")
            try:
                float(cleaned)
            except ValueError:
                out.append(f'"{label}" needs to be a number')
        elif ftype == "date":
            try:
                datetime.fromisoformat(raw)
            except ValueError:
                out.append(f'"{label}" needs to be a valid date')
    return out


_MAX_SIGNER_ROLES = 10


def _clean_signer_roles(roles) -> list:
    """[{key,label,order}] - who normally signs, in what order. Same shape the
    e-sign envelope already speaks, so the send step can use it as-is."""
    if not isinstance(roles, list):
        return []
    out, seen = [], set()
    for i, r in enumerate(roles):
        if not isinstance(r, dict):
            continue
        key = str(r.get("key") or "").strip().lower()[:40]
        if not key or key in seen or not re.fullmatch(r"[a-z0-9_]+", key):
            continue
        seen.add(key)
        out.append({"key": key,
                    "label": str(r.get("label") or key.replace("_", " ").title())[:80],
                    "order": int(r.get("order") or (i + 1))})
        if len(out) >= _MAX_SIGNER_ROLES:
            break
    return sorted(out, key=lambda r: r["order"])


def _clean_merge_overrides(overrides: dict) -> dict:
    """Same key-shape rule resolve_merge_data() already enforces at resolve
    time (services/merge_fields.py) - filtered again here defensively so a
    malformed key never gets stored in the first place, not just silently
    ignored later. Shared by Document and DocTemplate updates (Phase 11/12)."""
    return {
        k: str(v) for k, v in (overrides or {}).items()
        if is_valid_token(str(k)) and isinstance(v, (str, int, float)) and str(v) != ""
    }


def _touches_document_body(body: "DocumentUpdate") -> bool:
    """Does this update change what the document SAYS?

    Content and the merge values it was populated from are the document; the
    title, its folder, tags and the e-sign link are filing, and a final
    document still has to be movable, taggable and sendable. `status` is
    excluded on purpose - that is how a document gets archived, and how unlock
    sets it back to draft.
    """
    return (body.content is not None
            or body.mergeOverrides is not None
            or body.employeeId is not None
            or body.entityId is not None
            or body.letterheadId is not None)


@router.post("/{did}/unlock")
def unlock_document(did: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Take a final document back to draft so it can be amended.

    Deliberately its own endpoint rather than a PATCH of status: unlocking an
    approved output is a decision, and this way it leaves a mark. The version
    history gets an entry naming who unlocked it, so "why does this differ from
    the template" is always answerable from the document itself.
    """
    row = _get_owned_or_admin(db, did, user)
    if row.status != "final":
        raise HTTPException(409, "This document is not locked")
    row.status = "draft"
    row.current_version += 1
    db.add(DocumentVersion(id=str(uuid.uuid4()), document_id=row.id, version_no=row.current_version,
                            content=row.content, edited_by=user["email"], edited_at=_now_iso(),
                            note=f"Unlocked for editing by {user['email']}"))
    row.updated_by = user["email"]
    row.updated_at = _now_iso()
    db.commit(); db.refresh(row)
    return _ser_document(row)


@router.patch("/{did}")
def update_document(did: str, body: DocumentUpdate, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    row = _get_readable(db, did, user)
    can = _access(row, user, db)
    if can == "view":
        raise HTTPException(403, "This document was shared with you to view only")
    if can == "edit" and any(v is not None for v in (body.folderId, body.tags, body.letterheadId, body.employeeId,
                                                       body.entityId, body.mergeOverrides, body.status,
                                                       body.signRequestId)):
        raise HTTPException(403, "Only the document's owner changes that")
    live_save = body.ydoc is not None
    if live_save or body.rev is not None:
        row = db.query(Document).filter(Document.id == row.id).with_for_update().populate_existing().first()
        if live_save and (not row.yepoch or body.yepoch != row.yepoch):
            raise HTTPException(409, {"message": "This document was changed outside the live session - reloading it.",
                                      "collab": _live_state(row), "epoch": True})
        if body.rev is not None and body.rev != (row.current_version or 1):
            raise HTTPException(409, {"message": "This document changed somewhere else since you opened it.",
                                      "collab": _live_state(row)})
    if body.content is not None and row.kind == "sheet":
        body.content = _clean_sheet(body.content)
    if body.content is not None and (pdf_templates.is_pdf(body.content) or pdf_templates.is_pdf(row.content)):
        # Neither into a PDF form nor out of one: its file is the server's record.
        raise HTTPException(400, "A PDF form is not edited as a document - change its template's fields instead.")
    # A generated document is FINAL: the whole point of the module is that the
    # output carries the approved template language with the supplied values,
    # so it cannot be quietly reworded afterwards. Enforced here rather than
    # only in the editor - a read-only screen is a suggestion, and any other
    # client (or a tab left open before it was finalized) would walk straight
    # past it. Unlock is a deliberate, recorded act: POST /{did}/unlock.
    if row.status == "final" and _touches_document_body(body):
        raise HTTPException(409, "This document is final. Unlock it before editing.")
    if body.title is not None:
        if not body.title.strip():
            raise HTTPException(400, "title cannot be blank")
        row.title = body.title.strip()
    if body.folderId is not None:
        _assert_folder_ok(db, body.folderId, user)
        row.folder_id = body.folderId
    if body.tags is not None:
        row.tags = _clean_tags(body.tags)
    if body.letterheadId is not None:
        row.letterhead_id = body.letterheadId
    if body.employeeId is not None:
        if body.employeeId != (row.employee_id or ""):
            _assert_subject_ok(db, user, body.employeeId)
        row.employee_id = body.employeeId
    if body.entityId is not None:
        row.entity_id = body.entityId
    if body.mergeOverrides is not None:
        row.merge_overrides = _clean_merge_overrides(body.mergeOverrides)
    if body.status is not None:
        if body.status not in ("draft", "final", "archived"):
            raise HTTPException(400, "status must be one of draft, final, archived")
        row.status = body.status
    if body.signRequestId is not None:
        row.sign_request_id = body.signRequestId
    if body.content is not None:
        changed = row.content != as_pages(body.content)
        row.content = as_pages(body.content)
        row.current_version = (row.current_version or 1) + 1
        if not live_save or _live_version_due(db, row, user["email"]):
            db.add(DocumentVersion(id=str(uuid.uuid4()), document_id=row.id, version_no=row.current_version,
                                    content=body.content, edited_by=user["email"], edited_at=_now_iso(),
                                    note=(body.note or "").strip()))
        if not live_save and changed:
            _drop_live_state(row)
    if live_save:
        if len(body.ydoc or "") > YDOC_MAX:
            _drop_live_state(row)       # too big to keep: the next session rebuilds it from the content
        else:
            row.ydoc = body.ydoc or ""
    row.updated_by = user["email"]
    row.updated_at = _now_iso()
    db.commit(); db.refresh(row)
    return _full_document(db, row, user)


def _live_version_due(db: Session, row: Document, email: str) -> bool:
    """A live save keeps a version when the newest is ten minutes old or someone else's."""
    last = (db.query(DocumentVersion).filter(DocumentVersion.document_id == row.id)
            .order_by(DocumentVersion.version_no.desc()).first())
    if last is None or (last.edited_by or "").lower() != email.lower():
        return True
    try:
        at = datetime.fromisoformat((last.edited_at or "").replace("Z", "+00:00"))
    except ValueError:
        return True
    if at.tzinfo is None:
        at = at.replace(tzinfo=timezone.utc)
    return datetime.now(timezone.utc) - at >= LIVE_VERSION_GAP


@router.delete("/{did}")
def delete_document(did: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    row = _get_owned_or_admin(db, did, user)
    if row.status != "draft":
        raise HTTPException(400, "Only drafts can be permanently deleted - archive it instead")
    # Notify before the delete: after it there is no row left to read a title
    # or an owner off, and a permanent delete is exactly the event an owner
    # most needs to hear about.
    _notify_owner(db, row, user, "A Draft of Yours Was Deleted",
                  f'"{row.title}" was permanently deleted by {user["email"]}.')
    db.query(DocumentVersion).filter(DocumentVersion.document_id == did).delete()
    db.delete(row); db.commit()
    return {"ok": True}


@router.post("/{did}/archive")
def archive_document(did: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    row = _get_owned_or_admin(db, did, user)
    row.status = "archived"
    row.archived_at = _now_iso()
    row.updated_by = user["email"]; row.updated_at = _now_iso()
    _notify_owner(db, row, user, "A Document of Yours Was Archived",
                  f'"{row.title}" was archived by {user["email"]}. '
                  "You can restore it from My Documents -> Archived.")
    db.commit(); db.refresh(row)
    return _ser_document(row)


@router.post("/{did}/restore")
def restore_document(did: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    row = _get_owned_or_admin(db, did, user)
    if row.status != "archived":
        raise HTTPException(400, "Document is not archived")
    row.status = "draft"
    row.archived_at = ""
    row.updated_by = user["email"]; row.updated_at = _now_iso()
    db.commit(); db.refresh(row)
    return _ser_document(row)


@router.post("/{did}/duplicate")
def duplicate_document(did: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    src = _get_readable(db, did, user)
    if pdf_templates.is_pdf(src.content):
        raise HTTPException(409, "A PDF form cannot be duplicated as a document - it is made from its template.")
    now = _now_iso()
    row = Document(id=str(uuid.uuid4()), title=f"{src.title} (Copy)", folder_id=src.folder_id,
                    template_id=src.template_id, content=src.content, letterhead_id=src.letterhead_id,
                    employee_id=src.employee_id, entity_id=src.entity_id, merge_overrides=src.merge_overrides or {},
                    status="draft", owner_email=user["email"].lower(), tags=src.tags or [],
                    current_version=1, created_by=user["email"], created_at=now,
                    updated_by=user["email"], updated_at=now, kind=src.kind or "")
    db.add(row); db.flush()
    db.add(DocumentVersion(id=str(uuid.uuid4()), document_id=row.id, version_no=1, content=src.content,
                            edited_by=user["email"], edited_at=now, note=f"Duplicated from {src.id}"))
    db.commit(); db.refresh(row)
    return _ser_document(row)


@router.get("/{did}/versions")
def list_versions(did: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _get_readable(db, did, user)
    rows = db.query(DocumentVersion).filter(DocumentVersion.document_id == did).order_by(DocumentVersion.version_no.desc()).all()
    return [{"id": v.id, "versionNo": v.version_no, "editedBy": v.edited_by, "editedAt": v.edited_at, "note": v.note}
            for v in rows]


@router.get("/{did}/versions/{vid}")
def get_version(did: str, vid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Full content snapshot for one version - kept out of the list endpoint
    above so browsing history stays cheap; only fetched when a user opens it."""
    _get_readable(db, did, user)
    v = db.query(DocumentVersion).filter(DocumentVersion.id == vid, DocumentVersion.document_id == did).first()
    if not v:
        raise HTTPException(404, "Version not found")
    return {"id": v.id, "versionNo": v.version_no, "editedBy": v.edited_by, "editedAt": v.edited_at,
            "note": v.note, "content": v.content}


def _content_disposition(title: str, ext: str) -> str:
    """HTTP header values must be Latin-1 - a title with a smart/typographic
    character (en dash, curly quotes, ...) crashed export entirely (a real
    bug: Starlette raises UnicodeEncodeError while sending the response,
    which surfaces to the browser as a bare "Failed to fetch", not a JSON
    error). filename= gets an ASCII-safe fallback (non-Latin-1 chars dropped);
    filename*=UTF-8'' (RFC 6266) carries the real title for browsers that
    support it, so the download still gets the user's actual filename."""
    name = (title or "document").strip().replace('"', "")[:80] or "document"
    ascii_name = name.encode("ascii", "ignore").decode("ascii").strip() or "document"
    return f'attachment; filename="{ascii_name}.{ext}"; filename*=UTF-8\'\'{quote(f"{name}.{ext}")}'


def display_merge(merge: dict, field_defs) -> dict:
    """The print pass over resolved merge values, shared by export and the HR
    packets so both print the same thing."""
    merge = dict(merge or {})
    defs = [fd for fd in (field_defs or []) if isinstance(fd, dict)]
    # Template Builder (Phase 13) - a signature/initials/image/file field is
    # never filled through the Generate-Document form (reserved for E-Sign /
    # a fast-follow upload path); render its label as a visible placeholder
    # instead of a raw "{{token}}" or a silent blank so whoever reviews the
    # export knows exactly what's still missing.
    kind_label = {"signature": "Signature", "initials": "Initials", "image": "Image", "file": "Attachment"}
    for fd in defs:
        token, ftype = fd.get("token"), fd.get("type")
        if ftype in _RESERVED_FIELD_TYPES and not merge.get(token):
            merge[token] = f"[{kind_label.get(ftype, 'Field')}: {fd.get('label') or token}]"
    # Dates and times print the way the rest of the app shows them, never as
    # the stored ISO string: the fields the template declares as date / time,
    # and the built-in date variables.
    ftypes = {t: "date" for t in _BUILTIN_DATE_TOKENS}
    ftypes.update({fd.get("token"): fd.get("type") for fd in defs})
    for token, ftype in ftypes.items():
        if ftype in ("date", "time") and merge.get(token):
            merge[token] = _display_value(ftype, merge[token])
    return merge


def subject_audience(db: Session, user: dict, emp) -> str:
    """What a document made by `user` may print about its subject person
    (release review, Oct 27 2026): 'hr' (every More Details field - HR for the
    person, hr_custom_fields.caller_is_hr_for), 'self' (their own record),
    'team' (their manager chain, or a People grant whose scope covers the
    person - the fields that are not HR Only), or '' (nobody they may make a
    document about)."""
    if emp is None or not user or user.get("external"):
        return ""
    import auth
    import hr_custom_fields
    import performance
    from routers.hr import _in_scope
    if hr_custom_fields.caller_is_hr_for(user, db, emp):
        return "hr"
    me = (user.get("email") or "").strip().lower()
    work = (emp.work_email or "").strip().lower()
    if me and me == work:
        return "self"
    if me and work and performance.is_above(db, me, work):
        return "team"
    people = (int(user.get("level", 0) or 0) >= _ADMIN_LEVEL
              or auth._module_level(me, "hr", db) >= auth._MODULE_LEVEL_RANK["viewer"])
    if people and _in_scope(emp, auth.hr_scope(user, db)):
        return "team"
    return ""


def _assert_subject_ok(db: Session, user: dict, employee_id: str) -> None:
    """A document's subject must be the caller, someone below them in the
    reporting line, or a person inside their People scope."""
    if not employee_id:
        return
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == employee_id).first()
    if not subject_audience(db, user, emp):
        raise HTTPException(404, "Employee not found")


def _export_prep(db: Session, did: str, user: dict):
    """Shared setup for both export endpoints: load the document (same
    visibility as GET /{did} - read access, not ownership: anyone who may open
    the document may export it), resolve its merge data, walk header/body/footer
    to blocks, and fetch its letterhead (if any) serialized for the renderers."""
    row, merge = _export_merge(db, did, user)
    if pdf_templates.is_pdf(row.content):
        raise HTTPException(409, "This document is a PDF form - download it as a PDF.")
    return (row, *render_parts(db, row, merge))


def _export_merge(db: Session, did: str, user: dict) -> tuple:
    """(row, merge) - the document the caller may export and what it prints:
    the read gate, the subject check and the resolved values every export
    shares, a PDF form's included."""
    row = _get_readable(db, did, user)
    if row.kind == "sheet":
        raise HTTPException(400, "A sheet downloads as .xlsx, .csv or a PDF from the sheet itself")
    # The template the document came from, so `template.*` resolves to what the
    # template actually says rather than whatever someone typed months ago.
    source_tpl = (db.query(DocTemplate).filter(DocTemplate.id == row.template_id).first()
                  if row.template_id else None)
    # The subject must be someone the caller may make a document about, and
    # only the More Details fields that audience may see are merged: HR Only
    # fields print only for someone who is HR for the person.
    subject = (db.query(NexusEmployee).filter(NexusEmployee.id == row.employee_id).first()
               if row.employee_id else None)
    audience = subject_audience(db, user, subject) if subject is not None else ""
    if subject is not None and not audience:
        raise HTTPException(403, "This document is about someone outside your team and People scope")
    merge = resolve_merge_data(db, employee_id=row.employee_id, entity_id=row.entity_id,
                               overrides=row.merge_overrides or {}, template=source_tpl,
                               custom_hr_only=audience == "hr")
    return row, display_merge(merge, source_tpl.field_defs if source_tpl else [])


@router.get("/{did}/merge-values")
def merge_values(did: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """A sheet's variables, filled (Neil, 11/05/2026): {token: text} for its
    person, company and own values - the same resolution and the same HR Only
    rule an export uses, so a sheet shows exactly what a document would print."""
    row = _get_readable(db, did, user)
    subject = (db.query(NexusEmployee).filter(NexusEmployee.id == row.employee_id).first()
               if row.employee_id else None)
    audience = subject_audience(db, user, subject) if subject is not None else ""
    if subject is not None and not audience:
        raise HTTPException(403, "This sheet is about someone outside your team and People scope")
    merge = resolve_merge_data(db, employee_id=row.employee_id, entity_id=row.entity_id,
                               overrides=row.merge_overrides or {}, custom_hr_only=audience == "hr")
    merge = display_merge(merge, [])
    values = {str(k): ("" if v is None else str(v)) for k, v in (merge or {}).items()
              if isinstance(k, str) and not isinstance(v, (dict, list))}
    return {"employeeId": row.employee_id or "", "entityId": row.entity_id or "", "values": values}


def render_parts(db: Session, row: Document, merge: dict) -> tuple:
    """(header_blocks, pages_blocks, footer_blocks, letterhead, page_setup) of a
    document with `merge` already resolved by the caller."""
    content = row.content if isinstance(row.content, dict) else {}
    header_blocks = tiptap_to_blocks(content.get("header"), merge)
    footer_blocks = tiptap_to_blocks(content.get("footer"), merge)
    # Pages (each a real, independent unit - Document Builder's Pages panel).
    # Backward compat: a document saved before that rewrite has content.body
    # (one continuous doc) instead - treat it as a single page.
    raw_pages = content.get("pages")
    if isinstance(raw_pages, list) and raw_pages:
        pages_blocks = [tiptap_to_blocks(p.get("json") if isinstance(p, dict) else None, merge) for p in raw_pages]
    else:
        pages_blocks = [tiptap_to_blocks(content.get("body"), merge)]
    # Page Setup (Phase 14) - a sibling of body/header/footer in the same
    # content JSON, no schema change needed. Missing/unknown values fall back
    # to US Letter (_resolve_page_setup's own default).
    page_setup = content.get("pageSetup") if isinstance(content.get("pageSetup"), dict) else {}
    letterhead = None
    if row.letterhead_id:
        lh = db.query(DocLetterhead).filter(DocLetterhead.id == row.letterhead_id).first()
        if lh:
            letterhead = _ser_letterhead(lh)
    return header_blocks, pages_blocks, footer_blocks, letterhead, page_setup


def render_document(db: Session, row: Document, merge: dict, anchors: list = None) -> bytes:
    """The PDF of a document with the caller's merge (HR packets pass their
    own). `anchors` receives where each signature block's boxes landed. A
    document made from a PDF template is that PDF with its variables printed;
    its fields are placed by the caller (pdf_templates.envelope_fields)."""
    if pdf_templates.is_pdf(row.content):
        try:
            return pdf_templates.preview(row.content, merge)
        except pdf_templates.PdfTemplateProblem as e:
            raise HTTPException(502, str(e))
    header_blocks, pages_blocks, footer_blocks, letterhead, page_setup = render_parts(db, row, merge)
    return render_pdf(row.title, header_blocks, pages_blocks, footer_blocks, letterhead, page_setup,
                      anchors=anchors)


def signing_fields(anchors: list) -> list:
    """Nexus Sign fields from a render's signature-block anchors: the box sits
    exactly on the line the template drew, for the signer the block names."""
    out = []
    for i, a in enumerate(a for a in (anchors or []) if a.get("role")):
        out.append({"id": f"sb{i + 1}", "role": a["role"], "type": a["type"], "page": a["page"],
                    "x": round(a["x"], 5), "y": round(a["y"], 5), "w": round(a["w"], 5),
                    "h": round(a["h"], 5), "required": a["type"] == "sign"})
    return out


@router.get("/{did}/signing-pdf")
def signing_pdf(did: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The document as a PDF ready for Nexus Sign: rendered once, so the bytes
    and the field boxes always match. Same read gate as export."""
    row, header_blocks, pages_blocks, footer_blocks, letterhead, page_setup = _export_prep(db, did, user)
    anchors = []
    pdf_bytes = render_pdf(row.title, header_blocks, pages_blocks, footer_blocks, letterhead, page_setup,
                           anchors=anchors)
    fields = signing_fields(anchors)
    tpl = (db.query(DocTemplate).filter(DocTemplate.id == row.template_id).first()
           if row.template_id else None)
    used = list(dict.fromkeys(f["role"] for f in fields))
    roles = [r for r in ((tpl.signer_roles if tpl else None) or []) if r.get("key") in used]
    roles += [{"key": k, "label": k.replace("_", " ").title(), "order": len(roles) + 1}
              for k in used if k not in {r.get("key") for r in roles}]
    name = re.sub(r'[\\/:*?"<>|]+', " ", row.title or "Document").strip()[:80] or "Document"
    return {"fileName": f"{name}.pdf", "pdf": base64.b64encode(pdf_bytes).decode("ascii"),
            "fields": fields, "roles": roles}


@router.get("/{did}/export/pdf")
def export_document_pdf(did: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    row, merge = _export_merge(db, did, user)
    if pdf_templates.is_pdf(row.content):
        # A PDF template's document: the PDF itself with its variables printed.
        return Response(content=render_document(db, row, merge), media_type="application/pdf",
                        headers={"Content-Disposition": _content_disposition(row.title, "pdf")})
    header_blocks, pages_blocks, footer_blocks, letterhead, page_setup = render_parts(db, row, merge)
    pdf_bytes = render_pdf(row.title, header_blocks, pages_blocks, footer_blocks, letterhead, page_setup)
    return Response(content=pdf_bytes, media_type="application/pdf",
                    headers={"Content-Disposition": _content_disposition(row.title, "pdf")})


def docx_comments(db: Session, kind: str, doc_id: str) -> dict:
    """The Review tab's open comment threads, for the Word file (Neil,
    11/11/2026: "fully word compatible"): {thread id: {author, initials,
    text}}, a thread's replies written under its first comment. Resolved
    threads stay out - they are done."""
    from models import DocComment
    rows = (db.query(DocComment).filter(DocComment.doc_kind == kind, DocComment.doc_id == doc_id)
            .order_by(DocComment.created_at).all())
    out = {}
    for c in rows:
        if c.parent_id or c.resolved_at:
            continue
        name = c.author_name or c.author_email or "Nexus"
        out[c.id] = {"author": name, "initials": "".join(w[0] for w in name.split()[:3]).upper(), "text": c.body or ""}
    for c in rows:
        if c.parent_id in out and (c.body or "").strip():
            out[c.parent_id]["text"] += f"\n\nReply from {c.author_name or c.author_email}: {c.body}"
    return out


@router.get("/{did}/export/docx")
def export_document_docx(did: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    row, header_blocks, pages_blocks, footer_blocks, letterhead, page_setup = _export_prep(db, did, user)
    docx_bytes = render_docx(row.title, header_blocks, pages_blocks, footer_blocks, letterhead, page_setup,
                             comments=docx_comments(db, "document", row.id))
    return Response(content=docx_bytes, media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                    headers={"Content-Disposition": _content_disposition(row.title, "docx")})


# ── Import from Egnyte ────────────────────────────────────────────────────────
# Browse + fetch only (never writes) - the write side is esign.py's separate,
# already-existing _egnyte_push() (sealed-document archival), untouched here.
# Reads the same EGNYTE_DOMAIN/EGNYTE_TOKEN env vars that feature uses; not
# imported from esign.py (which doesn't export them as reusable constants) -
# two os.getenv calls duplicated locally is simpler and lower-risk than adding
# a new shared export to that compliance-flagged file for this.
_EGNYTE_IMPORT_EXTS = (".docx", ".doc", ".pdf", ".txt")


# Auth, path handling and the HTTP verbs now live in services/egnyte.py so the
# Asset module's Documents tab and this importer share ONE implementation. Adding
# a second client is the exact mistake CLAUDE.md records for Asana.
from services import egnyte as egnyte_svc


def _egnyte_configured() -> bool:
    return egnyte_svc.configured()


# Sep 30 review: these two routes read with the SERVICE token and took any
# absolute path from any signed-in employee - the whole Egnyte domain, private
# folders included. They now take the same access as the Documents screen they
# serve (administrator+, or an Access Group grant on "documents" - App.jsx
# ProtectedView), and only reach paths under the configured import roots.
#
# Oct 13 review asked for the template-manager rule here instead. Not applied:
# the picker (EgnyteBrowser.jsx) is not a template tool. Every Documents user
# reaches it from New Document ("Browse Egnyte"), from the builder's Import on
# their own document, and from Nexus Sign ("Choose from Egnyte") - none of
# which a department head's role gates - so that rule would take all three
# away from the people they were built for. What bounds the service token is
# the import roots: keep documents.import-roots to folders any Documents user
# may read.
_require_documents_access = require_module_grant("documents", "viewer")


def _egnyte_import_roots() -> list[str]:
    """Wiring slot documents.import-roots (Egnyte module - Wiring tab), else
    EGNYTE_IMPORT_ROOTS, else /Shared. Never the domain root."""
    from egnyte_wiring import effective
    raw, _src = effective("documents.import-roots")
    roots = [egnyte_svc.norm(p) for p in (raw or "").split(",") if p.strip()]
    return [r for r in roots if r != "/"] or ["/Shared"]


def _egnyte_import_path(path: str) -> str | None:
    """The normalized path if it lies inside an import root; None when it is
    the domain root or a folder ABOVE a root (the picker then shows the roots,
    so its "root" crumb keeps working). Anything else is 403; a '.' or '..'
    segment is 400 - Egnyte resolves those, which would walk out of a root
    that a plain prefix check had let through."""
    if any(seg in (".", "..") for seg in (path or "").replace("\\", "/").split("/")):
        raise HTTPException(400, "Invalid Egnyte path")
    p = egnyte_svc.norm(path)
    roots = _egnyte_import_roots()
    if any(p == r or p.startswith(r + "/") for r in roots):
        return p
    if p == "/" or any(r.startswith(p + "/") for r in roots):
        return None
    raise HTTPException(403, "That Egnyte folder is outside what Documents can import from")


@router.get("/egnyte/browse")
def egnyte_browse(path: str = "", user: dict = Depends(_require_documents_access)):
    if not _egnyte_configured():
        raise HTTPException(503, "Egnyte not configured - set EGNYTE_DOMAIN and EGNYTE_TOKEN")
    target = _egnyte_import_path(path)
    if target is None:
        return {"path": "/", "description": "", "files": [],
                "folders": [{"name": r.lstrip("/"), "path": r, "modified": ""}
                            for r in _egnyte_import_roots()]}
    try:
        data = egnyte_svc.list_folder(target)
    except egnyte_svc.EgnyteError as exc:
        raise HTTPException(exc.status, str(exc))
    # `supported` is this importer's OWN policy (it can only convert these
    # types), not a property of the folder - so it is applied here rather than in
    # the shared client, which other callers need unfiltered.
    for f in data["files"]:
        f["supported"] = f["name"].lower().endswith(_EGNYTE_IMPORT_EXTS)
    return data


@router.get("/egnyte/file")
def egnyte_file(path: str, user: dict = Depends(_require_documents_access)):
    if not _egnyte_configured():
        raise HTTPException(503, "Egnyte not configured - set EGNYTE_DOMAIN and EGNYTE_TOKEN")
    if not path.lower().endswith(_EGNYTE_IMPORT_EXTS):
        raise HTTPException(400, "Unsupported file type")
    target = _egnyte_import_path(path)
    if target is None:
        raise HTTPException(403, "That Egnyte folder is outside what Documents can import from")
    try:
        content = egnyte_svc.read_file(target)
    except egnyte_svc.EgnyteError as exc:
        raise HTTPException(exc.status, str(exc))
    name = egnyte_svc.norm(path).rsplit("/", 1)[-1] or "document"
    return Response(content=content, media_type="application/octet-stream",
                    headers={"Content-Disposition": _content_disposition(name.rsplit(".", 1)[0], name.rsplit(".", 1)[-1])})
