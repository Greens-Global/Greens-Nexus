"""Accounting -> Reporting -> MRE, Expense Roll (Oct 6: Neil
listed MRE as pending; Charmi wants it under Reporting next to MRI).

The expense-side mirror of MRI's Leasing. A RECURRING EXPENSE is one vendor
(an Intacct vendor) that one entity pays from the same expense account(s) on
a schedule - monthly, quarterly or annually - with the amount expected each
time: utilities, insurance, payroll services, software, rent paid, other.
Debt service is left out on purpose: Loans & Financing covers it.

What was PAID is never keyed: it is what posted to the line's expense
accounts for that vendor in that month (debit - credit), read from the ledger
through the accounting app's internal API - one buckets by=month read per
(entity, vendor), every one through `_limit`. The grid compares it with what
the line expects that month: paid / short / over / missed / upcoming, and a
Balance (expected - paid, to date).

"+ Add -> From the Ledger" proposes the lines: for every ACTIVE leaf entity
the caller may read (historical (H) entities are left out - the same rule as
the Reports Entities picker, reportModel.isHistoricalEntity - and a parent
rolls its children up, so only leaves are read), the expense accounts on its
P&L (never interest / loan / mortgage / principal, never depreciation), the
vendors who posted to them in the last twelve months, and the month-by-month
amounts. A vendor qualifies when at least N months (default 3) posted within
10% of the expected amount; expected = the most common amount of the last
three posted months, a tie going to the latest (MRI's rent heuristic). The
scan is a background job (accounting_loans.scan_job), polled with progress,
like the leases scan; every ledger read in it is async HTTP pushed to a
thread by accounting._acct_get, and the database reads run in
asyncio.to_thread.

Access: the Accounting grant (viewer reads, editor changes, full deletes); a
person limited to certain entities reads and edits only the lines of those.
"""
import asyncio
import re
import uuid
from collections import Counter, defaultdict
from datetime import date, datetime, timezone
from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel

import company_time
import models
import recurring_coverage
from auth import require_module_grant
from database import SessionLocal
from routers import accounting, accounting_partners, acct_scan
from routers.accounting import _csv, _limit, entity_scope
from routers.accounting_loans import ScanJob, _entities, _sem, forget_jobs, gather_tolerant, leaf_entities, month_bounds, scan_job, scan_result, shift_month

router = APIRouter(prefix="/accounting/mre", tags=["Accounting"], dependencies=[Depends(require_module_grant("accounting", "viewer"))])
_edit = require_module_grant("accounting", "editor")
_full = require_module_grant("accounting", "full")

_ISO = re.compile(r"^\d{4}-\d{2}-\d{2}$")
# Oct 14 (Neil): Semi-Annual, and Custom "with a fillable period" - every N
# months (frequency_months), counted from the start month like the others.
FREQUENCIES = {"monthly": 1, "quarterly": 3, "semi_annual": 6, "annual": 12, "custom": 0}
CUSTOM_MAX_MONTHS = 60
# Oct 14 (Charmi, Neil): Mortgage, Dues & Subscriptions, Property Tax,
# Advertising, Auto Registration, State Tax. Appended; "other" stays last.
CATEGORIES = ("utilities", "insurance", "payroll_services", "software", "rent_paid", "mortgage", "dues_subscriptions",
              "property_tax", "advertising", "auto_registration", "state_tax", "other")
# Variance (Charmi, 10/14: "Variance should be %, in increments of 5%"): a
# paid month within this % of expected counts as Paid.
VARIANCES = tuple(range(0, 55, 5))
_COSTS = ("cogs", "expense", "other_expense")
# Debt service is Loans & Financing's; depreciation and amortization are
# journal entries, never a vendor's bill.
_NOT_MRE = re.compile(r"interest|\bloans?\b|mortgage|principal|notes? payable|debt service|depreciation|amorti[sz]ation")
_POSTED = 0.5         # dollars: below this a month did not post
_STABLE = 0.10        # a month within 10% of the expected amount counts as "the same amount"
DEFAULT_MIN = 3

_CATEGORY_WORDS = [
    ("utilities", re.compile(r"utilit|electric|\bgas\b|water|sewer|trash|waste|power|energy|internet|telephone|\bphone|telecom|cable|sdg&e|edison|pg&e")),
    ("insurance", re.compile(r"insur")),
    ("payroll_services", re.compile(r"payroll|\badp\b|paychex|gusto|paylocity|\bpeo\b")),
    ("dues_subscriptions", re.compile(r"\bdues\b|membership")),
    ("property_tax", re.compile(r"property tax|county tax|tax collector|assessor")),
    ("state_tax", re.compile(r"state tax|franchise tax|secretary of state|department of revenue|\bftb\b")),
    ("auto_registration", re.compile(r"\bdmv\b|vehicle reg|auto reg|motor vehicle")),
    ("advertising", re.compile(r"advertis|marketing|\byelp\b|apartments\.com|zillow")),
    ("software", re.compile(r"software|subscription|saas|licen[cs]e|microsoft|google|adobe|intuit|quickbooks|amazon web|\baws\b|cloud|zoom|slack|dues and sub")),
    ("rent_paid", re.compile(r"\brent\b|\blease\b|leasing|occupancy")),
]


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _r2(v) -> float:
    return round(float(v or 0) + 0.0, 2)


# ── The arithmetic (pure) ────────────────────────────────────────────────────
def is_historical(e: dict) -> bool:
    """A historical entity: "(H)" in its name or an H before its number
    (H12001) - the frontend's isHistoricalEntity, kept in step."""
    return bool(re.search(r"\(\s*H\s*\)", e.get("name") or "", re.I) or re.match(r"^H\d", e.get("code") or "", re.I))


def active_leaves(entities: list[dict]) -> tuple[list[dict], int]:
    """(the active leaf entities, how many parents were left out)."""
    return leaf_entities([e for e in entities if not is_historical(e)])


def expense_accounts(pnl_accounts: list[dict]) -> list[dict]:
    """The P&L accounts a recurring bill posts to: cost of sales and expense
    accounts, never debt service or depreciation."""
    return [a for a in pnl_accounts if a.get("section") in _COSTS and not _NOT_MRE.search((a.get("title") or "").lower())]


def guess_category(titles: list[str], vendor_name: str) -> str:
    text = " ".join([*(titles or []), vendor_name or ""]).lower()
    for key, rx in _CATEGORY_WORDS:
        if rx.search(text):
            return key
    return "other"


def typical_amount(monthly: dict[str, float]) -> Optional[float]:
    """The most common amount of the last three posted months; a tie goes to
    the latest month (MRI's rent heuristic: a price that just went up is the
    price now)."""
    posted = sorted((m, _r2(v)) for m, v in monthly.items() if v > _POSTED)
    if not posted:
        return None
    last = posted[-3:]
    counts = Counter(v for _m, v in last)
    best = max(counts.values())
    for _m, v in reversed(last):
        if counts[v] == best:
            return v
    return last[-1][1]


def stable_months(monthly: dict[str, float], expected: Optional[float]) -> int:
    """How many posted months were within 10% of the expected amount."""
    if not expected:
        return 0
    return sum(1 for v in monthly.values() if v > _POSTED and abs(v - expected) <= _STABLE * expected)


def _month_index(m: str) -> int:
    return int(m[:4]) * 12 + int(m[5:7]) - 1


