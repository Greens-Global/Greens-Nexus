"""The loan officer on a loan (Neil, 12/28/2026) - Accounting > Loans.

Who to call at the lender: a name, a phone and an email, kept beside the loan
(`accounting_loan_settings.loan_officer`). The person works for the bank, so it
is typed, never picked from Nexus People. None = nobody recorded.
"""
import re
from typing import Optional

from phone_format import standard

_EMAIL = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


class OfficerError(ValueError):
    """What was sent cannot be kept; the message is for the person."""


def clean(value) -> Optional[dict]:
    if value in (None, "", {}):
        return None
    if not isinstance(value, dict):
        raise OfficerError("The loan officer was not understood.")
    out = {k: " ".join(str(value.get(k) or "").split())[:n] for k, n in (("name", 120), ("phone", 40), ("email", 200))}
    out["phone"] = standard(out["phone"])   # the one standard form (Neil, 12/29/2026)
    if out["email"] and not _EMAIL.match(out["email"]):
        raise OfficerError("The loan officer's email is not an email address.")
    return out if any(out.values()) else None


def view(setting: Optional[dict]) -> dict:
    """{"loanOfficer"} for a loan row; a stored value that no longer reads shows as nobody."""
    try:
        return {"loanOfficer": clean((setting or {}).get("loan_officer"))}
    except OfficerError:
        return {"loanOfficer": None}
