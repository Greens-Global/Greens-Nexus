"""Marketing > Leads (marketing_leads.py): Cubby's leads, read-only. The
Marketing grant (viewer) sees them; a lead's name only where Operations'
tenant-details rule allows it."""
import asyncio

from fastapi import APIRouter, Depends

import marketing_leads
from auth import get_current_user, require_module_grant
from database import SessionLocal

router = APIRouter(prefix="/marketing/leads", tags=["Marketing - Leads"],
                   dependencies=[Depends(get_current_user), Depends(require_module_grant("marketing", "viewer"))])


def _list(user: dict, facility: str, view: str, group: str = "", source: str = "", came: str = "") -> dict:
    db = SessionLocal()
    try:
        return marketing_leads.listing(db, user, facility, view, group=group, source=source, came=came)
    finally:
        db.close()


@router.get("")
async def leads(facility: str = "", view: str = "open", group: str = "", source: str = "", came: str = "",
                user: dict = Depends(get_current_user)):
    return await asyncio.to_thread(_list, user, facility, view, group, source[:120], came[:20])


def _facts(user: dict, facility: str, group: str, start: str, end: str) -> dict:
    db = SessionLocal()
    try:
        return marketing_leads.facts(db, user, facility, group, start, end)
    finally:
        db.close()


@router.get("/cubby-facts")
async def cubby_facts(start: str, end: str, facility: str = "", group: str = "",
                      user: dict = Depends(get_current_user)):
    """Calls, review-request texts and Google-ad rentals from Cubby's
    warehouse (cubby_marketing_wh) for the range [start, end]."""
    return await asyncio.to_thread(_facts, user, facility, group, start[:10], end[:10])
