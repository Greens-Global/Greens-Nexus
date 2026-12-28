"""Draws on a job's budget (Neil, 11/28/2026 - the development money plan).

A development is funded in DRAWS: every few weeks the cost since the last
draw is requested from the lender (or from the owners), line by line against
the budget, and the lender funds it. This file holds the pure rules; the
routes are routers/construction_budget.py and the table is
construction_models.ConstructionDraw. A draw needs budget lines
(construction_budget) - it is drawn against them.

  DRAW      Draw 1, 2, 3 on a job, each "through" a day. Its lines are one
            amount per budget line: what is asked for on that line this time.
  PROPOSED  a new draw starts from the BOOKS: each coded budget line's posted
            cost through the draw's day, less what earlier draws already drew
            on it, never below zero. A line with no cost code starts at zero.
            The keeper may change any line while the draw is a draft (a lender
            disallows an invoice) - cost is never typed, only what is asked for.
  COUNTED   a draw has drawn something once it is Submitted or Funded. A draft
            and a void draw have drawn nothing.
  PREVIOUS  for a draw, what the counted draws with a lower number drew on each
            line. Drawn to Date = previous + this draw. Left to Draw = the line's
            budget less Drawn to Date. Over = drawn past the line. All worked
            out, never typed.
  VOIDED    a budget line voided and entered again keeps its history by its cost
            code (12/27/2026): what earlier draws drew on the old line counts on
            the new one, so the next draw never asks for it twice. One drawn on
            and not entered again still shows, marked gone.
  FUNDED    what the lender actually paid and when - typed, because it is the
            lender's answer and may be less than was asked.

One draft at a time on a job: the next proposal reads the draws before it.
Nothing is deleted - a draw is voided.
"""
from __future__ import annotations

from sqlalchemy.orm import Session

import models

STATUSES = ("draft", "submitted", "funded", "void")
COUNTED = ("submitted", "funded")
STATUS_LABEL = {"draft": "Draft", "submitted": "Submitted", "funded": "Funded", "void": "Void"}


def job_draws(db: Session, project_id: str) -> list:
    """Every draw on the job, void ones too, in number order."""
    D = models.ConstructionDraw
    return db.query(D).filter(D.project_id == project_id).order_by(D.number, D.created_at).all()


def amount_of(draw) -> float:
    return round(sum(float(x.get("amount") or 0) for x in (draw.lines or []) if isinstance(x, dict)), 2)


def _heir(lines) -> tuple:
    """(live budget line ids, {cost code: live line id})."""
    return ({b.id for b in lines or []}, {(b.cost_code or "").strip(): b.id for b in lines or [] if (b.cost_code or "").strip()})


def previously_drawn(draws, before_number: int | None = None, lines=None) -> dict:
    """{budget line id: drawn} over the counted draws - those numbered below
    `before_number` when given (a draw's own Previous), else all of them. With
    the job's live `lines`, what was drawn on a line voided since counts on
    the live line of the same cost code."""
    out: dict[str, float] = {}
    live, by_code = _heir(lines)
    for d in draws or []:
        if (d.status or "") not in COUNTED:
            continue
        if before_number is not None and int(d.number or 0) >= before_number:
            continue
        for x in d.lines or []:
            if isinstance(x, dict) and x.get("lineId"):
                lid = x["lineId"]
                if lines is not None and lid not in live:
                    lid = by_code.get(str(x.get("code") or "").strip()) or lid
                out[lid] = round(out.get(lid, 0.0) + float(x.get("amount") or 0), 2)
    return out


def actual_by_code(actual: dict | None) -> dict | None:
    """{cost code: posted cost} from construction_money.actual_from_buckets;
    None when the books were not read."""
    if actual is None:
        return None
    return {str(r.get("code") or ""): round(float(r.get("amount") or 0), 2) for r in actual.get("rows") or []}


def propose(budget_lines, actual: dict | None, previous: dict) -> list:
    """A new draw's lines, one per live budget line in the budget's order:
    the line's posted cost less what was already drawn on it, never below
    zero. Zero for a line with no cost code, and for every line when the
    books were not read."""
    posted = actual_by_code(actual) or {}
    out = []
    for b in budget_lines or []:
        code = (b.cost_code or "").strip()
        ask = max(0.0, posted.get(code, 0.0) - previous.get(b.id, 0.0)) if code else 0.0
        out.append({"lineId": b.id, "code": code, "label": b.label or code, "amount": round(ask, 2)})
    return out


