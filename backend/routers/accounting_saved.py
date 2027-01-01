"""Accounting: memorized reports, reporting packages, and who may read which
entities (Neil and Charmi, Sep 25).

Memorized reports - a Reports view (report, period, book, entities, dimension
filters, comparison) saved under a name so the same statement is one click the
next fifty times. Private to the person who saved it unless shared with the
accounting team.

Reporting packages - an ordered set of memorized reports that goes to a lender
as one PDF. Only the list is stored; the statements are read fresh from the
ledger every time the package is built.

Entity access - the people who hold the Accounting grant and the entities each
is limited to. The limits are nexus_access_scopes rows (module "accounting"),
enforced on every read in routers/accounting.py; this router is only where a
person with the Full level on Accounting (or an administrator) sets them.

Everything here is Nexus's own database, read and written in sync endpoints so
FastAPI runs them in the threadpool.
"""
import asyncio
import html as _html
import json
import re
import uuid
from datetime import datetime, timezone
from typing import Any, Optional

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from pydantic import BaseModel
from sqlalchemy.orm import Session

import accounting_assumptions as assume
import models
from auth import _LEVELS, _MODULE_LEVEL_RANK, _module_level, company_of, get_current_user, level_for, require_module_grant
from database import get_db
from routers.accounting import ACCOUNTING_SCOPE_MODULE, ACCOUNTING_SCOPE_TYPE, entity_scope

router = APIRouter(
    prefix="/accounting",
    tags=["Accounting"],
    dependencies=[Depends(require_module_grant("accounting", "viewer"))],
)

# Every key of REPORTS in frontend/src/components/accounting/reportModel.js
# (test_accounting_reports.py holds the two lists together): Flux Analysis
# (10/02) and the Statement of Cash Flows (item 26c, 10/07) included.
# 10/27 triage item 17: Spend by Vendor memorizes like the others.
_REPORTS = ("pnl", "balance-sheet", "trial-balance", "general-ledger", "card-activity", "bank-activity", "cash-position", "flux", "cash-flow", "budget",
            "vendor-spend")   # the draft tax reports became Tax Returns (12/22/2026), a screen of its own
_CONFIG_MAX = 8000     # characters of JSON - filters, never figures
# Oct 23 (Neil, 10/22 call, items 05 / 11): a Report Builder definition is a
# memorized report too - `kind: "builder"` with a `version` - so it is listed,
# shared and deleted like every other. It holds GL accounts and named row
# groups (a Schedule C Charmi maps herself), so it may run longer.
_BUILDER_VERSIONS = (1,)
_BUILDER_MAX = 24000
# Characters of JSON - one person's layout. Oct 24 (10/23 meeting, item 01):
# it also holds their saved table views (`tableViews`: filters, sort, column
# order and widths per Accounting table), so it may run longer than a layout.
_PREFS_MAX = 120000
_PACKAGE_MAX = 40      # statements in one package


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _name(v: str) -> str:
    name = (v or "").strip()
    if not name:
        raise HTTPException(status_code=400, detail="Give it a name.")
    return name[:120]


# ── A person's own layout ────────────────────────────────────────────────────
class PrefsBody(BaseModel):
    prefs: dict[str, Any]


