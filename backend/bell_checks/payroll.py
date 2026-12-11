"""Payroll's bell_reconcile check: "Payroll Ready to Export" (asks the
company's HR contact to download the period's QuickBooks IIF).

The notice's ref_id is `payroll-ready:<company>:<start>:<end>`
(routers/timeclock.payroll_ready_ref). It is owed while the period is still
ready - every time sheet the readiness rule counts is finalized - and is
settled once it is not (an Unlock, a finalization revoked by any path, a
card that joined the period and is not finalized). Downloading the export
settles it at the route itself (timeclock._settle_exported); nothing records
an export, so this check never answers for it and leaves a ready period's
notice alone.
"""
from __future__ import annotations

from sqlalchemy import func

from bell_reconcile import _action, _memo, check


def _where(N):
    from routers.timeclock import PAYROLL_READY_REF, PAYROLL_READY_TITLE
    return (N.title == PAYROLL_READY_TITLE) & N.ref_id.like(f"{PAYROLL_READY_REF}%")


def _parse(ref: str):
    from routers.timeclock import PAYROLL_READY_REF
    rest = (ref or "")[len(PAYROLL_READY_REF):]
    parts = rest.rsplit(":", 2)
    if len(parts) != 3 or not all(parts):
        return None
    company, start, end = parts
    if len(start) != 10 or len(end) != 10:
        return None
    return company, start, end


@check("payroll_ready", _where)
def _payroll_ready(db, row, memo):
    import models
    from routers import timeclock as tc
    got = _parse(row.ref_id)
    if got is None:
        return None
    company, start, end = got
    pay_type = _action(row).get("payType")
    if pay_type not in ("hourly", "fixed"):
        return None
    people = tc._period_people(db, company, start, end, pay_type == "fixed")
    # Whoever was finalized for the period at all - a finalization revoked
    # since (an Unlock) keeps its person in the count even with no punches.
    E, A = models.NexusEmployee, models.TimeApproval
    ever = {(e or "").lower() for (e,) in db.query(A.employee_email)
            .join(E, func.lower(E.work_email) == func.lower(A.employee_email))
            .filter(E.company == company, A.kind == "final",
                    A.period_start == start, A.period_end == end).all()}
    if not people and not ever:
        return None                       # nobody to judge by - not ours to settle
    done = _memo(memo, ("final", start, end), lambda: tc._period_finalized(db, start, end))
    return not ((people | ever) - done)
