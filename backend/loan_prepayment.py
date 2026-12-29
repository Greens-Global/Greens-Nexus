"""The prepayment penalty on a loan (Neil, 12/28/2026) - Accounting > Loans.

What it costs to pay a loan off early had no place: on production it was typed
into the guarantors' Burn-Off box ("3% Year 1, 2% Year 2, 1% Year 3."). It is
kept beside the loan (`accounting_loan_settings.prepayment`, like the rest of
what Nexus adds to a loan) in one shape:

  kind     none | flat | step_down | yield_maintenance | defeasance | swap | other
  percent  flat: the percent of the balance
  ends     every kind but none and step_down: the first day with no penalty
  starts   step_down: the loan date, the first day of year 1
  steps    step_down: the percent of each loan year, [3, 2, 1]
  terms    the loan documents' own words

Only what the kind uses is kept. The dollars are worked out on the screen
(frontend loanPrepay.js) for a flat percent and a step-down alone: yield
maintenance, defeasance and a swap's breakage move with the market and are the
lender's to quote. None = not recorded, which is not the same as no penalty.
"""
import math
from datetime import date
from typing import Optional

KINDS = ("none", "flat", "step_down", "yield_maintenance", "defeasance", "swap", "other")
MAX_YEARS = 15
TERMS_MAX = 300


class PrepaymentError(ValueError):
    """What was sent cannot be kept; the message is for the person."""


def _percent(value) -> Optional[float]:
    if value is None or value == "" or isinstance(value, bool):
        return None
    try:
        n = float(value)
    except (TypeError, ValueError):
        return None
    return round(n, 3) if math.isfinite(n) and 0 <= n <= 100 else None


def _day(value, what: str) -> str:
    v = str(value or "").strip()
    if not v:
        return ""
    try:
        return date.fromisoformat(v[:10]).isoformat()
    except ValueError:
        raise PrepaymentError(f"The {what} is a date.") from None


def clean(value) -> Optional[dict]:
    """The record as it is stored; None = not recorded."""
    if value in (None, "", {}):
        return None
    if not isinstance(value, dict):
        raise PrepaymentError("The prepayment penalty was not understood.")
    kind = str(value.get("kind") or "").strip()
    if not kind:
        return None
    if kind not in KINDS:
        raise PrepaymentError("The prepayment penalty is not a kind Nexus knows.")
    out = {"kind": kind, "percent": None, "ends": "", "starts": "", "steps": [], "terms": ""}
    if kind == "none":
        return out
    out["terms"] = " ".join(str(value.get("terms") or "").split())[:TERMS_MAX]
    if kind == "step_down":
        steps = value.get("steps") or []
        if not isinstance(steps, list) or len(steps) > MAX_YEARS:
            raise PrepaymentError(f"A step-down keeps {MAX_YEARS} years at most.")
        out["steps"] = [_percent(s) for s in steps]
        for i, s in enumerate(out["steps"]):
            if s is None:
                raise PrepaymentError(f"Year {i + 1} needs its percent, from 0 to 100.")
        if not any(out["steps"]):
            raise PrepaymentError("A step-down needs the percent of each year.")
        out["starts"] = _day(value.get("starts"), "loan date")
        return out
    out["ends"] = _day(value.get("ends"), "day the penalty ends")
    if kind == "flat":
        out["percent"] = _percent(value.get("percent"))
        if not out["percent"]:
            raise PrepaymentError("A flat percent penalty needs its percent, like 1.")
    if kind == "other" and not out["terms"]:
        raise PrepaymentError("Say what the penalty is under Terms.")
    return out


def view(setting: Optional[dict]) -> dict:
    """What a loan row carries: {"prepayment"} - a stored value that no longer
    reads shows as not recorded rather than breaking the loans list."""
    try:
        return {"prepayment": clean((setting or {}).get("prepayment"))}
    except PrepaymentError:
        return {"prepayment": None}
