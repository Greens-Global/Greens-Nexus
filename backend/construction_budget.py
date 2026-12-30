"""A job's budget, line by line (Neil, 11/28/2026 - the development money plan).

A job's budget was one figure: its contract value plus approved changes. A
development is planned and drawn against LINES - land, hard costs by trade,
soft costs, financing, contingency. This file holds the pure rules; the
routes are routers/construction_budget.py and the table is
construction_models.ConstructionBudgetLine.

  LINE      a cost code (the Intacct item the job's cost lines carry - the
            same code a commitment carries), a name and an amount. A line
            with no code (Contingency) has a budget and no actual. One line
            per cost code on a job.
  BUDGET    once a job has lines, its budget is their total plus its approved
            change orders - the same shape as before (contract value plus
            approved changes), so the forecast, variance and Over Budget
            rules in construction_money are unchanged. An approved change is
            CARRIED ON A LINE (12/29/2026, rows()): the line of its cost code
            when it has one and the job has that line, else one line
            "Approved Changes" - so Money and Draws read one budget and the
            change's money can be drawn. A line's own amount never includes
            it: never type one into a line as well.
  BESIDE    per line: Committed (the commitments coded to it, kept in Nexus)
            and Actual to Date (posted, from the books, drillable). Left is
            worked out: the line less its actual. Over is worked out: what the
            larger of actual and committed runs past the line by.
  NOT IN    cost or commitments on a code with no line are shown under the
            lines, never hidden - that is exactly what a budget is for.

Nothing here is keyed cost: actual is read from the books, as everywhere.
"""
from __future__ import annotations

from sqlalchemy.orm import Session

import models

MAX_LINES = 200
STATUSES = ("active", "void")


def job_lines(db: Session, project_id: str) -> list:
    """The job's live budget lines, in the order kept."""
    B = models.ConstructionBudgetLine
    return (db.query(B).filter(B.project_id == project_id, B.status != "void")
            .order_by(B.sort, B.created_at, B.id).all())


def total(lines) -> float:
    return round(sum(float(b.amount or 0) for b in lines or []), 2)


CHANGES_LINE = "approved-changes"       # the id of the line that carries changes with no line of their own
CHANGES_LABEL = "Approved Changes"


class Row:
    """A budget line as it is drawn on and read: `amount` is what the line
    comes to WITH the approved changes it carries; `base` is the line's own
    amount and `changes` what was added. The same names as the stored line
    (id, cost_code, label, amount), so the draw rules read either."""
    __slots__ = ("id", "cost_code", "label", "amount", "base", "changes", "original_amount", "notes", "carried")

    def __init__(self, **kw):
        for k in self.__slots__:
            setattr(self, k, kw.get(k))


def rows(lines, changes) -> list:
    """The job's budget, line by line, with every approved change order on
    it (Neil, 12/29/2026: one budget for Money and Draws). `changes` is
    construction_money.job_changes. A change goes on the live line of its
    cost code; one with no code, or a code the job has no line for, goes on
    one line "Approved Changes" at the foot (id CHANGES_LINE), present only
    while it comes to something. A job with no lines has no rows."""
    lines = list(lines or [])
    if not lines:
        return []
    coded = {(b.cost_code or "").strip() for b in lines if (b.cost_code or "").strip()}
    by_code: dict[str, float] = {}
    loose = 0.0
    for c in changes or []:
        if c.get("state") != "approved":
            continue
        code = (c.get("costCode") or "").strip()
        if code and code in coded:
            by_code[code] = round(by_code.get(code, 0.0) + c["amount"], 2)
        else:
            loose = round(loose + c["amount"], 2)
    out = []
    for b in lines:
        base = round(float(b.amount or 0), 2)
        add = by_code.get((b.cost_code or "").strip(), 0.0)
        out.append(Row(id=b.id, cost_code=(b.cost_code or "").strip(), label=b.label or b.cost_code or "",
                       amount=round(base + add, 2), base=base, changes=add,
                       original_amount=round(float(b.original_amount or 0), 2), notes=b.notes or "", carried=False))
    if loose:
        out.append(Row(id=CHANGES_LINE, cost_code="", label=CHANGES_LABEL, amount=loose, base=0.0, changes=loose,
                       original_amount=0.0, notes="", carried=True))
    return out


def job_rows(db: Session, project_id: str, lines=None, changes=None) -> list:
    """rows() for one job, reading what was not handed in."""
    import construction_money
    return rows(job_lines(db, project_id) if lines is None else lines,
                construction_money.job_changes(db, project_id) if changes is None else changes)


