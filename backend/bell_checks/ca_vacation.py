"""California vacation: a waiver decision is owed while the waiver is open."""
from __future__ import annotations

from bell_reconcile import check


def _where(N):
    from ca_vacation_flow import DUE_TITLE, TASK_TITLE
    return N.title.in_([TASK_TITLE, DUE_TITLE])


@check("vacation_waiver", _where)
def _vacation_waiver(db, row, memo):
    import models
    w = db.get(models.VacationWaiver, row.ref_id or "")
    return None if w is None else w.status == "open"


def _final(N):
    from ca_vacation_flow import FINAL_TITLE
    return N.title.like(f"{FINAL_TITLE} %")


@check("ca_final_pay", _final)
def _ca_final_pay(db, row, memo):
    """Payroll owes the final pay until the payout is recorded or the date moves."""
    import models
    n = db.get(models.VacationNotice, row.ref_id or "")
    return None if n is None else not n.cleared_at
