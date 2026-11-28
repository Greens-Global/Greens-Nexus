"""Net worth across the statement files (Neil, 11/28/2026) - the routes.

The rules are pfs_net_worth.py. This is inside the PFS wall and stricter than
any one file's route, because it reads several files at once:

  WHO    the PFS grant (owners and explicit "pfs" grant holders - an
         administrator's role does not open it), like every PFS route.
  WHICH  only the files the caller is given (pfs_access.allowed_files); a
         file they are not given is absent, as on the file list.
  LOCK   a figure only for a file the caller has OPENED with a code in this
         browser session (pfs_access.active_grant). A locked file shows its
         name - which the file list already shows - and nothing else.
  LOG    each file whose figures are read gets a "viewed" row in the PFS
         access log (once per ten minutes, like opening it), and the audit
         log gets who looked and how many files - never a figure.

Nothing reads the ledger: the figures are the statements already kept.

  GET /pfs/net-worth          the roll-up
  PUT /pfs/net-worth/family   which files make up the family total (editors)
"""
from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel
from sqlalchemy.orm import Session

import models
import pfs_net_worth as nw
from auth import require_module_grant
from database import get_db
from routers import pfs_access

_read = require_module_grant("pfs", "viewer", bypass_level="owner")
_edit = require_module_grant("pfs", "editor", bypass_level="owner")

router = APIRouter(prefix="/pfs", tags=["Personal Financial Statements"], dependencies=[Depends(_read)])

_MAX_KEPT = 60     # statements read per file: the newest are what the roll-up uses


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _family_ids(db: Session) -> list:
    row = db.get(models.NexusSetting, nw.SETTING_KEY)
    try:
        ids = json.loads(row.value) if row and row.value else []
    except ValueError:
        ids = []
    return [str(i) for i in ids if isinstance(i, str)] if isinstance(ids, list) else []


def _given(db: Session, user: dict) -> list:
    """The live files the caller is given, in the file list's order."""
    rows = db.query(models.PfsProfile).filter(models.PfsProfile.archived.isnot(True)).all()
    allowed = pfs_access.allowed_files(db, user)
    if allowed is not None:
        rows = [p for p in rows if p.id in allowed]
    rows.sort(key=lambda p: (not (p.sort_order or 0), p.sort_order or 0, (p.name or "").lower()))
    return rows


def _open(db: Session, user: dict, profile_id: str, request: Request) -> bool:
    return (not pfs_access.LOCK_ENABLED) or pfs_access.active_grant(db, user["email"], profile_id, pfs_access.session_hash(request)) is not None


def _note_viewed(db: Session, user: dict, profile_id: str, request: Request) -> None:
    """A "viewed" row for a file whose figures the roll-up read - once per
    ten minutes per person and file, the same pace as opening the file."""
    gap = (datetime.now(timezone.utc) - timedelta(seconds=pfs_access.VIEW_LOG_GAP_SEC)).isoformat(timespec="seconds")
    L = models.PfsAccessLog
    recent = (db.query(L.id).filter(L.profile_id == profile_id, L.email == user["email"].lower(), L.action == "viewed", L.at > gap).first())
    if not recent:
        pfs_access.log(db, profile_id, user["email"], "viewed", pfs_access._ip(request), {"view": "net_worth"})


@router.get("/net-worth")
def net_worth(request: Request, user: dict = Depends(_read), db: Session = Depends(get_db)):
    """Where each file the caller has open stands: its latest kept statement,
    what it is made of, how it moved since the one before, and which
    hand-kept values are stale - plus the family total across the marked
    files when every one of them is open and has a statement."""
    family = set(_family_ids(db))
    rows, read = [], 0
    for p in _given(db, user):
        profile = {"id": p.id, "name": p.name, "kind": p.kind}
        if not _open(db, user, p.id, request):
            rows.append(nw.file_row(profile, None, locked=True, in_family=p.id in family))
            continue
        S = models.PfsStatement
        kept = (db.query(S).filter(S.profile_id == p.id).order_by(S.as_of.desc(), S.generated_at.desc()).limit(_MAX_KEPT).all())
        rows.append(nw.file_row(profile, [{"as_of": s.as_of, "generated_at": s.generated_at, "payload": s.payload or {}} for s in kept],
                                locked=False, in_family=p.id in family))
        _note_viewed(db, user, p.id, request)
        read += 1
    # Who looked and at how many files - never a figure.
    db.add(models.AuditLog(timestamp=_now(), user_email=user["email"], user_role=user.get("role", ""), action="pfs_net_worth_viewed",
                           resource_type="pfs", resource_id="", details=json.dumps({"files": read, "locked": len(rows) - read})))
    db.commit()
    return {"files": rows, "family": nw.family_total(rows), "staleDays": nw.STALE_DAYS, "lockOn": pfs_access.LOCK_ENABLED}


class FamilyBody(BaseModel):
    ids: list[str]


@router.put("/net-worth/family")
def set_family(body: FamilyBody, user: dict = Depends(_edit), db: Session = Depends(get_db)):
    """Which files make up the family total. An editor sets it for the files
    they are given; a mark on a file they are not given is left as it was."""
    given = {p.id for p in _given(db, user)}
    asked = [i for i in dict.fromkeys(body.ids or []) if isinstance(i, str)]
    if any(i not in given for i in asked):
        raise HTTPException(status_code=404, detail="Profile not found.")
    kept = [i for i in _family_ids(db) if i not in given]      # other people's files stay as they were
    ids = kept + asked
    row = db.get(models.NexusSetting, nw.SETTING_KEY)
    if row is None:
        row = models.NexusSetting(key=nw.SETTING_KEY)
        db.add(row)
    row.value, row.updated_by, row.updated_at = json.dumps(ids), user["email"], _now()
    db.add(models.AuditLog(timestamp=_now(), user_email=user["email"], user_role=user.get("role", ""), action="pfs_family_total_set",
                           resource_type="pfs", resource_id="", details=json.dumps({"files": len(asked)})))
    db.commit()
    return {"ok": True, "ids": asked}
