"""The dev guard's own screen data (Neil, 12/18/2026, `dev_guard.py`).

  GET /dev-guard          - is the guard on here, the Dev Testers, and the
                            latest Would Have Sent rows (Administrator and up)
  PUT /dev-guard/testers  - set the Dev Testers (Super Administrator); only
                            people on the Nexus People list may be named

Acting As someone never changes the list: it is IT's.
"""
from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import func
from sqlalchemy.orm import Session

import dev_guard
import models
from auth import require_administrator, require_owner
from database import get_db

router = APIRouter(prefix="/dev-guard", tags=["dev-guard"])

MAX_TESTERS = 50
# What the dev bar counts as an alert held back (Neil, 12/21/2026: "this
# week"): sends to people - never a refused write to an outside system.
ALERT_KINDS = ("email", "teams", "calendar", "push", "sms")


def alerts_this_week(db: Session, now: datetime | None = None) -> int:
    since = ((now or datetime.now(timezone.utc)) - timedelta(days=7)).isoformat()
    return (db.query(func.count(models.DevGuardSkip.id))
            .filter(models.DevGuardSkip.at >= since, models.DevGuardSkip.kind.in_(ALERT_KINDS))
            .scalar() or 0)


@router.get("")
def read_guard(limit: int = 100, user: dict = Depends(require_administrator), db: Session = Depends(get_db)):
    row = db.get(models.NexusSetting, dev_guard.TESTERS_KEY)
    limit = max(1, min(int(limit or 100), 500))
    rows = (db.query(models.DevGuardSkip).order_by(models.DevGuardSkip.at.desc()).limit(limit).all())
    return {
        "active": dev_guard.active(),
        "testers": dev_guard._parse(row.value if row else ""),
        "envTesters": sorted(dev_guard._from_env()),
        "skipped": db.query(func.count(models.DevGuardSkip.id)).scalar() or 0,
        "alertsThisWeek": alerts_this_week(db),
        "rows": [{"at": r.at, "kind": r.kind, "method": r.method, "target": r.target,
                  "people": r.people, "summary": r.summary} for r in rows],
    }


class TestersIn(BaseModel):
    emails: list[str]


@router.put("/testers")
def set_testers(body: TestersIn, user: dict = Depends(require_owner), db: Session = Depends(get_db)):
    if user.get("acting_as"):
        raise HTTPException(status_code=403, detail="Dev Testers cannot be changed while acting as someone.")
    wanted = dev_guard._parse(json.dumps(body.emails or []))
    if len(wanted) > MAX_TESTERS:
        raise HTTPException(status_code=400, detail=f"Dev Testers holds {MAX_TESTERS} people at most.")
    known = {(e or "").lower() for (e,) in db.query(models.NexusEmployee.work_email)
             .filter(func.lower(models.NexusEmployee.work_email).in_(wanted)).all()}
    unknown = [e for e in wanted if e not in known]
    if unknown:
        raise HTTPException(status_code=400, detail="Not on the People list: " + ", ".join(unknown))
    row = db.get(models.NexusSetting, dev_guard.TESTERS_KEY)
    if row is None:
        row = models.NexusSetting(key=dev_guard.TESTERS_KEY)
        db.add(row)
    row.value = json.dumps(wanted)
    row.updated_by = user.get("email", "")
    row.updated_at = datetime.now(timezone.utc).isoformat()
    db.commit()
    dev_guard.invalidate()
    return {"testers": wanted}
