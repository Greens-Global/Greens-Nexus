"""One Vendor (Neil, 12/05/2026, the integration pass, plan
https://claude.ai/artifact/2ATVB5Ee6F7EA7tSvCbeuz).

A vendor is one of Intacct's (Neil, 11/05/2026: never a second vendor
directory). Until now only Construction's subs, commitments and Monthly
Recurring Expenses picked one from the books; a ticket's maintenance vendor,
a property's vendor and warranty rows and a purchase request typed a name.
This is the ONE picker those screens share:

  GET /vendor-book/me           may this person pick from the books
  GET /vendor-book/find?q=      names and ids matching `q`, each with its
                                papers in words (vendor_compliance.state -
                                the one rule; never a date field, a contact
                                or a payment detail)
  GET /vendor-book/papers?ids=  the same words for vendors already picked
  GET /vendor-book/{id}/work    where a vendor has worked: tickets, jobs and
                                properties, each read by ITS OWN MODULE'S
                                rule and left out for anyone it would not
                                let in

Who may pick (`may_pick`): the people who already send a vendor somewhere -
a Manager and above, the Accounting grant, a ticket desk agent, an Asset
Management editor. Everyone else keeps typing a name, as before. Papers
WARN, they never block (Neil's call): the picker says "Insurance Certificate
expired 11/02/2026." in the row's own line and the pick still saves.

Nothing here writes to Intacct, and nothing is stored but the VENDORID the
module's own save keeps beside the name it already kept.
"""
from __future__ import annotations

import asyncio
import re

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

import auth
import models
import vendor_compliance as vc
from auth import get_current_user
from database import get_db

router = APIRouter(prefix="/vendor-book", tags=["Vendors"], dependencies=[Depends(get_current_user)])

_ID = re.compile(r"^[A-Za-z0-9_\-.]{1,60}$")
FIND_LIMIT = 25


def _me(user: dict) -> str:
    return (user.get("email") or "").strip().lower()


def may_pick(db: Session, user: dict) -> bool:
    """May this person pick a vendor from the books? See the module docstring."""
    if not user:
        return False
    if int(user.get("level") or 0) >= auth._LEVELS["manager"]:
        return True
    me = _me(user)
    if auth._module_level(me, "accounting", db) >= auth._MODULE_LEVEL_RANK["viewer"]:
        return True
    if auth._module_level(me, "property-asset", db) >= auth._MODULE_LEVEL_RANK["editor"]:
        return True
    import ticket_roles
    return bool(ticket_roles.can_work_queue(user, db))


def clean_pick(db: Session, user: dict, vendor_id, name: str = "") -> str:
    """The VENDORID a save may keep beside a vendor's name: '' unless a name
    is kept with it, it reads like an id and the saver may pick from the
    books. A name retyped with no id is a typed name again."""
    vid = str(vendor_id or "").strip()
    if not vid or not (name or "").strip() or not _ID.match(vid) or not may_pick(db, user):
        return ""
    return vid


def _today(db: Session):
    import construction_company
    return construction_company.local_today(db, None)


def papers(db: Session, ids: list) -> dict:
    """{vendor id: {"state", "issues"}} by the ONE papers rule."""
    ids = [i for i in dict.fromkeys(ids) if i]
    if not ids:
        return {}
    rows = {r.vendor_id: r for r in db.query(models.VendorCompliance)
            .filter(models.VendorCompliance.vendor_id.in_(ids)).all()}
    today = _today(db)
    out = {}
    for i in ids:
        st, issues = vc.state(rows.get(i), today)
        out[i] = {"state": st, "issues": issues}
    return out


async def _search(text: str) -> list:
    from routers import accounting_partners
    raw = await accounting_partners._get({"kind": "vendor", "q": text})
    return [accounting_partners._record(x) for x in raw if isinstance(x, dict)]


def _records(text: str) -> list:
    """Intacct's vendors matching `text`; [] when the books do not answer - a
    picker that cannot reach Accounting finds nothing, it never fails a form."""
    try:
        return asyncio.run(_search(text))
    except HTTPException:
        return []


def _out(r: dict, words: dict) -> dict:
    return {"id": r["id"], "name": r.get("displayName") or r.get("name") or r["id"],
            "inactive": str(r.get("status") or "").strip().lower().startswith("inactive"),
            "papers": words.get(r["id"]) or {"state": "missing", "issues": []}}


