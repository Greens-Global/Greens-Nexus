"""Underwriting: twelve months from our own books (Neil, 12/09/2026:
"Trailing twelve months read is OK also"; rules in underwriting_books.py).

  GET  /underwriting/deals/{id}/books           may this caller pull it, and for which entity and dates
  POST /underwriting/deals/{id}/books/reading   the twelve months, filed on the deal as a DRAFT reading

WHO MAY PULL IT - all of these, each by its own module's rule:

  * the Underwriting grant (Viewer to ask, Editor to file);
  * the deal is tied to one of our properties (or to a facility that is one)
    and the caller could open that property in Asset Management;
  * that property carries its Intacct entity (One Place, `place_links.entity_code`);
  * the Accounting grant, AND the entity inside the caller's entity access
    (`routers.accounting.allowed_entities`, sub-entities included).

Anyone short of one of them gets `allowed: false` and one plain reason that
never names an entity or a property they could not open. Once filed, the
reading is kept on the deal for everyone with Underwriting (Neil's call) -
so it says, in its own notes, that these are our books and not a seller's.

The ledger is read through the accounting proxy (`acct._acct_get`, async);
every query runs in a sync dependency or `asyncio.to_thread`, never on the
event loop. Nothing is written to Intacct, and no figure is stored anywhere
but the reading.
"""
from __future__ import annotations

import asyncio

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

import maintenance_services
import models
import place_links
import place_view
import property_links
import underwriting_books as books
from construction_money import has_accounting_grant
from database import get_db
from routers import accounting as acct
from routers.underwriting import _deal_or_404, _names, can_edit, can_read
from routers.underwriting_packages import _one, _reading_out, add_package, file_reading

router = APIRouter(prefix="/underwriting", tags=["Underwriting"])

SENDER = "Intacct"
NO_PLACE = "Tie this deal to one of our properties to read its books."
NOT_YOURS = "The books for this deal's property are not open to you."
NO_ENTITY = ("This property has no Intacct entity yet. Connect one under Settings > Companies > Property "
             "Connections.")
NO_ANSWER = "The books did not answer just now. Try again in a minute."


def _property(db: Session, user: dict, d: models.UwDeal):
    """The deal's property - its own, else the one its facility is - when THIS caller could
    open it in Asset Management; else None."""
    prop = db.get(models.PropertyAsset, d.property_asset_id) if d.property_asset_id else None
    if prop is None and d.facility_id:
        prop = place_links.property_for_facility(db, d.facility_id)
    if prop is None or not place_view.may_open_assets(db, user) or not property_links.is_listed(prop, user, db):
        return None
    return prop


def _ctx(db: Session, user: dict, deal_id: str) -> dict:
    d = _deal_or_404(db, deal_id, user)
    start, end = books.window(maintenance_services.local_today(db))
    ctx = {"db": db, "user": user, "dealId": d.id, "entity": "", "why": "", "start": start, "end": end,
           "allowed": None}
    if not d.property_asset_id and not d.facility_id:
        ctx["why"] = NO_PLACE
        return ctx
    prop = _property(db, user, d)
    if prop is None or not has_accounting_grant(user, db):
        ctx["why"] = NOT_YOURS
        return ctx
    ctx["entity"] = place_links.entity_code(db, prop)
    if not ctx["entity"]:
        ctx["why"] = NO_ENTITY
        return ctx
    ctx["allowed"] = acct.allowed_entities(user, db)
    return ctx


def _read_ctx(deal_id: str, user: dict = Depends(can_read), db: Session = Depends(get_db)) -> dict:
    return _ctx(db, user, deal_id)


def _edit_ctx(deal_id: str, user: dict = Depends(can_edit), db: Session = Depends(get_db)) -> dict:
    return _ctx(db, user, deal_id)


async def _entity_name(ctx: dict) -> str:
    """The entity's name once the caller's entity access is known to include it; raises
    403 otherwise. One read of the accounting app's entity list."""
    allowed = ctx["allowed"]
    if allowed is not None:
        reach = await acct._with_children(set(allowed)) if allowed else set()
        if ctx["entity"] not in reach:
            raise HTTPException(403, NOT_YOURS)
    data = await acct._acct_get("/api/internal/reports/locations", {})
    for e in data.get("entities") or []:
        if e.get("code") == ctx["entity"]:
            return str(e.get("name") or "")
    return ""


def _span(ctx: dict) -> dict:
    return {"from": ctx["start"].isoformat(), "to": ctx["end"].isoformat()}


@router.get("/deals/{deal_id}/books")
async def deal_books(ctx: dict = Depends(_read_ctx)):
    """Whether the caller may bring the deal's twelve months in from the books. Never an
    error for someone who may not: `allowed: false` and why, so the screen can say it."""
    if ctx["why"]:
        return {"allowed": False, "reason": ctx["why"]}
    try:
        name = await _entity_name(ctx)
    except HTTPException as e:
        return {"allowed": False, "reason": NOT_YOURS if e.status_code == 403 else NO_ANSWER}
    return {"allowed": True, "entity": {"code": ctx["entity"], "name": name}, **_span(ctx)}


def _file(db: Session, user: dict, deal_id: str, name: str, data: dict) -> dict:
    _deal_or_404(db, deal_id, user, lock=True)              # one at a time on a deal, so a double press makes one package
    pkg = (db.query(models.UwPackage)
           .filter(models.UwPackage.deal_id == deal_id, models.UwPackage.removed_at == "",
                   models.UwPackage.name == name, models.UwPackage.sender == SENDER).first())
    if pkg is None:
        pkg = add_package(db, user, deal_id=deal_id, name=name, sender=SENDER,
                          note="Twelve months from our own books, as they stood when this was brought in. "
                               "No file was uploaded.")
        db.flush()
    row, _dropped, again = file_reading(db, user, pkg, "books", data)
    db.commit()
    names = _names(db, [row.reader, row.decided_by])
    return {"package": _one(db, pkg), "reading": _reading_out(row, names), "again": again}


@router.post("/deals/{deal_id}/books/reading")
async def file_books_reading(ctx: dict = Depends(_edit_ctx)):
    """The entity's last twelve whole months, by account, filed on the deal as a DRAFT
    reading. Asked for twice with nothing new posted, it is the same reading (`again`)."""
    if ctx["why"]:
        raise HTTPException(403 if ctx["why"] == NOT_YOURS else 400, ctx["why"])
    try:
        name = await _entity_name(ctx)
        data = await acct._acct_get("/api/internal/reports/buckets",
                                    {"from": ctx["start"].isoformat(), "to": ctx["end"].isoformat(), "by": "month",
                                     "location": ctx["entity"]})
    except HTTPException as e:
        if e.status_code == 403:
            raise
        # The accounting app refusing OUR key or not answering is never a 401 here (session401.js).
        raise HTTPException(424, NO_ANSWER) from e
    reading = books.reading(ctx["entity"], name, data.get("rows") or [], ctx["start"], ctx["end"])
    if not reading["income"] and not reading["expenses"]:
        raise HTTPException(400, f"Nothing is posted on this entity from {books.us(ctx['start'])} to "
                                 f"{books.us(ctx['end'])}")
    label = f"{name or ctx['entity']} - Books, {books.us(ctx['start'])} to {books.us(ctx['end'])}"[:200]
    return await asyncio.to_thread(_file, ctx["db"], ctx["user"], ctx["dealId"], label, reading)
