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
            added on top: never fold one into a line as well.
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


def view(lines, actual: dict | None, committed_by_code: dict | None) -> dict:
    """The Money tab's budget: {rows, notIn, totals, by}. `actual` is
    construction_money.actual_from_buckets (None = the books were not read:
    every actual and left is then None, never 0). Each row: {id, code, label,
    originalAmount, amount, notes, committed, actual, left, over, key,
    accounts} - `key` and `accounts` are the actual row's, for the drill.
    `notIn`: codes with cost or commitments and no line."""
    committed_by_code = committed_by_code or {}
    by_code = {str(r.get("code") or ""): r for r in (actual or {}).get("rows") or []}
    known = actual is not None
    rows, seen = [], set()
    for b in lines or []:
        code = (b.cost_code or "").strip()
        got = by_code.get(code) if code else None
        if code:
            seen.add(code)
        amount = round(float(b.amount or 0), 2)
        act = (round(float(got["amount"]), 2) if got else 0.0) if known else None
        com = round(float(committed_by_code.get(code, 0.0)), 2) if code else 0.0
        rows.append({
            "id": b.id, "code": code, "label": b.label or code, "originalAmount": round(float(b.original_amount or 0), 2),
            "amount": amount, "notes": b.notes or "", "committed": com, "actual": act,
            "left": round(amount - act, 2) if act is not None else None, "over": _over(amount, act, com),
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
    budget = round(sum(r["amount"] for r in rows), 2)
    act_total = round(sum(r["actual"] or 0 for r in rows), 2) if known else None
    return {
        "rows": rows, "notIn": not_in, "by": (actual or {}).get("by") or "item",
        "totals": {"original": round(sum(r["originalAmount"] for r in rows), 2), "amount": budget,
                   "committed": round(sum(r["committed"] for r in rows), 2), "actual": act_total,
                   "left": round(budget - act_total, 2) if act_total is not None else None,
                   "notInActual": round(sum(r["actual"] or 0 for r in not_in), 2) if known else None,
                   "notInCommitted": round(sum(r["committed"] for r in not_in), 2)},
    }
