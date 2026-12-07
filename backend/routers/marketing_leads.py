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


def _list(user: dict, facility: str, view: str, group: str = "") -> dict:
    db = SessionLocal()
    try:
        return marketing_leads.listing(db, user, facility, view, group=group)
    finally:
        db.close()


@router.get("")
async def leads(facility: str = "", view: str = "open", group: str = "", user: dict = Depends(get_current_user)):
    return await asyncio.to_thread(_list, user, facility, view, group)
