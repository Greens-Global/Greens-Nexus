from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session
from typing import Optional
from database import get_db
from auth import require_administrator
import models

router = APIRouter(prefix="/audit-logs", tags=["Audit"])


@router.get("")
def list_audit_logs(
    limit: int = Query(200, le=1000),
    offset: int = 0,
    user_email: Optional[str] = None,
    action: Optional[str] = None,
    resource_type: Optional[str] = None,
    user: dict = Depends(require_administrator),
    db: Session = Depends(get_db),
):
    q = db.query(models.AuditLog).order_by(models.AuditLog.id.desc())
    if user_email:
        # Partial + case-insensitive so "Filter by email…" works as you type.
        q = q.filter(models.AuditLog.user_email.ilike(f"%{user_email.lower()}%"))
    if action:
        q = q.filter(models.AuditLog.action.ilike(f"%{action}%"))
    if resource_type:
        q = q.filter(models.AuditLog.resource_type == resource_type)
    # A confidential (HR) ticket the caller could not open stays out here too
    # (routers/audit_events.hidden_ticket_records).
    from routers.audit_events import _can_see_pfs, _module_pred, hidden_ticket_records, walled_actors
    hidden = hidden_ticket_records(db, user)
    from sqlalchemy import func, not_
    # The same wall and the same PFS rule as /audit/events (01/01/2027).
    actors = walled_actors(db, user)
    if actors is not None:
        q = q.filter(func.lower(func.coalesce(models.AuditLog.user_email, "")).in_(sorted(actors) or ["\x00"]))
    if not _can_see_pfs(user, db):
        q = q.filter(not_(_module_pred(db, "pfs")))
    if hidden:
        q = q.filter(not_(func.coalesce(models.AuditLog.resource_id, "").in_(sorted(hidden))))
    total = q.count()
    rows = q.offset(offset).limit(limit).all()
    return {
        "total": total,
        "rows": [
            {
                "id":            r.id,
                "timestamp":     r.timestamp,
                "user_email":    r.user_email,
                "user_role":     r.user_role,
                "action":        r.action,
                "resource_type": r.resource_type,
                "resource_id":   r.resource_id,
                "details":       r.details,
                "ip_address":    r.ip_address,
            }
            for r in rows
        ],
    }