def totals_by_job(db: Session, job_ids) -> dict:
    """{job id: the lines' total} for many jobs in ONE read (the dashboard's
    Over Budget flags). A job with no lines is absent."""
    ids = tuple({i for i in job_ids if i})
    if not ids:
        return {}
    B = models.ConstructionBudgetLine
    out: dict[str, float] = {}
    for jid, amount in db.query(B.project_id, B.amount).filter(B.project_id.in_(ids), B.status != "void").all():
        out[jid] = round(out.get(jid, 0.0) + float(amount or 0), 2)
    return out


def _over(amount: float, actual: float | None, committed: float) -> float:
    return round(max(0.0, max(actual or 0.0, committed) - amount), 2)


UNCODED = ("Cost on this job is not coded by cost code in the books, so no line reads its actual. Code the bills to "
           "the job's cost codes, or give a line the GL account number as its cost code.")


def uncoded(lines, actual: dict | None) -> bool:
    """The books carry cost on the job with no cost code on any of it, and no
    line is keyed to one of its GL accounts: every line would read $0 and a
    draw would propose nothing (12/29/2026: say so, in words)."""
    if not actual or actual.get("by") != "account" or not actual.get("amount"):
        return False
    accounts = {str(r.get("code") or "") for r in actual.get("rows") or []}
    return not any((b.cost_code or "").strip() in accounts for b in lines or [])


def view(lines, actual: dict | None, committed_by_code: dict | None, changes: list | None = None) -> dict:
    """The Money tab's budget: {rows, notIn, totals, by, note}. `actual` is
    construction_money.actual_from_buckets (None = the books were not read:
    every actual and left is then None, never 0). Each row: {id, code, label,
    originalAmount, amount, changes, budget, carried, notes, committed,
    actual, left, over, key, accounts} - `amount` is the line's own figure,
    `changes` the approved change orders it carries and `budget` the two
    together (what Left, Over and a draw are measured against); `carried`
    marks the "Approved Changes" line, which is not a stored line and cannot
    be edited. `key` and `accounts` are the actual row's, for the drill.
    `notIn`: codes with cost or commitments and no line. `note`: words when
    the lines cannot read their actual (uncoded)."""
    committed_by_code = committed_by_code or {}
    by_code = {str(r.get("code") or ""): r for r in (actual or {}).get("rows") or []}
    known = actual is not None
    out, seen = [], set()
    for b in rows(lines, changes):
        code = b.cost_code
        got = by_code.get(code) if code else None
        if code:
            seen.add(code)
        act = (round(float(got["amount"]), 2) if got else 0.0) if known else None
        com = round(float(committed_by_code.get(code, 0.0)), 2) if code else 0.0
        out.append({
            "id": b.id, "code": code, "label": b.label or code, "originalAmount": b.original_amount,
            "amount": b.base, "changes": b.changes, "budget": b.amount, "carried": bool(b.carried),
            "notes": b.notes or "", "committed": com, "actual": act,
            "left": round(b.amount - act, 2) if act is not None else None, "over": _over(b.amount, act, com),
            "key": (got or {}).get("key") or "", "accounts": (got or {}).get("accounts") or [],
        })
    not_in = []
    for code, got in by_code.items():
        if code in seen or not got.get("amount"):
            continue
        not_in.append({"code": code, "label": got.get("label") or code or "No Cost Code", "actual": round(float(got["amount"]), 2),
                       "committed": round(float(committed_by_code.get(code, 0.0)), 2),
                       "key": got.get("key") or "", "accounts": got.get("accounts") or []})
    for code, com in committed_by_code.items():
        if code in seen or code in by_code or not com:
            continue
        not_in.append({"code": code, "label": code or "No Cost Code", "actual": 0.0 if known else None,
                       "committed": round(float(com), 2), "key": "", "accounts": []})
    not_in.sort(key=lambda r: (not r["code"], r["code"]))
    budget = round(sum(r["budget"] for r in out), 2)
    act_total = round(sum(r["actual"] or 0 for r in out), 2) if known else None
    return {
        "rows": out, "notIn": not_in, "by": (actual or {}).get("by") or "item",
        "note": UNCODED if uncoded(lines, actual) else "",
        "totals": {"original": round(sum(r["originalAmount"] for r in out), 2),
                   "amount": round(sum(r["amount"] for r in out), 2),
                   "changes": round(sum(r["changes"] for r in out), 2), "budget": budget,
                   "committed": round(sum(r["committed"] for r in out), 2), "actual": act_total,
                   "left": round(budget - act_total, 2) if act_total is not None else None,
                   "notInActual": round(sum(r["actual"] or 0 for r in not_in), 2) if known else None,
                   "notInCommitted": round(sum(r["committed"] for r in not_in), 2)},
    }