@router.get("/me")
def me(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """May this person pick from the books? The picker asks once, so someone
    who may not gets a plain name box and no refused search."""
    return {"mayPick": may_pick(db, user)}


@router.get("/find")
def find(q: str = "", user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    if not may_pick(db, user):
        raise HTTPException(403, "Picking a vendor from the books is for managers, the service desk, "
                                 "Asset Management editors and Accounting.")
    text = (q or "").strip()[:120]
    if len(text) < 2:
        return {"vendors": []}
    found = [r for r in _records(text) if r.get("id") and _ID.match(str(r["id"]))][:FIND_LIMIT]
    words = papers(db, [r["id"] for r in found])
    return {"vendors": [_out(r, words) for r in found]}


@router.get("/papers")
def papers_for(ids: str = "", user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    if not may_pick(db, user):
        raise HTTPException(403, "Vendor papers are for managers, the service desk, Asset Management editors "
                                 "and Accounting.")
    want = [i for i in (x.strip() for x in (ids or "").split(",")) if _ID.match(i)][:100]
    return {"papers": papers(db, want)}


# ── where a vendor has worked ────────────────────────────────────────────────

def _tickets(db: Session, user: dict, vid: str):
    """Tickets whose maintenance vendor is this one - only those the caller's
    own ticket list would show (the desk for a company, else a participant)."""
    from routers import tickets
    T = models.TaskTicket
    rows = db.query(T).filter(T.maintenance_vendor_id == vid).order_by(T.created_at.desc()).limit(200).all()
    out = []
    for t in rows:
        try:
            tickets._require_ticket_participant(db, user, t)
        except HTTPException:
            continue
        out.append({"id": t.id, "code": t.code or "", "subject": t.subject or "", "status": t.status or "",
                    "cost": t.maintenance_cost or "", "createdAt": t.created_at or "",
                    "propertyAssetId": t.property_asset_id or ""})
    return out[:50]


def _jobs(db: Session, user: dict, vid: str):
    """Jobs this vendor is (or was) a sub on, or holds a commitment on - only
    the jobs the caller may read."""
    from routers import construction
    L, C = models.ConstructionJobLink, models.ConstructionCommitment
    ids = {lk.project_id: (lk.note or "", not (lk.ended_at or ""))
           for lk in db.query(L).filter(L.kind == "sub", L.ref_id == vid).all()}
    for c in db.query(C).filter(C.vendor_id == vid).all():
        ids.setdefault(c.project_id, ("", True))
    out = []
    for pid, (trade, live) in ids.items():
        p = db.get(models.ConstructionProject, pid)
        if p is None or p.deleted_at or not construction._may_read(db, user, p):
            continue
        out.append({"id": p.id, "name": p.name or "", "trade": trade, "onNow": bool(live),
                    "status": p.status or ""})
    return sorted(out, key=lambda j: (not j["onNow"], j["name"].lower()))[:50]


def _properties(db: Session, user: dict, vid: str, ticket_rows: list):
    """Properties this vendor is on file for (a Vendors or Warranties row
    that names it) or has had a ticket on - only the assets the caller may
    open in Asset Management; nobody without that module sees any."""
    me = _me(user)
    if not (int(user.get("level") or 0) >= auth._LEVELS["administrator"]
            or auth._module_level(me, "property-asset", db) >= auth._MODULE_LEVEL_RANK["viewer"]):
        return None
    import place_view
    names = {p["id"]: p["name"] for p in (place_view.index(db, user) or {}).get("properties", [])}
    why: dict = {}
    R = models.PropertyRecord
    for r in db.query(R).filter(R.collection.in_(("vendors", "warranties"))).all():
        data = r.payload if isinstance(r.payload, dict) else {}
        if str(data.get("vendorId") or "") == vid and r.property_id in names:
            why.setdefault(r.property_id, set()).add("On File" if r.collection == "vendors" else "Warranty")
    for t in ticket_rows:
        if t["propertyAssetId"] in names:
            why.setdefault(t["propertyAssetId"], set()).add("Tickets")
    return sorted(({"id": pid, "name": names[pid], "why": sorted(w)} for pid, w in why.items()),
                  key=lambda p: p["name"].lower())[:50]


@router.get("/{vendor_id}/work")
def work(vendor_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Where this vendor has worked. Each section is its own module's read; a
    section the caller could not open is null (not drawn), never a refusal."""
    vid = (vendor_id or "").strip()
    if not _ID.match(vid):
        raise HTTPException(404, "Vendor not found")
    if not may_pick(db, user):
        raise HTTPException(403, "A vendor's work is for managers, the service desk, Asset Management editors "
                                 "and Accounting.")
    tickets = _tickets(db, user, vid)
    try:
        jobs = _jobs(db, user, vid)
    except HTTPException:
        jobs = []
    return {"tickets": tickets, "jobs": jobs, "properties": _properties(db, user, vid, tickets),
            "papers": papers(db, [vid])[vid]}