@router.get("/prefs")
def get_prefs(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    row = db.query(models.AccountingUserPref).filter(models.AccountingUserPref.email == user["email"].lower()).first()
    # updatedAt: when the layout last reached the server, so a browser holding
    # an unsent change can tell whether another computer saved since (10/29).
    return {"prefs": row.prefs if row and isinstance(row.prefs, dict) else {}, "updatedAt": (row.updated_at or "") if row else ""}


@router.put("/prefs")
def put_prefs(body: PrefsBody, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Replace the caller's layout. Only ever their own row."""
    if len(json.dumps(body.prefs)) > _PREFS_MAX:
        raise HTTPException(status_code=400, detail="That layout is too large to save.")
    me = user["email"].lower()
    row = db.query(models.AccountingUserPref).filter(models.AccountingUserPref.email == me).first()
    now = _now()
    if row:
        row.prefs, row.updated_at = body.prefs, now
    else:
        db.add(models.AccountingUserPref(email=me, prefs=body.prefs, updated_at=now))
    db.commit()
    return {"prefs": body.prefs, "updatedAt": now}


@router.post("/opened")
def mark_opened(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The Accounting screen was opened by the caller: stamp the time on their
    own row (Charmi, call of 09/29: the Access tab shows when each person
    last opened Accounting). Nothing else about the row changes."""
    me = user["email"].lower()
    row = db.query(models.AccountingUserPref).filter(models.AccountingUserPref.email == me).first()
    if row:
        row.last_opened_at = _now()
        row.opens = (row.opens or 0) + 1
    else:
        db.add(models.AccountingUserPref(email=me, prefs={}, updated_at=_now(), last_opened_at=_now(), opens=1))
    db.commit()
    return {"ok": True}


# ── Sending a statement on (Charmi, call of 09/29) ──────────────────────────
# Export grew "send by email" and "share": the statement file is built on
# the screen (PDF or Excel, exactly what was on it) and comes here as the
# attachment. Email goes from the sender's OWN mailbox through Graph
# (application permission), so the lender sees the controller's name and
# replies land with her; if Graph refuses that mailbox, the Nexus mailbox
# sends it with reply-to set to her instead of dropping the mail. Share is a
# memorized report made visible to the team plus a bell notification to the
# person, who opens it under Saved Reports.
_EMAIL = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
_ATTACH_MAX = 3_000_000   # Graph inline attachments cap the message at about 4 MB
_FILE_TYPES = {"pdf": "application/pdf", "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "csv": "text/csv"}


@router.post("/reports/email")
async def email_report(
    to: str = Form(...), subject: str = Form(...), message: str = Form(""), file: UploadFile = File(...),
    user: dict = Depends(get_current_user), db: Session = Depends(get_db),
):
    from graph_mail import DEFAULT_FROM_EMAIL, GraphMailError, graph_configured, send_mail
    recipients = [x.strip().lower() for x in re.split(r"[,;\s]+", to or "") if x.strip()]
    if not recipients or any(not _EMAIL.match(x) for x in recipients) or len(recipients) > 20:
        raise HTTPException(status_code=400, detail="Give one or more email addresses, separated by commas.")
    subject = (subject or "").strip()[:200]
    if not subject:
        raise HTTPException(status_code=400, detail="Give the email a subject.")
    raw = await file.read()
    if not raw:
        raise HTTPException(status_code=400, detail="The statement file is empty.")
    if len(raw) > _ATTACH_MAX:
        raise HTTPException(status_code=413, detail="That statement is too large to email (3 MB at most). Send the PDF, or narrow the report.")
    name = (file.filename or "statement.pdf").rsplit("/", 1)[-1][:120]
    ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
    if ext not in _FILE_TYPES:
        raise HTTPException(status_code=400, detail="Only a PDF, Excel or CSV statement can be sent.")
    if not graph_configured():
        raise HTTPException(status_code=503, detail="Email is not set up on this server.")
    me = user["email"].lower()
    sender = me
    text = (message or "").strip()[:4000]
    body_html = "".join(f"<p style=\"margin:0 0 10px;font-family:Segoe UI,Arial,sans-serif;font-size:14px\">{_html.escape(line) or '&nbsp;'}</p>" for line in text.splitlines()) if text else ""
    body_html += f"<p style=\"margin:12px 0 0;font-family:Segoe UI,Arial,sans-serif;font-size:12px;color:#6b7280\">Statement attached: {_html.escape(name)}. Sent from Greens Nexus.</p>"
    attachments = [(name, _FILE_TYPES[ext], raw)]

    def _send():
        try:
            return send_mail(from_email=me, to=recipients, cc=None, subject=subject, html=body_html, attachments=attachments), me
        except GraphMailError as e:
            # The sender's mailbox refused (no application access to it): the
            # Nexus mailbox carries it, with replies going to the sender.
            if DEFAULT_FROM_EMAIL and DEFAULT_FROM_EMAIL.lower() != me and ("403" in str(e) or "404" in str(e) or "ErrorAccessDenied" in str(e)):
                return send_mail(from_email=DEFAULT_FROM_EMAIL, to=recipients, cc=[me], subject=subject, html=body_html, reply_to=me, attachments=attachments), DEFAULT_FROM_EMAIL
            raise
    try:
        _, sender = await asyncio.to_thread(_send)
    except GraphMailError as e:
        raise HTTPException(status_code=424, detail=f"The email was not sent: {str(e)[:300]}")

    def _audit():
        db.add(models.AuditLog(timestamp=_now(), user_email=me, user_role=user.get("role", ""), action="accounting_report_emailed",
                               resource_type="accounting_report", resource_id=name, details=json.dumps({"to": recipients, "from": sender, "subject": subject})))
        db.commit()
    # Sync DB write: in a thread, never on the event loop (Neil's review, Oct 20).
    await asyncio.to_thread(_audit)
    return {"ok": True, "to": recipients, "from": sender}


class ShareBody(BaseModel):
    recipient: str
    name: str
    config: dict[str, Any]
    message: Optional[str] = ""


@router.post("/reports/share", status_code=201)
def share_report(body: ShareBody, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Share the view on screen with a teammate: memorize it shared with the
    team (under the name given, replacing the caller's own of that name) and
    tell the person on their bell, with a click that opens Reports. Only a
    person who can open Accounting (the grant, or an administrator) gets the
    bell (Neil's review, Oct 20); anyone else is skipped and counted."""
    me = user["email"].lower()
    recipient = (body.recipient or "").strip().lower()
    if not _EMAIL.match(recipient):
        raise HTTPException(status_code=400, detail="Pick a person to share with.")
    if recipient == me:
        raise HTTPException(status_code=400, detail="That is you.")
    name = _name(body.name)
    config = _shared_builder(_config(body.config), True)
    row = (db.query(models.AccountingSavedReport)
           .filter(models.AccountingSavedReport.owner_email == me, models.AccountingSavedReport.name == name).first())
    now = _now()
    _same_kind(row, config, name)
    if row:
        row.config, row.shared, row.updated_at = config, True, now
    else:
        row = models.AccountingSavedReport(id=str(uuid.uuid4()), owner_email=me, name=name, config=config, shared=True, created_at=now, updated_at=now)
        db.add(row)
    note = (body.message or "").strip()[:600]
    can_open = (level_for(recipient, db) >= _LEVELS["administrator"]
                or _module_level(recipient, "accounting", db) >= _MODULE_LEVEL_RANK["viewer"])
    if can_open:
        db.add(models.NexusNotification(
            id=str(uuid.uuid4()), type="accounting_report_shared", recipient=recipient,
            title=f"A Report Was Shared With You: {name}",
            body=(note + " " if note else "") + "Open Accounting, Reports, then Saved Reports.",
            ref_id=row.id, item_name=name, requested_by=me,
            action=json.dumps({"view": "accounting", "sub": "reports"}), actioned=False, read_by="",
            company=company_of(me, db), created_at=now, priority=0,
        ))
    db.commit()
    db.refresh(row)
    return {"report": _report_out(row, me), "recipient": recipient, "notified": 1 if can_open else 0, "skipped": 0 if can_open else 1}


# ── Memorized reports ────────────────────────────────────────────────────────
def _report_out(r: models.AccountingSavedReport, me: str) -> dict:
    return {
        "id": r.id, "name": r.name, "config": r.config if isinstance(r.config, dict) else {},
        "shared": bool(r.shared), "owner": r.owner_email, "mine": r.owner_email == me,
        "createdAt": r.created_at, "updatedAt": r.updated_at,
    }


def _visible_reports(db: Session, me: str):
    from sqlalchemy import or_
    return (db.query(models.AccountingSavedReport)
            .filter(or_(models.AccountingSavedReport.owner_email == me, models.AccountingSavedReport.shared.is_(True)))
            .order_by(models.AccountingSavedReport.name).all())


class SavedReportBody(BaseModel):
    name: str
    config: dict[str, Any]
    shared: Optional[bool] = False


def _builder_config(config: dict) -> dict:
    if config.get("version") not in _BUILDER_VERSIONS:
        raise HTTPException(status_code=400, detail="This Report Builder version is not supported.")
    accounts = config.get("accounts", [])
    groups = config.get("groups", [])
    if not isinstance(accounts, list) or not all(isinstance(a, str) for a in accounts):
        raise HTTPException(status_code=400, detail="The accounts must be a list of GL account numbers.")
    if not isinstance(groups, list) or not all(
            isinstance(g, dict) and isinstance(g.get("name", ""), str) and isinstance(g.get("accounts", []), list)
            and all(isinstance(a, str) for a in g.get("accounts", [])) for g in groups):
        raise HTTPException(status_code=400, detail="Each row group needs a name and a list of GL account numbers.")
    # CR-05 (Neil, 23 Oct): comparison columns and a Publish flag of its own.
    compare = config.get("compare", [])
    if not isinstance(compare, list) or any(k not in assume.BUILDER_COMPARE_KEYS for k in compare):
        raise HTTPException(status_code=400, detail="A comparison is vs prior period or vs prior year.")
    if not isinstance(config.get("published", False), bool):
        raise HTTPException(status_code=400, detail="Published is yes or no.")
    if len(json.dumps(config)) > _BUILDER_MAX:
        raise HTTPException(status_code=400, detail="That report has too many accounts and groups to save.")
    return config


def _shared_builder(config: dict, shared: bool) -> dict:
    """A builder report shared with everyone is a published one: sharing
    comes after publishing (CR-05), so a share publishes it too. Publishing
    alone never shares (BUILDER_PUBLISH_SHARES)."""
    if config.get("kind") == "builder" and shared and not config.get("published"):
        return {**config, "published": True}
    return config


def _same_kind(row: Optional[models.AccountingSavedReport], config: dict, name: str) -> None:
    """A statement view never quietly replaces a Report Builder report of the
    same name, nor the other way round - saved or shared."""
    if row and isinstance(row.config, dict) and (row.config.get("kind") == "builder") != (config.get("kind") == "builder"):
        kind = "Report Builder report" if row.config.get("kind") == "builder" else "memorized statement"
        raise HTTPException(status_code=409, detail=f'You already have a {kind} named "{name}". Pick another name.')


def _config(config: dict) -> dict:
    if config.get("kind") == "builder":
        return _builder_config(config)
    if config.get("report") not in _REPORTS:
        raise HTTPException(status_code=400, detail="Unknown report.")
    if len(json.dumps(config)) > _CONFIG_MAX:
        raise HTTPException(status_code=400, detail="That view has too many filters to save.")
    return config


@router.get("/saved-reports")
def list_saved_reports(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    me = user["email"].lower()
    return [_report_out(r, me) for r in _visible_reports(db, me)]


@router.post("/saved-reports", status_code=201)
def save_report(body: SavedReportBody, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Memorize the current view. Saving under a name the caller already uses
    replaces that report, so "Save" on a changed view is one step."""
    me = user["email"].lower()
    name = _name(body.name)
    config = _shared_builder(_config(body.config), bool(body.shared))
    row = (db.query(models.AccountingSavedReport)
           .filter(models.AccountingSavedReport.owner_email == me, models.AccountingSavedReport.name == name).first())
    now = _now()
    _same_kind(row, config, name)
    if row:
        row.config, row.shared, row.updated_at = config, bool(body.shared), now
    else:
        row = models.AccountingSavedReport(id=str(uuid.uuid4()), owner_email=me, name=name, config=config,
                                           shared=bool(body.shared), created_at=now, updated_at=now)
        db.add(row)
    db.commit()
    db.refresh(row)
    return _report_out(row, me)


def _own_report(db: Session, report_id: str, user: dict) -> models.AccountingSavedReport:
    row = db.query(models.AccountingSavedReport).filter(models.AccountingSavedReport.id == report_id).first()
    # 404 for someone else's private report, so its existence does not leak.
    if not row or (row.owner_email != user["email"].lower() and not row.shared):
        raise HTTPException(status_code=404, detail="Report not found.")
    if row.owner_email != user["email"].lower() and user["level"] < _LEVELS["administrator"]:
        raise HTTPException(status_code=403, detail="Only the person who saved a report can change it.")
    return row


class SavedReportPatch(BaseModel):
    name: Optional[str] = None
    shared: Optional[bool] = None
    config: Optional[dict[str, Any]] = None


@router.patch("/saved-reports/{report_id}")
def update_saved_report(report_id: str, body: SavedReportPatch, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Rename, share, or keep changed filters on a memorized report (Charmi,
    call of 09/29: open a memorized report, change it, "Save Changes")."""
    row = _own_report(db, report_id, user)
    if body.name is not None:
        row.name = _name(body.name)
    if body.shared is not None:
        row.shared = bool(body.shared)
    if body.config is not None:
        row.config = _config(body.config)
    if isinstance(row.config, dict):
        row.config = _shared_builder(row.config, bool(row.shared))
    row.updated_at = _now()
    db.commit()
    db.refresh(row)
    return _report_out(row, user["email"].lower())


@router.delete("/saved-reports/{report_id}", status_code=204)
def delete_saved_report(report_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    row = _own_report(db, report_id, user)
    db.delete(row)
    db.commit()


# ── Reporting packages ───────────────────────────────────────────────────────
def _package_out(p: models.AccountingReportPackage, me: str, reports: dict) -> dict:
    items = []
    for it in (p.items if isinstance(p.items, list) else []):
        r = reports.get(it.get("reportId"))
        # A report that was deleted, or is private to someone else, stays in the
        # list as missing so the package owner sees the gap instead of a
        # package that silently lost a statement.
        items.append({"reportId": it.get("reportId"), "title": it.get("title") or (r.name if r else ""), "missing": r is None,
                      "adjustments": it.get("adjustments") if isinstance(it.get("adjustments"), list) else [],
                      "config": (r.config if r and isinstance(r.config, dict) else None)})
    return {"id": p.id, "name": p.name, "description": p.description or "", "items": items, "shared": bool(p.shared),
            "owner": p.owner_email, "mine": p.owner_email == me, "createdAt": p.created_at, "updatedAt": p.updated_at}


class PackageItem(BaseModel):
    reportId: str
    title: Optional[str] = ""
    # Add-backs and comments on the statement's lines (Neil, call of 09/29: a
    # $100,000 gate booked as Repairs and Maintenance, explained and taken
    # back out before the package goes to the lender).
    adjustments: Optional[list[dict[str, Any]]] = None


_DAY = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def _adjustments(rows: Optional[list]) -> list[dict]:
    out = []
    for a in (rows or [])[:80]:
        if not isinstance(a, dict) or not str(a.get("account") or "").strip():
            continue
        try:
            amount = round(float(a.get("amount") or 0), 2)
        except (TypeError, ValueError):
            amount = 0.0
        note = str(a.get("note") or "").strip()[:300]
        if amount == 0 and not note:
            continue
        # The period it was typed for: the screen never applies it to another one
        # on its own (review, 01/01/2027).
        given = a.get("period") if isinstance(a.get("period"), dict) else {}
        period = {k: str(given[k]) for k in ("from", "to", "asof") if _DAY.match(str(given.get(k) or ""))}
        out.append({"account": str(a["account"]).strip()[:40], "amount": amount, "note": note, **({"period": period} if period else {})})
    return out


class PackageBody(BaseModel):
    name: str
    description: Optional[str] = ""
    items: list[PackageItem] = []
    shared: Optional[bool] = False


def _items(body: PackageBody, reports: dict) -> list[dict]:
    if len(body.items) > _PACKAGE_MAX:
        raise HTTPException(status_code=400, detail=f"A package holds at most {_PACKAGE_MAX} statements.")
    out = []
    for it in body.items:
        if it.reportId not in reports:
            raise HTTPException(status_code=400, detail="A package can only hold memorized reports you can open.")
        out.append({"reportId": it.reportId, "title": (it.title or "").strip()[:120], "adjustments": _adjustments(it.adjustments)})
    return out


@router.get("/packages")
def list_packages(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    from sqlalchemy import or_
    me = user["email"].lower()
    reports = {r.id: r for r in _visible_reports(db, me)}
    rows = (db.query(models.AccountingReportPackage)
            .filter(or_(models.AccountingReportPackage.owner_email == me, models.AccountingReportPackage.shared.is_(True)))
            .order_by(models.AccountingReportPackage.name).all())
    return [_package_out(p, me, reports) for p in rows]


@router.post("/packages", status_code=201)
def create_package(body: PackageBody, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    me = user["email"].lower()
    reports = {r.id: r for r in _visible_reports(db, me)}
    now = _now()
    row = models.AccountingReportPackage(id=str(uuid.uuid4()), owner_email=me, name=_name(body.name),
                                         description=(body.description or "").strip()[:400], items=_items(body, reports),
                                         shared=bool(body.shared), created_at=now, updated_at=now)
    db.add(row)
    db.commit()
    db.refresh(row)
    return _package_out(row, me, reports)


def _own_package(db: Session, package_id: str, user: dict) -> models.AccountingReportPackage:
    row = db.query(models.AccountingReportPackage).filter(models.AccountingReportPackage.id == package_id).first()
    if not row or (row.owner_email != user["email"].lower() and not row.shared):
        raise HTTPException(status_code=404, detail="Package not found.")
    if row.owner_email != user["email"].lower() and user["level"] < _LEVELS["administrator"]:
        raise HTTPException(status_code=403, detail="Only the person who built a package can change it.")
    return row


@router.put("/packages/{package_id}")
def update_package(package_id: str, body: PackageBody, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    me = user["email"].lower()
    row = _own_package(db, package_id, user)
    reports = {r.id: r for r in _visible_reports(db, me)}
    row.name = _name(body.name)
    row.description = (body.description or "").strip()[:400]
    row.items = _items(body, reports)
    row.shared = bool(body.shared)
    row.updated_at = _now()
    db.commit()
    db.refresh(row)
    return _package_out(row, me, reports)


@router.delete("/packages/{package_id}", status_code=204)
def delete_package(package_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    row = _own_package(db, package_id, user)
    db.delete(row)
    db.commit()


# ── Who may read which entities ──────────────────────────────────────────────
_manage_full = require_module_grant("accounting", "full")


def _manage_access(user: dict = Depends(_manage_full), scope: dict = Depends(entity_scope)) -> dict:
    """Full grant AND no entity limit (Oct 17 review): a Full holder limited
    to some entities could otherwise lift anyone's limit (entities: []) or hand
    out entities beyond their own reach - and two of them could lift each
    other. Only someone who reads every entity decides who reads which."""
    if scope["allowed"] is not None:
        raise HTTPException(status_code=403, detail="Your accounting access is limited to certain entities, so you cannot manage who reads which entities.")
    return user


def _holders(db: Session) -> dict[str, int]:
    """Everyone an Access Group gives the Accounting screen to, with their
    level. Administrators and owners are left out: they are never limited."""
    rows = (db.query(models.NexusGroupMember.email, models.NexusGroup.allowed_modules)
            .join(models.NexusGroup, models.NexusGroup.id == models.NexusGroupMember.group_id)
            .filter(models.NexusGroup.allowed_modules.like("%accounting%")).all())
    out: dict[str, int] = {}
    for email, modules in rows:
        for part in (modules or "").split(","):
            mid, _, level = part.strip().partition(":")
            if mid == "accounting" and email:
                out[email.lower()] = max(out.get(email.lower(), 0), _MODULE_LEVEL_RANK.get(level, 1))
    # An Administrator opens Accounting by role (the grant's Full, through the
    # bypass) and is walled to the entities set for them here (Neil,
    # 11/02/2026), so they are listed as a Full holder whose entities change.
    for e, in db.query(models.NexusRole.email).filter(models.NexusRole.role == "administrator").all():
        if e:
            out[e.lower()] = _MODULE_LEVEL_RANK["full"]
    admins = _admins(db)
    return {e: lvl for e, lvl in out.items() if e not in admins}


def _admins(db: Session) -> dict[str, str]:
    """{email: "owner"} - Super Administrators open Accounting by role and are
    never limited to entities (accounting.allowed_entities). An Administrator
    is walled (Neil, 11/02/2026): their entities are set here like anyone's."""
    admin_roles = [name for name, lvl in _LEVELS.items() if lvl >= _LEVELS["owner"]]
    out: dict[str, str] = {}
    for e, role in db.query(models.NexusRole.email, models.NexusRole.role).filter(models.NexusRole.role.in_(admin_roles)).all():
        if e and _LEVELS.get(role, 0) > _LEVELS.get(out.get(e.lower(), ""), 0):
            out[e.lower()] = role
    return out


def _limits(db: Session, emails=None) -> dict[str, list[str]]:
    q = db.query(models.NexusAccessScope).filter(models.NexusAccessScope.module_id == ACCOUNTING_SCOPE_MODULE)
    if emails is not None:
        q = q.filter(models.NexusAccessScope.email.in_(list(emails)))
    out: dict[str, list[str]] = {}
    for r in q.all():
        out.setdefault(r.email, []).append(r.scope_id)
    return {e: sorted(v) for e, v in out.items()}


@router.get("/access")
def list_entity_access(user: dict = Depends(_manage_access), db: Session = Depends(get_db)):
    """The accounting team and the entities each person is limited to. An empty
    list means every entity."""
    holders = _holders(db)
    limits = _limits(db)
    # Rank -> word. The retired `owner` alias shares Full's rank and must not win the reverse lookup.
    levels = {v: k for k, v in _MODULE_LEVEL_RANK.items() if k != "owner"}
    # Administrators and owners are listed too (Neil, 10/14: "we should still
    # show up"), as every entity and not changeable - `admin` names the role.
    admins = _admins(db)
    # A person who lost the grant but still has limit rows is listed too, so
    # the rows can be seen and cleared.
    emails = sorted(set(holders) | set(limits) | set(admins))
    opened = {r.email: r for r in db.query(models.AccountingUserPref).filter(models.AccountingUserPref.email.in_(emails)).all()} if emails else {}
    return {"people": [{
        "email": e, "level": admins.get(e) or levels.get(holders.get(e, 0), ""), "hasGrant": e in holders or e in admins,
        "admin": admins.get(e, ""), "entities": [] if e in admins else limits.get(e, []),
        "lastOpened": (opened[e].last_opened_at or "") if e in opened else "", "opens": (opened[e].opens or 0) if e in opened else 0,
    } for e in emails]}


class EntityAccessBody(BaseModel):
    entities: list[str] = []


# ── Entity access as Intacct has it (Visesh, 09/30: "bring entity based access
# from Intacct", the last item of the 09/29 call) ────────────────────────────
# Intacct restricts a user to entities; the accounting app reads those
# restrictions live (/api/internal/intacct/user-entities) and this matches
# the Intacct users to Nexus people by email. Nothing changes until Apply is
# pressed with the people ticked; then each one's Nexus limit becomes the
# Intacct list (an unrestricted Intacct user = every entity here too). The
# audit log records every change as usual.
def _intacct_preview(db: Session, data: dict) -> list[dict]:
    people = {e.lower(): p for e, p in ((r.work_email or "", r) for r in db.query(models.NexusEmployee).all()) if e}
    holders = _holders(db)
    limits = _limits(db)
    out = []
    for u in data.get("users") or []:
        email = (u.get("email") or "").strip().lower()
        person = people.get(email)
        name = ""
        if person:
            name = (person.display_name or "").strip() or f"{person.first_name or ''} {person.last_name or ''}".strip()
        current = limits.get(email, []) if email else []
        wanted = sorted({str(c).strip() for c in (u.get("entities") or []) if str(c).strip()})
        # Intacct marks the user restricted but the connection's login could
        # not read which entities (10/02: it lacks the User Restrictions
        # permission, so every restricted person came through as "all
        # entities"). Shown, never applied - an empty list would mean everything.
        # So is a restriction nothing explains: no entity, no department, or no word
        # on whether the entities were read (review, 01/01/2027).
        unknown = bool(u.get("restricted")) and not wanted and not (u.get("entitiesKnown") and u.get("departments"))
        out.append({
            "login": u.get("login") or u.get("id") or "", "intacctName": u.get("name") or "", "email": email, "status": u.get("status") or "",
            "type": u.get("type") or "", "name": name, "matched": bool(person), "hasGrant": email in holders,
            "entities": wanted, "departments": u.get("departments") or [], "current": current,
            "differs": bool(person) and not unknown and wanted != current, "unknown": unknown,
        })
    out.sort(key=lambda r: (not r["matched"], not r["differs"], r["name"] or r["intacctName"] or r["login"]))
    return out


@router.get("/access/intacct")
async def entity_access_from_intacct(user: dict = Depends(_manage_access), db: Session = Depends(get_db)):
    """What Intacct says each user may see, beside what Nexus has - a preview."""
    from routers import accounting as _acct
    data = await _acct._acct_get("/api/internal/intacct/user-entities", {})
    rows = await asyncio.to_thread(_intacct_preview, db, data)
    return {"people": rows, "notes": data.get("notes") or [], "readAt": data.get("generated_at") or ""}


class IntacctApplyBody(BaseModel):
    emails: list[str]


@router.post("/access/intacct/apply")
async def apply_entity_access_from_intacct(body: IntacctApplyBody, user: dict = Depends(_manage_access), db: Session = Depends(get_db)):
    """Set the ticked people's Nexus limits to what Intacct has for them. Read
    from Intacct again now, so what is applied is what Intacct says at this
    moment, not what a screen showed earlier."""
    from routers import accounting as _acct
    wanted = {e.strip().lower() for e in body.emails if e and e.strip()}
    if not wanted:
        raise HTTPException(status_code=400, detail="Tick at least one person.")
    data = await _acct._acct_get("/api/internal/intacct/user-entities", {})
    rows = await asyncio.to_thread(_intacct_preview, db, data)
    me = user["email"].lower()

    def _apply() -> list[dict]:
        done = []
        now = _now()
        for r in rows:
            if r["email"] not in wanted or not r["matched"] or r.get("unknown"):
                continue
            if r["email"] == me and user["level"] < _LEVELS["owner"]:
                continue
            codes = r["entities"][:400]
            before = r["current"]
            (db.query(models.NexusAccessScope)
             .filter(models.NexusAccessScope.email == r["email"], models.NexusAccessScope.module_id == ACCOUNTING_SCOPE_MODULE)
             .delete(synchronize_session=False))
            for code in codes:
                db.add(models.NexusAccessScope(id=str(uuid.uuid4()), email=r["email"], module_id=ACCOUNTING_SCOPE_MODULE,
                                               scope_type=ACCOUNTING_SCOPE_TYPE, scope_id=code, created_by=me, created_at=now))
            db.add(models.AuditLog(timestamp=now, user_email=me, user_role=user.get("role", ""),
                                   action="accounting_entity_access_set", resource_type="accounting_access", resource_id=r["email"],
                                   details=json.dumps({"before": before, "after": codes, "source": "intacct", "login": r["login"]})))
            done.append({"email": r["email"], "entities": codes})
        db.commit()
        return done
    applied = await asyncio.to_thread(_apply)
    return {"applied": applied}


@router.put("/access/{email}")
def set_entity_access(email: str, body: EntityAccessBody, user: dict = Depends(_manage_access), db: Session = Depends(get_db)):
    """Replace one person's entity limit. An empty list lifts the limit."""
    target = email.strip().lower()
    if not target:
        raise HTTPException(status_code=400, detail="Whose access?")
    if target == user["email"].lower() and user["level"] < _LEVELS["owner"]:
        raise HTTPException(status_code=400, detail="Someone else has to change your own entity access.")
    if target in _admins(db):
        raise HTTPException(status_code=400, detail="A Super Administrator always reads every entity.")
    codes = sorted({c.strip() for c in body.entities if c and c.strip()})[:400]
    before = _limits(db, [target]).get(target, [])
    (db.query(models.NexusAccessScope)
     .filter(models.NexusAccessScope.email == target, models.NexusAccessScope.module_id == ACCOUNTING_SCOPE_MODULE)
     .delete(synchronize_session=False))
    now = _now()
    for code in codes:
        db.add(models.NexusAccessScope(id=str(uuid.uuid4()), email=target, module_id=ACCOUNTING_SCOPE_MODULE,
                                       scope_type=ACCOUNTING_SCOPE_TYPE, scope_id=code, created_by=user["email"], created_at=now))
    db.add(models.AuditLog(timestamp=now, user_email=user["email"], user_role=user.get("role", ""),
                           action="accounting_entity_access_set", resource_type="accounting_access", resource_id=target,
                           details=json.dumps({"before": before, "after": codes})))
    db.commit()
    return {"email": target, "entities": codes}
