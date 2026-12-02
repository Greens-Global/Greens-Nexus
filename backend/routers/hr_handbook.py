"""Settings > Hiring & Onboarding > Employee Handbook (Neil, 12/02/2026):
the one link California employees open from Workday > My Documents
(employee_handbook.py). One link for the organization - HR editors and
administrators whose People access covers every company change it.
"""
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

import employee_handbook as eh
from auth import hr_scope, require_module_grant
from database import get_db

router = APIRouter(prefix="/hr", tags=["hr-handbook"])
require_hr_read = require_module_grant("hr", "viewer")


def _can_edit(db: Session, user: dict) -> bool:
    from routers.hr_checklists import _is_hr_editor
    return _is_hr_editor(user, db) and hr_scope(user, db) is None


@router.get("/employee-handbook")
def get_handbook(user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    return {"url": eh.url(db), "canEdit": _can_edit(db, user)}


class HandbookIn(BaseModel):
    url: Optional[str] = ""


@router.put("/employee-handbook")
def put_handbook(body: HandbookIn, user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    if not _can_edit(db, user):
        raise HTTPException(403, "Only HR editors and administrators for every company change the Employee Handbook link")
    try:
        return {"url": eh.save(db, body.url or "", user["email"]), "canEdit": True}
    except eh.HandbookError as e:
        raise HTTPException(400, str(e))
