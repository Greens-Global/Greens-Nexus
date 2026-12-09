"""Underwriting: twelve months from OUR OWN books (Neil, 12/09/2026:
"Trailing twelve months read is OK also") - the rules, pure functions only.

A deal about one of our own properties may bring in what its Intacct entity
actually earned and spent over the last twelve FULL months, as a package
reading (underwriting_reading.py) with source `books`. Like every reading it
is a DRAFT: it changes no deal, model or market study until a person goes
through it on the Received tab.

  * The window is the twelve whole calendar months that ended before today -
    never a month still running.
  * Income is the revenue accounts. Operating expenses are the cost and
    expense accounts WITHOUT depreciation, amortization, interest and income
    tax, and without the "other expense" section: those sit below net
    operating income, so they are named in a note and left out of the lines.
  * Every line is one ledger account with its number, and its source says the
    entity, the dates and the account, so a person can open the same figure in
    Accounting > Reports.
  * A month with no revenue posted is called out - the books for it may not
    be closed.
  * Nothing is estimated and nothing is annualized: a property with fewer
    than twelve months on the books shows what posted, and says so.

The route (routers/underwriting_books.py) decides WHO may pull it - the
Underwriting grant, the Accounting grant and the entity in the caller's
entity access - and reads the ledger through the accounting proxy.
"""
from __future__ import annotations

import re
from datetime import date, timedelta

OPERATING = ("cogs", "expense")
BELOW = ("other_expense",)
# Expense accounts that sit below net operating income whatever section they are kept in.
_BELOW_RE = re.compile(r"depreciat|amorti[sz]|\binterest\b|income\s+tax", re.I)
LINE_MAX = {"income": 80, "expenses": 120}          # underwriting_reading.LIMITS


def window(today: date) -> tuple[date, date]:
    """(first day, last day) of the twelve whole months that ended before `today`."""
    end = today.replace(day=1) - timedelta(days=1)
    year, month = end.year, end.month - 11
    if month < 1:
        year, month = year - 1, month + 12
    return date(year, month, 1), end


def months(start: date, end: date) -> list[str]:
    out, y, m = [], start.year, start.month
    while (y, m) <= (end.year, end.month):
        out.append(f"{y:04d}-{m:02d}")
        y, m = (y + 1, 1) if m == 12 else (y, m + 1)
    return out


def us(day: date) -> str:
    return day.strftime("%m/%d/%Y")


def _month_word(key: str) -> str:
    return date(int(key[:4]), int(key[5:7]), 1).strftime("%B %Y")


def dollars(v: float) -> str:
    n = round(float(v or 0))
    return f"-${-n:,}" if n < 0 else f"${n:,}"


def _many(n: int, one: str) -> str:
    return f"{n} {one}" if n == 1 else f"{n} {one}s"


def _fit(lines: list, cap: int, source: str) -> list:
    """At most `cap` lines: the smallest are added up into one, so the total still holds."""
    if len(lines) <= cap:
        return lines
    by_size = sorted(lines, key=lambda r: -abs(r["amount"]))
    keep, rest = by_size[:cap - 1], by_size[cap - 1:]
    keep.sort(key=lambda r: r["label"])
    keep.append({"label": f"Other Accounts ({len(rest)})", "amount": round(sum(r["amount"] for r in rest), 2),
                 "source": source})
    return keep


def reading(entity: str, entity_name: str, rows: list, start: date, end: date) -> dict:
    """The package reading for one entity's ledger rows, by month and account
    (`/reports/buckets?by=month`: account_no, title, section, bucket, debit, credit).
    Empty lists when nothing posted - the caller refuses that."""
    span = f"{us(start)} to {us(end)}"
    who = f"{entity} {entity_name}".strip()
    src = f"Intacct {entity}, {span}"
    keys = set(months(start, end))
    income: dict = {}
    spend: dict = {}
    below: dict = {}
    by_month = {k: 0.0 for k in keys}
    titles: dict = {}
    for r in rows or []:
        month = str(r.get("bucket") or "")[:7]
        if month not in keys:
            continue
        no = str(r.get("account_no") or "").strip()
        sec = str(r.get("section") or "").lower()
        if not no:
            continue
        title = " ".join(str(r.get("title") or "").split())
        titles[no] = title
        net = float(r.get("credit") or 0) - float(r.get("debit") or 0)
        if sec == "revenue":
            income[no] = income.get(no, 0.0) + net
            by_month[month] += net
        elif sec in BELOW or (sec in OPERATING and _BELOW_RE.search(title)):
            below[no] = below.get(no, 0.0) - net
        elif sec in OPERATING:
            spend[no] = spend.get(no, 0.0) - net

    def lines(book: dict) -> list:
        return [{"label": f"{no} {titles.get(no, '')}".strip()[:120], "amount": round(amt, 2),
                 "source": f"{src}, account {no}"[:160]}
                for no, amt in sorted(book.items()) if abs(amt) >= 0.005]

    inc, exp, low = lines(income), lines(spend), lines(below)
    revenue = round(sum(r["amount"] for r in inc), 2)
    expenses = round(sum(r["amount"] for r in exp), 2)
    facts = []
    if inc and revenue > 0:
        facts.append({"key": "t12Revenue", "value": revenue, "source": src,
                      "quote": f"The revenue accounts added up, {span}"})
    if exp and expenses > 0:
        facts.append({"key": "t12Expenses", "value": expenses, "source": src,
                      "quote": "The cost and expense accounts added up, without depreciation, amortization, "
                               "interest and income tax"})
    notes = [{"text": f"These are our own books for {who}, {span} - not a seller's figures.", "source": src}]
    quiet = sorted(k for k in keys if abs(by_month[k]) < 0.005)
    if inc and quiet:
        if len(quiet) <= 3:
            said = ", ".join(_month_word(k) for k in quiet)
            notes.append({"text": f"No revenue is posted for {said}. The books for "
                                  f"{'that month' if len(quiet) == 1 else 'those months'} may not be closed, or the "
                                  "property was not ours yet.", "source": src})
        else:
            notes.append({"text": f"Revenue is posted in {12 - len(quiet)} of the 12 months. These figures are what "
                                  "posted - nothing was annualized.", "source": src})
    if low:
        total = sum(r["amount"] for r in low)
        notes.append({"text": f"Left out of operating expenses: {dollars(total)} over {_many(len(low), 'account')} "
                              "below net operating income (depreciation, amortization, interest, income tax and "
                              "other expenses).", "source": src})
    if not inc and not exp:
        summary = ""
    else:
        summary = (f"Twelve months from our own books for {who}, {span}: revenue {dollars(revenue)} over "
                   f"{_many(len(inc), 'account')}, operating expenses {dollars(expenses)} over "
                   f"{_many(len(exp), 'account')}.")
    return {"summary": summary[:600], "files": [], "facts": facts, "units": [],
            "income": _fit(inc, LINE_MAX["income"], src), "expenses": _fit(exp, LINE_MAX["expenses"], src),
            "competitors": [], "notes": notes if (inc or exp) else []}