def merge_lines(stored, sent, budget_lines) -> list:
    """The draw's lines after an edit: `sent` is [{lineId, amount}] for the
    lines changed. Only a live budget line may be drawn on; an amount is a
    number from 0 up. Lines not sent keep what they had. Raises ValueError
    with words for the person."""
    by_id = {b.id: b for b in budget_lines or []}
    have = {x["lineId"]: dict(x) for x in stored or [] if isinstance(x, dict) and x.get("lineId")}
    for s in sent or []:
        if not isinstance(s, dict):
            raise ValueError("Each line is a budget line and an amount.")
        lid = str(s.get("lineId") or "")
        b = by_id.get(lid)
        if b is None:
            raise ValueError("That budget line is not on this job any more.")
        try:
            amount = round(float(s.get("amount")), 2)
        except (TypeError, ValueError):
            raise ValueError(f"{b.label}: the amount must be a number.")
        if amount != amount or amount < 0 or amount > 1_000_000_000:
            raise ValueError(f"{b.label}: the amount must be between 0 and 1,000,000,000.")
        have[lid] = {"lineId": lid, "code": (b.cost_code or "").strip(), "label": b.label or b.cost_code or "", "amount": amount}
    # The budget's order first, then lines whose budget line has since been voided.
    order = [b.id for b in budget_lines or []]
    return [have[i] for i in order if i in have] + [x for i, x in have.items() if i not in by_id]


def view(draw, budget_lines, draws, actual: dict | None = None) -> dict:
    """The draw on the screen: {rows, totals}. One row per live budget line
    (a line added to the budget after the draw shows at zero), then the
    draw's lines whose budget line was voided since, and the lines earlier
    draws drew on that are gone. `actual` (through the
    draw's day) is beside each line for reference; None = not read."""
    previous = previously_drawn(draws, int(draw.number or 0), lines=budget_lines or [])
    asked = {x["lineId"]: x for x in draw.lines or [] if isinstance(x, dict) and x.get("lineId")}
    posted = actual_by_code(actual)
    rows = []

    def row(lid, code, label, budget):
        this = round(float((asked.get(lid) or {}).get("amount") or 0), 2)
        prev = round(previous.get(lid, 0.0), 2)
        to_date = round(prev + this, 2)
        return {"lineId": lid, "code": code, "label": label, "budget": budget, "previous": prev, "amount": this, "toDate": to_date,
                "left": round(budget - to_date, 2) if budget is not None else None,
                "over": round(max(0.0, to_date - budget), 2) if budget is not None else 0.0,
                "actual": (posted.get(code, 0.0) if code else None) if posted is not None else None}

    live = set()
    for b in budget_lines or []:
        live.add(b.id)
        rows.append(row(b.id, (b.cost_code or "").strip(), b.label or b.cost_code or "", round(float(b.amount or 0), 2)))
    for lid, x in asked.items():
        if lid not in live:
            rows.append({**row(lid, x.get("code") or "", x.get("label") or "", None), "gone": True})
    named = {x["lineId"]: x for d in draws or [] for x in d.lines or [] if isinstance(x, dict) and x.get("lineId")}
    for lid, amount in previous.items():
        if amount and lid not in live and lid not in asked:
            x = named.get(lid) or {}
            rows.append({**row(lid, x.get("code") or "", x.get("label") or "", None), "gone": True})
    budget = round(sum(r["budget"] or 0 for r in rows), 2)
    to_date = round(sum(r["toDate"] for r in rows), 2)
    return {"rows": rows,
            "totals": {"budget": budget, "previous": round(sum(r["previous"] for r in rows), 2),
                       "amount": round(sum(r["amount"] for r in rows), 2), "toDate": to_date, "left": round(budget - to_date, 2),
                       "over": sum(1 for r in rows if r["over"] > 0)}}


def row_of(draw) -> dict:
    """A draw on the job's list."""
    return {"id": draw.id, "number": int(draw.number or 0), "throughOn": draw.through_on or "", "status": draw.status or "draft",
            "statusLabel": STATUS_LABEL.get(draw.status or "draft", "Draft"), "amount": amount_of(draw), "lender": draw.lender or "",
            "submittedAt": draw.submitted_at or "", "fundedOn": draw.funded_on or "",
            "fundedAmount": round(float(draw.funded_amount), 2) if draw.funded_amount is not None else None, "notes": draw.notes or ""}


def summary(draws, budget_total: float) -> dict:
    """{drawn, funded, left}: what the counted draws asked for, what was
    funded, and what is left of the budget to draw - worked out."""
    drawn = round(sum(amount_of(d) for d in draws or [] if (d.status or "") in COUNTED), 2)
    funded = round(sum(float(d.funded_amount or 0) for d in draws or [] if (d.status or "") == "funded"), 2)
    return {"drawn": drawn, "funded": funded, "left": round(float(budget_total or 0) - drawn, 2)}
