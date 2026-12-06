"""Settings > Hiring & Onboarding > Offboarding Handover (12/05/2026, the
integration pass).

Who a departing person's open work goes to when the Offboard form names
nobody and they have no supervisor to take it. That backstop was one address
written in the code (routers/task_projects.py HANDOVER_FALLBACK_EMAIL - Sagar,
Sept 2 2026). The address in the code stays the DEFAULT, so nothing changes
until someone picks another person here; the rule itself
(task_projects.resolve_handover_target: the person named, else the
supervisor, else this backstop) is unchanged. One person for the
organization - HR editors and administrators whose People access covers
every company change it.
"""
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import func
from sqlalchemy.orm import Session

import models
import scoped_settings
from auth import hr_scope, require_module_grant
from database import get_db
from routers import task_projects

router = APIRouter(prefix="/hr", tags=["hr-handover"])
require_hr_read = require_module_grant("hr", "viewer")


def _can_edit(db: Session, user: dict) -> bool:
    from routers.hr_checklists import _is_hr_editor
    return _is_hr_editor(user, db) and hr_scope(user, db) is None


def _person(db: Session, email: str):
    return (db.query(models.NexusEmployee)
            .filter(func.lower(models.NexusEmployee.work_email) == (email or "").strip().lower()).first())


def _name(db: Session, email: str) -> str:
    e = _person(db, email)
    return f"{e.first_name or ''} {e.last_name or ''}".strip() if e is not None else ""


def _payload(db: Session, user: dict) -> dict:
    saved = str(scoped_settings.saved(db, task_projects.HANDOVER_FALLBACK_KEY).get("email") or "")
    now = task_projects.handover_fallback(db)
    return {"email": saved, "effective": now, "effectiveName": _name(db, now) or now,
            "isDefault": not saved, "canEdit": _can_edit(db, user)}


@router.get("/offboard-handover")
def get_handover(user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    return _payload(db, user)


class HandoverIn(BaseModel):
    email: Optional[str] = ""


@router.put("/offboard-handover")
def put_handover(body: HandoverIn, user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    if not _can_edit(db, user):
        raise HTTPException(403, "Only HR editors and administrators for every company change who takes over a leaver's work")
    email = (body.email or "").strip().lower()
    if email:
        # Someone who can actually receive the work: on the People list, working here, not a guest.
        e = _person(db, email)
        if (e is None or e.deleted_at or (e.status or "") == "offboarded"
                or (e.identity_type or "internal") != "internal"):
            raise HTTPException(400, "Pick someone on the People list who works here")
    scoped_settings.save(db, task_projects.HANDOVER_FALLBACK_KEY, "", {"email": email}, user["email"])
    db.commit()
    return _payload(db, user)
