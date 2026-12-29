"""Loan terms typed where there was no better place, moved once (Neil, 12/28/2026).

Before a loan had a Prepayment Penalty, eight of them had it typed in the
guarantors' Burn-Off box, and the one line of credit was saved as a Term Loan
with its limit as the Original Principal. Neil said yes to moving both. This
runs once per database (MARK, one primary-key read after that):

  - a Burn-Off that is EXACTLY one of the texts below becomes the loan's
    prepayment penalty, its words kept under Terms, and the box is emptied. A
    loan whose penalty is already recorded, or whose text was changed since, is
    left alone. The loan dates are not known, so none is made up;
  - the line of credit named by its id gets its type and its limit, only while
    it still reads as it did when Neil was asked.

Every change is in the audit log with what was there before.
"""
import json
from datetime import datetime, timezone

from sqlalchemy.orm import Session

import loan_prepayment

MARK = "accounting.loan_terms_moved_2026_12_28"

BURN_OFFS = {
    "no prepayment penalty": {"kind": "none"},
    "prepayment penalty by swap": {"kind": "swap"},
    "3% year 1, 2% year 2, 1% year 3": {"kind": "step_down", "steps": [3, 2, 1]},
    "2% year 1, 1% year 2": {"kind": "step_down", "steps": [2, 1]},
    "2% year 1, 1% year 2. no prepayment penalty thereafter": {"kind": "step_down", "steps": [2, 1]},
}
LINE_OF_CREDIT = "c1c30a13-8573-4848-93b8-af37da97afed"     # City National Bank, Greens FLP
LINE_LIMIT = 1800000


def penalty_from(burn_off) -> dict | None:
    """The penalty a Burn-Off text states, or None when it is not one of the known texts."""
    words = " ".join(str(burn_off or "").split())
    known = BURN_OFFS.get(words.lower().rstrip("."))
    return loan_prepayment.clean({**known, "terms": words}) if known else None


def apply_once(db: Session) -> dict | None:
    """{"penalties": [loan ids], "lines": [loan ids]}, or None when it already ran. Commits."""
    from models import AccountingLoanSetting, AuditLog, NexusSetting

    if db.get(NexusSetting, MARK):
        return None
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    penalties, lines = [], []

    def audit(row, changes: dict, before: dict) -> None:
        db.add(AuditLog(timestamp=now, user_email="startup", user_role="", action="accounting_loan_changed", resource_type="accounting_loan", resource_id=row.loan_id,
                        details=json.dumps({"entity": row.entity_code, "changes": changes, "before": before, "why": "Moved once, approved by Neil 12/28/2026"})))

    for row in db.query(AccountingLoanSetting).all():
        guarantors = row.guarantors if isinstance(row.guarantors, list) else []
        found = [penalty_from(g.get("burnOff")) if isinstance(g, dict) else None for g in guarantors]
        penalty = next((p for p in found if p), None)
        if penalty and not row.prepayment:
            kept = [{**g, "burnOff": ""} if p else g for g, p in zip(guarantors, found)]
            audit(row, {"prepayment": penalty, "guarantors": kept}, {"guarantors": guarantors})
            row.prepayment, row.guarantors = penalty, kept
            penalties.append(row.loan_id)
        if (row.loan_id == LINE_OF_CREDIT and row.loan_type == "term" and row.original_principal == LINE_LIMIT and row.credit_limit is None):
            audit(row, {"loanType": "line_of_credit", "creditLimit": LINE_LIMIT, "originalPrincipal": None}, {"loanType": "term", "originalPrincipal": LINE_LIMIT})
            row.loan_type, row.credit_limit, row.original_principal = "line_of_credit", LINE_LIMIT, None
            lines.append(row.loan_id)
    db.add(NexusSetting(key=MARK, value=now, updated_by="startup", updated_at=now))
    db.commit()
    return {"penalties": penalties, "lines": lines}
