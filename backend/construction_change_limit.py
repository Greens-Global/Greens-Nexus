"""The change order limit (Neil, 12/29/2026: "Go with your recommendations" on
"Should large change orders need an approver?").

One amount per company, set by an administrator in Settings > Construction >
Change Order Limit, off (0) until somebody sets it. A change order over it is
not sent and not approved until a person other than its writer is named to
approve it - and approves it.

The amount never leaves the job's money rule: Workflows reads only a yes or no,
Over the Limit (`wf_over_limit`, workflows/packs/construction.py), so "over the
limit waits for ..." can be built there without a dollar in it.
"""
from __future__ import annotations

import json
import math

from sqlalchemy.orm import Session

import models
import scoped_settings

SETTING_KEY = "construction_change_limit"
DEFAULTS = {"amount": 0}
MOST = 1e9


def _amount(v) -> float:
    try:
        n = float(v or 0)
    except (TypeError, ValueError):
        return 0.0
    return round(n, 2) if math.isfinite(n) and 0 < n <= MOST else 0.0


def limit_for(db: Session, company_id: str) -> float:
    """The company's limit; 0 = none."""
    return _amount(scoped_settings.get(db, SETTING_KEY, DEFAULTS, company_id or "").get("amount"))


def over(amount, limit: float) -> bool:
    """More than the limit. A credit takes money off, so it never is."""
    return bool(limit) and float(amount or 0) > limit


def refusal(db: Session, job, co) -> str:
    """Why this change order cannot go on yet, in words; '' when it can."""
    if not over(co.amount, limit_for(db, job.company_id or "")):
        return ""
    approver = (co.approver_email or "").strip().lower()
    if not approver:
        return "This change order is over the company's limit. Name someone to approve it first."
    if approver == (co.created_by or "").strip().lower():
        return "This change order is over the company's limit. Someone other than its writer must approve it."
    return ""


def approvers(db: Session, job) -> list[str]:
    """Who may be named to approve one: the job's managers who are still here,
    its company's managers and administrators, and the Super Administrators
    (none of whom a job lists by name). construction_changes.may_approve is
    still asked when one is picked."""
    import construction_notify
    from auth import tiers_by_email
    gone = construction_notify.gone_people(db)
    top = [e for e, t in tiers_by_email(db).items() if t == "super"]
    return sorted({e for e in [*construction_notify.here(db, job.manager_emails),
                               *construction_notify.company_tier(db, job), *top] if e and e not in gone})


# ── Workflows: the yes or no, on the row's own connection ────────────────────

def _stored(conn, key: str):
    t = models.NexusSetting.__table__
    from sqlalchemy import select
    raw = conn.execute(select(t.c.value).where(t.c.key == key)).scalar()
    try:
        v = json.loads(raw or "")
    except (TypeError, ValueError):
        return None
    return v.get("amount") if isinstance(v, dict) else None


def over_on(conn, company_id: str, amount) -> bool:
    """`over` for an emit inside a flush: no session read, so no autoflush."""
    if conn is None:
        return False
    own = _stored(conn, scoped_settings.key_for(SETTING_KEY, company_id)) if company_id else None
    return over(amount, _amount(own if own is not None else _stored(conn, SETTING_KEY)))