def guess_frequency(posted: list[str]) -> str:
    """Monthly when the posted months sit about a month apart, quarterly when
    about three; one posting a year is annual."""
    if len(posted) < 2:
        return "annual"
    idx = sorted(_month_index(m) for m in posted)
    gaps = sorted(b - a for a, b in zip(idx, idx[1:]))
    mid = gaps[len(gaps) // 2]
    if mid <= 1:
        return "monthly"
    if mid <= 4:
        return "quarterly"
    return "annual"


def propose(entity: dict, accounts: list[dict], by_vendor: dict[str, dict[str, dict[str, float]]], names: dict[str, str], min_count: int = DEFAULT_MIN) -> list[dict]:
    """One proposal per vendor that posted at least `min_count` months at a
    stable amount. `by_vendor` is {vendor: {'YYYY-MM': {gl: amount}}}."""
    titles = {a["account_no"]: a["title"] for a in accounts}
    out = []
    for vendor, months in by_vendor.items():
        monthly = {m: _r2(sum(cell.values())) for m, cell in months.items()}
        posted = sorted(m for m, v in monthly.items() if v > _POSTED)
        if not posted:
            continue
        expected = typical_amount(monthly)
        stable = stable_months(monthly, expected)
        if stable < max(1, min_count):
            continue
        used = sorted({gl for cell in months.values() for gl, v in cell.items() if abs(v) > _POSTED and gl in titles})
        name = names.get(vendor) or vendor
        out.append({
            "entityCode": entity["code"], "entityName": entity.get("name") or entity["code"], "vendorId": vendor, "vendorName": name,
            "expenseAccounts": used, "accountTitles": [titles[g] for g in used],
            "expectedAmount": expected, "frequency": guess_frequency(posted), "category": guess_category([titles[g] for g in used], name),
            "firstMonth": posted[0], "lastMonth": posted[-1], "postedMonths": len(posted), "stableMonths": stable,
            "paid12": _r2(sum(v for v in monthly.values() if v > _POSTED)),
            "monthly": [{"month": m, "amount": monthly[m]} for m in sorted(monthly)],
        })
    return sorted(out, key=lambda p: (p["entityName"], p["vendorName"]))


def step_months(line: dict) -> int:
    """How many months apart the line falls due: 1 monthly, 3 quarterly, 6
    semi-annual, 12 annual, N for Custom (every N months; a Custom line with
    no period reads as monthly)."""
    freq = line.get("frequency") or "monthly"
    if freq == "custom":
        try:
            n = int(line.get("frequencyMonths") or 0)
        except (TypeError, ValueError):
            n = 0
        return n if 1 <= n <= CUSTOM_MAX_MONTHS else 1
    return FREQUENCIES.get(freq) or 1


def in_force(line: dict, year: int, month: int) -> bool:
    """Whether the line runs in this calendar month: inside its start / end
    (an ended line with no end date runs in none)."""
    start, end = line.get("startDate") or "", line.get("endDate") or ""
    key = f"{year}-{month:02d}"
    if start and key < start[:7]:
        return False
    if end and key > end[:7]:
        return False
    return not (line.get("status") == "ended" and not end)


def clean_changes(raw) -> list[dict]:
    """A line's amount changes as kept: each {"from": "YYYY-MM-DD", "amount":
    float} or {"from": ..., "tenantPays": True}, oldest first, one per date
    (the last one typed for a date wins), at most 60."""
    by_day: dict[str, dict] = {}
    for c in raw if isinstance(raw, list) else []:
        if not isinstance(c, dict) or not _ISO.match(str(c.get("from") or "")):
            continue
        day = str(c["from"])[:10]
        if c.get("tenantPays"):
            by_day[day] = {"from": day, "tenantPays": True}
            continue
        try:
            amount = float(c.get("amount"))
        except (TypeError, ValueError):
            continue
        if amount < 0 or amount != amount:
            continue
        by_day[day] = {"from": day, "amount": _r2(amount)}
    return [by_day[d] for d in sorted(by_day)][:60]


def amount_in(line: dict, year: int, month: int) -> tuple[float, bool]:
    """What the line expects in a month, and whether the tenant pays it then
    (Charmi, 11/18/2026). THE one place a month's amount is worked out: the
    line's Expected Amount until its first change, then the latest change
    dated in or before the month (a change applies to its whole month)."""
    amount, tenant = _r2(line.get("expectedAmount") or 0), False
    key = f"{year}-{month:02d}"
    for c in line.get("amountChanges") or []:
        if (c.get("from") or "")[:7] <= key:
            if c.get("tenantPays"):
                tenant = True
            else:
                amount, tenant = _r2(c.get("amount") or 0), False
    return amount, tenant


def tenant_pays(line: dict, year: int, month: int) -> bool:
    return amount_in(line, year, month)[1]


def due_in_month(line: dict, year: int, month: int) -> bool:
    """Whether the line falls due in this calendar month: inside its start /
    end, on its frequency counted from the start month, and not a month the
    tenant pays it (11/18/2026)."""
    if not in_force(line, year, month) or tenant_pays(line, year, month):
        return False
    start = line.get("startDate") or ""
    step = step_months(line)
    if step == 1 or not start:
        return True
    return (_month_index(f"{year}-{month:02d}") - _month_index(start[:7])) % step == 0


# 10/27 (Charmi: "If the charge is annual, then it should not say Missed on
# any of the months as long as there is a one time charge between Jan and
# Dec"): an Annual line is settled by one charge anywhere in the calendar
# year, a Semi-Annual one by a charge anywhere in each half (Jan - Jun, Jul -
# Dec), a Quarterly one anywhere in each calendar quarter. Custom (every N
# months) keeps its due months.
PERIODIC = ("quarterly", "semi_annual", "annual")


def periodic(line: dict) -> bool:
    return (line.get("frequency") or "monthly") in PERIODIC


def period_cells(line: dict, paid: list[float], year: int, this_month: str) -> list[dict]:
    """Month by month (12 cells: due, expected, status, period) for a
    quarterly / semi-annual / annual line, from what was paid each month.

    In each calendar period the line runs in:
      - something paid: the period's amount is expected once, in the first
        month paid; every month paid reads the period's Paid / Short / Over
        (Short only once the period is over - until then Upcoming), the rest
        nothing (a dash).
      - nothing paid: the month it falls due (its frequency counted from the
        start month - there is exactly one in each period) reads Upcoming
        with the amount until the period is over, then Missed.
    A period whose due month is outside the line's start / end expects
    nothing, as before."""
    step = step_months(line)
    variance = line.get("variancePct") or 0
    out: list[dict] = []
    for first in range(1, 13, step):
        block = list(range(first, min(first + step, 13)))
        span = {"from": f"{year}-{block[0]:02d}", "to": f"{year}-{block[-1]:02d}"}
        live = [m for m in block if in_force(line, year, m) and not tenant_pays(line, year, m)]
        anchor = next((m for m in live if due_in_month(line, year, m)), None)
        hits = [m for m in live if paid[m - 1] > _POSTED] if anchor else []
        amount = amount_in(line, year, hits[0] if hits else (anchor or first))[0]
        got = _r2(sum(paid[m - 1] for m in live))
        ended = bool(live) and f"{year}-{live[-1]:02d}" < this_month
        if hits:
            st = month_status(True, amount, got, f"{year}-{live[-1]:02d}", this_month, variance)
        else:
            st = "missed" if ended else "upcoming"
        for m in block:
            if anchor is None or m not in live:
                cell = {"due": False, "expected": 0.0, "status": "over" if paid[m - 1] > _POSTED else "none"}
            elif hits:
                carrier = m == hits[0]
                cell = {"due": carrier, "expected": amount if carrier else 0.0, "status": st if m in hits else "none"}
            else:
                cell = {"due": m == anchor, "expected": amount if m == anchor else 0.0, "status": st if m == anchor else "none"}
            if anchor is not None and m in live:
                cell["period"] = {**span, "expected": amount, "paid": got}
            out.append(cell)
    return out


# ── Covered periods (Neil, 12/02/2026) ───────────────────────────────────────
# "It should highlight the whole year that applies to that payment so it doesn't
# look like payments are getting missed. It should show what period it covers.
# For example if a payment is made in May it would expire the following year."
# A line that is not monthly (quarterly, semi-annual, annual, every N months) is
# COVERED for its own length from the month a payment posts: an annual bill
# paid in May 2026 covers May 2026 to Apr 2027, and those months read Covered
# instead of an empty row. The rule, validated against production's periodic
# lines before it was built:
#   - A posting of at least half the line's amount is the period's payment
#     (`_COVER_WHOLE`); anything smaller is an extra and starts nothing.
#   - A payment in the last third of a covered period is the renewal paid
#     early: the next period starts where the current one ends, never on top.
#   - What posted before January counts, so `get_grid` reads back two of the
#     line's own lengths (`cover_back`).
#   - The next payment is due the month after the cover ends.
# Quarterly, semi-annual and annual lines keep Charmi's calendar judging
# (10/27: one charge anywhere in the period settles it, Missed only after the
# period ends); only WHERE the amount is expected moves, to the first month
# the cover does not reach. An every-N-months line is judged by its covered
# periods. Nothing here changes a stored line or what the ledger posted.
_COVER_WHOLE = 0.5
COVER_BACK_MAX = 60       # months read back before January, at most


def _month_key(i: int) -> str:
    return f"{i // 12}-{i % 12 + 1:02d}"


def covers(line: dict) -> bool:
    """Whether the line has covered periods: every frequency but monthly."""
    return step_months(line) >= 2


def cover_back(line: dict) -> int:
    """How many months before January a line's payments are read for its cover:
    two of its own lengths (the payment that covers January, and the one
    before it, which says whether that payment was an early renewal)."""
    return min(COVER_BACK_MAX, 2 * step_months(line)) if covers(line) else 0


def cover_terms(line: dict, paid: dict[str, float]) -> list[dict]:
    """The line's covered periods, oldest first, from {'YYYY-MM': paid}: each
    {"from", "to", "paidIn" (month keys), "paid", "expected", "months" (the
    months whose postings it holds)}. Periods never overlap."""
    n = step_months(line)
    out: list[dict] = []
    for key in sorted(paid):
        amount = _r2(paid[key])
        if amount <= _POSTED:
            continue
        i = _month_index(key)
        expected = amount_in(line, i // 12, i % 12 + 1)[0] or _r2(line.get("expectedAmount") or 0)
        whole = expected > 0 and amount >= _COVER_WHOLE * expected
        holder = next((t for t in out if t["_from"] <= i <= t["_to"]), None)
        if holder is None:
            if whole:
                out.append({"_from": i, "_to": i + n - 1, "paidIn": key, "paid": amount, "expected": expected, "months": [key]})
            continue
        renewed = next((t for t in out if t["_from"] == holder["_to"] + 1), None)
        if renewed is None and whole and i > holder["_to"] - max(1, n // 3):
            out.append({"_from": holder["_to"] + 1, "_to": holder["_to"] + n, "paidIn": key, "paid": amount, "expected": expected, "months": [key]})
            continue
        taker = renewed or holder      # an extra: toward the renewal once there is one, else this period
        taker["paid"] = _r2(taker["paid"] + amount)
        taker["months"].append(key)
    for t in out:
        t["from"], t["to"] = _month_key(t["_from"]), _month_key(t["_to"])
    return out


def covered_now(line: dict, paid: dict[str, float], today: date) -> bool:
    """Whether a covered period reaches this month - such a line is never
    Possibly Ended, however long ago its payment posted (recurring_stale)."""
    this = _month_index(today.isoformat()[:7])
    return covers(line) and any(t["_from"] <= this <= t["_to"] for t in cover_terms(line, paid))


def _cover_out(t: dict) -> dict:
    return {"from": t["from"], "to": t["to"], "paidIn": t["paidIn"], "paid": t["paid"]}


def _gap_due(terms: list[dict], i: int, step: int) -> bool:
    """Whether month index `i`, which no covered period holds, starts a cycle
    of an every-N-months line that falls due. After the last period: every N
    months from the month it ended. Between two periods, or before the first:
    a cycle counted from the period before it (or back from the first one)
    that runs out with nothing paid before the next period starts - a bill
    skipped there reads Missed, and a bill paid a little late (the next period
    starts inside the cycle) is not counted twice."""
    before = [t["_to"] for t in terms if t["_to"] < i]
    after = [t["_from"] for t in terms if t["_from"] > i]
    if before:
        prev = max(before)
        if (i - prev - 1) % step:
            return False
        return not after or i + step - 1 < min(after)
    return bool(after) and (min(after) - i) % step == 0


def apply_cover(line: dict, cells: list[dict], terms: list[dict], year: int, this_month: str) -> Optional[dict]:
    """Writes a line's covered periods onto its twelve cells (in place) and
    returns the row's cover: {"from", "to", "ended"} for the latest period that
    reaches this year, or None.

      - Every N months: judged by the covered periods. The month a period's
        payment posted carries the amount and reads Paid / Short / Over, an
        extra posted inside the period reads the same, and after the last
        cover the line falls due every N months from the month it ended -
        Upcoming, then Missed once that month is over. A whole cycle between
        two periods (or before the first) with nothing paid falls due the
        same way (`_gap_due`). A line with no payment
        on record keeps its due months counted from its start, as before.
      - Quarterly / semi-annual / annual: a due month nothing was paid in,
        that an earlier payment still covers, moves to the first month of its
        calendar period the cover does not reach (none = nothing is expected
        in that period).
      - A month with nothing posted inside a covered period reads 'covered',
        with `cover` naming the period and the payment; the month that paid
        carries `cover` too. Months before the line's Start count (not_over).

    The row's cover is None when it ended and money posted after it: the
    months speak for themselves then."""
    if not terms:
        return None
    first = year * 12
    variance = line.get("variancePct") or 0

    def holder(i: int) -> Optional[dict]:
        return next((t for t in terms if t["_from"] <= i <= t["_to"]), None)

    def open_month(m: int) -> bool:      # in force and not the tenant's: a month the line can fall due in
        return in_force(line, year, m) and not tenant_pays(line, year, m)

    def not_over(m: int) -> bool:
        """A month that may read Covered. The line's END stops it; its START does
        not: people set Start to the month the bill falls due (08/01/2026 for a
        bill paid each August), and last August's payment still covers January
        to July of this year."""
        end = line.get("endDate") or ""
        if (end and f"{year}-{m:02d}" > end[:7]) or (line.get("status") == "ended" and not end):
            return False
        return not tenant_pays(line, year, m)

    if not periodic(line):
        by_month = {k: t for t in terms for k in t["months"]}
        step = step_months(line)
        for k, c in enumerate(cells):
            i = first + k
            t = by_month.get(c["month"])
            c.pop("period", None)
            if t:
                carrier = c["month"] == t["paidIn"]
                c.update(due=carrier, expected=t["expected"] if carrier else 0.0,
                         status=month_status(True, t["expected"], t["paid"], c["month"], this_month, variance))
            elif not holder(i) and _gap_due(terms, i, step) and open_month(k + 1):
                amount = amount_in(line, year, k + 1)[0]      # nothing, or less than half of it, posted: Missed / Short once the month is over
                c.update(due=True, expected=amount, status=month_status(True, amount, c["paid"], c["month"], this_month, variance))
            else:
                c.update(due=False, expected=0.0, status="over" if c["paid"] > _POSTED and not holder(i) else "none")
    else:
        for k, c in enumerate(cells):
            if not (c["due"] and c["paid"] <= _POSTED and c["status"] in ("upcoming", "missed") and holder(first + k)):
                continue
            p = c.get("period")
            lo, hi = (int(p["from"][5:7]) - 1, int(p["to"][5:7]) - 1) if p else (k, 11)
            free = next((j for j in range(lo, hi + 1) if not holder(first + j) and cells[j]["paid"] <= _POSTED and open_month(j + 1)), None)
            moved = {"due": True, "expected": c["expected"], "status": c["status"]}
            c.update(due=False, expected=0.0, status="none")
            if free is not None:
                cells[free].update(moved)
    paid_in = {t["paidIn"]: t for t in terms}
    for k, c in enumerate(cells):
        if c["month"] in paid_in and c["paid"] > _POSTED:
            c["cover"] = _cover_out(paid_in[c["month"]])
            continue
        t = holder(first + k)
        if t and c["status"] == "none" and c["paid"] <= _POSTED and not_over(k + 1):
            c["status"], c["cover"] = "covered", _cover_out(t)
    live = [t for t in terms if t["_to"] >= first]
    if not live:
        return None
    last = live[-1]
    ended = last["to"] < this_month
    if ended and any(c["paid"] > _POSTED and c["month"] > last["to"] for c in cells):
        return None       # money kept posting after it (a bill booked a twelfth a month): the months say it, not a cover
    return {"from": last["from"], "to": last["to"], "ended": ended}


def _tolerance(expected: float, variance_pct: float = 0) -> float:
    """How far from expected a month may post and still read Paid: the line's
    Variance % (at least 1%), never less than 50 cents."""
    return max(0.5, abs(expected) * max(1.0, float(variance_pct or 0)) / 100)


def month_status(due: bool, expected: float, paid: float, key: str, this_month: str, variance_pct: float = 0) -> str:
    """paid | short | over | missed | upcoming | none. A month paid within the
    line's Variance % of expected (at least 1%, at least 50 cents) is Paid."""
    tol = _tolerance(expected, variance_pct)
    if not due:
        return "over" if paid > _POSTED else "none"
    if abs(paid - expected) <= tol:
        return "paid"
    if paid > expected + tol:
        return "over"
    if key >= this_month:
        return "upcoming"     # the month is not over yet (or still ahead)
    return "short" if paid > _POSTED else "missed"


# ── Status accuracy (12/01/2026, Neil: "give it a full pass ... use production
# data") ─────────────────────────────────────────────────────────────────────
# Read against the 2026 ledger, 68 of 238 lines looked wrong on the sheet for
# three reasons that were the sheet's, not the vendor's:
#   1. A bill that posted a month late (or two in one month) read Missed in
#      one month and Over in the other (one $3,800 line: nine Missed months
#      with 98% of the year posted). `apply_credits` is MRI's rule
#      (leasing.apply_credits, Charmi 10/22: "It was paid for 2 months").
#   2. Two lines for the same vendor on the same entity that share an expense
#      account each counted the vendor's whole posting. `shared_paid` gives
#      each line its own part.
#   3. A price that moved left a line Short or Over every month until someone
#      noticed. `amount_drift` says so on the row; a person decides.
# Nothing here changes a stored line, an expected amount or what the ledger
# posted: expected less paid is the same sum either way.
JUDGED = ("paid", "short", "over", "missed", "covered")    # the months counted in Expected / Paid To Date
_OPEN = ("short", "missed")
_CATCH_UP = 0.5       # a month paid at least this share of its amount OVER expected carries a catch-up payment
_SPLIT_MAX = 6        # lines sharing one account past this are split by their amounts, no fitting
_DRIFT_MONTHS = 3     # months in a row at a new amount before the row says so
_DRIFT_SAME = 0.02    # those months sit within 2% (at least a dollar) of each other


def split_amount(amount: float, lines: list[dict], year: int, month: int) -> list[float]:
    """One month's posting to an account that several lines of the same vendor
    and entity share, as each line's part (same order as `lines`; the parts
    add up to `amount`). The lines in force that month take it. When the
    posting fits some of them (their amounts, within their variances) those
    lines are paid and the others get nothing - a bill that did not come is
    still Missed; otherwise it is split by the lines' amounts."""
    if len(lines) == 1:
        return [_r2(amount)]
    live = [k for k, l in enumerate(lines) if in_force(l, year, month) and not tenant_pays(l, year, month)] or list(range(len(lines)))
    want = {k: amount_in(lines[k], year, month)[0] for k in live}
    best: Optional[tuple] = None
    if len(live) <= _SPLIT_MAX:
        for mask in range(1, 1 << len(live)):
            picked = [live[b] for b in range(len(live)) if mask >> b & 1]
            gap = abs(amount - sum(want[k] for k in picked))
            if gap <= sum(_tolerance(want[k], lines[k].get("variancePct") or 0) for k in picked) and (best is None or (gap, -len(picked)) < (best[0], -len(best[1]))):
                best = (gap, picked)
    takers = best[1] if best else live
    total = sum(want[k] for k in takers)
    parts, rest = [0.0] * len(lines), _r2(amount)
    for k in takers[:-1]:
        parts[k] = _r2(amount * (want[k] / total if total else 1 / len(takers)))
        rest = _r2(rest - parts[k])
    parts[takers[-1]] = rest
    return parts


def shared_paid(lines: list[dict], payments: dict, year: int) -> dict[int, list[float]]:
    """{index in `lines`: paid in each of the 12 months} for the lines that
    share an expense account with another line of the same vendor and entity.
    A line that shares nothing is not in it (the grid reads it as before)."""
    by_pair: dict[tuple, list[int]] = defaultdict(list)
    for i, l in enumerate(lines):
        by_pair[(l["entityCode"], l["vendorId"])].append(i)
    out: dict[int, list[float]] = {}
    for pair, idxs in by_pair.items():
        if len(idxs) < 2:
            continue
        owners: dict[str, list[int]] = defaultdict(list)
        for i in idxs:
            for gl in sorted(set(lines[i].get("expenseAccounts") or [])):
                owners[gl].append(i)
        if not any(len(v) > 1 for v in owners.values()):
            continue
        posted = payments.get(pair, {})
        paid = {i: [0.0] * 12 for i in idxs}
        for m in range(1, 13):
            for gl, amount in sorted(posted.get(f"{year}-{m:02d}", {}).items()):
                claim = owners.get(gl)
                if not claim:
                    continue
                for i, part in zip(claim, split_amount(amount, [lines[i] for i in claim], year, m)):
                    paid[i][m - 1] = _r2(paid[i][m - 1] + part)
        out.update(paid)
    return out


def apply_credits(cells: list[dict], variance_pct: float = 0) -> None:
    """A payment that covers more than one month, on a MONTHLY line (the grid
    calls it for no other frequency). A month paid well over its
    amount (`_CATCH_UP`; a month that expected nothing counts whatever it
    posted) carries a catch-up payment: what it posted above expected settles
    the OLDEST open month first (Short or Missed), then the months ahead
    (prepaid). A month settled in full reads 'covered' (`coveredBy` names the
    months whose payment settled it; `covered` is how much); a month only part
    settled keeps its status. A month whose extra all went to other months
    reads Paid (`applied`, `appliedTo`). A price that crept up a few percent
    is not a catch-up payment and never hides a Missed month, and a line whose
    price has moved (amount_drift) is left alone. Each month's
    expected and paid, and so every total and Balance, are untouched."""
    def tol(c: dict) -> float:
        return _tolerance(c["expected"], variance_pct)
    sources = [[c, _r2(c["paid"] - c["expected"])] for c in cells
               if c["status"] == "over" and c["paid"] - c["expected"] > _POSTED and c["paid"] - c["expected"] >= _CATCH_UP * c["expected"]]
    if not sources:
        return
    past = [c for c in cells if c["due"] and c["status"] in _OPEN]
    ahead = [c for c in cells if c["due"] and c["status"] == "upcoming" and c["expected"] - c["paid"] > tol(c)]
    for c in past + ahead:
        need, got, by = _r2(c["expected"] - c["paid"]), 0.0, []
        # A month still ahead is prepaid only by ONE payment that covers it whole (a real
        # double payment), never by extras added up from several months.
        if c["status"] == "upcoming" and not any(src[1] >= need - tol(c) for src in sources):
            continue
        for src in sources:
            if c["status"] == "upcoming" and src[1] < need - tol(c):
                continue
            if need - got <= 0.005:
                break
            if src[1] <= 0.005:
                continue
            t = _r2(min(src[1], need - got))
            src[1] = _r2(src[1] - t)
            got = _r2(got + t)
            by.append(src[0]["month"])
            src[0]["appliedTo"] = [*src[0].get("appliedTo", []), c["month"]]
            src[0]["applied"] = _r2(src[0].get("applied", 0) + t)
        if not got:
            break
        c["covered"], c["coveredBy"] = got, by
        if got >= need - tol(c):
            if c["status"] == "upcoming":
                c["prepaid"] = True
            else:
                c["status"] = "covered"
    for c, left in sources:
        if c["due"] and c.get("applied") and left <= tol(c):
            c["status"] = "paid"


def amount_drift(line: dict, cells: list[dict], this_month: str, variance_pct: float = 0) -> Optional[dict]:
    """{"amount", "from" (YYYY-MM), "months", "expected"} when an active
    monthly line's last three finished months all posted the same amount (2%)
    and every one of them is outside the line's variance - the price moved and
    the line did not. None otherwise (a bill that swings, a late payment, a
    month with nothing posted). The row suggests the change; nothing is saved."""
    if periodic(line) or step_months(line) != 1 or (line.get("status") or "active") != "active":
        return None
    past = [c for c in cells if c["due"] and c["month"] < this_month]
    last = past[-_DRIFT_MONTHS:]
    if len(last) < _DRIFT_MONTHS or any(c["paid"] <= _POSTED for c in last):
        return None
    if any(abs(c["paid"] - c["expected"]) <= _tolerance(c["expected"], variance_pct) for c in last):
        return None
    amounts = [c["paid"] for c in last]

    def same(v: float) -> bool:
        return abs(v - amounts[-1]) <= max(1.0, _DRIFT_SAME * amounts[-1])
    if not all(same(v) for v in amounts):
        return None
    first, months = last[0]["month"], _DRIFT_MONTHS
    for c in reversed(past[:-_DRIFT_MONTHS]):
        if not same(c["paid"]):
            break
        first, months = c["month"], months + 1
    return {"amount": typical_amount({c["month"]: c["paid"] for c in last}), "from": first, "months": months, "expected": last[-1]["expected"]}


def grid(lines: list[dict], payments: dict, year: int, today: date, unread: Optional[set] = None) -> dict:
    """The year, line by line and month by month. `payments` is
    {(entity, vendor): {'YYYY-MM': {gl: debit - credit}}}; `unread` holds the
    (entity, vendor) pairs the ledger could not answer for."""
    unread = unread or set()
    this_month = today.isoformat()[:7]
    rows = []
    totals = [{"month": f"{year}-{m:02d}", "expected": 0.0, "paid": 0.0} for m in range(1, 13)]
    shared = shared_paid(lines, payments, year)
    shared_by_year = {year: shared}

    def paid_months(i: int) -> dict[str, float]:
        """{'YYYY-MM': paid on line i's accounts}, every month the ledger read
        holds for its vendor (the months before January too - cover_terms)."""
        line = lines[i]
        posted, accounts, out = payments.get((line["entityCode"], line["vendorId"]), {}), set(line["expenseAccounts"]), {}
        for key in posted:
            y = int(key[:4])
            if y not in shared_by_year:
                shared_by_year[y] = shared_paid(lines, payments, y)
            part = shared_by_year[y].get(i)
            out[key] = part[int(key[5:7]) - 1] if part else _r2(sum(v for gl, v in posted[key].items() if gl in accounts))
        return out

    for i, line in enumerate(lines):
        pair = (line["entityCode"], line["vendorId"])
        posted = payments.get(pair, {})
        accounts = set(line["expenseAccounts"])
        cells, expected_to_date, paid_to_date, paid_year, missed = [], 0.0, 0.0, 0.0, 0
        paid_by = shared.get(i) or [_r2(sum(v for gl, v in posted.get(f"{year}-{m:02d}", {}).items() if gl in accounts)) for m in range(1, 13)]
        plan = period_cells(line, paid_by, year, this_month) if periodic(line) and pair not in unread else None
        for m in range(1, 13):
            key = f"{year}-{m:02d}"
            paid = paid_by[m - 1]
            extra = {}
            if plan:
                due, expected, status = plan[m - 1]["due"], plan[m - 1]["expected"], plan[m - 1]["status"]
                if "period" in plan[m - 1]:
                    extra["period"] = plan[m - 1]["period"]
            else:
                due = due_in_month(line, year, m)
                expected = amount_in(line, year, m)[0] if due else 0.0
                if pair in unread:
                    status = "upcoming" if key > this_month else ("unknown" if due else "none")
                else:
                    status = month_status(due, expected, paid, key, this_month, line.get("variancePct") or 0)
            if in_force(line, year, m) and tenant_pays(line, year, m):
                extra["tenantPays"] = True      # 11/18/2026: kept on the sheet, never expected, never Missed
            cells.append({"month": key, "due": due, "expected": expected, "paid": paid, "status": status, **extra})
        cover = None
        if covers(line) and pair not in unread:
            cover = apply_cover(line, cells, cover_terms(line, paid_months(i)), year, this_month)
        drift = None
        if not plan and pair not in unread:
            # 12/01/2026: monthly lines only. A quarterly / semi-annual / annual line already
            # settles anywhere in its period, and an every-N-months line is judged by its
            # covered periods (apply_cover, 12/02/2026).
            drift = amount_drift(line, cells, this_month, line.get("variancePct") or 0)
            if step_months(line) == 1 and not drift:      # a price that moved is not a payment for another month
                apply_credits(cells, line.get("variancePct") or 0)
        for m, c in enumerate(cells, start=1):
            paid_year = _r2(paid_year + c["paid"])
            totals[m - 1]["expected"] = _r2(totals[m - 1]["expected"] + c["expected"])
            totals[m - 1]["paid"] = _r2(totals[m - 1]["paid"] + c["paid"])
            if c["status"] in JUDGED:
                expected_to_date = _r2(expected_to_date + c["expected"])
                paid_to_date = _r2(paid_to_date + c["paid"])
            if c["status"] == "missed":
                missed += 1
        rows.append({"line": line, "months": cells, "paidTotal": paid_year, "expectedYear": _r2(sum(c["expected"] for c in cells)),
                     "expectedToDate": expected_to_date, "paidToDate": paid_to_date, "balance": _r2(expected_to_date - paid_to_date),
                     "monthsMissed": missed, "unread": pair in unread, **({"drift": drift} if drift else {}), **({"cover": cover} if cover else {})})
    return {"year": year, "asOf": today.isoformat(), "rows": rows, "totals": totals,
            "summary": {"lines": len([r for r in rows if r["line"]["status"] == "active"]),
                        "expectedToDate": _r2(sum(r["expectedToDate"] for r in rows)),
                        "paidToDate": _r2(sum(r["paidToDate"] for r in rows)),
                        "balance": _r2(sum(r["balance"] for r in rows)),
                        "missed": sum(1 for r in rows if r["monthsMissed"])}}


# ── Shapes and the lines themselves ──────────────────────────────────────────
def _line_out(r: models.RecurringExpense) -> dict:
    return {
        "id": r.id, "entityCode": r.entity_code or "", "entityName": r.entity_name or r.entity_code or "", "vendorId": r.vendor_id or "",
        "vendorName": r.vendor_name or r.vendor_id or "", "expenseAccounts": list(r.expense_accounts) if isinstance(r.expense_accounts, list) else [],
        "category": r.category if r.category in CATEGORIES else "other", "frequency": r.frequency if r.frequency in FREQUENCIES else "monthly",
        "frequencyMonths": int(r.frequency_months or 0), "variancePct": int(r.variance_pct or 0),
        "accountNumber": r.account_number or "", "accountDetails": r.account_details or "", "contactInfo": r.contact_info or "",
        "expectedAmount": _r2(r.expected_amount), "startDate": r.start_date or "", "endDate": r.end_date or "",
        "status": r.status or "active", "notes": r.notes or "", "source": r.source or "manual",
        "updatedBy": r.updated_by or "", "updatedAt": r.updated_at or "",
        "egnyteFolder": getattr(r, "egnyte_folder", "") or "", "egnyteUrl": _egnyte_url(getattr(r, "egnyte_folder", "") or ""),
        "amountChanges": clean_changes(getattr(r, "amount_changes", None)),
        "possiblyEnded": ({"since": r.stale_since, "lastPaid": r.stale_last_paid or "", "taskId": r.stale_task_id or ""}
                          if getattr(r, "stale_since", "") else None),
    }


def _egnyte_url(path: str) -> Optional[str]:
    from routers.accounting_loans import _egnyte_web
    return _egnyte_web(path)


class LineBody(BaseModel):
    entityCode: str
    entityName: Optional[str] = ""
    vendorId: str
    vendorName: Optional[str] = ""
    expenseAccounts: list[str]
    category: Optional[str] = "other"
    frequency: Optional[str] = "monthly"
    expectedAmount: float = 0
    startDate: Optional[str] = ""
    endDate: Optional[str] = ""
    status: Optional[str] = "active"
    notes: Optional[str] = ""
    frequencyMonths: Optional[int] = 0
    variancePct: Optional[int] = 0
    accountNumber: Optional[str] = ""
    accountDetails: Optional[str] = ""
    contactInfo: Optional[str] = ""
    # Oct 22 (Neil): the vendor's Egnyte folder. None (an older screen) keeps what is saved.
    egnyteFolder: Optional[str] = None
    # 11/18/2026 (Charmi): amount changes and Paid by Tenant months. None (an older screen) keeps what is saved.
    amountChanges: Optional[list[dict[str, Any]]] = None


def _clean(body: LineBody) -> dict:
    entity = (body.entityCode or "").strip()
    vendor = (body.vendorId or "").strip()
    if not entity:
        raise HTTPException(status_code=400, detail="Pick the entity that pays it.")
    if not vendor:
        raise HTTPException(status_code=400, detail="Pick the vendor.")
    accounts = list(dict.fromkeys(str(a).strip() for a in (body.expenseAccounts or []) if str(a).strip()))[:10]
    if not accounts:
        raise HTTPException(status_code=400, detail="Name at least one expense account (GL code).")
    if body.frequency not in FREQUENCIES:
        raise HTTPException(status_code=400, detail="Frequency is monthly, quarterly, semi-annual, annual or custom.")
    months = int(body.frequencyMonths or 0)
    if body.frequency == "custom" and not 1 <= months <= CUSTOM_MAX_MONTHS:
        raise HTTPException(status_code=400, detail=f"A custom frequency needs its period: every 1 to {CUSTOM_MAX_MONTHS} months.")
    variance = int(body.variancePct or 0)
    if variance not in VARIANCES:
        raise HTTPException(status_code=400, detail="Variance is 0% to 50% in steps of 5%.")
    if body.category not in CATEGORIES:
        raise HTTPException(status_code=400, detail="Pick a category.")
    if (body.expectedAmount or 0) < 0:
        raise HTTPException(status_code=400, detail="The expected amount cannot be negative.")
    for label, v in (("Start", body.startDate), ("End", body.endDate)):
        if v and not _ISO.match(v):
            raise HTTPException(status_code=400, detail=f"{label} must be a date (YYYY-MM-DD).")
    if body.startDate and body.endDate and body.endDate < body.startDate:
        raise HTTPException(status_code=400, detail="It ends before it starts.")
    return {
        "entity_code": entity[:40], "entity_name": (body.entityName or "").strip()[:200], "vendor_id": vendor[:60], "vendor_name": (body.vendorName or "").strip()[:200],
        "expense_accounts": accounts, "category": body.category, "frequency": body.frequency, "expected_amount": float(body.expectedAmount or 0),
        "start_date": body.startDate or "", "end_date": body.endDate or "", "status": body.status if body.status in ("active", "ended") else "active",
        "notes": (body.notes or "")[:1000],
        "frequency_months": months if body.frequency == "custom" else 0, "variance_pct": variance,
        "account_number": (body.accountNumber or "").strip()[:100], "account_details": (body.accountDetails or "").strip()[:1000],
        "contact_info": (body.contactInfo or "").strip()[:1000],
        **({} if body.egnyteFolder is None else {"egnyte_folder": _folder(body.egnyteFolder)}),
        **({} if body.amountChanges is None else {"amount_changes": clean_changes(body.amountChanges)}),
    }


def _folder(value: str) -> str:
    from routers.accounting_loans import egnyte_folder
    return egnyte_folder(value)


def _load_all() -> list[dict]:
    db = SessionLocal()
    try:
        rows = db.query(models.RecurringExpense).order_by(models.RecurringExpense.vendor_name, models.RecurringExpense.entity_code).all()
        return [_line_out(r) for r in rows]
    finally:
        db.close()


async def _reach(scope: dict) -> Optional[set]:
    """Entity codes the caller may read, or None when they are not limited."""
    if scope["allowed"] is None:
        return None
    return await accounting._with_children(scope["allowed"]) if scope["allowed"] else set()


async def _must_reach(scope: dict, entity_code: str) -> None:
    reach = await _reach(scope)
    if reach is not None and (entity_code or "") not in reach:
        raise HTTPException(status_code=403, detail="Your accounting access does not include that entity.")


async def _picked(scope: dict, entities: Optional[str]) -> Optional[set]:
    """The entity codes asked for, with their sub-entities - None for all.
    Checked against the caller's limit first (403 outside it)."""
    codes = _csv(entities)
    if not codes:
        return None
    await _limit(scope, None, ",".join(codes))
    return await accounting._with_children(set(codes))


# ── Ledger reads (every one through _limit) ──────────────────────────────────
async def _buckets(scope: dict, entity: str, by: str, from_: str, to: str, vendor: Optional[str] = None) -> dict:
    location, _ = await _limit(scope, entity, None)
    async with _sem():
        return await accounting._acct_get("/api/internal/reports/buckets", {"from": from_, "to": to, "by": by, "location": location, "vendor": vendor})


async def _pnl_accounts(scope: dict, entity: str, from_: str, to: str) -> list[dict]:
    location, _ = await _limit(scope, entity, None)
    async with _sem():
        data = await accounting._acct_get("/api/internal/reports/pnl", {"from": from_, "to": to, "location": location})
    out = []
    for s in data.get("sections") or []:
        for a in s.get("accounts") or []:
            if a.get("account_no"):
                out.append({"section": s.get("key") or "", "account_no": str(a["account_no"]), "title": a.get("title") or ""})
    return out


def _spent(r: dict) -> float:
    return _r2(r.get("debit")) - _r2(r.get("credit"))


async def _vendor_months(scope: dict, entity: str, vendor: str, from_: str, to: str, codes: Optional[set] = None) -> dict[str, dict[str, float]]:
    """{'YYYY-MM': {gl: debit - credit}} for one vendor on one entity."""
    data = await _buckets(scope, entity, "month", from_, to, vendor)
    out: dict[str, dict[str, float]] = defaultdict(lambda: defaultdict(float))
    for r in data.get("rows") or []:
        gl = str(r.get("account_no") or "")
        if r.get("bucket") and gl and (codes is None or gl in codes):
            out[str(r["bucket"])[:7]][gl] = _r2(out[str(r["bucket"])[:7]][gl] + _spent(r))
    return {m: dict(c) for m, c in out.items()}


def _window() -> tuple[str, str, list[str]]:
    this = company_time.today().isoformat()[:7]
    months = [shift_month(this, back) for back in range(11, -1, -1)]
    return month_bounds(months[0])[0], month_bounds(this)[1], months


async def _scan_entity(scope: dict, e: dict, min_count: int) -> dict:
    from_, to, months = _window()
    accounts = expense_accounts(await _pnl_accounts(scope, e["code"], from_, to))
    if not accounts:
        return {"entity": e, "accounts": 0, "proposals": []}
    codes = {a["account_no"] for a in accounts}
    data = await _buckets(scope, e["code"], "vendor", from_, to)
    labels = data.get("labels") or {}
    totals: dict[str, float] = defaultdict(float)
    for r in data.get("rows") or []:
        if r.get("bucket") and str(r.get("account_no")) in codes:
            totals[str(r["bucket"])] += _spent(r)
    vendors = sorted(v for v, t in totals.items() if t > _POSTED)
    by_vendor: dict[str, dict[str, dict[str, float]]] = {}
    if len(vendors) > len(months):
        # Many vendors: one by=vendor read per month (12) costs less than one
        # by=month read per vendor - the accounting app answers about two
        # reads a second whatever the parallelism, so reads are the scan's time.
        wanted = set(vendors)
        parts = await asyncio.gather(*[_buckets(scope, e["code"], "vendor", *month_bounds(m)) for m in months])
        for m, part in zip(months, parts):
            for r in part.get("rows") or []:
                v, gl = str(r.get("bucket") or ""), str(r.get("account_no") or "")
                if v in wanted and gl in codes:
                    cell = by_vendor.setdefault(v, {}).setdefault(m, {})
                    cell[gl] = _r2(cell.get(gl, 0) + _spent(r))
    else:
        parts = await asyncio.gather(*[_vendor_months(scope, e["code"], v, from_, to, codes) for v in vendors])
        by_vendor = dict(zip(vendors, parts))
    names = {v: str(labels.get(v) or "") for v in vendors}
    return {"entity": e, "accounts": len(accounts), "proposals": propose(e, accounts, by_vendor, names, min_count)}


def _scan_key(scope: dict, min_count: int, picked: Optional[set]) -> tuple:
    from_, to, _ = _window()
    return (scope["user"]["email"], "mre", from_, to, min_count, tuple(sorted(picked)) if picked else ())


_AGG_CHUNK = 200   # the op answers twelve months of every entity in about 1.2 s


def parts_from_aggregate(rows: list[dict], entities: list[dict], min_count: int) -> list[dict]:
    """The aggregate op's rows (party = vendor) as scan parts: per entity, the
    expense accounts posted to and one proposal per stable vendor."""
    by_code = {e["code"]: e for e in entities}
    accts: dict[str, dict[str, dict]] = defaultdict(dict)
    by_vendor: dict[str, dict[str, dict[str, dict[str, float]]]] = defaultdict(lambda: defaultdict(lambda: defaultdict(lambda: defaultdict(float))))
    names: dict[str, dict[str, str]] = defaultdict(dict)
    for r in rows:
        ent, gl, vendor = str(r.get("entity") or ""), str(r.get("account_no") or ""), str(r.get("party") or "")
        acct = {"section": r.get("section") or "", "account_no": gl, "title": r.get("title") or ""}
        if ent not in by_code or not gl or not vendor or not expense_accounts([acct]):
            continue
        accts[ent].setdefault(gl, acct)
        cell = by_vendor[ent][vendor][str(r.get("month") or "")[:7]]
        cell[gl] = _r2(cell[gl] + _spent(r))
        if r.get("party_name"):
            names[ent][vendor] = str(r["party_name"])
    out = []
    for ent, e in by_code.items():
        vendors = {v: {m: dict(c) for m, c in months.items()} for v, months in by_vendor.get(ent, {}).items()
                   if sum(sum(c.values()) for c in months.values()) > _POSTED}
        out.append({"entity": e, "accounts": len(accts.get(ent, {})), "proposals": propose(e, list(accts.get(ent, {}).values()), vendors, names.get(ent, {}), min_count)})
    return out


async def _aggregate(scope: dict, entities: list[dict], min_count: int, deadline: acct_scan.Deadline) -> tuple[list[dict], list[dict]]:
    """(parts read through the aggregate op, the entities it did not answer for)."""
    if not entities or not acct_scan.aggregate_available():
        return [], entities
    from_, to, _ = _window()
    chunks = [entities[i:i + _AGG_CHUNK] for i in range(0, len(entities), _AGG_CHUNK)]

    async def read(chunk: list[dict]):
        codes = [e["code"] for e in chunk]
        await _limit(scope, None, ",".join(codes))
        async with _sem():
            # Every expense section; debt service and depreciation are left out here (expense_accounts).
            return await acct_scan.party_months(codes, from_, to, "vendor", sections=list(_COSTS))
    got = await acct_scan.bounded([(lambda c=c: read(c)) for c in chunks], deadline)
    parts, rest = [], []
    for chunk, (ok, rows) in zip(chunks, got):
        if ok and rows is not None:
            parts += parts_from_aggregate(rows, chunk, min_count)
        else:
            rest += chunk
    return parts, rest


async def _scan(scope: dict, min_count: int, picked: Optional[set], job: Optional[ScanJob] = None) -> dict:
    """Oct 7 (Charmi: stuck at 133 of 142 entities for 5+ minutes): the
    aggregate op when the accounting app answers it; otherwise one entity at
    a time, each under a hard ceiling and the whole scan under a deadline. An
    entity not read in time is listed in `failed` (Retry reads just those) and
    the rest is shown - never an endless bar."""
    from_, to, _ = _window()
    every = await _entities(scope)
    historical = sum(1 for e in every if is_historical(e))
    if picked is not None:
        every = [e for e in every if e["code"] in picked]
    entities, parents = active_leaves(every)
    if job:
        job.total = len(entities)
    deadline = acct_scan.Deadline()
    parts, rest = await _aggregate(scope, entities, min_count, deadline)
    if job:
        job.done += len(entities) - len(rest)
    got = await acct_scan.bounded([(lambda e=e: _scan_entity(scope, e, min_count)) for e in rest], deadline, on_done=job.tick if job else None)
    failed = []
    for e, (ok, p) in zip(rest, got):
        if ok:
            parts.append(p)
        else:
            failed.append(acct_scan.failure(e, p))
    failed.sort(key=lambda f: (f["name"], f["code"]))
    out: dict[str, Any] = {
        "notes": [],
        "from": from_, "to": to, "minCount": min_count, "entitiesScanned": len(entities), "parentsSkipped": parents, "historicalSkipped": historical,
        "entitiesRead": len(entities) - len(failed), "failed": failed, "status": acct_scan.status_text(len(entities), failed),
        "source": "scan" if len(rest) == len(entities) else ("aggregate" if not rest else "mixed"),
        "entitiesWithExpenses": sum(1 for p in parts if p["accounts"]),
        "proposals": [x for p in parts for x in p["proposals"]],
    }
    if job:
        job.cacheable = not failed
    return out


def _set_up() -> dict[tuple[str, str], str]:
    db = SessionLocal()
    try:
        rows = db.query(models.RecurringExpense).filter(models.RecurringExpense.status == "active").all()
        return {((r.entity_code or ""), (r.vendor_id or "")): r.id for r in rows if r.vendor_id}
    finally:
        db.close()


def _with_status(scan: dict, have: dict) -> dict:
    rows = [{**p, "status": "set_up" if have.get((p["entityCode"], p["vendorId"])) else "new", "lineId": have.get((p["entityCode"], p["vendorId"]))} for p in scan["proposals"]]
    return {**scan, "proposals": rows, "setUp": sum(1 for r in rows if r["status"] == "set_up"), "missing": sum(1 for r in rows if r["status"] == "new")}


def _min(v: Optional[int]) -> int:
    n = DEFAULT_MIN if v is None else int(v)
    if not 1 <= n <= 12:
        raise HTTPException(status_code=400, detail="min is between 1 and 12 months.")
    return n


async def _inactive_vendors() -> set[str]:
    """The vendors Intacct marks inactive (Customize > Show Inactive Vendors),
    from the records Vendors & Customers reads. Unreadable = none: the grid
    never fails over it."""
    try:
        raw = await accounting_partners._get({"kind": "vendor"})
    except Exception:  # noqa: BLE001 - not connected, not built yet, or down: nothing is inactive
        return set()
    out = set()
    for p in raw:
        if isinstance(p, dict):
            rec = accounting_partners._record(p)
            if rec["id"] and str(rec["status"]).strip().lower() in ("inactive", "false", "0", "no", "disabled"):
                out.add(rec["id"])
    return out


# ── The grid's payments in a few grouped reads (Oct 22) ───────────────────────
# Opening MRE read the ledger once per (entity, vendor) pair - ~179 reads on
# prod at about two a second, past the browser's 18 s wait, so the screen
# showed "Can't reach Nexus" (Urmi, Vinod, Neil: "the Nexus screens is
# lagging a lot"). The accounting app's party-months op answers every
# entity x vendor x account x month at once (~1.2 s for a year of every
# entity); a pair it does not answer falls back to the one-pair read.
_PARTY_CAP = 400    # vendor ids ride in the URL; past this many, read every vendor and keep ours


async def _subtrees(codes: list[str]) -> dict[str, set]:
    """Each entity with every entity under it - what the accounting app's
    entity filter covers (`_rpt_location_codes`: the parent chain plus
    Intacct's "15001-1" child codes). A one-pair read of a parent counts its
    children's lines; a party-months row names the line's own entity."""
    data = await accounting._acct_get("/api/internal/reports/locations", {})
    ents = [(str(e.get("code") or ""), str(e.get("parent_code") or "")) for e in data.get("entities") or []]
    out = {}
    for c in codes:
        tree, grew = {c}, True
        while grew:
            grew = False
            for code, parent in ents:
                if code and code not in tree and (parent in tree or any(code.startswith(f"{t}-") for t in tree)):
                    tree.add(code)
                    grew = True
        out[c] = tree
    return out


async def _grid_payments(scope: dict, pairs: list[tuple[str, str]], year: int, accounts: set[str],
                         span: Optional[tuple[str, str]] = None) -> tuple[dict, list[tuple[str, str]]]:
    """({(entity, vendor): {'YYYY-MM': {gl: debit - credit}}}, the pairs it could not answer).
    Same book (accrual) and entity cover as the one-pair buckets read in
    `_vendor_months`; only the lines' own expense accounts are read, the only
    ones the grid counts as paid.

    No entity filter: on prod the op answers a year of these accounts for
    every entity in about 1.3 s, while any entity filter (even one entity for
    a quarter) ran past the accounting app's ~9 s statement limit (Oct 22).
    Rows are mapped to the lines' entities here, a parent with its children;
    rows of other entities are dropped and never leave the server.

    `span` (12/02/2026, covered periods): (from, to) dates to read instead of
    the calendar year - the op takes at most three years in one read."""
    from_, to = span or (f"{year}-01-01", f"{year}-12-31")
    if not pairs or not acct_scan.aggregate_available():
        return {}, list(pairs)
    codes = sorted({e for e, _ in pairs})
    vendors = sorted({v for _, v in pairs})
    await _limit(scope, None, ",".join(codes))
    if not accounts:      # no expense accounts on any line: nothing can count as paid
        return {p: {} for p in pairs}, []
    try:
        trees = await _subtrees(codes)
        async with _sem():
            rows = await acct_scan.party_months([], from_, to, "vendor", sections=[], accounts=sorted(accounts),
                                                parties=vendors if len(vendors) <= _PARTY_CAP else None)
    except Exception as e:  # noqa: BLE001 - the one-pair reads stand in
        print(f"[mre] grid: grouped read failed ({type(e).__name__}); one read per line", flush=True)
        return {}, list(pairs)
    if rows is None:
        return {}, list(pairs)
    owners_of: dict[str, list[str]] = defaultdict(list)    # a line's entity -> the lines' entities that cover it
    for c, tree in trees.items():
        for t in tree:
            owners_of[t].append(c)
    out: dict[tuple, dict] = {p: {} for p in pairs}
    for r in rows:
        vendor, gl, month = r["party"], r["account_no"], r["month"]
        if not (vendor and gl and month):
            continue
        for c in owners_of.get(r["entity"], ()):
            cell = out.get((c, vendor))
            if cell is not None:
                m = cell.setdefault(month, {})
                m[gl] = _r2(m.get(gl, 0) + _spent(r))
    return out, []


_SPAN_MONTHS = 36      # the grouped read's limit: three years at a time


def cover_spans(year: int, back: int) -> list[tuple[str, str]]:
    """The (from, to) dates that read `back` months before January of `year`,
    newest first, each at most three years."""
    out, end = [], year * 12 - 1          # December of the year before, as a month index
    first = year * 12 - back
    while end >= first:
        start = max(first, end - _SPAN_MONTHS + 1)
        out.append((month_bounds(_month_key(start))[0], month_bounds(_month_key(end))[1]))
        end = start - 1
    return out


async def _cover_payments(scope: dict, lines: list[dict], year: int) -> dict:
    """What posted BEFORE January for the lines that have covered periods
    (every frequency but monthly): {(entity, vendor): {'YYYY-MM': {gl: amount}}}.
    An annual bill paid last May still covers this year's first months, so the
    grid has to see it (12/02/2026). The grouped read first; a pair it cannot
    answer is read on its own. A read that fails leaves that line with this
    year's payments only - the sheet still answers."""
    held = [l for l in lines if covers(l) and l["vendorId"]]
    back = max((cover_back(l) for l in held), default=0)
    if not back:
        return {}
    pairs = sorted({(l["entityCode"], l["vendorId"]) for l in held})
    accounts = {a for l in held for a in l["expenseAccounts"] or []}
    out: dict = {p: {} for p in pairs}
    slow: set = set()
    spans = cover_spans(year, back)

    async def grouped(span: tuple[str, str]):
        try:
            return await _grid_payments(scope, pairs, year, accounts, span)
        except HTTPException:
            raise
        except Exception as e:  # noqa: BLE001 - the one-pair reads stand in
            print(f"[mre] cover: grouped read failed ({type(e).__name__})", flush=True)
            return {}, list(pairs)
    for got, missing in await asyncio.gather(*[grouped(sp) for sp in spans]):
        for p, months in got.items():
            out.setdefault(p, {}).update(months)
        slow.update(missing)
    if slow:
        todo = sorted(slow)
        from_, to = spans[-1][0], spans[0][1]
        parts, _notes = await gather_tolerant([(lambda p=p: _vendor_months(scope, p[0], p[1], from_, to)) for p in todo],
                                              [f"{v} at {e}" for e, v in todo], lambda: None)
        for p, part in zip(todo, parts):
            if part:
                out.setdefault(p, {}).update(part)
    return out


# ── Endpoints ────────────────────────────────────────────────────────────────
@router.get("/grid")
async def get_grid(year: Optional[int] = None, entities: Optional[str] = None, ids: Optional[str] = None, scope: dict = Depends(entity_scope)):
    """Expected against paid, every recurring expense, every month of a year.
    `ids` (Oct 22, Urmi: adding a manual expense was slow - the whole grid
    re-read the ledger, one read per line): only those lines, so a saved line
    refreshes its own row with one ledger read."""
    today = company_time.today()
    year = year or today.year
    if not 2000 <= year <= today.year + 1:
        raise HTTPException(status_code=400, detail="Pick a year up to next year.")
    picked = await _picked(scope, entities)
    reach = await _reach(scope)
    only = set(_csv(ids))
    lines = [l for l in await asyncio.to_thread(_load_all)
             if (reach is None or l["entityCode"] in reach) and (picked is None or l["entityCode"] in picked) and (not only or l["id"] in only)]
    # The ledger is read only for lines in force some time this year.
    first, last = f"{year}-01", f"{year}-12"
    live = [l for l in lines if not (l["endDate"] and l["endDate"][:7] < first) and not (l["startDate"] and l["startDate"][:7] > last)
            and not (l["status"] == "ended" and not l["endDate"])]
    pairs = sorted({(l["entityCode"], l["vendorId"]) for l in live})
    (payments, slow), earlier = await asyncio.gather(
        _grid_payments(scope, pairs, year, {a for l in live for a in l["expenseAccounts"] or []}),
        _cover_payments(scope, live, year))
    parts, notes = await gather_tolerant([(lambda p=p: _vendor_months(scope, p[0], p[1], f"{year}-01-01", f"{year}-12-31")) for p in slow],
                                         [f"{v} at {e}" for e, v in slow], lambda: None)
    payments.update({p: part for p, part in zip(slow, parts) if part is not None})
    unread = {p for p, part in zip(slow, parts) if part is None}
    for p, months in earlier.items():       # the months before January, beside this year's (grid reads each by its key)
        if p in payments:
            payments[p] = {**months, **payments[p]}
    out = grid(lines, payments, year, today, unread)
    inactive = await _inactive_vendors() if lines else set()
    for r in out["rows"]:
        r["vendorInactive"] = r["line"]["vendorId"] in inactive
    if notes:
        out["warning"] = (f"Payments could not be read from the ledger for {len(unread)} of {len(pairs)} "
                          f"{'line' if len(pairs) == 1 else 'lines'} ({notes[0].split(': ', 1)[-1]}). Expected amounts are shown; paid is not.")
    return out


def coverage_months() -> list[str]:
    """The last twelve COMPLETE months, oldest first (this month is still posting)."""
    this = company_time.today().isoformat()[:7]
    return [shift_month(this, back) for back in range(12, 0, -1)]


@router.get("/coverage")
async def coverage(scope: dict = Depends(entity_scope)):
    """Untracked Recurring (12/01/2026): the vendors that posted to an entity's
    expense accounts in nine or more of the last twelve complete months and
    have no active line here, largest first - recurring_coverage.untracked.
    Debt service and depreciation are left out, as everywhere on MRE. ONE
    grouped ledger read for every entity (the read `_grid_payments` makes),
    kept ten minutes for each reach; rows of entities the caller may not read
    never leave the server. The screen's line is a convenience: a ledger that
    does not answer gives `available: false`, never an error."""
    try:
        entities = [e for e in await _entities(scope) if not is_historical(e)]
        codes = sorted(e["code"] for e in entities)
        if not codes or not acct_scan.aggregate_available():
            return {"available": False}
        await _limit(scope, None, ",".join(codes))
        months = coverage_months()
        key = ("mre", months[0], None if scope["allowed"] is None else tuple(codes))
        rows = recurring_coverage.cached(key)
        if rows is None:
            async with _sem():
                rows = await acct_scan.party_months([], month_bounds(months[0])[0], month_bounds(months[-1])[1], "vendor", sections=list(_COSTS))
            if rows is None:
                return {"available": False}
            recurring_coverage.keep(key, rows)
        lines = await asyncio.to_thread(_load_all)
    except HTTPException:
        raise
    except Exception as e:  # noqa: BLE001 - the accounting service is down or slow: no line on the screen
        print(f"[mre] coverage: not read ({type(e).__name__})", flush=True)
        return {"available": False}
    covered = {(l["entityCode"], l["vendorId"]) for l in lines if l["status"] == "active"}
    out = recurring_coverage.untracked(rows, entities, covered, amount=_spent, months=months,
                                       account_ok=lambda r: bool(expense_accounts([{"section": r.get("section") or "", "title": r.get("title") or ""}])))
    return {"available": True, **out}


@router.get("/vendors/{vendor_id}")
async def vendor_card(vendor_id: str, scope: dict = Depends(entity_scope)):
    """Name, phone, email and address of one vendor, for the hover card - the
    records Accounting > Vendors & Customers reads (accounting_partners)."""
    vid = (vendor_id or "").strip()[:60]
    try:
        raw = await accounting_partners._get({"kind": "vendor", "q": vid})
    except HTTPException as e:
        if e.status_code in (501, 503):
            return {"available": False, "vendor": None}
        raise
    records = [accounting_partners._record(p) for p in raw if isinstance(p, dict)]
    reach = await _reach(scope)
    if reach is not None:
        records = [r for r in records if not r["entity"] or r["entity"] in reach]
    # The VENDORID itself, never a name that happens to contain it: a short id
    # ("V10") would otherwise show another vendor's phone and email.
    hit = next((r for r in records if r["id"] == vid), None)
    return {"available": True, "vendor": hit}


@router.post("/lines", status_code=201)
async def create_line(body: LineBody, user: dict = Depends(_edit), scope: dict = Depends(entity_scope)):
    fields = _clean(body)
    await _must_reach(scope, fields["entity_code"])
    return await asyncio.to_thread(_save, None, fields, user, "manual")


def _save(line_id: Optional[str], fields: dict, user: dict, source: str = "manual") -> dict:
    db = SessionLocal()
    try:
        now = _now()
        if line_id:
            row = db.query(models.RecurringExpense).filter(models.RecurringExpense.id == line_id).first()
            if not row:
                raise HTTPException(status_code=404, detail="Recurring expense not found.")
        else:
            row = models.RecurringExpense(id=str(uuid.uuid4()), created_by=user["email"], created_at=now, source=source)
            db.add(row)
        for k, v in fields.items():
            setattr(row, k, v)
        row.updated_by, row.updated_at = user["email"], now
        db.commit()
        return _line_out(row)
    finally:
        db.close()


def _entity_of(line_id: str) -> str:
    db = SessionLocal()
    try:
        row = db.query(models.RecurringExpense).filter(models.RecurringExpense.id == line_id).first()
        if not row:
            raise HTTPException(status_code=404, detail="Recurring expense not found.")
        return row.entity_code or ""
    finally:
        db.close()


@router.put("/lines/{line_id}")
async def update_line(line_id: str, body: LineBody, user: dict = Depends(_edit), scope: dict = Depends(entity_scope)):
    fields = _clean(body)
    await _must_reach(scope, await asyncio.to_thread(_entity_of, line_id))
    await _must_reach(scope, fields["entity_code"])
    return await asyncio.to_thread(_save, line_id, fields, user)


class NotesBody(BaseModel):
    notes: Optional[str] = ""


@router.put("/lines/{line_id}/notes")
async def set_notes(line_id: str, body: NotesBody, user: dict = Depends(_edit), scope: dict = Depends(entity_scope)):
    """The Notes column, edited in place."""
    await _must_reach(scope, await asyncio.to_thread(_entity_of, line_id))
    return await asyncio.to_thread(_save, line_id, {"notes": (body.notes or "").strip()[:1000]}, user)


class EndBody(BaseModel):
    endDate: Optional[str] = ""


@router.post("/lines/{line_id}/end")
async def end_line(line_id: str, body: EndBody, user: dict = Depends(_edit), scope: dict = Depends(entity_scope)):
    """A bill that stopped is ended - kept with its history, never deleted."""
    end = body.endDate or company_time.today().isoformat()
    if not _ISO.match(end):
        raise HTTPException(status_code=400, detail="The end date must be a date (YYYY-MM-DD).")
    await _must_reach(scope, await asyncio.to_thread(_entity_of, line_id))
    return await asyncio.to_thread(_save, line_id, {"status": "ended", "end_date": end}, user)


@router.delete("/lines/{line_id}", status_code=204)
async def delete_line(line_id: str, user: dict = Depends(_full), scope: dict = Depends(entity_scope)):
    """For a line entered by mistake. A bill that stopped is ENDED."""
    await _must_reach(scope, await asyncio.to_thread(_entity_of, line_id))

    def work():
        db = SessionLocal()
        try:
            db.query(models.RecurringExpense).filter(models.RecurringExpense.id == line_id).delete(synchronize_session=False)
            # Its month notes go with it (12/02/2026): they describe a line that never was.
            db.query(models.RecurringExpenseMonthNote).filter(models.RecurringExpenseMonthNote.line_id == line_id).delete(synchronize_session=False)
            db.commit()
        finally:
            db.close()
    await asyncio.to_thread(work)


@router.get("/from-ledger/proposals")
async def proposals(min: Optional[int] = None, entities: Optional[str] = None, scope: dict = Depends(entity_scope)):  # noqa: A002 - the query name
    """One proposed line per (active leaf entity, vendor) that posted to an
    expense account at a stable amount in at least `min` of the last twelve
    months; vendors already on an active line are marked set up. The scan
    runs in the background: 202 with the progress until it is done."""
    n = _min(min)
    picked = await _picked(scope, entities)
    job = scan_job(_scan_key(scope, n, picked), lambda job: _scan(scope, n, picked, job))
    if job.result is None:
        return JSONResponse(status_code=202, content=job.progress())
    return _with_status(job.result, await asyncio.to_thread(_set_up))


class CreateItem(BaseModel):
    entityCode: str
    vendorId: str
    category: Optional[str] = None


class CreateBody(BaseModel):
    items: list[CreateItem]
    min: Optional[int] = None
    entities: Optional[str] = None


@router.post("/from-ledger/create", status_code=201)
async def create_from_ledger(body: CreateBody, user: dict = Depends(_edit), scope: dict = Depends(entity_scope)):
    """Write the ticked proposals as lines - the same validation and save as
    Manual. A vendor already on an active line for the entity is skipped,
    never duplicated (idempotent)."""
    if not body.items:
        raise HTTPException(status_code=400, detail="Tick at least one expense to add.")
    n = _min(body.min)
    picked = await _picked(scope, body.entities)
    for it in body.items:
        await _must_reach(scope, it.entityCode.strip())
    # The proposals from the scans already run (the full one and any Retry of
    # the entities it could not read); only what is still missing is scanned.
    by_key = {}
    for res in acct_scan.finished_results(scope["user"]["email"], "mre"):
        if res.get("minCount") == n:
            by_key.update({(p["entityCode"], p["vendorId"]): p for p in res["proposals"]})
    missing = {it.entityCode.strip() for it in body.items if (it.entityCode.strip(), it.vendorId.strip()) not in by_key}
    if missing or not by_key:
        again = missing if by_key else picked
        scan = await scan_result(_scan_key(scope, n, again), lambda job: _scan(scope, n, again, job))
        by_key.update({(p["entityCode"], p["vendorId"]): p for p in scan["proposals"]})
    have = await asyncio.to_thread(_set_up)
    created, skipped = [], []
    for it in body.items:
        key = (it.entityCode.strip(), it.vendorId.strip())
        p = by_key.get(key)
        if not p:
            skipped.append({"entityCode": key[0], "vendorId": key[1], "why": "no recurring postings for this vendor on the ledger"})
            continue
        if key in have:
            skipped.append({"entityCode": key[0], "vendorId": key[1], "why": "already set up"})
            continue
        fields = _clean(LineBody(
            entityCode=p["entityCode"], entityName=p["entityName"], vendorId=p["vendorId"], vendorName=p["vendorName"], expenseAccounts=p["expenseAccounts"],
            category=it.category if it.category in CATEGORIES else p["category"], frequency=p["frequency"], expectedAmount=p["expectedAmount"] or 0,
            startDate=f"{p['firstMonth']}-01", notes=f"Set up from the ledger: posted {p['postedMonths']} of 12 months, {p['stableMonths']} at the expected amount.",
        ))
        line = await asyncio.to_thread(_save, None, fields, user, "ledger")
        have[key] = line["id"]
        created.append({**p, "lineId": line["id"]})
    forget_jobs(user["email"], "mre")
    return {"created": created, "skipped": skipped}


# ── Settings, the Possibly Ended check, Egnyte vendor folders (Oct 22) ──────
class SettingsBody(BaseModel):
    staleMonths: Optional[int] = None
    egnyteRoot: Optional[str] = None


@router.get("/settings")
async def get_settings():
    """MRI and MRE's shared settings: after how many months with nothing
    posted a line is flagged Possibly Ended, and the Egnyte folder the vendor
    folders are looked for under."""
    import recurring_stale
    settings, last = await asyncio.gather(asyncio.to_thread(recurring_stale.load_settings), asyncio.to_thread(recurring_stale.load_last_check))
    return {**settings, "lastCheck": last}


@router.put("/settings")
async def put_settings(body: SettingsBody, user: dict = Depends(_full)):
    """Save the settings. A new number of months re-checks every MRI and MRE
    line right away (10/27, Urmi) - `recheck.since` is when; the screen waits
    for a finished check newer than it (lastCheck.startedAt), then reloads."""
    import recurring_stale
    patch: dict = {}
    if body.staleMonths is not None:
        if not recurring_stale.STALE_MIN <= int(body.staleMonths) <= recurring_stale.STALE_MAX:
            raise HTTPException(status_code=400, detail=f"Possibly Ended after {recurring_stale.STALE_MIN} to {recurring_stale.STALE_MAX} months.")
        patch["staleMonths"] = int(body.staleMonths)
    if body.egnyteRoot is not None:
        patch["egnyteRoot"] = _folder(body.egnyteRoot)
    before = await asyncio.to_thread(recurring_stale.load_settings)
    saved = await asyncio.to_thread(recurring_stale.save_settings, patch, user["email"])
    out = {**saved, "lastCheck": await asyncio.to_thread(recurring_stale.load_last_check)}
    if saved["staleMonths"] != before["staleMonths"]:
        out["recheck"] = start_stale_check()
    return out


_STALE_RUN: dict = {}


def start_stale_check() -> dict:
    """Run the Possibly Ended check now, in the background. A check already
    running read the settings when it began, so one more pass follows it."""
    import recurring_stale
    since = _now()
    task = _STALE_RUN.get("task")
    if task is not None and not task.done():
        _STALE_RUN["again"] = True
        return {"started": False, "queued": True, "running": True, "since": since}

    async def run():
        while True:
            _STALE_RUN["again"] = False
            try:
                _STALE_RUN["last"] = await recurring_stale.check()
            except Exception as e:  # noqa: BLE001 - reported on the next GET
                _STALE_RUN["last"] = {"error": str(e)}
            if not _STALE_RUN.get("again"):
                break
    _STALE_RUN["task"] = asyncio.create_task(run())
    return {"started": True, "running": True, "since": since}


@router.post("/stale-check", status_code=202)
async def stale_check(user: dict = Depends(_full)):
    """Start the daily Possibly Ended check now (MRI and MRE), in the
    background. It only sets the flags and opens / closes the tasks - never
    changes a line. One run at a time per worker; `since` is when it was
    asked for (see put_settings)."""
    out = start_stale_check()
    return {**out, "started": True} if out.get("queued") else out


@router.get("/stale-check")
async def stale_check_status():
    import recurring_stale
    task = _STALE_RUN.get("task")
    return {"running": bool(task is not None and not task.done()), "last": _STALE_RUN.get("last"),
            "lastCheck": await asyncio.to_thread(recurring_stale.load_last_check)}


def _norm_words(s: str) -> list[str]:
    from routers.leasing import norm_name
    return norm_name(s).split()


def folder_score(vendor: str, folder_name: str) -> float:
    """How well a folder's name matches the vendor's: 1 the same name
    (case, spaces, punctuation and Inc. / LLC aside - "Amerigas" is
    "AmeriGas"), 0.85 one inside the other ("Anthem" for "Anthem Blue Cross"),
    else the share of words in common."""
    a, b = _norm_words(vendor), _norm_words(folder_name)
    if not a or not b:
        return 0.0
    ja, jb = " ".join(a), " ".join(b)
    ca, cb = "".join(a), "".join(b)
    if a == b or ca == cb:
        return 1.0
    if f" {ja} " in f" {jb} " or f" {jb} " in f" {ja} ":
        return 0.85
    short, long_ = sorted((ca, cb), key=len)
    if len(short) >= 4 and long_.startswith(short):
        return 0.85
    common = set(a) & set(b)
    return round(len(common) / len(set(a) | set(b)), 2)


ENTITIES_ROOT = "/Shared/#Entities"


def vendor_folder_of(path: str) -> Optional[dict]:
    """The vendor folder a hit sits in: for ".../Financials/Vendors/Amerigas/
    2026/bill.pdf" that is ".../Financials/Vendors/Amerigas" - a file deep in
    another entity's vendor folder still names the folder (11/18, Urmi)."""
    parts = [x for x in (path or "").split("/") if x]
    for i in range(len(parts) - 1):
        if parts[i].lower() == "vendors" and i + 1 < len(parts):
            return {"name": parts[i + 1], "path": "/" + "/".join(parts[: i + 2])}
    return None


def rank_folders(vendor: str, folders: list[dict], limit: int = 8, prefer: str = "") -> list[dict]:
    """The best-named folders first, one per path, those sharing at least a
    third of their words. On a tie a folder under `prefer` (the line's own
    entity folder) leads, then a folder inside a Vendors folder, then the
    shorter path."""
    seen, out = set(), []
    pre = (prefer or "").rstrip("/").lower()
    for f in folders:
        p = f.get("path") or ""
        if not p or p.lower() in seen:
            continue
        seen.add(p.lower())
        name = f.get("name") or p.rstrip("/").rsplit("/", 1)[-1]
        sc = folder_score(vendor, name)
        if sc >= 0.34:
            out.append({"path": p, "name": name, "score": sc,
                        "_own": bool(pre) and p.lower().startswith(pre + "/"),
                        "_vendors": "/vendors/" in p.lower()})
    out.sort(key=lambda x: (-x["score"], not x["_own"], not x["_vendors"], len(x["path"])))
    return [{k: v for k, v in x.items() if not k.startswith("_")} for x in out[:limit]]


def search_terms(vendor: str) -> list[str]:
    """What Egnyte is searched for: the name as written, and its first word
    when that is a word of its own ("Anthem" for "Anthem Blue Cross" - the
    folder is often the short name)."""
    name = (vendor or "").strip()
    words = _norm_words(name)
    out = [name] if name else []
    if len(words) > 1 and len(words[0]) >= 4 and words[0] not in out:
        out.append(words[0])
    return out


@router.get("/egnyte-suggest")
async def egnyte_suggest(vendor: str, entity: str = "", user: dict = Depends(_edit)):
    """The Egnyte folder a vendor's contracts most likely live in (Neil, Oct
    21: "each vendor linked to its contract / document folder; auto-find it,
    allow change"): the folders under the configured root (the settings'
    egnyteRoot) and Egnyte's own search for the vendor's name, ranked by how
    well the folder's name matches. Read as the caller's own Egnyte identity
    (routers/egnyte._browse_token), so nobody sees a folder they cannot open.
    Only proposes - nothing is saved until the person picks one.

    11/18 (Urmi, 11/06: AmeriGas missed OSM's "Amerigas", Anthem Blue Cross
    missed OSM's "Anthem"): the search covers every entity (#Entities), not
    only the root, by the full name and by its first word; a hit inside any
    entity's Financials/Vendors folder names that vendor folder; and with the
    line's `entity` named, that entity's own Vendors folder is looked in
    first and its folders lead the list."""
    import recurring_stale
    from routers import egnyte as eg
    from services import egnyte as svc
    name = (vendor or "").strip()[:200]
    if not name:
        return {"root": "", "suggestions": []}
    settings = await asyncio.to_thread(recurring_stale.load_settings)
    root = settings["egnyteRoot"]
    entity = (entity or "").strip()[:200]

    def soft(fn, *args, **kwargs):
        # One extra look failing (busy, missing, not yours) never sinks the rest.
        try:
            return eg._call(fn, *args, **kwargs)
        except HTTPException:
            return None

    def work():
        db = SessionLocal()
        try:
            tok = eg._browse_token(user, db)
        finally:
            db.close()
        found: list[dict] = []
        if root:
            try:
                # One PAGE of the root, not all of it (Nov 3 hotfix): Greens
                # Global's and OSM's Vendors folders are big enough that a
                # full listing ran past the 15s client timeout and the person
                # read "Can't reach Nexus". The name-ranked search below is
                # what actually finds a vendor beyond the first page anyway.
                found += eg._call(svc.list_folder, root, token=tok,
                                  count=500, timeout=eg._BROWSE_TIMEOUT).get("folders") or []
            except HTTPException as e:
                if e.status_code != 404:
                    raise
        own = ""
        if entity:
            listing = soft(svc.list_folder, ENTITIES_ROOT, token=tok) or {}   # the ordinary list timeout: these looks only add, never wait 50 s
            best = max(((folder_score(entity, f.get("name") or ""), f.get("path") or "") for f in listing.get("folders") or []), default=(0, ""))
            if best[0] >= 0.5 and best[1]:
                own = best[1].rstrip("/")
                for term in search_terms(name):
                    probe = f"{own}/Financials/Vendors/{term}"
                    hit = soft(svc.list_folder, probe, token=tok, count=1)
                    if hit is not None:
                        real = (hit.get("path") or probe).rstrip("/")   # Egnyte's own spelling
                        found.append({"name": real.rsplit("/", 1)[-1], "path": real})
        scopes = [ENTITIES_ROOT] + ([root] if root and not root.lower().startswith(ENTITIES_ROOT.lower()) else [])
        for scope in scopes:
            for term in search_terms(name):
                for r in soft(svc.search, term, scope, 100, token=tok) or []:
                    p = r.get("path") or ""
                    vf = vendor_folder_of(p)
                    if vf:
                        found.append(vf)
                    if r.get("isFolder"):
                        found.append({"name": r.get("name"), "path": p})
                    elif p:
                        parent = p.rsplit("/", 1)[0]
                        found.append({"name": parent.rsplit("/", 1)[-1], "path": parent})
        return rank_folders(name, found, prefer=own)
    return {"root": root, "suggestions": await asyncio.to_thread(work)}
