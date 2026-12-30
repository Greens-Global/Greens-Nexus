"""One Person (Neil, 12/05/2026, the integration pass) - the routes over
person_holds.py.

  GET  /person-holds/me                   what I hold
  GET  /person-holds/{eid}                what a person holds - the person, HR
                                          for them, their manager line
  POST /person-holds/{eid}/leave-groups   Offboard's Remove From Access Groups
                                          (an Administrator's press and hold)
  GET  /person-holds/away?emails=&on=     who is away over a date - the dates
                                          only, like the Contact Directory

A person the caller may not read is not found - never "you may not see this".
"""
from __future__ import annotations

import re

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import func
from sqlalchemy.orm import Session

import models
import person_holds
from auth import get_current_user
from database import get_db

router = APIRouter(prefix="/person-holds", tags=["person-holds"])

_DAY = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def _staff(user: dict) -> dict:
    if user.get("external"):
        raise HTTPException(403, "This is for company staff.")
    return user


def _person(db: Session, user: dict, eid: str):
    emp = db.query(models.NexusEmployee).filter(models.NexusEmployee.id == eid).first()
    if emp is None or not person_holds.may_read(db, user, emp):
        raise HTTPException(404, "Person not found")
    return emp


@router.get("/away")
def away(emails: str = "", on: str = "", user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _staff(user)
    if not _DAY.match(on or ""):
        return {"away": {}}
    return {"away": person_holds.away_on(db, (emails or "").split(","), on, reader=user)}


@router.get("/me")
def mine(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _staff(user)
    E = models.NexusEmployee
    emp = db.query(E).filter(func.lower(E.work_email) == (user.get("email") or "").lower()).first()
    if emp is None:
        return {"name": "", "left": False, "rows": [], "errors": [], "canLeaveGroups": False}
    return person_holds.for_person(db, user, emp)


@router.get("/{eid}")
def for_person(eid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _staff(user)
    return person_holds.for_person(db, user, _person(db, user, eid))


@router.post("/{eid}/leave-groups")
def leave_groups(eid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _staff(user)
    if user.get("acting_as"):
        raise HTTPException(403, "Access groups are not changed while acting as someone.")
    return person_holds.leave_groups(db, user, _person(db, user, eid))
